// ==UserScript==
// @name         4filter
// @namespace    https://boards.4chan.org/
// @version      2.2.0
// @license      GPLv3
// @description  Filter recurring images on 4chan by perceptual hash, with a shared, reviewed filter list
// @author       FC12322221
// @homepageURL  https://github.com/FC12322221/4filter
// @match        https://boards.4chan.org/*/thread/*
// @match        https://boards.4chan.org/*/res/*
// @match        https://boards.4chan.org/*/catalog
// @match        https://boards.4chan.org/*/
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addValueChangeListener
// @grant        GM_addStyle
// @grant        GM_xmlhttpRequest
// @connect      api.github.com
// @connect      raw.githubusercontent.com
// @connect      cdn.jsdelivr.net
// @connect      huggingface.co
// @connect      hf.co
// @connect      cdn-lfs.hf.co
// @connect      cdn-lfs-us-1.hf.co
// @connect      cas-bridge.xethub.hf.co
// @require      https://raw.githubusercontent.com/FC12322221/4filter/main/userscript/vendor/ort-1.31.1-wasm-classic.js
// ==/UserScript==

// Console diagnostics. Filter the console on "4filter" to see only these lines.
// The GitHub token and the 4filter passphrase are never logged.
const LOG_PREFIX = "[4filter]";
const log = (...a) => console.log(LOG_PREFIX, ...a);
const warn = (...a) => console.warn(LOG_PREFIX, ...a);
const logError = (...a) => console.error(LOG_PREFIX, ...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));

let filteredImageHashes = GM_getValue("filteredImageHashes", []).filter(e => e.trim() !== "");
let alreadyNotifiedMD5s = GM_getValue("alreadyNotifiedMD5s", []);
// In-memory copies of the stored MD5/hash lists, as Sets. These lists are checked for every matched
// image on a page, and reading a stored list parses the whole of it, which got slow as the lists grew.
// The copies follow this tab's own changes, and other tabs' changes where the userscript manager
// supports value-change listeners (otherwise on the next page load).
const storedSets = {};
const storedSet = key => storedSets[key] ||= new Set(GM_getValue(key, []));
if (typeof GM_addValueChangeListener === "function") {
    for (const key of ["alreadyNotifiedMD5s", "unfilteredMD5s", "manualHashes", "liveRejected"]) {
        GM_addValueChangeListener(key, (k, oldValue, newValue, remote) => {
            if (!remote) return;
            storedSets[k] = new Set(newValue || []);
            if (k === "alreadyNotifiedMD5s") alreadyNotifiedMD5s = newValue || [];
        });
    }
}
// Lists shared by every open tab. Each change re-reads the stored list first, so one tab doesn't
// overwrite another tab's additions with its own stale copy.
function updateStoredList(key, fn) {
    const next = fn(GM_getValue(key, []));
    GM_setValue(key, next);
    storedSets[key] = new Set(next);
    return next;
}
// Capped like the other lists, so it can't grow without limit.
const rememberNotified = md5 => {
    if (storedSet("alreadyNotifiedMD5s").has(md5)) return;
    alreadyNotifiedMD5s = updateStoredList("alreadyNotifiedMD5s", l => l.includes(md5) ? l : l.concat(md5).slice(-20000));
};
const isNotified = md5 => !!md5 && storedSet("alreadyNotifiedMD5s").has(md5);
const forgetNotified = md5 => { alreadyNotifiedMD5s = updateStoredList("alreadyNotifiedMD5s", l => l.filter(m => m !== md5)); };
// Images you un-filtered from the corner pop-up: never hidden again by hash, even if another stored
// hash is still close enough to match (and so never put back into 4chan X's MD5 filter).
const isUnfiltered = md5 => !!md5 && storedSet("unfilteredMD5s").has(md5);
// Hashes you added yourself with the hide button: matches against them aren't news, so no pop-up.
const isManualHash = h => !!h && storedSet("manualHashes").has(h);
const DEFAULT_SETTINGS = {
    use4chanX: true,
    hideCompletely: true,
    addTo4chanXFilter: true,
    addTo4chanXFilterNoStub: true,
    hammingDistance: 15,
    hideBtnText: "×",
    showHashInstead: false,
    showNewFilterPopup: true,
    matchMirrored: true,
    githubRepo: "FC12322221/4filter",
    githubToken: "",
    filterKey: "",
    liveMode: "off"            // live model: "off", "blur" (blur its calls) or "hide" (hide confident ones, blur the rest)
};
let settings = Object.assign({}, DEFAULT_SETTINGS, GM_getValue("settings", {}));
// Older versions saved the hide button's text as "nukeBtnText" (default ☢️). Keep a custom text,
// let the old default become the new one, and drop the old key.
if ("nukeBtnText" in settings) {
    const old = settings.nukeBtnText;
    if (old && old !== "☢️" && !GM_getValue("settings", {}).hideBtnText) settings.hideBtnText = old;
    delete settings.nukeBtnText;
    GM_setValue("settings", settings);
}
// The default used to be 20; installs that saved settings then still carry it. Move them to 15 once,
// so the browser hides the same images the collector treats as already filtered.
if (!GM_getValue("hammingDefault15", false)) {
    if (settings.hammingDistance === 20) { settings.hammingDistance = 15; GM_setValue("settings", settings); }
    GM_setValue("hammingDefault15", true);
}


// Precomputed binary forms of stored hashes for faster comparison
// Stored hashes packed into one flat array of 32-bit words (8 per hash) for fast comparison.
let filteredHashWords = new Uint32Array(0);
let filteredHashIndex = []; // position in filteredHashWords -> index in filteredImageHashes

function rebuildHashBinaries() {
    const valid = [];
    filteredImageHashes.forEach((h, i) => { const w = hexToWords(h); if (w && w.length === 8) valid.push([w, i]); });
    filteredHashWords = new Uint32Array(valid.length * 8);
    filteredHashIndex = valid.map(([w, i], n) => { filteredHashWords.set(w, n * 8); return i; });
}

// Add one hash to the packed array without re-parsing the whole list.
function appendHashBinary(hash, index) {
    const w = hexToWords(hash);
    if (!w || w.length !== 8) return;
    const grown = new Uint32Array(filteredHashWords.length + 8);
    grown.set(filteredHashWords);
    grown.set(w, filteredHashWords.length);
    filteredHashWords = grown;
    filteredHashIndex.push(index);
}

// Hash cache: MD5 -> hash, so thumbnails seen before aren't downloaded and hashed again.
const HASH_CACHE_MAX = 5000;
let hashCache = new Map(Object.entries(GM_getValue("hashCache", {})));
let hashCacheTimer = null;

function hashCacheSet(key, hash) {
    if (!key || hashCache.get(key) === hash) return;
    hashCache.delete(key);
    hashCache.set(key, hash);
    while (hashCache.size > HASH_CACHE_MAX) hashCache.delete(hashCache.keys().next().value);
    clearTimeout(hashCacheTimer);
    hashCacheTimer = setTimeout(() => GM_setValue("hashCache", Object.fromEntries(hashCache)), 2000);
}

rebuildHashBinaries();

let newFilterQueue = [];
let pendingBadge = null;
let parseTimeout = null;

function main() {
    GM_addStyle(`
        .hidden { display: none !important; }
        span#fourfilter-settings-btn { cursor: pointer; user-select: none; }
        dialog#fourfilter-settings-dialog::backdrop { backdrop-filter: blur(5px); }
        dialog#fourfilter-settings-dialog h3 { margin: 0; margin-bottom: 0.5em; }
        dialog#fourfilter-settings-dialog {
            box-sizing: border-box; color: inherit; background-color: inherit;
            font-family: inherit; border-radius: 10px; border: 1px solid #888;
            min-width: 40em; max-width: 50%;
        }
        span#fourfilter-closebtn { cursor: pointer; float: right; }
        textarea#fourfilter-hashes-textbox {
            width: 98%; width: -moz-available; width: -webkit-fill-available;
            height: 100px; margin-bottom: 0.5em; color: inherit; background-color: inherit;
        }
        #fourfilter-github-token, #fourfilter-filter-key { width: 13em; max-width: 100%; }
        input.fourfilter-indented-checkbox { margin-left: 2em; }
        input.fourfilter-indented-checkbox-2 { margin-left: 4em; }
        input[type=checkbox]:disabled + label { color: #888; }
        .fourfilter-positive { color: #0f0; font-weight: bold; }
        .fourfilter-negative { color: #f00; font-weight: bold; }
        div#fourfilter-save-button-wrapper {
            width: 98%; width: -moz-available; width: -webkit-fill-available;
            margin: auto; margin-top: 2em; text-align: center;
        }
        .fourfilter-footnote { margin-bottom: 0.2em; }
        .fourfilter-hide-button { margin-left: 0.2em; cursor: pointer; user-select: none; }

        dialog#fourfilter-review-dialog {
            box-sizing: border-box; color: inherit; background-color: inherit; font-family: inherit;
            border-radius: 10px; border: 1px solid #888; width: 90vw; max-width: 1200px; max-height: 90vh;
        }
        dialog#fourfilter-review-dialog::backdrop { backdrop-filter: blur(5px); }
        dialog#fourfilter-review-dialog h3 { margin: 0 0 0.5em 0; }
        .fourfilter-review-close { cursor: pointer; float: right; }
        #fourfilter-review-status { margin-bottom: 0.6em; }
        #fourfilter-review-status.error { color: #f66; }
        #fourfilter-review-grid { display: flex; flex-wrap: wrap; gap: 6px; max-height: 65vh; overflow-y: auto; }
        .fourfilter-tile { position: relative; width: 150px; height: 150px; display: flex; align-items: center; justify-content: center;
            background: #111; border: 2px solid #4a4; border-radius: 4px; cursor: pointer; }
        .fourfilter-tile img { width: 146px; height: 146px; object-fit: contain; }
        .fourfilter-tile.unsure { border-color: #da3; }
        .fourfilter-tile.rejected { border-color: #d33; }
        .fourfilter-tile.rejected img { opacity: 0.25; }
        .fourfilter-tile.rejected::after { content: "✕"; position: absolute; color: #f44; font-size: 72px; font-weight: bold; pointer-events: none; }
        .fourfilter-q { position: absolute; top: 1px; left: 3px; color: #fc3; font-weight: bold; text-shadow: 0 0 2px #000; }
        .fourfilter-link { position: absolute; bottom: 1px; right: 3px; color: #8cf; text-decoration: none; text-shadow: 0 0 2px #000; }
        .fourfilter-review-actions { text-align: center; margin-top: 0.8em; }
        .fourfilter-review-actions button { margin: 0 0.3em; }
        #fourfilter-review-hover { display: none; position: fixed; top: 5vh; right: 2vw; z-index: 2147483647; pointer-events: none;
            background: #111; border: 1px solid #888; border-radius: 6px; padding: 6px; max-width: 45vw; }
        #fourfilter-review-hover img { display: block; max-width: calc(45vw - 12px); max-height: 80vh; object-fit: contain; }
        .fourfilter-hover-caption { color: #ccc; font-size: 12px; margin-top: 4px; }
        #fourfilter-review-btn { cursor: pointer; user-select: none; color: #e33; font-weight: bold; }

        #fourfilter-new-filter-panel {
            position: fixed; bottom: 10px; right: 10px; z-index: 10000;
            width: 340px; max-height: 70vh; overflow-y: auto;
            background: #222; color: #ddd; border: 1px solid #555; border-radius: 6px;
            font-size: 12px; font-family: sans-serif; box-shadow: 0 2px 8px rgba(0,0,0,0.5);
            display: none;
        }
        #fourfilter-new-filter-panel .header {
            padding: 6px 8px; background: #333; border-bottom: 1px solid #555;
            display: flex; justify-content: space-between; align-items: center;
        }
        #fourfilter-new-filter-panel .header button { background: none; border: none; color: #ddd; cursor: pointer; }
        #fourfilter-new-filter-panel .item {
            padding: 6px; border-bottom: 1px solid #444; display: flex; gap: 8px; align-items: center;
        }
        #fourfilter-new-filter-panel .item img { width: 48px; height: 48px; object-fit: contain; background: #111; cursor: zoom-in; }
        #fourfilter-undo-toast { display: none; position: fixed; bottom: 20px; left: 50%; transform: translateX(-50%); z-index: 10002;
            background: #222; color: #ddd; border: 1px solid #555; border-radius: 6px; padding: 8px 12px;
            font: 13px sans-serif; box-shadow: 0 2px 8px rgba(0,0,0,0.5); }
        #fourfilter-undo-toast button { margin-left: 8px; cursor: pointer; }
        #fourfilter-panel-hover { display: none; position: fixed; top: 5vh; right: 360px; z-index: 10001; pointer-events: none;
            background: #111; border: 1px solid #888; border-radius: 6px; padding: 6px; }
        #fourfilter-panel-hover img { display: block; max-width: calc(100vw - 400px); max-height: 85vh; object-fit: contain; }
        #fourfilter-new-filter-panel .item .info { flex: 1; word-break: break-all; }
        #fourfilter-new-filter-panel .item button { margin-top: 4px; margin-right: 4px; }
        img.fourfilter-live-blurred { filter: blur(14px) grayscale(0.7); opacity: 0.6; }
        .fourfilter-live-badge { margin-left: 0.3em; font-size: 11px; color: #c90; user-select: none; }
        .fourfilter-live-badge a { text-decoration: none; padding: 0 0.15em; }
        #fourfilter-live-status { color: #888; }
    `);

    // The userscript manager may inject this after the page's load event has already fired (common on
    // the catalog, which loads fast from cache); waiting for "load" then meant nothing ever attached.
    const onReady = fn => document.readyState === "complete" ? fn() : window.addEventListener("load", fn, { once: true });
    onReady(function () {
        let settingsDialog = document.createElement("dialog");
        settingsDialog.id = "fourfilter-settings-dialog";
        settingsDialog.innerHTML = `
            <span id="fourfilter-closebtn" title="Close" onclick="this.closest('dialog').close()">❌</span>
            <h3>4filter</h3>
            Filtered thumbnail hashes (comma-separated) <sup>[1]</sup> :<br />
            <textarea id="fourfilter-hashes-textbox" placeholder="List of comma-separated hashes">${filteredImageHashes.join(",")}</textarea><br />
            <input type="checkbox" id="fourfilter-checkbox-usefourchanx" ${settings.use4chanX ? "checked" : ""}><label for="fourfilter-checkbox-usefourchanx">Integrate with 4chan X (${is4chanXActive() ? "<span class='fourfilter-positive'>Detected</span>" : "<span class='fourfilter-negative'>Not detected</span>"})</label><br />
            <input type="checkbox" id="fourfilter-checkbox-hidecompletely" class="fourfilter-indented-checkbox" ${settings.hideCompletely ? "checked" : ""}><label for="fourfilter-checkbox-hidecompletely">Hide matched media completely instead of leaving a stub <sup>[2]</sup></label><br />
            <input type="checkbox" id="fourfilter-checkbox-add-to-filter" class="fourfilter-indented-checkbox" ${settings.addTo4chanXFilter ? "checked" : ""}><label for="fourfilter-checkbox-add-to-filter">Add matched media to 4chan X's Image MD5 filter</label><br />
            <input type="checkbox" id="fourfilter-checkbox-add-to-filter-nostub" class="fourfilter-indented-checkbox-2" ${settings.addTo4chanXFilterNoStub ? "checked" : ""}><label for="fourfilter-checkbox-add-to-filter-nostub">Add <code>stub:no;</code> to generated 4chan X filters to override stub setting <sup>[3]</sup></label><br /><br />
            <input type="checkbox" id="fourfilter-checkbox-hash-instead-of-btn" ${settings.showHashInstead ? "checked" : ""}><label for="fourfilter-checkbox-hash-instead-of-btn">Show copiable media hash on posts instead of the filter button</label><br />
            Text to show on the hide button: <input type="text" id="fourfilter-hide-button-text" value="${settings.hideBtnText || "×"}" /><br /><br />
            Hamming distance <sup>[4]</sup> : <input type="number" value="${settings.hammingDistance}" max="256" min="0" id="fourfilter-hamming-distance-numeric" /><br />
            <input type="checkbox" id="fourfilter-checkbox-mirrored" ${settings.matchMirrored ? "checked" : ""}><label for="fourfilter-checkbox-mirrored">Also match horizontally mirrored copies</label><br /><br />
            <b>4filter list</b><br />
            GitHub repository: <input type="text" id="fourfilter-github-repo" value="${settings.githubRepo || ""}" placeholder="owner/repo" /><br />
            Access token: <input type="password" id="fourfilter-github-token" value="" placeholder="${settings.githubToken ? "saved (type to replace)" : "github_pat_…"}" autocomplete="new-password" data-lpignore="true" /> <sup>[5]</sup><br />
            Passphrase: <input type="password" id="fourfilter-filter-key" value="" placeholder="${settings.filterKey ? "saved (type to replace)" : "4filter passphrase"}" autocomplete="new-password" data-lpignore="true" /> <sup>[6]</sup><br />
            <button type="button" id="fourfilter-open-review">Review new filters</button><br /><br />
            <b>Live model</b> <sup>[7]</sup>:
            <select id="fourfilter-live-mode">
                <option value="off" ${settings.liveMode === "off" ? "selected" : ""}>Off</option>
                <option value="blur" ${settings.liveMode === "blur" ? "selected" : ""}>Blur images it thinks are pepe/wojak</option>
                <option value="hide" ${settings.liveMode === "hide" ? "selected" : ""}>Hide the ones it's sure of, blur the rest</option>
            </select><br />
            <span id="fourfilter-live-status">${liveStatusText()}</span><br /><br />
            <input type="checkbox" id="fourfilter-checkbox-show-popup" ${settings.showNewFilterPopup ? "checked" : ""}><label for="fourfilter-checkbox-show-popup">Show corner popup for newly similarity-filtered images</label><br />
            <button type="button" id="fourfilter-clear-notified">Clear already-notified MD5 list</button><br /><br />
            <small>
                <div class="fourfilter-footnote"><sup>[1]</sup> 16×16 average hashes (64 hex characters).</div>
                <div class="fourfilter-footnote"><sup>[2]</sup> If stubs are turned off in 4chan X, this has no effect.</div>
                <div class="fourfilter-footnote"><sup>[3]</sup> Requires page reload.</div>
                <div class="fourfilter-footnote"><sup>[4]</sup> Out of 256 bits. Default 15, the same distance the collector uses.</div>
                <div class="fourfilter-footnote"><sup>[5]</sup> Fine-grained token limited to the 4filter repository, with Contents: Read and write. Stored only in your userscript manager.</div>
                <div class="fourfilter-footnote"><sup>[6]</sup> Decrypts the image previews stored in the 4filter repository. Enter it once; it's stored only in your userscript manager.</div>
                <div class="fourfilter-footnote"><sup>[7]</sup> Judges images that aren't on your list with the collector's image model, in your browser: no image leaves it. The first time, it downloads about 60 MB (the image model and its runtime) and keeps them. ✓ / ✗ next to its calls are saved to the repository (as embeddings, no images) and train it.</div>
            </small>
            <div id="fourfilter-save-button-wrapper">
                <input type="button" value="Save and reload" id="fourfilter-save-button" />
            </div>
        `;
        document.body.insertAdjacentElement("afterbegin", settingsDialog);

        if (!is4chanXActive()) {
            ["#fourfilter-checkbox-usefourchanx", "#fourfilter-checkbox-hidecompletely", "#fourfilter-checkbox-add-to-filter", "#fourfilter-checkbox-add-to-filter-nostub"]
                .forEach(id => {
                    let el = document.querySelector(id);
                    if (el) el.disabled = true;
                });
        }

        document.querySelector("#fourfilter-checkbox-usefourchanx")?.addEventListener("change", function() {
            const disabled = !this.checked;
            ["#fourfilter-checkbox-hidecompletely", "#fourfilter-checkbox-add-to-filter", "#fourfilter-checkbox-add-to-filter-nostub"]
                .forEach(id => {
                    let el = document.querySelector(id);
                    if (el) el.disabled = disabled;
                });
        });

        document.querySelector("#fourfilter-clear-notified")?.addEventListener("click", function() {
            alreadyNotifiedMD5s = [];
            updateStoredList("alreadyNotifiedMD5s", () => []);
            updateStoredList("unfilteredMD5s", () => []);
            alert("Already-notified MD5 list cleared.");
        });

        document.querySelector("#fourfilter-save-button")?.addEventListener("click", function() {
            settings.use4chanX = document.querySelector("#fourfilter-checkbox-usefourchanx")?.checked ?? settings.use4chanX;
            settings.showHashInstead = document.querySelector("#fourfilter-checkbox-hash-instead-of-btn")?.checked ?? settings.showHashInstead;
            settings.hideCompletely = document.querySelector("#fourfilter-checkbox-hidecompletely")?.checked ?? settings.hideCompletely;
            settings.addTo4chanXFilter = document.querySelector("#fourfilter-checkbox-add-to-filter")?.checked ?? settings.addTo4chanXFilter;
            settings.addTo4chanXFilterNoStub = document.querySelector("#fourfilter-checkbox-add-to-filter-nostub")?.checked ?? settings.addTo4chanXFilterNoStub;
            settings.hideBtnText = document.querySelector("#fourfilter-hide-button-text")?.value || settings.hideBtnText;
            let hd = parseInt(document.querySelector("#fourfilter-hamming-distance-numeric")?.value, 10);
            settings.hammingDistance = hd >= 0 && hd <= 256 ? hd : 15;
            settings.showNewFilterPopup = document.querySelector("#fourfilter-checkbox-show-popup")?.checked ?? settings.showNewFilterPopup;
            settings.matchMirrored = document.querySelector("#fourfilter-checkbox-mirrored")?.checked ?? settings.matchMirrored;
            settings.liveMode = document.querySelector("#fourfilter-live-mode")?.value || settings.liveMode;
            settings.githubRepo = (document.querySelector("#fourfilter-github-repo")?.value || "").trim();
            // The token and passphrase fields start empty (the saved values are never written into
            // the page, where the browser's password manager and the site's own scripts could see
            // them). Empty = keep what's saved. Clear the fields before reloading so the browser
            // has nothing to offer to save.
            const tokenField = document.querySelector("#fourfilter-github-token");
            const keyField = document.querySelector("#fourfilter-filter-key");
            if (tokenField?.value.trim()) settings.githubToken = tokenField.value.trim();
            if (keyField?.value.trim()) settings.filterKey = keyField.value.trim();
            if (tokenField) tokenField.value = "";
            if (keyField) keyField.value = "";
            GM_setValue("settings", settings);

            let raw = document.querySelector("#fourfilter-hashes-textbox")?.value || "";
            filteredImageHashes = raw.split(",").map(e => e.trim()).filter(e => e !== "");
            GM_setValue("filteredImageHashes", [...new Set(filteredImageHashes)]);
            location.reload();
        });

        settingsDialog.addEventListener("click", function(event) {
            let rect = this.getBoundingClientRect();
            if (!(rect.top <= event.clientY && event.clientY <= rect.top + rect.height &&
                  rect.left <= event.clientX && event.clientX <= rect.left + rect.width)) {
                this.close();
            }
        });

        if (is4chanXActive() && settings.use4chanX) {
            let btn = document.createElement("span");
            btn.innerText = "4filter";
            btn.id = "fourfilter-settings-btn";
            btn.classList.add("shortcut", "brackets-wrap");
            btn.addEventListener("click", () => document.querySelector("#fourfilter-settings-dialog")?.showModal());
            // 4chan X's header can appear after this runs (often on the catalog): keep trying for 15 s.
            const place = () => {
                const anchor = document.querySelector("span#shortcut-settings");
                if (!anchor) return false;
                anchor.insertAdjacentElement("afterend", btn);
                const badge = document.querySelector("#fourfilter-review-btn") || pendingBadge;
                if (badge) { btn.insertAdjacentElement("afterend", badge); updateReviewBadge(); }
                return true;
            };
            if (!place()) { let tries = 0; const t = setInterval(() => { if (place() || ++tries > 60) clearInterval(t); }, 250); }
        } else {
            let anchor = document.querySelector("div.navLinks.desktop") || document.querySelector("div#ctrl-top") || document.querySelector("span.navLinks");
            if (anchor) anchor.insertAdjacentHTML("beforeend", ` [ <a id="fourfilter-settings-btn" href="#">4filter</a> ]`);
            document.querySelector("#fourfilter-settings-btn")?.addEventListener("click", () => {
                document.querySelector("#fourfilter-settings-dialog")?.showModal();
            });
        }
        buildReviewUI();
        if (settings.liveMode !== "off") {
            // 4chan X (and 4chan's own image hover) show the full image on mouse-over: not for blurred ones.
            window.addEventListener("mouseover", e => { if (e.target?.classList?.contains("fourfilter-live-blurred")) e.stopPropagation(); }, true);
            liveInit();
        }

        let panel = document.createElement("div");
        panel.id = "fourfilter-new-filter-panel";
        panel.innerHTML = `
            <div class="header">
                <span>Newly filtered (<span id="fourfilter-panel-count">0</span>)</span>
                <button id="fourfilter-panel-clear">Clear</button>
                <button id="fourfilter-panel-close">×</button>
            </div>
            <div id="fourfilter-panel-list"></div>
        `;
        document.body.appendChild(panel);

        document.querySelector("#fourfilter-panel-close")?.addEventListener("click", () => { panel.style.display = "none"; hidePanelHover(); });
        document.querySelector("#fourfilter-panel-clear")?.addEventListener("click", () => {
            newFilterQueue = [];
            let list = document.querySelector("#fourfilter-panel-list");
            if (list) list.innerHTML = "";
            panel.style.display = "none";
        });

        let images = document.querySelectorAll("a.fileThumb > img, a.catalog-link > img.catalog-thumb, div.thread img.thumb");
        let md5Hashes4chanX = [];

        images.forEach(img => {
            let post = getPostFromImg(img);
            if (post) post.setAttribute("data-fourfilter-parsed", "1");
        });

        Promise.all(Array.from(images).map(img => processOneImage(img, md5Hashes4chanX)))
            .then(() => {
                if (is4chanXActive() && settings.addTo4chanXFilter && md5Hashes4chanX.length) {
                    update4chanXFilter(md5Hashes4chanX);
                }
                renderPanel();
            });

        images.forEach(img => {
            let post = getPostFromImg(img);
            if (post) addHideButton(post);
        });

        // Watch the whole page: 4chan X builds (and rebuilds, on sort or search) the catalog after load,
        // so the thread/board container may not exist yet when this runs.
        new MutationObserver(() => {
            clearTimeout(parseTimeout);
            parseTimeout = setTimeout(parseNewPosts, 150);
        }).observe(document.body, { subtree: true, childList: true });
    });
}

function getPostFromImg(img) {
    if (!img) return null;
    return img.closest("div.catalog-thread") || img.closest("div.postContainer") || img.closest("div.thread");
}

async function processOneImage(img, md5Collector) {
    if (!img || img.getAttribute("data-fourfilter-ahash")) return;
    try {
        let post = getPostFromImg(img);
        if (!post) return;
        // Already hidden (e.g. by 4chan X's MD5 filter): nothing to do.
        if (post.querySelector("div.stub") || post.classList.contains("hidden") || post.offsetParent === null) return;

        let md5 = img.getAttribute("data-md5");
        let hash = md5 ? hashCache.get(md5) : null;
        if (!hash) {
            hash = await getImageHash(img.src);
            if (!hash) return;
            if (md5) hashCacheSet(md5, hash);
        }
        img.setAttribute("data-fourfilter-ahash", hash);

        if (settings.showHashInstead) {
            let hashElem = document.createElement("span");
            hashElem.innerText = " " + hash + " ";
            hashElem.title = "Media hash for 4filter";
            let anchor = post.querySelector("div.catalog-stats") || post.querySelector("span.postNum.desktop") || post.querySelector("div.meta");
            if (anchor) anchor.insertAdjacentElement("afterend", hashElem);
        }

        let match = findHashMatch(hash);
        if (!match) { if (!isUnfiltered(md5)) liveEnqueue(img, post, md5, hash); return; }
        if (isUnfiltered(md5)) return;

        hidePost(hash, post, false);
        if (settings.showNewFilterPopup && md5 && !isNotified(md5) && !isManualHash(match.storedHash)) {
            queueNewFilterNotification(img, match, post);
            rememberNotified(md5);
        }
        if (md5 && md5Collector && settings.use4chanX && is4chanXActive() && settings.addTo4chanXFilter) {
            md5Collector.push(md5);
        }
    } catch (e) {
        warn("Couldn't process an image:", img?.src, e);
    }
}

// Distance to stored hash n, giving up as soon as it exceeds the limit.
function distanceTo(w, n, limit) {
    const o = n * 8;
    let d = 0;
    for (let k = 0; k < 8; k++) {
        d += popcount32(w[k] ^ filteredHashWords[o + k]);
        if (d > limit) return d;
    }
    return d;
}

// First stored hash within the Hamming limit, checking the mirrored image too.
function findHashMatch(hash) {
    const w = hexToWords(hash);
    if (!w || w.length !== 8) return null;
    const wf = settings.matchMirrored ? flipWords(w) : null;
    const limit = settings.hammingDistance;
    const count = filteredHashIndex.length;
    for (let n = 0; n < count; n++) {
        const d = distanceTo(w, n, limit);
        const df = wf ? distanceTo(wf, n, limit) : 999;
        if (d <= limit || df <= limit) {
            return { kind: "hash", storedHash: filteredImageHashes[filteredHashIndex[n]], distance: Math.min(d, df), mirrored: df < d };
        }
    }
    return null;
}

// Large preview while hovering a thumbnail in the "Newly filtered" panel.
function showPanelHover(item) {
    let box = document.querySelector("#fourfilter-panel-hover");
    if (!box) {
        box = document.createElement("div");
        box.id = "fourfilter-panel-hover";
        box.appendChild(document.createElement("img"));
        document.body.appendChild(box);
    }
    const img = box.querySelector("img");
    const sources = [item.full, item.src].filter(Boolean);
    let i = 0;
    img.onerror = () => { if (++i < sources.length) img.src = sources[i]; };
    img.src = sources[0];
    box.style.display = "block";
}

function hidePanelHover() {
    const box = document.querySelector("#fourfilter-panel-hover");
    if (box) { box.style.display = "none"; box.querySelector("img").removeAttribute("src"); }
}

function queueNewFilterNotification(img, match, post) {
    if (!img || !post || newFilterQueue.some(item => item.post === post)) return;
    newFilterQueue.push({
        src: img.src,
        // Full-size image: the thumbnail's link on thread pages (videos fall back to the thumbnail).
        full: (() => {
            const href = img.closest("a.fileThumb")?.href || "";
            return /\.(jpe?g|png|gif|webp)(\?|$)/i.test(href) ? href : null;
        })(),
        md5: img.getAttribute("data-md5"),
        img,
        kind: match.kind,
        p: match.p,
        matchedStoredHash: match.storedHash || null,
        distance: match.distance,
        mirrored: !!match.mirrored,
        post
    });
    renderPanel();
}

function renderPanel() {
    hidePanelHover();
    let panel = document.querySelector("#fourfilter-new-filter-panel");
    if (!panel) return;
    if (!settings.showNewFilterPopup || newFilterQueue.length === 0) {
        panel.style.display = "none";
        return;
    }
    let list = document.querySelector("#fourfilter-panel-list");
    let countEl = document.querySelector("#fourfilter-panel-count");
    if (countEl) countEl.textContent = newFilterQueue.length;
    if (!list) return;
    list.innerHTML = "";
    newFilterQueue.forEach((item, idx) => {
        let div = document.createElement("div");
        div.className = "item";
        const live = item.kind === "live";
        let desc = live ? `Live model: ${Math.round(100 * item.p)}% likely pepe/wojak`
            : `Dist: ${item.distance ?? "?"}${item.mirrored ? " (mirrored)" : ""} · <code>${(item.matchedStoredHash || "").slice(0, 12)}…</code>`;
        div.innerHTML = live ? `
            <img src="${item.src || ""}">
            <div class="info">
                ${desc}<br>
                <button data-idx="${idx}" class="live-no" title="Show it, and teach the model it was wrong">✗ Not pepe/wojak</button>
                <button data-idx="${idx}" class="live-ok" title="Put it on your list, and teach the model it was right">✓ Right</button>
            </div>
        ` : `
            <img src="${item.src || ""}">
            <div class="info">
                ${desc}<br>
                <button data-idx="${idx}" class="unfilter">Un-filter</button>
                <button data-idx="${idx}" class="copyhash">Copy hash</button>
            </div>
        `;
        const verdict = label => { liveVerdict(item.img, item.post, label); newFilterQueue.splice(newFilterQueue.indexOf(item), 1); renderPanel(); };
        div.querySelector(".live-no")?.addEventListener("click", () => verdict(0));
        div.querySelector(".live-ok")?.addEventListener("click", () => verdict(1));
        const thumb = div.querySelector("img");
        thumb?.addEventListener("mouseenter", () => showPanelHover(item));
        thumb?.addEventListener("mouseleave", hidePanelHover);
        div.querySelector(".unfilter")?.addEventListener("click", () => unfilterByIndex(idx));
        div.querySelector(".copyhash")?.addEventListener("click", () => {
            navigator.clipboard?.writeText(item.matchedStoredHash || "").catch(() => {});
        });
        list.appendChild(div);
    });
    panel.style.display = "block";
}

function unfilterByIndex(idx) {
    let item = newFilterQueue[idx];
    if (!item) return;

    filteredImageHashes = GM_getValue("filteredImageHashes", []).filter(h => h !== item.matchedStoredHash);
    GM_setValue("filteredImageHashes", filteredImageHashes);
    rebuildHashBinaries();

    let textbox = document.querySelector("#fourfilter-hashes-textbox");
    if (textbox) textbox.value = filteredImageHashes.join(",");

    if (item.post) {
        item.post.classList.remove("hidden");
        item.post.querySelector("a.show-reply-button")?.click();
    }

    // Other stored hashes may still be close enough to match this image, which used to hide it again
    // on the next page load and put its MD5 straight back into 4chan X's filter. Remember it instead.
    if (item.md5) updateStoredList("unfilteredMD5s", l => l.includes(item.md5) ? l : l.concat(item.md5).slice(-5000));

    // Also take this post's MD5 back out of 4chan X's filter, so it doesn't stay hidden there.
    if (item.md5 && is4chanXActive()) {
        remove4chanXFilter(item.md5);
    }

    newFilterQueue.splice(idx, 1);
    renderPanel();
}

function parseNewPosts() {
    let images = document.querySelectorAll("a.fileThumb > img, a.catalog-link > img.catalog-thumb, div.thread img.thumb");
    for (let img of images) {
        let post = getPostFromImg(img);
        if (!post || post.getAttribute("data-fourfilter-parsed")) continue;
        post.setAttribute("data-fourfilter-parsed", "1");
        addHideButton(post);
        processOneImage(img);
    }
}

function addHideButton(post) {
    if (settings.showHashInstead || !post) return;
    if (post.querySelector(".fourfilter-hide-button")) return;

    let hideBtn = document.createElement("span");
    hideBtn.innerText = settings.hideBtnText || "×";
    hideBtn.title = "Filter this image (double-click)";
    hideBtn.classList.add("fourfilter-hide-button");

    let lastClick = 0;
    hideBtn.addEventListener("click", function() {
        const now = Date.now();
        if (now - lastClick < 400) {
            let img = post.querySelector("a.fileThumb > img, a.catalog-link > img.catalog-thumb, div.thread img.thumb");
            if (!img) return;
            let aHash = img.getAttribute("data-fourfilter-ahash");
            let md5hash = img.getAttribute("data-md5");
            if (!aHash) return;

            const done = hidePost(aHash, post, true);
            liveRecordDecision(img, 1);
            liveUnblur(post);
            const undo = { post, hash: aHash, md5: md5hash, ...done, md5Notified: false, md5Filtered: false };

            if (md5hash && !isNotified(md5hash)) {
                rememberNotified(md5hash);
                undo.md5Notified = true;
            }
            if (!isManualHash(aHash)) {
                updateStoredList("manualHashes", l => l.concat(aHash).slice(-20000));
                undo.manualHashAdded = true;
            }
            // Hiding it yourself overrides an earlier un-filter of the same image.
            if (md5hash && isUnfiltered(md5hash)) updateStoredList("unfilteredMD5s", l => l.filter(m => m !== md5hash));

            if (is4chanXActive() && settings.addTo4chanXFilter && md5hash) {
                update4chanXFilter(md5hash);
                undo.md5Filtered = true;
            }
            showUndoToast("Image filtered.", () => undoHide(undo));
            lastClick = 0;
        } else {
            lastClick = now;
        }
    });

    let anchor = post.querySelector("div.catalog-stats") || post.querySelector("span.postNum.desktop") || post.querySelector("div.meta");
    if (anchor) anchor.insertAdjacentElement("afterend", hideBtn);
}

// Returns what was done, so hiding can be undone.
function hidePost(hash, post, addHash) {
    const done = { hashAdded: false, pressedHide: false };
    if (addHash && hash) {
        filteredImageHashes = GM_getValue("filteredImageHashes", []);
        if (!filteredImageHashes.includes(hash)) {
            done.hashAdded = true;
            filteredImageHashes.push(hash);
            let unique = [...new Set(filteredImageHashes.filter(e => e.trim() !== ""))];
            GM_setValue("filteredImageHashes", unique);
            rebuildHashBinaries();
            let textbox = document.querySelector("#fourfilter-hashes-textbox");
            if (textbox) textbox.value = unique.join(",");
        }
    }
    if (!post) return done;

    // With "hide completely", hide the post ourselves: the hash and MD5 filters hide it again on every
    // load anyway, and 4chan X's own hide button would leave a manual hide that has no way to undo it.
    // With stubs, use 4chan X's hide so you get its stub (which has a show button).
    if (is4chanXActive() && settings.use4chanX && !settings.hideCompletely) {
        if (!post.querySelector("div.stub")) {
            post.querySelector("a.hide-reply-button")?.click();
            done.pressedHide = true;
        }
    } else {
        post.classList.add("hidden");
    }
    return done;
}

// Brief message with an Undo button after filtering an image.
let undoToastTimer = null;
function showUndoToast(text, onUndo, ms = 8000) {
    let toast = document.querySelector("#fourfilter-undo-toast");
    if (!toast) {
        toast = document.createElement("div");
        toast.id = "fourfilter-undo-toast";
        toast.innerHTML = `<span class="msg"></span> <button type="button">Undo</button>`;
        document.body.appendChild(toast);
    }
    toast.querySelector(".msg").textContent = text;
    const btn = toast.querySelector("button");
    btn.style.display = "";
    btn.onclick = () => {
        clearTimeout(undoToastTimer);
        onUndo();
        toast.querySelector(".msg").textContent = "Undone.";
        btn.style.display = "none";
        undoToastTimer = setTimeout(() => { toast.style.display = "none"; }, 2000);
    };
    toast.style.display = "block";
    clearTimeout(undoToastTimer);
    undoToastTimer = setTimeout(() => { toast.style.display = "none"; }, ms);
}

function undoHide(n) {
    if (n.hashAdded) {
        filteredImageHashes = GM_getValue("filteredImageHashes", []).filter(h => h !== n.hash);
        GM_setValue("filteredImageHashes", filteredImageHashes);
        rebuildHashBinaries();
        const textbox = document.querySelector("#fourfilter-hashes-textbox");
        if (textbox) textbox.value = filteredImageHashes.join(",");
    }
    if (n.md5Filtered) remove4chanXFilter(n.md5);
    if (n.md5Notified) forgetNotified(n.md5);
    if (n.manualHashAdded) updateStoredList("manualHashes", l => l.filter(h => h !== n.hash));
    n.post.classList.remove("hidden");
    if (n.pressedHide) n.post.querySelector("a.show-reply-button")?.click();
}

// Edits to 4chan X's MD5 filter go through its settings UI, so run them one at a time.
let fcxEditChain = Promise.resolve();

function edit4chanXFilter(transformLines) {
    fcxEditChain = fcxEditChain.then(() => new Promise(resolve => {
        document.querySelector("a.settings-link")?.click();
        document.querySelector("div#overlay")?.classList.add("hidden");
        document.querySelector("a.tab-filter")?.click();
        let sel = document.querySelector("select[name=filter]");
        if (sel) {
            sel.value = "MD5";
            sel.dispatchEvent(new Event("change"));
        }

        const started = Date.now();
        let interval = setInterval(() => {
            let field = document.querySelector("textarea.field[name=MD5]");
            if (field || Date.now() - started > 5000) {
                clearInterval(interval);
                if (field) {
                    let lines = field.value.split("\n").map(s => s.trim()).filter(Boolean);
                    const next = transformLines(lines);
                    field.value = next.join("\n");
                    field.dispatchEvent(new Event("change"));
                    log(`4chan X MD5 filter: ${lines.length} -> ${next.length} lines`);
                } else {
                    warn("4chan X's MD5 filter field didn't appear within 5 s; filter not updated.");
                }
                document.querySelector("div#overlay")?.classList.remove("hidden");
                document.querySelector("a.close.fa.fa-times")?.click();
                resolve();
            }
        }, 100);
    }));
    return fcxEditChain;
}

// ------------------------------------------------------------------ live model
// Thumbnails that aren't on the hash list are judged in the browser by the same image model the
// collector sorts with (mobileclip_s0, run with onnxruntime-web) and a small classifier trained on
// the reviewed labels (model/live_export.py, published on the data branch as live/model.json).
// Nothing leaves the browser except your ✓/✗ on its calls, which are saved to the repository as
// embeddings (feedback/live-<day>.json, no images) and train the next classifier.
// The image is resized exactly like Pillow does on the server, so the embedding matches the one the
// classifier was trained on.
const LIVE_ORT_VERSION = "1.31.1";
const LIVE_WASM_URL = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${LIVE_ORT_VERSION}/dist/ort-wasm-simd-threaded.wasm`;
const LIVE_CLASSIFIER_MAX_AGE_MS = 3 * 3600e3;
const LIVE = {
    state: "off", detail: "", error: null, model: null, nets: null, session: null,
    queue: [], running: false, times: [], judged: 0, blurred: 0, hidden: 0,
    vectors: new Map(),      // md5 or hash -> embedding of images judged on this page (for ✓/✗)
    scores: new Map()        // md5 or hash -> score, this page
};
const liveKey = (md5, hash) => md5 || hash;
const isLiveRejected = key => !!key && storedSet("liveRejected").has(key);

function setLiveStatus(state, detail = "") {
    LIVE.state = state;
    LIVE.detail = detail;
    const el = document.querySelector("#fourfilter-live-status");
    if (el) el.textContent = liveStatusText();
}

function liveStatusText() {
    if (settings.liveMode === "off") return "off";
    if (LIVE.state === "error") return `not working: ${LIVE.error}`;
    if (LIVE.state !== "ready") return LIVE.detail || LIVE.state;
    const ms = LIVE.times.length ? Math.round(LIVE.times.reduce((a, b) => a + b, 0) / LIVE.times.length) : null;
    const m = LIVE.model;
    return `ready (classifier ${m.version}, ${m.trainedAt.slice(0, 10)}, ${m.labels.rows} labels)` +
        ` · this page: ${LIVE.judged} judged, ${LIVE.blurred} blurred, ${LIVE.hidden} hidden` +
        (ms != null ? ` · ${ms} ms per image` : "");
}

// ---- storage: IndexedDB of the page's origin (the image model is too big for userscript storage)
let liveDbPromise = null;
function liveDb() {
    return liveDbPromise ||= new Promise((resolve, reject) => {
        const r = indexedDB.open("fourfilter-live", 1);
        r.onupgradeneeded = () => { r.result.createObjectStore("files"); r.result.createObjectStore("scores"); };
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error || new Error("IndexedDB unavailable"));
    });
}
async function idb(store, mode, fn) {
    const db = await liveDb();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(store, mode);
        const req = fn(tx.objectStore(store));
        tx.oncomplete = () => resolve(req && req.result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
    });
}
const idbGet = (store, key) => idb(store, "readonly", s => s.get(key)).catch(() => undefined);
const idbPut = (store, key, value) => idb(store, "readwrite", s => s.put(value, key)).catch(e => warn("Live model: couldn't cache", key, e));

// ---- downloads (GM_xmlhttpRequest: no CORS or page restrictions)
function gmGet(url, { type = "arraybuffer", headers = {}, timeout = 600000, onprogress } = {}) {
    return new Promise((resolve, reject) => {
        GM_xmlhttpRequest({
            method: "GET", url, headers, timeout, responseType: type,
            onprogress: e => onprogress && e.lengthComputable && onprogress(e.loaded, e.total),
            onload: r => resolve({ status: r.status, response: r.response, text: type === "text" ? r.responseText : null, headers: r.responseHeaders || "" }),
            onerror: r => reject(new Error(`couldn't download ${url} (${(r && (r.error || r.statusText)) || "network error"})`)),
            ontimeout: () => reject(new Error(`download of ${url} timed out`))
        });
    });
}

// A large file, downloaded once and kept in IndexedDB under its URL.
async function liveFile(url, label) {
    const cached = await idbGet("files", url);
    if (cached && cached.byteLength) return cached;
    const r = await gmGet(url, { onprogress: (a, b) => setLiveStatus("loading", `downloading ${label}: ${Math.round(100 * a / b)}% of ${(b / 1e6).toFixed(0)} MB`) });
    if (r.status !== 200 || !r.response || !r.response.byteLength) throw new Error(`${label}: HTTP ${r.status} from ${url}`);
    await idbPut("files", url, r.response);
    return r.response;
}

// The classifier: re-checked every few hours (a conditional request, so unchanged = nothing downloaded).
async function liveClassifier() {
    const url = `https://raw.githubusercontent.com/${settings.githubRepo || "FC12322221/4filter"}/data/live/model.json`;
    const cached = await idbGet("files", "classifier");
    if (cached && Date.now() - cached.checkedAt < LIVE_CLASSIFIER_MAX_AGE_MS) return JSON.parse(cached.text);
    try {
        const r = await gmGet(url, { type: "text", headers: cached && cached.etag ? { "If-None-Match": cached.etag } : {}, timeout: 60000 });
        if (r.status === 304 && cached) { await idbPut("files", "classifier", { ...cached, checkedAt: Date.now() }); return JSON.parse(cached.text); }
        if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
        const etag = (r.headers.match(/^etag:\s*(.*)$/im) || [])[1];
        JSON.parse(r.text);
        await idbPut("files", "classifier", { text: r.text, etag: etag && etag.trim(), checkedAt: Date.now() });
        return JSON.parse(r.text);
    } catch (e) {
        if (cached) { warn("Live model: couldn't refresh the classifier, using the cached one:", e.message); return JSON.parse(cached.text); }
        throw new Error(`couldn't get the classifier (${e.message})`);
    }
}

function float16s(b64) {
    const bin = atob(b64), n = bin.length >> 1, out = new Float32Array(n);
    for (let i = 0; i < n; i++) {
        const h = bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8);
        const sign = h & 0x8000 ? -1 : 1, e = (h >> 10) & 0x1f, f = h & 0x3ff;
        out[i] = e === 0 ? sign * f * 2 ** -24 : e === 31 ? (f ? NaN : sign * Infinity) : sign * (1 + f / 1024) * 2 ** (e - 15);
    }
    return out;
}

async function liveInit() {
    if (settings.liveMode === "off" || LIVE.state !== "off") return;
    try {
        setLiveStatus("loading", "loading the classifier");
        if (typeof ort === "undefined" || !ort.InferenceSession) throw new Error("the ONNX runtime didn't load (check the userscript's @require)");
        const model = await liveClassifier();
        if (model.format !== 1) throw new Error(`classifier format ${model.format} needs a newer userscript`);
        LIVE.model = model;
        LIVE.nets = model.nets.map(n => ({ w1: float16s(n.w1), b1: float16s(n.b1), w2: float16s(n.w2), b2: n.b2 }));
        setLiveStatus("loading", "loading the ONNX runtime");
        ort.env.wasm.numThreads = 1;
        ort.env.wasm.proxy = false;
        ort.env.wasm.wasmBinary = await liveFile(LIVE_WASM_URL, "the ONNX runtime");
        const encoder = await liveFile(model.encoder.url, "the image model");
        setLiveStatus("loading", "starting the image model");
        const t0 = performance.now();
        LIVE.session = await ort.InferenceSession.create(new Uint8Array(encoder), { executionProviders: ["wasm"], graphOptimizationLevel: "all" });
        log(`Live model ready in ${Math.round(performance.now() - t0)} ms: classifier ${model.version}, hide >= ${model.thresholds.hide?.toFixed(3)}, blur >= ${model.thresholds.blur?.toFixed(3)}`);
        setLiveStatus("ready");
        livePump();
        flushLiveDecisions();
        if (Math.random() < 0.05) livePruneScores();
    } catch (e) {
        LIVE.error = e && e.message || String(e);
        logError("Live model unavailable:", e);
        setLiveStatus("error");
    }
}

function liveEnqueue(img, post, md5, hash) {
    if (settings.liveMode === "off" || LIVE.state === "error") return;
    const src = img.getAttribute("src") || "";
    if (!/\/\/i\.4cdn\.org\//.test(img.src) || /spoiler/i.test(src)) return; // spoilers and placeholders: nothing to judge
    if (isLiveRejected(liveKey(md5, hash))) return;
    LIVE.queue.push({ img, post, md5, hash });
    livePump();
}

async function livePump() {
    if (LIVE.running || LIVE.state !== "ready") return;
    LIVE.running = true;
    try {
        while (LIVE.queue.length) {
            const job = LIVE.queue.shift();
            try { await liveJudge(job); } catch (e) { warn("Live model: couldn't judge an image:", job.img?.src, e); }
            await new Promise(r => setTimeout(r, 0)); // let the page breathe between images
        }
    } finally {
        LIVE.running = false;
        setLiveStatus(LIVE.state, LIVE.detail);
    }
}

function liveScoreVector(v) {
    let sum = 0;
    for (const net of LIVE.nets) {
        const H = net.b1.length, h = Float32Array.from(net.b1);
        for (let i = 0; i < v.length; i++) {
            const x = v[i], row = i * H;
            for (let j = 0; j < H; j++) h[j] += x * net.w1[row + j];
        }
        let z = net.b2;
        for (let j = 0; j < H; j++) if (h[j] > 0) z += h[j] * net.w2[j];
        sum += 1 / (1 + Math.exp(-z));
    }
    return sum / LIVE.nets.length;
}

async function liveEmbed(src) {
    const px = await getThumbPixels(src);
    if (!px) return null;
    const enc = LIVE.model.encoder;
    const x = preprocessLikeServer(px.data, px.width, px.height, enc.size, enc.mean, enc.std);
    const out = await LIVE.session.run({ [enc.input]: new ort.Tensor("float32", x, [1, 3, enc.size, enc.size]) });
    const y = out[enc.output].data;
    let n = 0;
    for (let i = 0; i < y.length; i++) n += y[i] * y[i];
    n = Math.sqrt(n) + 1e-9;
    return Float32Array.from(y, v => v / n);
}

async function liveJudge(job) {
    const { img, post, md5, hash } = job;
    if (!post.isConnected || post.classList.contains("hidden") || post.querySelector("div.stub")) return;
    const key = liveKey(md5, hash);
    let p = LIVE.scores.get(key);
    if (p == null && key) {
        // Judged before (another page, or before a reload): its score and embedding are cached. The
        // embedding is kept so a ✓/✗ later can still be saved as a training example.
        const cached = await idbGet("scores", key);
        if (cached && cached.v === LIVE.model.version && cached.e) {
            p = cached.p;
            LIVE.vectors.set(key, dequantizeVector(cached.e));
        }
    }
    if (p == null) {
        const t = performance.now();
        const v = await liveEmbed(img.src);
        if (!v) return;
        p = liveScoreVector(v);
        LIVE.times.push(performance.now() - t);
        if (LIVE.times.length > 50) LIVE.times.shift();
        LIVE.vectors.set(key, v);
        if (key) idbPut("scores", key, { v: LIVE.model.version, p, e: quantizeVector(v), at: Date.now() });
    }
    LIVE.scores.set(key, p);
    LIVE.judged++;
    img.setAttribute("data-fourfilter-live", p.toFixed(3));
    const t = LIVE.model.thresholds;
    if (settings.liveMode === "hide" && t.hide != null && p >= t.hide) {
        hidePost(hash, post, false);
        LIVE.hidden++;
        if (settings.showNewFilterPopup) queueNewFilterNotification(img, { kind: "live", p }, post);
    } else if (t.blur != null && p >= t.blur) {
        liveBlur(img, post, p);
        LIVE.blurred++;
    }
    if (LIVE.judged % 10 === 0) setLiveStatus(LIVE.state);
}

function liveBlur(img, post, p) {
    if (post.querySelector(".fourfilter-live-badge")) return;
    img.classList.add("fourfilter-live-blurred");
    const badge = document.createElement("span");
    badge.className = "fourfilter-live-badge";
    badge.title = `4filter live model: ${Math.round(100 * p)}% likely pepe/wojak. ✓ filters it (and teaches the model it was right), ✗ shows it (and teaches it that it wasn't).`;
    badge.innerHTML = `${Math.round(100 * p)}% <a class="ok" href="#">✓</a> <a class="no" href="#">✗</a>`;
    badge.querySelector(".ok").addEventListener("click", e => { e.preventDefault(); liveVerdict(img, post, 1); });
    badge.querySelector(".no").addEventListener("click", e => { e.preventDefault(); liveVerdict(img, post, 0); });
    const anchor = post.querySelector("div.catalog-stats") || post.querySelector("span.postNum.desktop") || post.querySelector("div.meta") || img.parentElement;
    anchor.insertAdjacentElement("afterend", badge);
}

function liveUnblur(post) {
    post.querySelectorAll(".fourfilter-live-blurred").forEach(el => el.classList.remove("fourfilter-live-blurred"));
    post.querySelectorAll(".fourfilter-live-badge").forEach(el => el.remove());
}

// Your verdict on one of the live model's calls (1: it is pepe/wojak, 0: it isn't).
function liveVerdict(img, post, label) {
    const md5 = img.getAttribute("data-md5"), hash = img.getAttribute("data-fourfilter-ahash");
    const key = liveKey(md5, hash);
    liveRecordDecision(img, label);
    liveUnblur(post);
    if (label === 1) {
        // Same as the hide button: the image's hash goes on your list, so copies of it are hidden too.
        const done = hidePost(hash, post, true);
        const manualHashAdded = !!hash && !isManualHash(hash);
        if (manualHashAdded) updateStoredList("manualHashes", l => l.concat(hash).slice(-20000));
        showUndoToast("Image filtered.", () => { undoHide({ post, hash, md5, ...done, manualHashAdded }); });
    } else {
        if (key) updateStoredList("liveRejected", l => l.includes(key) ? l : l.concat(key).slice(-20000));
        post.classList.remove("hidden");
        post.querySelector("a.show-reply-button")?.click();
    }
}

function dequantizeVector([b64, s]) {
    const bin = atob(b64), v = new Float32Array(bin.length);
    let n = 0;
    for (let i = 0; i < bin.length; i++) { const x = (bin.charCodeAt(i) << 24 >> 24) / s; v[i] = x; n += x * x; }
    n = Math.sqrt(n) || 1;
    for (let i = 0; i < v.length; i++) v[i] /= n;
    return v;
}

// Cached scores older than a month are dropped (they're cheap to recompute; this keeps the cache small).
async function livePruneScores() {
    const cutoff = Date.now() - 30 * 86400e3;
    try {
        await idb("scores", "readwrite", store => {
            const req = store.openCursor();
            req.onsuccess = () => { const c = req.result; if (!c) return; if (!c.value || !(c.value.at > cutoff)) c.delete(); c.continue(); };
            return req;
        });
    } catch (e) { warn("Live model: couldn't prune the score cache:", e); }
}

function quantizeVector(v) {
    let m = 0;
    for (const x of v) m = Math.max(m, Math.abs(x));
    const s = 127 / (m || 1), q = new Int8Array(v.length);
    for (let i = 0; i < v.length; i++) q[i] = Math.round(v[i] * s);
    let bin = "";
    for (const b of new Uint8Array(q.buffer)) bin += String.fromCharCode(b);
    return [btoa(bin), s];
}

// Decisions wait in userscript storage until saved to feedback/live-<UTC day>.json on GitHub.
function liveRecordDecision(img, label) {
    const md5 = img.getAttribute("data-md5"), hash = img.getAttribute("data-fourfilter-ahash");
    const key = liveKey(md5, hash), v = LIVE.vectors.get(key);
    if (!v || !LIVE.model) return; // judged on an earlier page: no embedding at hand (the hash still counts)
    const board = (location.pathname.split("/")[1] || "").replace(/[^a-z0-9]/gi, "");
    const decision = {
        md5, hash, board, label, p: Math.round(1000 * (LIVE.scores.get(key) ?? 0)) / 1000,
        model: LIVE.model.encoder.name, classifier: LIVE.model.version, emb: quantizeVector(v), at: new Date().toISOString()
    };
    updateStoredList("liveDecisions", l => l.filter(d => liveKey(d.md5, d.hash) !== key).concat(decision).slice(-5000));
    clearTimeout(liveFlushTimer);
    liveFlushTimer = setTimeout(flushLiveDecisions, 20000);
}

let liveFlushTimer = null, liveFlushing = false;
async function flushLiveDecisions() {
    const pending = GM_getValue("liveDecisions", []);
    if (liveFlushing || !pending.length || !settings.githubRepo || !settings.githubToken) return;
    liveFlushing = true;
    try {
        const byDay = {};
        for (const d of pending) (byDay[d.at.slice(0, 10).replace(/-/g, "")] ||= []).push(d);
        for (const [day, list] of Object.entries(byDay)) {
            const path = `contents/feedback/live-${day}.json`;
            for (let attempt = 1; ; attempt++) {
                try {
                    const existing = await ghRequest("GET", `${path}?ref=main`);
                    let doc = { live: true, decisions: [] };
                    if (existing && existing.content) doc = JSON.parse(decodeURIComponent(escape(atob(existing.content.replace(/\s/g, "")))));
                    const keys = new Set(list.map(d => liveKey(d.md5, d.hash)));
                    doc.decisions = doc.decisions.filter(d => !keys.has(liveKey(d.md5, d.hash))).concat(list);
                    await ghRequest("PUT", path, { body: {
                        message: `Live model feedback ${day}: ${list.filter(d => d.label === 1).length} right, ${list.filter(d => d.label === 0).length} wrong`,
                        content: btoa(unescape(encodeURIComponent(JSON.stringify(doc)))), branch: "main",
                        ...(existing && existing.sha ? { sha: existing.sha } : {})
                    } });
                    const saved = new Set(list.map(d => liveKey(d.md5, d.hash) + d.at));
                    updateStoredList("liveDecisions", l => l.filter(d => !saved.has(liveKey(d.md5, d.hash) + d.at)));
                    log(`Live model: saved ${list.length} decision(s) to ${path}`);
                    break;
                } catch (e) {
                    const delay = retryDelayFor(e, attempt);
                    if (delay == null) throw e;
                    await sleep(delay);
                }
            }
        }
    } catch (e) {
        warn("Live model: couldn't save decisions yet (kept for later):", e.message);
    } finally {
        liveFlushing = false;
    }
}

// Natural-size pixels of a thumbnail (a CORS load, like getImageHash, so the canvas can be read).
function getThumbPixels(url) {
    return new Promise(resolve => {
        const img = new Image();
        img.crossOrigin = "Anonymous";
        img.onload = () => {
            try {
                const c = document.createElement("canvas");
                c.width = img.naturalWidth;
                c.height = img.naturalHeight;
                const ctx = c.getContext("2d", { willReadFrequently: true });
                ctx.drawImage(img, 0, 0);
                const d = ctx.getImageData(0, 0, c.width, c.height);
                resolve({ data: d.data, width: c.width, height: c.height });
            } catch (e) { resolve(null); }
        };
        img.onerror = () => resolve(null);
        img.src = url;
    });
}

// Pillow-compatible Image.resize(size, Image.BICUBIC) (port of Pillow's Resample.c), and
// model/embed.py's preprocess(): shortest side to `size`, centre crop, 0..1 floats in CHW order.
// Checked to give exactly Pillow's pixels on 60 images of assorted sizes.
const PIL_PRECISION_BITS = 32 - 8 - 2;
function pilBicubic(x) {
    const a = -0.5;
    if (x < 0) x = -x;
    if (x < 1) return ((a + 2) * x - (a + 3)) * x * x + 1;
    if (x < 2) return (((x - 5) * x + 8) * x - 4) * a;
    return 0;
}
function pilCoeffs(inSize, outSize) {
    const scale = inSize / outSize, filterscale = Math.max(scale, 1), support = 2 * filterscale;
    const ksize = Math.ceil(support) * 2 + 1;
    const kk = new Int32Array(outSize * ksize), bounds = new Int32Array(outSize * 2), tmp = new Float64Array(ksize);
    for (let xx = 0; xx < outSize; xx++) {
        const center = (xx + 0.5) * scale, ss = 1 / filterscale;
        let xmin = Math.trunc(center - support + 0.5); if (xmin < 0) xmin = 0;
        let xmax = Math.trunc(center + support + 0.5); if (xmax > inSize) xmax = inSize;
        xmax -= xmin;
        let ww = 0;
        for (let x = 0; x < xmax; x++) { const w = pilBicubic((x + xmin - center + 0.5) * ss); tmp[x] = w; ww += w; }
        for (let x = 0; x < xmax; x++) {
            const v = ww !== 0 ? tmp[x] / ww : tmp[x];
            kk[xx * ksize + x] = v < 0 ? Math.trunc(-0.5 + v * (1 << PIL_PRECISION_BITS)) : Math.trunc(0.5 + v * (1 << PIL_PRECISION_BITS));
        }
        bounds[xx * 2] = xmin; bounds[xx * 2 + 1] = xmax;
    }
    return { kk, bounds, ksize };
}
const pilClip8 = v => { v = v >> PIL_PRECISION_BITS; return v < 0 ? 0 : v > 255 ? 255 : v; };
function pilResizeBicubic(src, sw, sh, dw, dh) {
    const H = pilCoeffs(sw, dw), V = pilCoeffs(sh, dh), needH = dw !== sw, needV = dh !== sh;
    let img = src, w = sw, yFirst = 0;
    const vb = V.bounds.slice();
    if (needH) {
        yFirst = V.bounds[0];
        const yLast = V.bounds[(dh - 1) * 2] + V.bounds[(dh - 1) * 2 + 1];
        for (let i = 0; i < dh; i++) vb[i * 2] -= yFirst;
        const th = yLast - yFirst, out = new Uint8Array(dw * th * 4);
        for (let y = 0; y < th; y++) {
            const row = (y + yFirst) * sw * 4;
            for (let xx = 0; xx < dw; xx++) {
                const xmin = H.bounds[xx * 2], xmax = H.bounds[xx * 2 + 1], ko = xx * H.ksize;
                let s0 = 1 << (PIL_PRECISION_BITS - 1), s1 = s0, s2 = s0;
                for (let x = 0; x < xmax; x++) { const k = H.kk[ko + x], p = row + (x + xmin) * 4; s0 += src[p] * k; s1 += src[p + 1] * k; s2 += src[p + 2] * k; }
                const o = (y * dw + xx) * 4;
                out[o] = pilClip8(s0); out[o + 1] = pilClip8(s1); out[o + 2] = pilClip8(s2); out[o + 3] = 255;
            }
        }
        img = out; w = dw;
    }
    if (!needV) return needH ? img : Uint8Array.from(src);
    const out = new Uint8Array(w * dh * 4);
    for (let yy = 0; yy < dh; yy++) {
        const ymin = needH ? vb[yy * 2] : V.bounds[yy * 2], ymax = V.bounds[yy * 2 + 1], ko = yy * V.ksize;
        for (let x = 0; x < w; x++) {
            let s0 = 1 << (PIL_PRECISION_BITS - 1), s1 = s0, s2 = s0;
            for (let y = 0; y < ymax; y++) { const k = V.kk[ko + y], p = ((y + ymin) * w + x) * 4; s0 += img[p] * k; s1 += img[p + 1] * k; s2 += img[p + 2] * k; }
            const o = (yy * w + x) * 4;
            out[o] = pilClip8(s0); out[o + 1] = pilClip8(s1); out[o + 2] = pilClip8(s2); out[o + 3] = 255;
        }
    }
    return out;
}
const pyRound = x => { const f = Math.floor(x), d = x - f; return d > 0.5 ? f + 1 : d < 0.5 ? f : (f % 2 === 0 ? f : f + 1); };
function preprocessLikeServer(rgba, w, h, size, mean, std) {
    const s = size / Math.min(w, h);
    const nw = Math.max(size, pyRound(w * s)), nh = Math.max(size, pyRound(h * s));
    const r = pilResizeBicubic(rgba, w, h, nw, nh);
    const left = Math.floor((nw - size) / 2), top = Math.floor((nh - size) / 2);
    const out = new Float32Array(3 * size * size), plane = size * size;
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
        const p = ((y + top) * nw + (x + left)) * 4, q = y * size + x;
        for (let c = 0; c < 3; c++) {
            let v = r[p + c] / 255;
            if (mean) v = (v - mean[c]) / std[c];
            out[c * plane + q] = v;
        }
    }
    return out;
}

// ------------------------------------------------------------------ 4filter review screen
// Candidates come from the GitHub repo (candidates/<batch>.json). Your decisions go back
// to the repo as feedback/<batch>.json, which the collector and future reviews learn from.
//
// Decisions are first stored locally in a "pending feedback" queue, then uploaded one batch at a
// time. A batch leaves the queue only once GitHub has confirmed it, so a failed or interrupted
// save loses nothing: it is retried from the review screen ("Retry saving") and on the next page load.

let reviewState = { files: [], items: [], previewNote: "", rejected: new Set(GM_getValue("reviewRejected", [])) };

// ---- encrypted previews
// The repository is public, so the stored previews are encrypted: "enc1:" + base64 of
// "4FE1" + 12-byte IV + AES-256-GCM ciphertext and tag, with a key derived from the passphrase
// (PBKDF2-SHA256, salt "4filter-v1", 200,000 rounds). Same format as lib/secret.mjs in the repo.
let filterKeyPromise = null;
let filterKeyFor = null;

function getFilterKey() {
    if (!settings.filterKey) return Promise.reject(new Error("no passphrase set"));
    if (filterKeyFor !== settings.filterKey) {
        filterKeyFor = settings.filterKey;
        const enc = new TextEncoder();
        filterKeyPromise = crypto.subtle.importKey("raw", enc.encode(settings.filterKey), "PBKDF2", false, ["deriveKey"])
            .then(base => crypto.subtle.deriveKey(
                { name: "PBKDF2", salt: enc.encode("4filter-v1"), iterations: 200000, hash: "SHA-256" },
                base, { name: "AES-GCM", length: 256 }, false, ["decrypt"]));
    }
    return filterKeyPromise;
}

async function decryptPreview(s) {
    if (typeof s !== "string" || !s.startsWith("enc1:")) return s;
    const bytes = Uint8Array.from(atob(s.slice(5)), ch => ch.charCodeAt(0));
    const key = await getFilterKey();
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(4, 16) }, key, bytes.slice(16));
    return new TextDecoder().decode(plain);
}

const GH_TIMEOUT_MS = 30000;            // per request; candidate files get longer
const RETRY_DELAYS_MS = [2000, 5000, 15000];
let ghRequestSeq = 0;

function responseHeader(r, name) {
    const m = (r.responseHeaders || "").match(new RegExp(`^${name}:\\s*(.*)$`, "im"));
    return m ? m[1].trim() : undefined;
}

// Every request ends: it resolves, or rejects with an Error carrying status/network details.
// A GET that returns 404 resolves to null (used for "does this file exist yet?").
function ghRequest(method, path, { body, raw, timeout = GH_TIMEOUT_MS } = {}) {
    return new Promise((resolve, reject) => {
        if (!settings.githubRepo || !settings.githubToken) {
            reject(Object.assign(new Error("Set the GitHub repository and token in 4filter settings first."), { fatal: true }));
            return;
        }
        const id = ++ghRequestSeq;
        const t0 = performance.now();
        const label = `GitHub #${id} ${method} ${path}`;
        const elapsed = () => `${Math.round(performance.now() - t0)} ms`;
        const data = body ? JSON.stringify(body) : undefined;
        log(`${label} →` + (data ? ` (${(data.length / 1024).toFixed(1)} KB)` : ""));

        const fail = (message, props = {}) => {
            logError(`${label} ✗ ${message} after ${elapsed()}`, props);
            reject(Object.assign(new Error(message), props));
        };
        const headers = {
            "Authorization": "Bearer " + settings.githubToken,
            "Accept": raw ? "application/vnd.github.raw+json" : "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28"
        };
        if (body) headers["Content-Type"] = "application/json";

        GM_xmlhttpRequest({
            method,
            url: `https://api.github.com/repos/${settings.githubRepo}/${path}`,
            headers,
            data,
            timeout,
            onload: r => {
                const info = {
                    status: r.status,
                    requestId: responseHeader(r, "x-github-request-id"),
                    rateRemaining: responseHeader(r, "x-ratelimit-remaining")
                };
                if (r.status === 404 && method === "GET") {
                    log(`${label} ← 404 (not there yet) in ${elapsed()}`);
                    return resolve(null);
                }
                if (r.status < 200 || r.status >= 300) {
                    let ghMessage = "";
                    try { ghMessage = JSON.parse(r.responseText).message || ""; } catch (e) { ghMessage = (r.responseText || "").slice(0, 200); }
                    return fail(`GitHub said ${r.status}${ghMessage ? ": " + ghMessage : ""}`, {
                        ...info,
                        ghMessage,
                        retryAfter: Number(responseHeader(r, "retry-after")) || 0,
                        rateReset: Number(responseHeader(r, "x-ratelimit-reset")) || 0
                    });
                }
                log(`${label} ← ${r.status} in ${elapsed()}`, info);
                try { resolve(r.responseText ? JSON.parse(r.responseText) : null); }
                catch (e) { fail(`Couldn't read GitHub's reply: ${e.message}`, info); }
            },
            onerror: r => fail("Couldn't reach GitHub (network error)", { network: true, detail: r && (r.error || r.statusText) }),
            ontimeout: () => fail(`GitHub didn't answer within ${Math.round(timeout / 1000)} s`, { network: true }),
            onabort: () => fail("The request to GitHub was aborted", { network: true })
        });
    });
}

function isRateLimit(e) {
    return e.status === 429 || (e.status === 403 && /rate limit/i.test(e.ghMessage || ""));
}

// How long to wait before retrying after error e, or null if retrying won't help.
function retryDelayFor(e, attempt) {
    if (e.fatal || attempt > RETRY_DELAYS_MS.length) return null;
    const base = RETRY_DELAYS_MS[attempt - 1];
    if (e.network) return base;
    if (e.status === 409 || e.status === 422) return 1000; // file changed under us: re-read its sha and try again
    if (isRateLimit(e)) {
        const wait = e.retryAfter ? e.retryAfter * 1000 : e.rateReset ? e.rateReset * 1000 - Date.now() : base;
        return Math.min(Math.max(wait, base), 60000);
    }
    if (e.status >= 500) return base;
    return null;
}

// Plain-language version of errors that retrying can't fix.
function explainGitHubError(e) {
    if (e.status === 401) return "GitHub rejected the access token (401). It has probably expired or been revoked; paste a new one in 4filter settings.";
    if (e.status === 403 && !isRateLimit(e)) return `The access token isn't allowed to write to ${settings.githubRepo} (403). It needs Contents: Read and write on that repository.`;
    if (e.status === 404) return `GitHub couldn't find ${settings.githubRepo} (404). Check the repository name, and that the token has access to it.`;
    if (isRateLimit(e)) return "GitHub's rate limit is still in effect. Try again in a few minutes.";
    return e.message;
}

async function listDir(dir) {
    const list = await ghRequest("GET", `contents/${dir}?ref=main`);
    return Array.isArray(list) ? list.filter(f => f.type === "file" && f.name.endsWith(".json")) : [];
}

// ---- pending feedback queue (kept in the userscript manager's storage)

function loadPendingFeedback() { return GM_getValue("pendingFeedback", []); }
function storePendingFeedback(queue) { GM_setValue("pendingFeedback", queue); }

// True if the feedback file already on GitHub records the same decisions (so a retry can skip it).
function sameDecisions(existingBase64, fb) {
    try {
        const old = JSON.parse(decodeURIComponent(escape(atob(existingBase64.replace(/\s/g, "")))));
        const key = f => JSON.stringify([[...(f.accepted || [])].sort(), (f.rejected || []).map(r => r.id).sort()]);
        return key(old) === key(fb);
    } catch (e) {
        return false;
    }
}

async function saveFeedbackEntry(entry, report) {
    const path = `contents/feedback/${entry.name}`;
    const fb = entry.fb;
    for (let attempt = 1; ; attempt++) {
        try {
            const existing = await ghRequest("GET", `${path}?ref=main`);
            if (existing && existing.content && sameDecisions(existing.content, fb)) return "already saved";
            await ghRequest("PUT", path, { body: {
                message: `Feedback for ${entry.batch}: ${fb.accepted.length} accepted, ${fb.rejected.length} rejected`,
                content: btoa(unescape(encodeURIComponent(JSON.stringify(fb, null, 1)))),
                branch: "main",
                ...(existing && existing.sha ? { sha: existing.sha } : {})
            } });
            return "saved";
        } catch (e) {
            const delay = retryDelayFor(e, attempt);
            if (delay == null) {
                throw Object.assign(new Error(explainGitHubError(e)), { fatal: e.fatal || [401, 403, 404].includes(e.status) && !isRateLimit(e) });
            }
            const secs = Math.round(delay / 1000);
            warn(`${entry.batch}: attempt ${attempt} failed (${e.message}); retrying in ${secs} s`);
            report(`${entry.batch}: ${e.message}. Retrying in ${secs} s (attempt ${attempt + 1} of ${RETRY_DELAYS_MS.length + 1})…`);
            await sleep(delay);
        }
    }
}

// Upload everything in the pending queue, one batch at a time. Only one upload runs at once.
let feedbackFlush = null;
function flushPendingFeedback(report = () => {}) {
    if (!feedbackFlush) {
        feedbackFlush = doFlushPendingFeedback(report)
            .catch(e => { logError("Saving feedback failed unexpectedly:", e); return { saved: 0, already: 0, failed: [{ batch: "all", message: e.message }] }; })
            .finally(() => { feedbackFlush = null; updateRetryButton(); updateReviewBadge(); });
    }
    return feedbackFlush;
}

async function doFlushPendingFeedback(report) {
    const queue = loadPendingFeedback();
    const result = { saved: 0, already: 0, failed: [] };
    if (!queue.length) return result;
    const t0 = performance.now();
    log(`Saving decisions for ${queue.length} batch(es): ${queue.map(q => q.batch).join(", ")}`);
    for (let i = 0; i < queue.length; i++) {
        const entry = queue[i];
        report(`Saving your decisions to GitHub: ${i + 1} of ${queue.length} (${entry.batch})…`);
        try {
            const outcome = await saveFeedbackEntry(entry, report);
            if (outcome === "saved") result.saved++; else result.already++;
            log(`${entry.batch}: ${outcome}`);
            storePendingFeedback(loadPendingFeedback().filter(q => q.name !== entry.name));
        } catch (e) {
            logError(`${entry.batch}: gave up. ${e.message}`);
            result.failed.push({ batch: entry.batch, message: e.message });
            if (e.fatal) {
                // Same problem for every batch (bad token, wrong repo): don't hammer GitHub with the rest.
                queue.slice(i + 1).forEach(q => result.failed.push({ batch: q.batch, message: "not tried (same problem)" }));
                break;
            }
        }
    }
    log(`Saving finished in ${Math.round(performance.now() - t0)} ms: ${result.saved} saved, ${result.already} already saved, ${result.failed.length} not saved`);
    return result;
}

function saveSummary(result) {
    if (!result.failed.length) return (result.saved || result.already) ? " Feedback saved." : "";
    const reasons = [...new Set(result.failed.map(f => f.message).filter(m => m !== "not tried (same problem)"))];
    return ` Couldn't save feedback for ${result.failed.length} batch(es): ${reasons.join(" ")} ` +
        `Your decisions are kept on this computer; use "Retry saving" or reload the page to try again.`;
}

// ---- review screen

// Batches that have candidates but no feedback yet (and aren't waiting in the local upload queue).
async function pendingBatchFiles() {
    const [cands, fb] = await Promise.all([listDir("candidates"), listDir("feedback")]);
    const done = new Set(fb.map(f => f.name));
    const queued = new Set(loadPendingFeedback().map(q => q.name));
    return cands.filter(f => !done.has(f.name) && !queued.has(f.name));
}

async function updateReviewBadge() {
    const badge = document.querySelector("#fourfilter-review-btn");
    if (!badge || !settings.githubRepo || !settings.githubToken) return;
    const unsaved = loadPendingFeedback().length;
    try {
        const files = await pendingBatchFiles();
        const parts = [];
        if (files.length) parts.push(`${files.length} batch${files.length > 1 ? "es" : ""} to review`);
        if (unsaved) parts.push(`${unsaved} unsaved`);
        badge.textContent = parts.length ? ` [${parts.join(", ")}] ` : "";
        badge.title = unsaved ? "Some review decisions haven't reached GitHub yet. Open the review screen to retry." : "";
        badge.style.display = parts.length ? "" : "none";
    } catch (e) {
        badge.textContent = ` [review error${unsaved ? `, ${unsaved} unsaved` : ""}] `;
        badge.title = explainGitHubError(e);
        badge.style.display = "";
    }
}

function setReviewStatus(text, isError = false) {
    const status = document.querySelector("#fourfilter-review-status");
    if (!status) return;
    status.textContent = text;
    status.classList.toggle("error", isError);
}

function updateRetryButton() {
    const btn = document.querySelector("#fourfilter-review-retry");
    if (!btn) return;
    const unsaved = loadPendingFeedback().length;
    btn.textContent = `Retry saving (${unsaved} batch${unsaved === 1 ? "" : "es"})`;
    btn.style.display = unsaved ? "" : "none";
    btn.disabled = !!feedbackFlush;
}

async function openReview() {
    const dlg = document.querySelector("#fourfilter-review-dialog");
    const grid = dlg.querySelector("#fourfilter-review-grid");
    grid.textContent = "";
    setReviewStatus("Loading candidates…");
    updateRetryButton();
    dlg.showModal();
    try {
        const files = await pendingBatchFiles();
        log(`Review: ${files.length} batch(es) to load: ${files.map(f => f.name).join(", ") || "none"}`);
        const batches = await Promise.all(files.map(f => ghRequest("GET", `contents/candidates/${f.name}?ref=main`, { raw: true, timeout: 60000 })));
        reviewState.files = [];
        reviewState.items = [];
        batches.forEach((b, i) => {
            if (!b || !Array.isArray(b.candidates)) { warn(`Review: ${files[i].name} vanished or is malformed; skipped.`); return; }
            reviewState.files.push({ name: files[i].name, batch: b.batch });
            b.candidates.forEach(c => reviewState.items.push({ ...c, batch: b.batch }));
        });
        // Previews are only a fallback for thumbnails 4chan has deleted, so a missing or wrong
        // passphrase doesn't block reviewing; it just leaves those tiles blank.
        let undecrypted = 0;
        await Promise.all(reviewState.items.map(async c => {
            try { c.preview = await decryptPreview(c.preview); }
            catch (e) { c.preview = null; undecrypted++; }
        }));
        reviewState.previewNote = undecrypted
            ? ` ${undecrypted} stored preview(s) couldn't be decrypted: ${settings.filterKey ? "check the passphrase" : "enter the passphrase"} in 4filter settings. Tiles whose 4chan thumbnail is gone will be blank.`
            : "";
        if (undecrypted) warn(`Review: ${undecrypted} preview(s) not decrypted`);
        // Confident picks first, then the "not sure" ones.
        reviewState.items.sort((a, b) => a.unsure - b.unsure);
        log(`Review: ${reviewState.items.length} candidates loaded, ${reviewState.rejected.size} rejections remembered from earlier`);
        renderReview();
    } catch (e) {
        logError("Review: loading candidates failed:", e);
        setReviewStatus(explainGitHubError(e), true);
    }
}

// Large preview while hovering a tile: full image, else 4chan thumbnail, else stored preview.
function showReviewHover(c) {
    const box = document.querySelector("#fourfilter-review-hover");
    if (!box) return;
    const img = box.querySelector("img");
    const sources = [];
    if (c.tim && c.ext && /^\.(jpe?g|png|gif|webp)$/i.test(c.ext)) sources.push(`https://i.4cdn.org/${c.board}/${c.tim}${c.ext}`);
    if (c.tim) sources.push(`https://i.4cdn.org/${c.board}/${c.tim}s.jpg`);
    if (c.preview) sources.push(c.preview);
    if (!sources.length) return;
    let i = 0;
    img.onerror = () => { if (++i < sources.length) img.src = sources[i]; };
    img.src = sources[0];
    box.querySelector(".fourfilter-hover-caption").textContent =
        `/${c.board}/ thread ${c.thread}` + (c.ext && !/^\.(jpe?g|png|gif|webp)$/i.test(c.ext) ? ` (${c.ext} video: showing thumbnail)` : "") + (c.unsure ? " · not sure" : "");
    box.style.display = "block";
}

function hideReviewHover() {
    const box = document.querySelector("#fourfilter-review-hover");
    if (box) { box.style.display = "none"; box.querySelector("img").removeAttribute("src"); }
}

function renderReview() {
    const dlg = document.querySelector("#fourfilter-review-dialog");
    const grid = dlg.querySelector("#fourfilter-review-grid");
    grid.textContent = "";
    for (const c of reviewState.items) {
        const tile = document.createElement("div");
        tile.className = "fourfilter-tile" + (reviewState.rejected.has(c.id) ? " rejected" : "") + (c.unsure ? " unsure" : "");
        tile.title = (c.unsure ? "Not sure. " : "") + "Click to " + (reviewState.rejected.has(c.id) ? "un-reject" : "reject") + `. /${c.board}/ thread ${c.thread}`;
        const img = document.createElement("img");
        // Real 4chan thumbnail while it still exists; the stored preview otherwise.
        const fallback = c.preview || "";
        img.src = c.tim ? `https://i.4cdn.org/${c.board}/${c.tim}s.jpg` : fallback;
        img.addEventListener("error", () => { if (fallback && img.src !== fallback) img.src = fallback; }, { once: true });
        tile.appendChild(img);
        tile.addEventListener("mouseenter", () => showReviewHover(c));
        tile.addEventListener("mouseleave", hideReviewHover);
        if (c.unsure) {
            const q = document.createElement("span");
            q.className = "fourfilter-q";
            q.textContent = "?";
            tile.appendChild(q);
        }
        const link = document.createElement("a");
        link.className = "fourfilter-link";
        link.href = `https://boards.4chan.org/${c.board}/thread/${c.thread}#p${c.post}`;
        link.target = "_blank";
        link.rel = "noopener";
        link.textContent = "↗";
        link.title = "Open the post (thread may have expired)";
        link.addEventListener("click", e => e.stopPropagation());
        tile.appendChild(link);
        tile.addEventListener("click", () => {
            if (reviewState.rejected.has(c.id)) reviewState.rejected.delete(c.id); else reviewState.rejected.add(c.id);
            GM_setValue("reviewRejected", [...reviewState.rejected]);
            renderReview();
        });
        grid.appendChild(tile);
    }
    const total = reviewState.items.length;
    const rej = reviewState.items.filter(c => reviewState.rejected.has(c.id)).length;
    const unsure = reviewState.items.filter(c => c.unsure).length;
    const unsaved = loadPendingFeedback().length;
    setReviewStatus((total
        ? `${total} candidates (${unsure} marked "?" = not sure). Click images to reject them; ${rej} rejected.`
        : "Nothing to review." + (unsaved ? ` ${unsaved} batch(es) of earlier decisions haven't reached GitHub yet.` : ""))
        + (total ? reviewState.previewNote : ""));
    const acceptBtn = dlg.querySelector("#fourfilter-review-accept");
    acceptBtn.textContent = `Accept all remaining (${total - rej})`;
    acceptBtn.disabled = total === 0;
    updateRetryButton();
}

async function acceptAllRemaining() {
    const dlg = document.querySelector("#fourfilter-review-dialog");
    const btn = dlg.querySelector("#fourfilter-review-accept");
    if (btn.disabled) return;
    btn.disabled = true;
    const t0 = performance.now();
    const since = () => `${Math.round(performance.now() - t0)} ms`;

    let summary;
    try {
        const accepted = reviewState.items.filter(c => !reviewState.rejected.has(c.id));
        const rejected = reviewState.items.filter(c => reviewState.rejected.has(c.id));
        log(`Accept clicked: ${accepted.length} accepted, ${rejected.length} rejected, across ${reviewState.files.length} batch(es)`);
        setReviewStatus("Adding hashes to your filter list…");

        // 1. Add accepted hashes locally (this is what actually filters).
        // Skip anything within your Hamming distance of a hash you already have (including ones
        // accepted a moment ago in this same batch), so the list never fills up with near-duplicates.
        filteredImageHashes = GM_getValue("filteredImageHashes", []);
        rebuildHashBinaries();
        const before = filteredImageHashes.length;
        let covered = 0;
        for (const c of accepted) {
            if (findHashMatch(c.hash)) { covered++; continue; }
            filteredImageHashes.push(c.hash);
            appendHashBinary(c.hash, filteredImageHashes.length - 1);
        }
        GM_setValue("filteredImageHashes", filteredImageHashes);
        const textbox = document.querySelector("#fourfilter-hashes-textbox");
        if (textbox) textbox.value = filteredImageHashes.join(",");
        const added = filteredImageHashes.length - before;
        log(`Step 1: added ${added} hashes (list now ${filteredImageHashes.length}), ${covered} already covered (${since()})`);

        // 2. Hide matching images already on this page.
        let hidden = 0;
        document.querySelectorAll("img[data-fourfilter-ahash]").forEach(img => {
            const post = getPostFromImg(img);
            if (post && findHashMatch(img.getAttribute("data-fourfilter-ahash"))) { hidePost(null, post, false); hidden++; }
        });
        log(`Step 2: hid ${hidden} posts on this page (${since()})`);

        // 3. Queue the decisions locally, then send them back so the collector and future reviews learn from them.
        const decidedAt = new Date().toISOString();
        const names = new Set(reviewState.files.map(f => f.name));
        const queue = loadPendingFeedback().filter(q => !names.has(q.name));
        for (const f of reviewState.files) {
            queue.push({
                name: f.name,
                batch: f.batch,
                fb: {
                    batch: f.batch,
                    decidedAt,
                    accepted: accepted.filter(c => c.batch === f.batch).map(c => c.id),
                    rejected: rejected.filter(c => c.batch === f.batch).map(c => ({ id: c.id, hash: c.hash, unsure: !!c.unsure }))
                }
            });
        }
        storePendingFeedback(queue);
        log(`Step 3: ${reviewState.files.length} batch(es) of decisions stored locally; uploading`);

        // The decisions are safe in the queue now, so the review screen can be cleared.
        reviewState.rejected = new Set();
        GM_setValue("reviewRejected", []);
        reviewState.items = [];
        reviewState.files = [];
        renderReview();

        summary = `Added ${added} hashes` + (covered ? `, skipped ${covered} already within distance ${settings.hammingDistance} of your list` : "") + ` (${hidden} posts on this page hidden).`;
        setReviewStatus(`${summary} Saving your decisions to GitHub…`);
        updateRetryButton();
        const result = await flushPendingFeedback(msg => setReviewStatus(`${summary} ${msg}`));
        setReviewStatus(summary + saveSummary(result), result.failed.length > 0);
        log(`Accept finished in ${since()}`);
    } catch (e) {
        logError("Accept failed:", e);
        setReviewStatus(`Something went wrong${summary ? " while saving" : ""}: ${e.message}. ` +
            (summary ? `Your decisions are kept on this computer; use "Retry saving" to try again.` : "Your rejections are still selected, so you can try again.") +
            ` Details are in the browser console (filter on "4filter").`, true);
        btn.disabled = reviewState.items.length === 0;
        updateRetryButton();
    }
    updateReviewBadge();
}

async function retrySaving() {
    log("Retry saving clicked");
    updateRetryButton();
    const result = await flushPendingFeedback(msg => setReviewStatus(msg));
    if (!result.failed.length && !result.saved && !result.already) setReviewStatus("Nothing waiting to be saved.");
    else setReviewStatus(result.failed.length ? saveSummary(result).trim() : `Saved ${result.saved + result.already} batch(es) of decisions to GitHub.`, result.failed.length > 0);
}

function buildReviewUI() {
    const dlg = document.createElement("dialog");
    dlg.id = "fourfilter-review-dialog";
    dlg.innerHTML = `
        <span class="fourfilter-review-close" title="Close">❌</span>
        <h3>4filter: review new filters</h3>
        <div id="fourfilter-review-status"></div>
        <div id="fourfilter-review-grid"></div>
        <div class="fourfilter-review-actions">
            <button type="button" id="fourfilter-review-accept">Accept all remaining</button>
            <button type="button" id="fourfilter-review-retry" style="display:none">Retry saving</button>
        </div>
        <div id="fourfilter-review-hover"><img alt=""><div class="fourfilter-hover-caption"></div></div>
    `;
    document.body.appendChild(dlg);
    dlg.querySelector(".fourfilter-review-close").addEventListener("click", () => dlg.close());
    dlg.addEventListener("close", hideReviewHover);
    dlg.querySelector("#fourfilter-review-accept").addEventListener("click", acceptAllRemaining);
    dlg.querySelector("#fourfilter-review-retry").addEventListener("click", retrySaving);

    const settingsBtn = document.querySelector("#fourfilter-settings-btn");
    const badge = document.createElement("span");
    badge.id = "fourfilter-review-btn";
    badge.style.display = "none";
    badge.addEventListener("click", e => { e.preventDefault(); openReview(); });
    if (settingsBtn) settingsBtn.insertAdjacentElement("afterend", badge);
    else pendingBadge = badge; // placed next to the settings link once 4chan X's header exists
    document.querySelector("#fourfilter-open-review")?.addEventListener("click", () => {
        document.querySelector("#fourfilter-settings-dialog")?.close();
        openReview();
    });
    updateReviewBadge();

    // Decisions left over from an earlier failed or interrupted save: try them again quietly.
    const leftover = loadPendingFeedback().length;
    if (leftover && settings.githubRepo && settings.githubToken) {
        log(`${leftover} batch(es) of decisions from an earlier session haven't reached GitHub; retrying in the background`);
        setTimeout(() => flushPendingFeedback(), 3000);
    }
}

function update4chanXFilter(newHashes) {
    if (!newHashes) return;
    if (!Array.isArray(newHashes)) newHashes = [newHashes];
    const timestamp = new Date().toISOString().slice(0, 19).replace("T", " ");
    newHashes = newHashes.filter(Boolean).map(e =>
        `/${e}/${settings.addTo4chanXFilterNoStub ? ";stub:no;" : ""} # Auto-filtered ${timestamp}`
    );
    if (newHashes.length === 0) return;
    edit4chanXFilter(lines => [...new Set(lines.concat(newHashes))]);
}

function remove4chanXFilter(md5s) {
    if (!md5s) return;
    if (!Array.isArray(md5s)) md5s = [md5s];
    md5s = md5s.filter(Boolean);
    if (md5s.length === 0) return;
    edit4chanXFilter(lines => lines.filter(line => !md5s.some(m => line.includes(m))));
}

// Mirror a 16x16 hash: each 32-bit word holds two 16-pixel rows; reverse the bits of each row.
function rev16(v) {
    v = ((v >>> 1) & 0x5555) | ((v & 0x5555) << 1);
    v = ((v >>> 2) & 0x3333) | ((v & 0x3333) << 2);
    v = ((v >>> 4) & 0x0F0F) | ((v & 0x0F0F) << 4);
    return ((v >>> 8) & 0x00FF) | ((v & 0x00FF) << 8);
}

function flipWords(w) {
    const f = new Uint32Array(8);
    for (let k = 0; k < 8; k++) f[k] = ((rev16(w[k] >>> 16) << 16) | rev16(w[k] & 0xFFFF)) >>> 0;
    return f;
}

// One shared canvas for all images, set up for frequent pixel reads.
let hashCtx = null;

async function getImageHash(url) {
    if (!url) return null;
    return new Promise((resolve) => {
        let img = new Image();
        img.crossOrigin = "Anonymous";
        img.onload = () => {
            try {
                const size = 16;
                if (!hashCtx) {
                    let canvas = document.createElement("canvas");
                    canvas.width = size;
                    canvas.height = size;
                    hashCtx = canvas.getContext("2d", { willReadFrequently: true });
                }
                hashCtx.clearRect(0, 0, size, size);
                hashCtx.drawImage(img, 0, 0, size, size);

                let data = hashCtx.getImageData(0, 0, size, size).data;
                let grays = [];
                for (let i = 0; i < data.length; i += 4) {
                    grays.push(Math.round((data[i] + data[i + 1] + data[i + 2]) / 3));
                }

                let avg = grays.reduce((a, b) => a + b, 0) / grays.length;
                let bits = grays.map(v => v > avg ? "1" : "0").join("");

                let hash = "";
                for (let i = 0; i < bits.length; i += 4) {
                    hash += parseInt(bits.substr(i, 4), 2).toString(16);
                }
                resolve(hash);
            } catch (e) {
                hashCtx = null; // a failed read can leave the canvas unusable; start fresh next time
                resolve(null);
            }
        };
        img.onerror = () => resolve(null);
        img.src = url;
    });
}

function hexToWords(hex) {
    if (!hex || !/^[0-9a-f]+$/i.test(hex) || hex.length % 8) return null;
    const w = new Uint32Array(hex.length / 8);
    for (let i = 0; i < w.length; i++) w[i] = parseInt(hex.substr(i * 8, 8), 16) >>> 0;
    return w;
}

function popcount32(x) {
    x = x - ((x >>> 1) & 0x55555555);
    x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
    return Math.imul((x + (x >>> 4)) & 0x0F0F0F0F, 0x01010101) >>> 24;
}

function is4chanXActive() {
    return document.documentElement.classList.contains("fourchan-x");
}

main();
