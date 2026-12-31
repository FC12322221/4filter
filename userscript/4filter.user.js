// ==UserScript==
// @name         4filter
// @namespace    https://boards.4chan.org/
// @version      2.12.0
// @license      GPLv3
// @description  Filter recurring images on 4chan by perceptual hash, with a shared, reviewed filter list
// @author       FC12322221
// @homepageURL  https://github.com/FC12322221/4filter
// @match        https://boards.4chan.org/*
// @match        https://boards.4channel.org/*
// @downloadURL  https://raw.githubusercontent.com/FC12322221/4filter/main/userscript/4filter.user.js
// @updateURL    https://raw.githubusercontent.com/FC12322221/4filter/main/userscript/4filter.user.js
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addValueChangeListener
// @grant        GM_addStyle
// @grant        GM_xmlhttpRequest
// @connect      api.github.com
// @connect      raw.githubusercontent.com
// ==/UserScript==

// Console diagnostics. Filter the console on "4filter" to see only these lines.
// The GitHub token and the 4filter passphrase are never logged.
const LOG_PREFIX = "[4filter]";
const log = (...a) => console.log(LOG_PREFIX, ...a);
const warn = (...a) => console.warn(LOG_PREFIX, ...a);
const logError = (...a) => console.error(LOG_PREFIX, ...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));

const HASH_RE = /^[0-9a-f]{64}$/i;
const validHashes = list => (Array.isArray(list) ? list : []).filter(e => typeof e === "string" && HASH_RE.test(e.trim())).map(e => e.trim().toLowerCase());
const readStoredList = () => validHashes(GM_getValue("filteredImageHashes", []));
let filteredImageHashes = readStoredList();
let alreadyNotifiedMD5s = GM_getValue("alreadyNotifiedMD5s", []);
// The new hash (hash2, near the end: a PDQ-style 256-bit hash of the thumbnail's own pixels) and its list.
// The old 16x16 average hashes ("old hashes", filteredImageHashes) stay until each one moves to the new
// list: the repository moves those whose image it knows (lists/transferred.txt), and you move others with
// Transfer in the corner pop-up or on the "old hashes waiting" screen. Until then both are matched.
const H2_DISTANCE = 32, H2_MIN_QUALITY = 50; // the collector's newHashDistance and newHashMinQuality
const readStoredList2 = () => validHashes(GM_getValue("filteredImageHashes2", []));
let filteredImageHashes2 = readStoredList2();
// In-memory copies of the stored MD5/hash lists, as Sets. These lists are checked for every matched
// image on a page, and reading a stored list parses the whole of it, which got slow as the lists grew.
// The copies follow this tab's own changes, and other tabs' changes where the userscript manager
// supports value-change listeners (otherwise on the next page load).
const storedSets = {};
const storedSet = key => storedSets[key] ||= new Set(GM_getValue(key, []));
if (typeof GM_addValueChangeListener === "function") {
    // A hash accepted or added in another tab hides matching images here too (a long-lived thread tab
    // used to keep matching against the list it loaded with).
    GM_addValueChangeListener("filteredImageHashes", (k, oldValue, newValue, remote) => {
        if (!remote) return;
        filteredImageHashes = validHashes(newValue);
        rebuildSoon("list1", () => { rebuildHashBinaries(); recheckPage(); });
    });
    GM_addValueChangeListener("filteredImageHashes2", (k, oldValue, newValue, remote) => {
        if (!remote) return;
        filteredImageHashes2 = validHashes(newValue);
        rebuildSoon("list2", () => { rebuildHash2Binaries(); recheckPage(); });
    });
    for (const key of ["alreadyNotifiedMD5s", "unfilteredMD5s", "manualHashes", "sentTo4chanX", "removedHashes", "removedHashes2", "movedHashes", "transferDecided"]) {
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
// A transfer entry (old hash -> this image) whose image you un-filtered: that image isn't a match, so it
// must not be offered as the old hash's move. Keys are MD5s, or "board/tim" when the MD5 wasn't known.
const isUnfilteredTransfer = t => !!t && (isUnfiltered(t.md5) || (!!t.board && !!t.tim && isUnfiltered(`${t.board}/${t.tim}`)));
// Hashes you added yourself with the hide button: matches against them aren't news, so no pop-up.
const isManualHash = h => !!h && storedSet("manualHashes").has(h);
// Hashes taken off your list on this device: the list sync doesn't bring them back.
const rememberRemovedHashes = hs => { if (hs.length) updateStoredList("removedHashes", l => [...new Set(l.concat(hs))].slice(-50000)); };
const unRemoveHash = h => { if (h && storedSet("removedHashes").has(h)) updateStoredList("removedHashes", l => l.filter(x => x !== h)); };
// New hashes taken off on this device (Remove hash on a new-hash match): the sync doesn't bring them back.
const rememberRemovedHashes2 = hs => { if (hs.length) updateStoredList("removedHashes2", l => [...new Set(l.concat(hs))].slice(-50000)); };
const unRemoveHash2 = h => { if (h && storedSet("removedHashes2").has(h)) updateStoredList("removedHashes2", l => l.filter(x => x !== h)); };
// Old hashes you moved to the new hash on this device: the sync doesn't bring them back while the
// repository catches up (it moves them too, from your saved decision).
const rememberMovedHashes = hs => {
    const add = [...new Set(hs)].filter(h => !storedSet("movedHashes").has(h));
    if (add.length) updateStoredList("movedHashes", l => l.concat(add).slice(-50000));
};
// Changes to the two stored lists. Where the userscript manager reports other tabs' changes, the
// in-memory copies are current and are used as they are; otherwise the stored list is re-read first,
// so one tab doesn't overwrite another tab's additions with its own stale copy. (Re-reading and
// re-checking a list of tens of thousands of hashes on every click made Transfer slow.)
const LIVE_LISTS = typeof GM_addValueChangeListener === "function";
const currentList = () => LIVE_LISTS ? filteredImageHashes : (filteredImageHashes = readStoredList());
const currentList2 = () => LIVE_LISTS ? filteredImageHashes2 : (filteredImageHashes2 = readStoredList2());
// addToList2 returns how many were added.
function addToList2(hs) {
    const cur = currentList2(), have = new Set(cur), add = [];
    for (const h of validHashes(hs)) if (!have.has(h)) { have.add(h); add.push(h); }
    if (!add.length) return 0;
    filteredImageHashes2 = cur.concat(add);
    GM_setValue("filteredImageHashes2", filteredImageHashes2);
    appendHash2Binaries(add);
    return add.length;
}
function removeFromList2(hs) {
    const drop = new Set(validHashes(hs)), cur = currentList2();
    if (!cur.some(h => drop.has(h))) return;
    filteredImageHashes2 = cur.filter(h => !drop.has(h));
    GM_setValue("filteredImageHashes2", filteredImageHashes2);
    rebuildHash2Binaries();
}
// Returns whether any of them was on the list.
function removeFromList(hs) {
    const drop = new Set(validHashes(hs)), cur = currentList();
    if (!cur.some(h => drop.has(h))) return false;
    filteredImageHashes = cur.filter(h => !drop.has(h));
    GM_setValue("filteredImageHashes", filteredImageHashes);
    rebuildHashBinaries();
    return true;
}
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
    syncList: true,            // add hashes from the repo's list (data branch, lists/hashes.txt) every 6 hours
    reviewChunk: 1000          // review screen: whole batches, oldest first, up to this many images (0 = all waiting)
};
let settings = Object.assign({}, DEFAULT_SETTINGS, GM_getValue("settings", {}));
// The in-browser model (2.2.0 to 2.4.x) was removed in 2.5.0: drop its setting, and once, the ~60 MB it
// may have cached in this site's IndexedDB and its lists.
if ("liveMode" in settings) { delete settings.liveMode; GM_setValue("settings", settings); }
if (!GM_getValue("liveModelRemoved", false)) {
    try { indexedDB.deleteDatabase("fourfilter-live"); } catch (e) {}
    GM_setValue("liveRejected", []);
    GM_setValue("liveModelRemoved", true);
}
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


// Stored hashes, indexed by (popcount of the top 128 bits, popcount of the bottom 128). A hash and its
// mirror image have the same two counts, and the Hamming distance between two hashes is at least the
// sum of the differences of their counts, so only buckets within that sum of the query need checking:
// about 11x fewer comparisons than scanning the whole list (measured at 12,700 hashes), same results.
const HALF = 129;
let hashIndex = { words: new Uint32Array(0), order: [], start: new Int32Array(HALF * HALF + 1) };
function halfCounts(w) {
    let t = 0, b = 0;
    for (let k = 0; k < 4; k++) t += popcount32(w[k]);
    for (let k = 4; k < 8; k++) b += popcount32(w[k]);
    return [t, b];
}
function rebuildHashBinaries() {
    const items = [];
    filteredImageHashes.forEach((h, i) => {
        const w = hexToWords(h);
        if (w && w.length === 8) { const [t, b] = halfCounts(w); items.push({ w, i, key: t * HALF + b }); }
    });
    items.sort((a, b) => a.key - b.key);
    const words = new Uint32Array(items.length * 8), order = new Array(items.length), start = new Int32Array(HALF * HALF + 1);
    items.forEach((it, n) => { words.set(it.w, n * 8); order[n] = it.i; });
    for (let key = 0, j = 0; key < start.length; key++) { while (j < items.length && items[j].key < key) j++; start[key] = j; }
    hashIndex = { words, order, start, hashes: items.map(it => filteredImageHashes[it.i]) };
}
// The new list as flat words, scanned in full: about half the bits of a new hash are set (each bit is
// "above the median"), so the popcount index above wouldn't narrow it down. Most comparisons stop after
// a word or two.
let hash2Words = new Uint32Array(0), hash2Hashes = [];
function rebuildHash2Binaries() {
    const w = new Uint32Array(filteredImageHashes2.length * 8);
    filteredImageHashes2.forEach((h, i) => { const x = hexToWords(h); if (x && x.length === 8) w.set(x, i * 8); });
    hash2Words = w;
    hash2Hashes = filteredImageHashes2.slice();
}
// Hashes added to the new list: appended to the scan, without rebuilding it.
function appendHash2Binaries(hs) {
    const w = new Uint32Array(hash2Words.length + hs.length * 8);
    w.set(hash2Words);
    hs.forEach((h, i) => { const x = hexToWords(h); if (x && x.length === 8) w.set(x, hash2Words.length + i * 8); });
    hash2Words = w;
    hash2Hashes = hash2Hashes.concat(hs);
}
// Another tab's change to a list: rebuilt once its burst of changes is over, not once per change.
const rebuildSoon = (() => {
    const timers = {};
    return (key, fn) => { clearTimeout(timers[key]); timers[key] = setTimeout(fn, 150); };
})();

// Hash cache: image key (MD5, or board/file number for catalog thumbnails, which carry no MD5) ->
// "old hash,new hash,new hash of the mirror image,quality", so thumbnails seen before aren't downloaded
// and hashed again. Least recently used entries go first. Entries from before 2.10.0 (old hash only)
// count as missing, so those thumbnails are hashed once more. Written to storage at most every 10 s
// (it's one value of about 1 MB, copied to every open 4chan tab), and when the page is left.
const HASH_CACHE_MAX = 5000;
let hashCache = new Map(Object.entries(GM_getValue("hashCache", {})));
let hashCacheTimer = null, hashCacheDirty = false;
const saveHashCache = () => { if (!hashCacheDirty) return; hashCacheDirty = false; clearTimeout(hashCacheTimer); hashCacheTimer = null; GM_setValue("hashCache", Object.fromEntries(hashCache)); };
window.addEventListener("pagehide", saveHashCache);

function hashCacheGet(key) {
    const s = key && hashCache.get(key);
    const p = typeof s === "string" ? s.split(",") : [];
    if (p.length !== 4 || !HASH_RE.test(p[0])) return null;
    hashCache.delete(key); hashCache.set(key, s);
    return { hash: p[0], h2: p[1] || null, h2m: p[2] || null, q2: p[3] === "" ? null : Number(p[3]) };
}
function hashCacheSet(key, r) {
    const s = r && HASH_RE.test(r.hash || "") ? [r.hash, r.h2 || "", r.h2m || "", r.q2 ?? ""].join(",") : null;
    if (!key || !s || hashCache.get(key) === s) return;
    hashCache.delete(key);
    hashCache.set(key, s);
    while (hashCache.size > HASH_CACHE_MAX) hashCache.delete(hashCache.keys().next().value);
    hashCacheDirty = true;
    if (!hashCacheTimer) hashCacheTimer = setTimeout(saveHashCache, 10000);
}

// The thumbnail every hash is computed from: 4chan's own i.4cdn.org/<board>/<file>s.jpg, the file the
// collector hashes. Not the displayed image, which can be a spoiler placeholder or (with 4chan X's
// "Replace JPG" and similar) the full-size file. Null when there is none (e.g. deleted files).
const THUMB_SELECTOR = "a.fileThumb > img, a.fileThumb > video, a.catalog-link > img.catalog-thumb, div.thread img.thumb";
function thumbUrl(img) {
    const src = img.getAttribute("src") || "";
    let m = src.match(/\/\/i\.4cdn\.org\/(\w+)\/(\d+)s\.jpg/);
    if (!m) m = (img.closest("a.fileThumb")?.getAttribute("href") || "").match(/\/\/i\.4cdn\.org\/(\w+)\/(\d+)\.\w+/);
    return m ? `https://i.4cdn.org/${m[1]}/${m[2]}s.jpg` : null;
}
// The MD5 is moved to data-fourfilter-md5 while 4filter hides the post (see hidePost), so read both.
const md5Of = img => img && (img.getAttribute("data-md5") || img.getAttribute("data-fourfilter-md5")) || null;
function imageKey(img) {
    const md5 = md5Of(img);
    if (md5) return md5;
    const m = (thumbUrl(img) || "").match(/i\.4cdn\.org\/(\w+)\/(\d+)s\.jpg/);
    return m ? `${m[1]}/${m[2]}` : null;
}
const isPostHidden = post => !!(post.hidden || post.closest(".hidden, [hidden]") || post.querySelector("div.stub"));
// An image's new hash, as processOneImage left it on the element (null without one).
const attrHash2 = img => {
    const h2 = img && img.getAttribute("data-fourfilter-h2");
    return h2 ? { h2, h2m: img.getAttribute("data-fourfilter-h2m") || null, q2: Number(img.getAttribute("data-fourfilter-q2") || 0) } : null;
};

rebuildHashBinaries();
rebuildHash2Binaries();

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
        dialog#fourfilter-transfer-dialog {
            box-sizing: border-box; color: inherit; background-color: inherit; font-family: inherit;
            border-radius: 10px; border: 1px solid #888; width: 90vw; max-width: 1200px; max-height: 90vh;
        }
        dialog#fourfilter-transfer-dialog::backdrop { backdrop-filter: blur(5px); }
        dialog#fourfilter-transfer-dialog h3 { margin: 0 0 0.5em 0; }
        #fourfilter-transfer-help { font-size: 90%; opacity: 0.85; margin-bottom: 0.5em; }
        #fourfilter-transfer-status { margin-bottom: 0.6em; }
        #fourfilter-transfer-status.error { color: #f66; }
        #fourfilter-transfer-grid { display: flex; flex-wrap: wrap; gap: 6px; max-height: 60vh; overflow-y: auto; }
        .fourfilter-tile.move-ok { border-color: #4c4; box-shadow: 0 0 0 2px #4c4; }
        .fourfilter-tile.move-wrong { border-color: #d33; }
        .fourfilter-tile.move-wrong img { opacity: 0.25; }
        .fourfilter-tile.move-wrong::after { content: "✕"; position: absolute; color: #f44; font-size: 72px; font-weight: bold; pointer-events: none; }
        .fourfilter-tile .fourfilter-d1 { position: absolute; top: 1px; left: 3px; color: #fc3; font-size: 11px; font-weight: bold; text-shadow: 0 0 2px #000; }
        .fourfilter-tile .fourfilter-wrong { position: absolute; bottom: 1px; left: 3px; font-size: 11px; padding: 0 3px; cursor: pointer; }
        .fourfilter-review-close { cursor: pointer; float: right; }
        #fourfilter-review-status { margin-bottom: 0.6em; }
        #fourfilter-review-status.error { color: #f66; }
        #fourfilter-review-grid { display: flex; flex-wrap: wrap; gap: 6px; max-height: 65vh; overflow-y: auto; }
        .fourfilter-tile { position: relative; width: 150px; height: 150px; display: flex; align-items: center; justify-content: center;
            background: #111; border: 2px solid #4a4; border-radius: 4px; cursor: pointer; }
        .fourfilter-tile img { width: 146px; height: 146px; object-fit: contain; }
        .fourfilter-tile.unsure { border-color: #da3; }
        .fourfilter-tile.check { border: 2px dashed #39f; }
        .fourfilter-tile.check:not(.rejected) { border-style: solid; border-color: #4a4; }
        .fourfilter-c { position: absolute; top: 1px; left: 3px; color: #6bf; font-size: 11px; font-weight: bold; text-shadow: 0 0 2px #000; }
        .fourfilter-tile.rejected { border-color: #d33; }
        .fourfilter-tile.rejected img { opacity: 0.25; }
        .fourfilter-tile.rejected::after { content: "✕"; position: absolute; color: #f44; font-size: 72px; font-weight: bold; pointer-events: none; }
        .fourfilter-q { position: absolute; top: 1px; left: 3px; color: #fc3; font-weight: bold; text-shadow: 0 0 2px #000; }
        .fourfilter-m { position: absolute; top: 1px; right: 3px; color: #9cf; font-size: 11px; font-weight: bold; text-shadow: 0 0 2px #000; }
        .fourfilter-review-group { flex-basis: 100%; color: #aaa; font-size: 12px; margin: 4px 0 0 2px; }
        .fourfilter-link { position: absolute; bottom: 1px; right: 3px; color: #8cf; text-decoration: none; text-shadow: 0 0 2px #000; }
        .fourfilter-review-actions { text-align: center; margin-top: 0.8em; }
        .fourfilter-review-actions button { margin: 0 0.3em; }
        #fourfilter-review-hover, #fourfilter-transfer-hover { display: none; position: fixed; top: 5vh; right: 2vw; z-index: 2147483647; pointer-events: none;
            background: #111; border: 1px solid #888; border-radius: 6px; padding: 6px; max-width: 45vw; }
        #fourfilter-review-hover img, #fourfilter-transfer-hover img { display: block; max-width: calc(45vw - 12px); max-height: 80vh; object-fit: contain; }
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
        #fourfilter-live-status { color: #888; }
        #fourfilter-hidden-count { cursor: pointer; user-select: none; color: #888; }
        .fourfilter-revealed { outline: 2px dashed #c33; outline-offset: -2px; }
        #fourfilter-canvas-status { color: #e55; }
    `);

    // Start as soon as the page's HTML is parsed. Waiting for "load" left listed images visible until
    // every ad and font had arrived (about 3 s in a test with one slow resource). The userscript
    // manager may also inject this after that point already, in which case it starts at once.
    const onReady = fn => document.readyState !== "loading" ? fn() : document.addEventListener("DOMContentLoaded", fn, { once: true });
    onReady(function () {
        canvasReadsOk();
        let settingsDialog = document.createElement("dialog");
        settingsDialog.id = "fourfilter-settings-dialog";
        settingsDialog.innerHTML = `
            <span id="fourfilter-closebtn" title="Close" onclick="this.closest('dialog').close()">❌</span>
            <h3>4filter</h3>
            Filtered thumbnail hashes (comma-separated) <sup>[1]</sup> : <span id="fourfilter-list-count"></span><br />
            <textarea id="fourfilter-hashes-textbox" placeholder="List of comma-separated hashes"></textarea><br />
            <input type="checkbox" id="fourfilter-checkbox-usefourchanx" ${settings.use4chanX ? "checked" : ""}><label for="fourfilter-checkbox-usefourchanx">Integrate with 4chan X (${is4chanXActive() ? "<span class='fourfilter-positive'>Detected</span>" : "<span class='fourfilter-negative'>Not detected</span>"})</label><br />
            <input type="checkbox" id="fourfilter-checkbox-hidecompletely" class="fourfilter-indented-checkbox" ${settings.hideCompletely ? "checked" : ""}><label for="fourfilter-checkbox-hidecompletely">Hide matched media completely instead of leaving a stub <sup>[2]</sup></label><br />
            <input type="checkbox" id="fourfilter-checkbox-add-to-filter" class="fourfilter-indented-checkbox" ${settings.addTo4chanXFilter ? "checked" : ""}><label for="fourfilter-checkbox-add-to-filter">Add matched media to 4chan X's Image MD5 filter</label><br />
            <input type="checkbox" id="fourfilter-checkbox-add-to-filter-nostub" class="fourfilter-indented-checkbox-2" ${settings.addTo4chanXFilterNoStub ? "checked" : ""}><label for="fourfilter-checkbox-add-to-filter-nostub">Add <code>stub:no;</code> to generated 4chan X filters to override stub setting <sup>[3]</sup></label><br /><br />
            <input type="checkbox" id="fourfilter-checkbox-hash-instead-of-btn" ${settings.showHashInstead ? "checked" : ""}><label for="fourfilter-checkbox-hash-instead-of-btn">Show copiable media hash on posts instead of the filter button</label><br />
            Text to show on the hide button: <input type="text" id="fourfilter-hide-button-text" value="${escapeHtml(settings.hideBtnText || "×")}" /><br /><br />
            Hamming distance <sup>[4]</sup> : <input type="number" value="${settings.hammingDistance}" max="256" min="0" id="fourfilter-hamming-distance-numeric" /><br />
            <input type="checkbox" id="fourfilter-checkbox-mirrored" ${settings.matchMirrored ? "checked" : ""}><label for="fourfilter-checkbox-mirrored">Also match horizontally mirrored copies</label><br /><br />
            <b>4filter list</b><br />
            GitHub repository: <input type="text" id="fourfilter-github-repo" value="${escapeHtml(settings.githubRepo || "")}" placeholder="owner/repo" /><br />
            Access token: <input type="password" id="fourfilter-github-token" value="" placeholder="${settings.githubToken ? "saved (type to replace)" : "github_pat_…"}" autocomplete="new-password" data-lpignore="true" /> <sup>[5]</sup><br />
            Passphrase: <input type="password" id="fourfilter-filter-key" value="" placeholder="${settings.filterKey ? "saved (type to replace)" : "4filter passphrase"}" autocomplete="new-password" data-lpignore="true" /> <sup>[6]</sup><br />
            <button type="button" id="fourfilter-open-review">Review new filters</button>
            at most <input type="number" min="0" step="50" style="width:5em" id="fourfilter-review-chunk" value="${Number(settings.reviewChunk) || 0}" /> images at a time <sup>[9]</sup><br />
            <input type="checkbox" id="fourfilter-checkbox-sync" ${settings.syncList ? "checked" : ""}><label for="fourfilter-checkbox-sync">Add new hashes from the repository's list every 6 hours <sup>[8]</sup></label>
            <button type="button" id="fourfilter-sync-now">Sync now</button><br />
            <span id="fourfilter-sync-status">${escapeHtml(listSyncText())}</span> <button type="button" id="fourfilter-sync-take-left" style="display:none"></button><br />
            <span id="fourfilter-transfer-status"></span> <button type="button" id="fourfilter-send-local" style="display:none"></button>
            <button type="button" id="fourfilter-open-transfers">Old hashes waiting for you</button> <sup>[10]</sup><br /><br />

            <input type="checkbox" id="fourfilter-checkbox-show-popup" ${settings.showNewFilterPopup ? "checked" : ""}><label for="fourfilter-checkbox-show-popup">Show corner popup for newly similarity-filtered images</label><br />
            <button type="button" id="fourfilter-clear-notified">Clear already-notified MD5 list</button>
            <button type="button" id="fourfilter-clear-unfiltered" title="Images you un-filtered can be hidden by hash again">Forget un-filtered images</button><br />
            <span id="fourfilter-canvas-status"></span><br /><br />
            <small>
                <div class="fourfilter-footnote"><sup>[1]</sup> Old hashes: 16×16 average hashes (64 hex characters). They move to the new hash, which isn't listed here, as their images are found <sup>[10]</sup>.</div>
                <div class="fourfilter-footnote"><sup>[2]</sup> If stubs are turned off in 4chan X, this has no effect.</div>
                <div class="fourfilter-footnote"><sup>[3]</sup> Requires page reload.</div>
                <div class="fourfilter-footnote"><sup>[4]</sup> Out of 256 bits. Default 15, the same distance the collector uses.</div>
                <div class="fourfilter-footnote"><sup>[5]</sup> Fine-grained token limited to the 4filter repository, with Contents: Read and write. Stored only in your userscript manager.</div>
                <div class="fourfilter-footnote"><sup>[6]</sup> Decrypts the image previews stored in the 4filter repository. Enter it once; it's stored only in your userscript manager.</div>
                <div class="fourfilter-footnote"><sup>[8]</sup> The repository's list is everything accepted in reviews plus what you filtered or took off in any browser (with a token, those decisions are saved there). New entries are added to yours; hashes you took off on this device stay off.</div>
                <div class="fourfilter-footnote"><sup>[10]</sup> The new hash (a DCT hash of the thumbnail's own pixels) tells copies apart far better than the old one. Each old hash moves to it once an image it stands for is known: automatically when the repository knows the image it came from, or a file on your MD5 list is a close match; otherwise when you OK an image it matched (here, or Transfer in the corner pop-up). Until then it keeps filtering as before; every old hash stays archived in the repository.</div>
                <div class="fourfilter-footnote"><sup>[9]</sup> The review screen takes whole batches, oldest first, until the next would go over this many images (always at least one batch). Accepting saves just those; the rest wait for the next time you open it. 0 = everything waiting at once.</div>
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
            alert("Already-notified MD5 list cleared.");
        });
        document.querySelector("#fourfilter-sync-now")?.addEventListener("click", () => syncList({ force: true }));
        document.querySelector("#fourfilter-send-local")?.addEventListener("click", sendLocalOnly);
        document.querySelector("#fourfilter-open-transfers")?.addEventListener("click", () => {
            document.querySelector("#fourfilter-settings-dialog")?.close();
            openTransfers();
        });
        document.querySelector("#fourfilter-sync-take-left")?.addEventListener("click", () => syncList({ force: true, takeLeftOff: true }));
        document.querySelector("#fourfilter-clear-unfiltered")?.addEventListener("click", function() {
            updateStoredList("unfilteredMD5s", () => []);
            alert("Un-filtered images forgotten: they can be hidden by hash again.");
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
            settings.syncList = document.querySelector("#fourfilter-checkbox-sync")?.checked ?? settings.syncList;
            settings.githubRepo = (document.querySelector("#fourfilter-github-repo")?.value || "").trim();
            const chunk = parseInt(document.querySelector("#fourfilter-review-chunk")?.value, 10);
            settings.reviewChunk = chunk >= 0 ? chunk : DEFAULT_SETTINGS.reviewChunk;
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

            // The list is written only if you edited it, and then only your edits are applied, to the
            // stored list as it is now: another tab may have added hashes since this page loaded (saving
            // the stale copy used to delete them).
            const box = document.querySelector("#fourfilter-hashes-textbox");
            if (box && box.dataset.loaded === "1" && box.value !== settingsListSnapshot) {
                const was = new Set(validHashes(settingsListSnapshot.split(","))), now = new Set(validHashes(box.value.split(",")));
                const added = [...now].filter(h => !was.has(h)), removed = new Set([...was].filter(h => !now.has(h)));
                const bad = box.value.split(",").map(e => e.trim()).filter(e => e && !HASH_RE.test(e)).length;
                if (bad) alert(`${bad} entr${bad === 1 ? "y isn't" : "ies aren't"} a 64-character hash and ${bad === 1 ? "was" : "were"} left out.`);
                const next = readStoredList().filter(h => !removed.has(h));
                const seenNow = new Set(next);
                for (const h of added) if (!seenNow.has(h)) { next.push(h); seenNow.add(h); }
                GM_setValue("filteredImageHashes", next);
                rememberRemovedHashes([...removed]);
                added.forEach(unRemoveHash);
                removed.forEach(h => recordDecision({ hash: h, label: 0, kind: "removehash" }));
                added.forEach(h => recordDecision({ hash: h, label: 1, kind: "manual" }));
                log(`Settings: list edited (${added.length} added, ${removed.size} removed)`);
            }
            location.reload();
        });

        settingsDialog.addEventListener("click", function(event) {
            let rect = this.getBoundingClientRect();
            if (!(rect.top <= event.clientY && event.clientY <= rect.top + rect.height &&
                  rect.left <= event.clientX && event.clientX <= rect.left + rect.width)) {
                this.close();
            }
        });

        const hiddenCount = document.createElement("span");
        hiddenCount.id = "fourfilter-hidden-count";
        hiddenCount.title = "Posts 4filter hid on this page: click to show them (outlined), click again to hide them";
        hiddenCount.addEventListener("click", e => { e.preventDefault(); toggleReveal(); });
        if (is4chanXActive() && settings.use4chanX) {
            let btn = document.createElement("span");
            btn.innerText = "4filter";
            btn.id = "fourfilter-settings-btn";
            btn.classList.add("shortcut", "brackets-wrap");
            btn.addEventListener("click", openSettings);
            // 4chan X's header can appear after this runs (often on the catalog): keep trying for 15 s.
            const place = () => {
                const anchor = document.querySelector("span#shortcut-settings");
                if (!anchor) return false;
                anchor.insertAdjacentElement("afterend", btn);
                btn.insertAdjacentElement("afterend", hiddenCount);
                const badge = document.querySelector("#fourfilter-review-btn") || pendingBadge;
                if (badge) { btn.insertAdjacentElement("afterend", badge); updateReviewBadge(); }
                updateHiddenCount();
                return true;
            };
            if (!place()) { let tries = 0; const t = setInterval(() => { if (place() || ++tries > 60) clearInterval(t); }, 250); }
        } else {
            let anchor = document.querySelector("div.navLinks.desktop") || document.querySelector("div#ctrl-top") || document.querySelector("span.navLinks");
            if (anchor) anchor.insertAdjacentHTML("beforeend", ` [ <a id="fourfilter-settings-btn" href="#">4filter</a> ]`);
            document.querySelector("#fourfilter-settings-btn")?.addEventListener("click", e => { e.preventDefault(); openSettings(); });
            document.querySelector("#fourfilter-settings-btn")?.insertAdjacentElement("afterend", hiddenCount);
        }
        buildReviewUI();
        if (settings.syncList) setTimeout(() => syncList(), 5000); // after the page's own work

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

        let images = document.querySelectorAll(THUMB_SELECTOR);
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
        let parseWaitingSince = 0;
        const holdsThumb = n => n.nodeType === 1 && (n.matches(THUMB_SELECTOR) || !!n.querySelector(THUMB_SELECTOR));
        new MutationObserver(records => {
            if (!records.some(r => Array.prototype.some.call(r.addedNodes, holdsThumb))) return;
            const now = Date.now();
            if (!parseWaitingSince) parseWaitingSince = now;
            clearTimeout(parseTimeout);
            parseTimeout = setTimeout(() => { parseWaitingSince = 0; parseNewPosts(); }, now - parseWaitingSince > 1000 ? 0 : 150);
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
        if (isPostHidden(post)) return;

        const url = thumbUrl(img);
        if (!url) return; // no 4chan thumbnail (deleted file, placeholder)
        let md5 = md5Of(img), key = imageKey(img);
        let r = hashCacheGet(key);
        if (!r) {
            r = await getImageHash(url);
            if (!r) return;
            hashCacheSet(key, r);
        }
        const hash = r.hash;
        img.setAttribute("data-fourfilter-ahash", hash);
        if (r.h2) {
            img.setAttribute("data-fourfilter-h2", r.h2);
            img.setAttribute("data-fourfilter-h2m", r.h2m || "");
            img.setAttribute("data-fourfilter-q2", String(r.q2 ?? ""));
        }

        if (settings.showHashInstead) {
            let hashElem = document.createElement("span");
            hashElem.innerText = " " + hash + " ";
            hashElem.title = "Media hash for 4filter";
            let anchor = post.querySelector("div.catalog-stats") || post.querySelector("span.postNum.desktop") || post.querySelector("div.meta");
            if (anchor) anchor.insertAdjacentElement("afterend", hashElem);
        }

        // By an old hash (until it has moved to the new hash) or by the new hash.
        const match = findHashMatch(hash), match2 = findHash2Match(r);
        if (!match && !match2) return;
        if (isUnfiltered(key)) return;

        hidePost(hash, post, false);
        // Matches against hashes you added yourself with × aren't news, so no pop-up; except by an old
        // hash still waiting to move, since the pop-up is where you can Transfer it.
        const movable = !!match && HASH_RE.test(r.h2 || "") && r.q2 >= H2_MIN_QUALITY;
        const news = match ? !isManualHash(match.storedHash) || movable : !isManualHash(match2.storedHash);
        if (settings.showNewFilterPopup && key && !isNotified(key) && news) {
            queueNewFilterNotification(img, match, post, match2);
            rememberNotified(key);
        }
        // 4chan X never hides a thread's OP with its MD5 filter, so sending OPs there only repeats work.
        const opInThread = post.classList.contains("opContainer") && /\/(thread|res)\//.test(location.pathname);
        if (md5 && md5Collector && settings.use4chanX && is4chanXActive() && settings.addTo4chanXFilter && !opInThread) {
            md5Collector.push(md5);
        }
    } catch (e) {
        warn("Couldn't process an image:", img?.src, e);
    }
}

// Distance to stored hash n (in index order), giving up as soon as it exceeds the limit.
function distanceTo(w, n, limit) {
    const o = n * 8, words = hashIndex.words;
    let d = 0;
    for (let k = 0; k < 8; k++) {
        d += popcount32(w[k] ^ words[o + k]);
        if (d > limit) return d;
    }
    return d;
}

// A stored hash within the Hamming limit, checking the mirrored image too.
function findHashMatch(hash) {
    const w = hexToWords(hash);
    if (!w || w.length !== 8) return null;
    const wf = settings.matchMirrored ? flipWords(w) : null;
    const limit = settings.hammingDistance;
    const [qt, qb] = halfCounts(w);
    const { order, start } = hashIndex;
    for (let t = Math.max(0, qt - limit); t <= Math.min(HALF - 1, qt + limit); t++) {
        const r = limit - Math.abs(t - qt);
        const from = start[t * HALF + Math.max(0, qb - r)], to = start[t * HALF + Math.min(HALF - 1, qb + r) + 1];
        for (let n = from; n < to; n++) {
            const d = distanceTo(w, n, limit);
            const df = wf ? distanceTo(wf, n, limit) : 999;
            if (d <= limit || df <= limit) {
                return { kind: "hash", storedHash: hashIndex.hashes ? hashIndex.hashes[n] : filteredImageHashes[order[n]], distance: Math.min(d, df), mirrored: df < d };
            }
        }
    }
    return null;
}

// A hash on the new list within H2_DISTANCE (32 of 256) of the image's new hash, or of its mirror image's.
// Near-flat images (quality under H2_MIN_QUALITY) never match by the new hash: their hashes match too easily.
function findHash2Match(r) {
    if (!r || !r.h2 || !(r.q2 >= H2_MIN_QUALITY) || !filteredImageHashes2.length) return null;
    const a = hexToWords(r.h2), b = settings.matchMirrored && r.h2m ? hexToWords(r.h2m) : null;
    if (!a || a.length !== 8) return null;
    const W = hash2Words, T = H2_DISTANCE;
    for (let n = 0, o = 0; o < W.length; n++, o += 8) {
        let d = 0, dm = 999;
        for (let k = 0; k < 8 && d <= T; k++) d += popcount32(a[k] ^ W[o + k]);
        if (b && b.length === 8) { dm = 0; for (let k = 0; k < 8 && dm <= T; k++) dm += popcount32(b[k] ^ W[o + k]); }
        if (d <= T || dm <= T) return { kind: "hash2", storedHash: hash2Hashes[n] ?? filteredImageHashes2[n], distance: Math.min(d, dm), mirrored: dm < d };
    }
    return null;
}

// Another tab changed the list: hide what now matches on this page.
function recheckPage() {
    document.querySelectorAll("[data-fourfilter-ahash]").forEach(img => {
        const post = getPostFromImg(img);
        if (!post || isPostHidden(post)) return;
        const match = findHashMatch(img.getAttribute("data-fourfilter-ahash")) || findHash2Match(attrHash2(img));
        if (match && !isUnfiltered(imageKey(img))) hidePost(null, post, false);
    });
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
    // 4chan's full image, else an archive's copy of it (see FULL_IMAGE_ARCHIVES), else the thumbnail.
    const m = (item.full || "").match(/\/\/i\.4cdn\.org\/(\w+)\/(\d+)(\.(?:jpe?g|png|gif|webp))$/i);
    const sources = [item.full, ...(m ? archiveFullImageUrls(m[1], m[2], m[3]) : []), item.src].filter(Boolean);
    let i = 0;
    img.onerror = () => { if (++i < sources.length) img.src = sources[i]; };
    img.src = sources[0];
    box.style.display = "block";
}

function hidePanelHover() {
    const box = document.querySelector("#fourfilter-panel-hover");
    if (box) { box.style.display = "none"; box.querySelector("img").removeAttribute("src"); }
}

function queueNewFilterNotification(img, match, post, match2 = null) {
    if (!img || !post || newFilterQueue.some(item => item.post === post)) return;
    const m = match || match2, r = attrHash2(img);
    if (!m) return;
    newFilterQueue.push({
        src: thumbUrl(img) || img.src, // 4chan's thumbnail, also for spoilered posts
        // Full-size image: the thumbnail's link on thread pages (videos fall back to the thumbnail).
        full: (() => {
            const href = img.closest("a.fileThumb")?.href || "";
            return /\.(jpe?g|png|gif|webp)(\?|$)/i.test(href) ? href : null;
        })(),
        md5: md5Of(img),
        key: imageKey(img),
        img,
        matchedStoredHash: m.storedHash || null,
        distance: m.distance,
        mirrored: !!m.mirrored,
        legacy: match ? match.storedHash : null,      // the old hash that matched, if one did
        hash2Match: match2 ? match2.storedHash : null, // the new hash that matched, if one did
        h2: r && HASH_RE.test(r.h2) && r.q2 >= H2_MIN_QUALITY ? r.h2 : null, // this image's new hash, if usable
        q2: r ? r.q2 : null,
        post
    });
    const item = newFilterQueue[newFilterQueue.length - 1];
    if (item.legacy && item.h2) queueLocalTransfer(item);
    renderPanel();
}

// Old-hash matches seen in this browser also wait on the "old hashes waiting" screen, next to the
// collector's (transfers/pending.json), so you don't have to press Transfer on each in the pop-up.
// One image per old hash, the closest match kept; never one you already decided on that screen.
// The preview is a small copy of 4chan's thumbnail, kept on this computer only, for when the thread is gone.
const LOCAL_TRANSFER_MAX = 1000;
function queueLocalTransfer(item) {
    const legacy = item.legacy, k = legacy + "|" + item.md5;
    if (!HASH_RE.test(legacy) || storedSet("movedHashes").has(legacy) || storedSet("transferDecided").has(k)) return;
    if (isUnfiltered(item.key) || isUnfiltered(item.md5)) return;
    const have = GM_getValue("localTransfers", []).find(t => t.legacy === legacy);
    if (have && (have.md5 === item.md5 || (have.d1 ?? 99) <= (item.distance ?? 99))) return;
    const t4 = (thumbUrl(item.img) || "").match(/i\.4cdn\.org\/(\w+)\/(\d+)s\.jpg/);
    const pm = (item.post?.id || "").match(/(\d+)$/);
    const threadEl = item.post?.closest?.("div.thread");
    const tm = (threadEl?.id || "").match(/(\d+)$/);
    const em = (item.img?.closest?.("a.fileThumb")?.getAttribute("href") || "").match(/\/\d+(\.\w+)(?:$|[?#])/);
    const entry = { legacy, h2: item.h2, q2: item.q2, d1: item.distance, md5: item.md5, board: t4 ? t4[1] : null, tim: t4 ? Number(t4[2]) : null, ext: em ? em[1] : null,
        thread: tm ? Number(tm[1]) : null, post: pm ? Number(pm[1]) : null, at: liveDay(), local: true, preview: null };
    const store = e => updateStoredList("localTransfers", l => l.filter(x => x.legacy !== legacy).concat(e).slice(-LOCAL_TRANSFER_MAX));
    store(entry);
    smallPreview(thumbUrl(item.img)).then(preview => {
        if (!preview) return;
        updateStoredList("localTransfers", l => l.map(x => x.legacy === legacy && x.md5 === entry.md5 ? { ...x, preview } : x));
    });
}
const dropLocalTransfers = legacies => {
    const s = new Set(legacies);
    if (s.size) updateStoredList("localTransfers", l => l.filter(x => !s.has(x.legacy)));
};
function smallPreview(url) {
    if (!url) return Promise.resolve(null);
    return new Promise(resolve => {
        const im = new Image();
        const timer = setTimeout(() => { im.src = ""; resolve(null); }, 15000);
        im.crossOrigin = "Anonymous";
        im.onload = () => {
            clearTimeout(timer);
            try {
                const w = im.naturalWidth, h = im.naturalHeight, sc = Math.min(1, 125 / Math.max(w, h));
                const c = document.createElement("canvas");
                c.width = Math.max(1, Math.round(w * sc)); c.height = Math.max(1, Math.round(h * sc));
                c.getContext("2d").drawImage(im, 0, 0, c.width, c.height);
                resolve(c.toDataURL("image/jpeg", 0.75));
            } catch (e) { resolve(null); }
        };
        im.onerror = () => { clearTimeout(timer); resolve(null); };
        im.src = url;
    });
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
        const desc = `${item.legacy ? "Old hash" : "New hash"} · dist ${item.distance ?? "?"}${item.mirrored ? " (mirrored)" : ""} · <code>${(item.matchedStoredHash || "").slice(0, 12)}…</code>`;
        div.innerHTML = `
            <img src="${escapeHtml(item.src || "")}">
            <div class="info">
                ${desc}<br>
                ${item.legacy && item.h2 ? `<button data-idx="${idx}" class="transfer" title="Right match: move the old hash it matched to the new hash, using this image (the old hash leaves your list)">Transfer</button>` : ""}
                <button data-idx="${idx}" class="unfilter" title="Show this image and don't hide it again">Un-filter</button>
                <button data-idx="${idx}" class="removehash" title="Take the stored hash it matched off your list (when that hash itself is wrong)">Remove hash</button>
                <button data-idx="${idx}" class="copyhash">Copy hash</button>
            </div>
        `;
        const thumb = div.querySelector("img");
        thumb?.addEventListener("mouseenter", () => showPanelHover(item));
        thumb?.addEventListener("mouseleave", hidePanelHover);
        div.querySelector(".transfer")?.addEventListener("click", () => transferByIndex(idx));
        div.querySelector(".unfilter")?.addEventListener("click", () => unfilterByIndex(idx));
        div.querySelector(".removehash")?.addEventListener("click", () => unfilterByIndex(idx, true));
        div.querySelector(".copyhash")?.addEventListener("click", () => {
            navigator.clipboard?.writeText(item.matchedStoredHash || "").catch(() => {});
        });
        list.appendChild(div);
    });
    panel.style.display = "block";
}

// Un-filter: show this image and never hide it again by hash. The stored hash it matched stays on the
// list (it is usually a real pepe/wojak that this image happened to come close to); "Remove hash" is
// for when the stored hash itself is wrong.
function unfilterByIndex(idx, removeHash = false) {
    let item = newFilterQueue[idx];
    if (!item) return;

    // Remove hash takes off whichever hashes matched: the old one, the new one, or both.
    if (removeHash && item.legacy) {
        removeFromList([item.legacy]);
        rememberRemovedHashes([item.legacy]);
        recordDecision({ hash: item.legacy, label: 0, kind: "removehash" });
    }
    if (removeHash && item.hash2Match) {
        removeFromList2([item.hash2Match]);
        rememberRemovedHashes2([item.hash2Match]);
        recordDecision({ hash2: item.hash2Match, label: 0, kind: "removehash2" });
    }
    recordDecision({ md5: item.md5, hash: item.img?.getAttribute("data-fourfilter-ahash"), label: 0, kind: "unfilter", img: item.img, matched: item.legacy, matched2: item.hash2Match });
    if (item.post) showPost(item.post, true);

    // Other stored hashes may still be close enough to match this image, which used to hide it again
    // on the next page load and put its MD5 straight back into 4chan X's filter. Remember it instead.
    const key = item.key || item.md5;
    if (key) updateStoredList("unfilteredMD5s", l => l.includes(key) ? l : l.concat(key).slice(-5000));

    // An un-filtered image isn't a match, so it can't be the image an old hash moves with: take it off the
    // "old hashes waiting" screen (and the whole old hash, if Remove hash took it off your list).
    const keys = new Set([key, item.md5].filter(Boolean));
    updateStoredList("localTransfers", l => l.filter(x => x && !keys.has(x.md5) && !(x.board && x.tim && keys.has(`${x.board}/${x.tim}`))));
    if (removeHash && item.legacy) dropLocalTransfers([item.legacy]);

    // Also take this post's MD5 back out of 4chan X's filter, so it doesn't stay hidden there.
    if (item.md5 && is4chanXActive()) {
        remove4chanXFilter(item.md5);
    }

    newFilterQueue.splice(idx, 1);
    renderPanel();
}

// Transfer (corner pop-up): the old hash matched an image you agree it should filter, so it moves to the
// new hash, using this image: the image's new hash joins your new list and the old hash leaves yours. The
// decision is saved like your other browser decisions, and the repository moves the old hash too.
function transferByIndex(idx) {
    const item = newFilterQueue[idx];
    if (!item || !item.legacy || !item.h2) return;
    // The pop-up first, so the click answers at once; the lists change just after.
    newFilterQueue.splice(idx, 1);
    renderPanel();
    let done = null;
    const timer = setTimeout(() => {
        const added = addToList2([item.h2]) > 0;
        unRemoveHash2(item.h2);
        const wasListed = removeFromList([item.legacy]);
        rememberMovedHashes([item.legacy]);
        dropLocalTransfers([item.legacy]);
        // Your own × hash keeps its "no pop-up" mark in its new form.
        const manual = isManualHash(item.legacy) && !isManualHash(item.h2);
        if (manual) updateStoredList("manualHashes", l => l.concat(item.h2).slice(-20000));
        const key = recordDecision({ kind: "transfer", legacy: item.legacy, hash2: item.h2, q2: item.q2, md5: item.md5, hash: item.img?.getAttribute("data-fourfilter-ahash"),
            label: 1, via: "browser", img: item.img, d1: item.distance });
        done = { added, wasListed, manual, key };
    }, 0);
    showUndoToast("Old hash moved to the new hash.", () => {
        if (!done) { clearTimeout(timer); return; } // undone before anything changed
        const { added, wasListed, manual, key } = done;
        if (added) removeFromList2([item.h2]);
        if (wasListed) { const cur = currentList(); if (!cur.includes(item.legacy)) { filteredImageHashes = cur.concat(item.legacy); GM_setValue("filteredImageHashes", filteredImageHashes); rebuildHashBinaries(); } }
        updateStoredList("movedHashes", l => l.filter(h => h !== item.legacy));
        if (manual) updateStoredList("manualHashes", l => l.filter(h => h !== item.h2));
        queueLocalTransfer(item); // back on the waiting screen
        if (key) liveWithdraw({ kind: "transfer", legacy: item.legacy });
    });
}

function parseNewPosts() {
    let images = document.querySelectorAll(THUMB_SELECTOR);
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

    let anchor = post.querySelector("div.catalog-stats") || post.querySelector("span.postNum.desktop") || post.querySelector("div.meta");
    if (anchor) anchor.insertAdjacentElement("afterend", hideBtn);
}

// Clicks on 4filter's buttons inside posts, handled once for the whole page: 4chan X's hover and inline
// quote previews clone posts without their listeners, so per-button listeners left the copies dead.
document.addEventListener("click", e => {
    const t = e.target;
    if (!t || !t.closest) return;
    const btn = t.closest(".fourfilter-hide-button");
    if (!btn) return;
    const now = Date.now(), last = Number(btn.dataset.lastClick || 0);
    if (now - last >= 400) { btn.dataset.lastClick = String(now); return; }
    btn.dataset.lastClick = "0";
    const post = btn.closest("div.catalog-thread") || btn.closest("div.postContainer") || btn.closest("div.thread");
    if (post) hideButtonDoubleClick(post);
}, true);

function hideButtonDoubleClick(post) {
    const img = post.querySelector(THUMB_SELECTOR);
    const aHash = img && img.getAttribute("data-fourfilter-ahash");
    if (!aHash) return;
    const md5hash = md5Of(img), key = imageKey(img);
    // An image with a usable new hash goes on the new list; on the old list only when it has none
    // (a near-flat image, or a browser where the new hash couldn't be computed).
    const r2 = attrHash2(img), h2 = r2 && HASH_RE.test(r2.h2) && r2.q2 >= H2_MIN_QUALITY ? r2.h2 : null;

    const done = hidePost(aHash, post, !h2);
    if (h2) { done.hash2Added = addToList2([h2]) > 0; unRemoveHash2(h2); }
    const liveKeyRecorded = recordDecision({ md5: md5hash, hash: aHash, label: 1, kind: "manual", img, ...(h2 ? { hash2: h2, q2: r2.q2 } : {}) });
    unRemoveHash(aHash);
    const undo = { post, hash: aHash, hash2: h2, md5: md5hash, ...done, md5Notified: false, md5Filtered: false, liveKey: liveKeyRecorded };

    if (key && !isNotified(key)) {
        rememberNotified(key);
        undo.md5Notified = true;
        undo.notifiedKey = key;
    }
    if (!isManualHash(aHash)) {
        updateStoredList("manualHashes", l => l.concat(aHash).slice(-20000));
        undo.manualHashAdded = true;
    }
    if (h2 && !isManualHash(h2)) {
        updateStoredList("manualHashes", l => l.concat(h2).slice(-20000));
        undo.manualHash2Added = true;
    }
    // Hiding it yourself overrides an earlier un-filter of the same image.
    if (key && isUnfiltered(key)) { updateStoredList("unfilteredMD5s", l => l.filter(m => m !== key)); undo.unfilterCleared = key; }

    if (is4chanXActive() && settings.use4chanX && settings.addTo4chanXFilter && md5hash) {
        update4chanXFilter(md5hash);
        undo.md5Filtered = true;
    }
    showUndoToast("Image filtered.", () => undoHide(undo));
}

// The settings dialog's list is filled when the dialog opens (as the textarea's value: never parsed as
// HTML), not on every page load: at 12,000+ hashes that was close to a megabyte of text in each page.
let settingsListSnapshot = "";
function openSettings() {
    const dlg = document.querySelector("#fourfilter-settings-dialog");
    if (!dlg) return;
    const box = dlg.querySelector("#fourfilter-hashes-textbox");
    filteredImageHashes = readStoredList();
    settingsListSnapshot = filteredImageHashes.join(",");
    if (box) { box.value = settingsListSnapshot; box.dataset.loaded = "1"; }
    const count = dlg.querySelector("#fourfilter-list-count");
    if (count) count.textContent = `(${filteredImageHashes.length})`;
    updateTransferStatus();
    const canvas = dlg.querySelector("#fourfilter-canvas-status");
    if (canvas) canvas.textContent = canvasReadsOk() ? "" : "Warning: this browser alters what pages read back from a canvas (a privacy setting?), so thumbnail hashes won't match the list.";
    dlg.showModal();
}
const escapeHtml = v => String(v).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// Hashing needs the canvas to return the pixels drawn on it. Some privacy settings (Firefox's
// resistFingerprinting, canvas-blocker add-ons) add noise or return blank data, which silently breaks
// every match; this draws a known pattern and reads it back.
let canvasOk = null;
function canvasReadsOk() {
    if (canvasOk !== null) return canvasOk;
    try {
        const c = document.createElement("canvas");
        c.width = c.height = 16;
        const ctx = c.getContext("2d", { willReadFrequently: true });
        const img = ctx.createImageData(16, 16);
        for (let i = 0; i < img.data.length; i += 4) { img.data[i] = (i * 7) & 255; img.data[i + 1] = (i * 13) & 255; img.data[i + 2] = (i * 29) & 255; img.data[i + 3] = 255; }
        ctx.putImageData(img, 0, 0);
        const back = ctx.getImageData(0, 0, 16, 16).data;
        canvasOk = back.every((v, i) => v === img.data[i]);
    } catch (e) { canvasOk = false; }
    if (!canvasOk) warn("Canvas reads come back altered (a privacy setting?): thumbnail hashes won't match the list.");
    return canvasOk;
}

// Posts 4filter hid on this page (for the "hidden" count in the header and showing them again).
const hiddenByUs = new Set();

// Returns what was done, so hiding can be undone.
function hidePost(hash, post, addHash) {
    const done = { hashAdded: false, pressedHide: false };
    if (addHash && hash && HASH_RE.test(hash)) {
        filteredImageHashes = readStoredList();
        if (!filteredImageHashes.includes(hash)) {
            done.hashAdded = true;
            filteredImageHashes.push(hash);
            GM_setValue("filteredImageHashes", filteredImageHashes);
            rebuildHashBinaries();
        }
    }
    if (!post) return done;

    // 4chan X's gallery lists every thumbnail with a data-md5 attribute, hidden or not: move it aside
    // while the post is hidden (md5Of reads both), and put it back when it's shown again.
    post.querySelectorAll("[data-md5]").forEach(el => { el.setAttribute("data-fourfilter-md5", el.getAttribute("data-md5")); el.removeAttribute("data-md5"); });
    // With "hide completely", hide the post ourselves: the hash and MD5 filters hide it again on every
    // load anyway, and 4chan X's own hide button would leave a manual hide that has no way to undo it.
    // With stubs, use 4chan X's hide so you get its stub (which has a show button). OPs on thread pages
    // and catalog threads have no such button, so those are hidden directly either way.
    const hideButton = post.querySelector("a.hide-reply-button");
    if (is4chanXActive() && settings.use4chanX && !settings.hideCompletely && hideButton) {
        if (!post.querySelector("div.stub")) {
            hideButton.click();
            done.pressedHide = true;
        }
    } else {
        post.classList.add("hidden");
        hiddenByUs.add(post);
        updateHiddenCount();
    }
    return done;
}

// Show a post 4filter hid (un-filter, undo, or "show hidden").
function showPost(post, pressedHide = false) {
    if (!post) return;
    post.classList.remove("hidden");
    hiddenByUs.delete(post);
    post.querySelectorAll("[data-fourfilter-md5]").forEach(el => { el.setAttribute("data-md5", el.getAttribute("data-fourfilter-md5")); el.removeAttribute("data-fourfilter-md5"); });
    if (pressedHide) post.querySelector("a.show-reply-button")?.click();
    updateHiddenCount();
}

// Header count of posts 4filter hid on this page; clicking it shows them, outlined, or hides them again.
let revealing = false;
function updateHiddenCount() {
    const el = document.querySelector("#fourfilter-hidden-count");
    if (!el) return;
    const n = [...hiddenByUs].filter(p => p.isConnected).length;
    el.textContent = n ? (revealing ? ` [hide ${n} again]` : ` [${n} hidden]`) : "";
}
function toggleReveal() {
    revealing = !revealing;
    for (const post of hiddenByUs) {
        if (!post.isConnected) continue;
        post.classList.toggle("hidden", !revealing);
        post.classList.toggle("fourfilter-revealed", revealing);
    }
    updateHiddenCount();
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
        filteredImageHashes = readStoredList().filter(h => h !== n.hash);
        GM_setValue("filteredImageHashes", filteredImageHashes);
        rebuildHashBinaries();
    }
    if (n.md5Filtered) remove4chanXFilter(n.md5);
    if (n.md5Notified) forgetNotified(n.notifiedKey || n.md5);
    if (n.unfilterCleared) updateStoredList("unfilteredMD5s", l => l.includes(n.unfilterCleared) ? l : l.concat(n.unfilterCleared).slice(-5000));
    if (n.manualHashAdded) updateStoredList("manualHashes", l => l.filter(h => h !== n.hash));
    if (n.hash2Added) removeFromList2([n.hash2]);
    if (n.manualHash2Added) updateStoredList("manualHashes", l => l.filter(h => h !== n.hash2));
    if (n.liveKey) liveRetract(n.liveKey, n.md5, n.hash);
    showPost(n.post, n.pressedHide);
}

// Edits to 4chan X's MD5 filter go through its settings UI, so run them one at a time.
let fcxEditChain = Promise.resolve();

function edit4chanXFilter(transformLines) {
    fcxEditChain = fcxEditChain.then(() => new Promise(resolve => {
        document.querySelector("a.settings-link")?.click();
        document.querySelector("div#overlay")?.classList.add("hidden");
        document.querySelector("a.tab-filter")?.click();
        const sel = document.querySelector("select[name=filter]");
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
                (document.querySelector("#fourchanx-settings a.close") || document.querySelector("#overlay a.close") ||
                 document.querySelector("a.close.fa.fa-times"))?.click();
                resolve();
            }
        }, 100);
    }));
    return fcxEditChain;
}

// ------------------------------------------------------------------ your decisions
// What you do on the page is saved to the repo (feedback/live-<day>.json) with the next save, about 20 s
// later: the collector counts it (a hash you filtered with × is on the list, and copies of it aren't sent
// for review; one you un-filtered or took off isn't), your other browsers pick the list up, and the
// model trains on the images you × or un-filter (the collector fetches them by board and file number).
// kind: "manual" (the hide button), "unfilter" (shown again from the corner pop-up), "removehash" (a
// stored hash taken off the list). Decisions carry the day only, not the time (the repo is public).
// A newer decision replaces an older one on the same thing: an image (its MD5, else its old hash), an old
// hash's move to the new hash ("transfer"), or a new hash taken off ("removehash2").
const decisionKey = d => d.kind === "transfer" ? (d.legacy ? "transfer:" + d.legacy : null)
    : d.kind === "removehash2" ? (d.hash2 ? "removehash2:" + d.hash2 : null) : (d.md5 || d.hash || null);
const liveDay = () => new Date().toISOString().slice(0, 10);
// With `img`, the decision also names the thumbnail (board and file number), so the collector can fetch
// it and the model can learn from your answer on that image.
function recordDecision({ md5 = null, hash = null, label, kind, img = null, matched = null, matched2 = null, hash2 = null, q2 = null, legacy = null, via = null, d1 = null }) {
    hash = typeof hash === "string" && HASH_RE.test(hash) ? hash.toLowerCase() : null;
    const decision = { md5, hash, label, kind, at: liveDay() };
    if (typeof hash2 === "string" && HASH_RE.test(hash2)) decision.hash2 = hash2.toLowerCase();
    if (Number.isFinite(q2)) decision.q2 = q2;
    if (typeof legacy === "string" && HASH_RE.test(legacy)) decision.legacy = legacy.toLowerCase();
    if (via) decision.via = via;
    if (Number.isFinite(d1)) decision.d1 = d1;
    const key = decisionKey(decision);
    if (!key) return null;
    const t = img && (thumbUrl(img) || "").match(/i\.4cdn\.org\/(\w+)\/(\d+)s\.jpg/);
    if (t) Object.assign(decision, { board: t[1], tim: Number(t[2]) });
    if (matched && HASH_RE.test(matched)) decision.matched = matched.toLowerCase(); // the old hash an un-filtered image matched
    if (matched2 && HASH_RE.test(matched2)) decision.matched2 = matched2.toLowerCase(); // the new hash it matched
    updateStoredList("liveDecisions", l => l.filter(d => decisionKey(d) !== key).concat(decision).slice(-5000));
    clearTimeout(liveFlushTimer);
    liveFlushTimer = setTimeout(flushLiveDecisions, 20000);
    return key;
}
// Undo (of the hide button): withdraw the decision. A withdrawal (label null) is saved even when the
// decision itself hadn't been saved yet, since another tab may be saving it right now.
function liveRetract(key, md5 = null, hash = null) {
    if (!key) return;
    if (!md5 && !hash) [md5, hash] = HASH_RE.test(key) ? [null, key] : [key, null]; // the MD5 (base64), else the hash
    liveWithdraw({ md5, hash: hash && HASH_RE.test(hash) ? hash.toLowerCase() : null });
}
// A withdrawal (label null) of the decision on the same thing as `d`.
function liveWithdraw(d) {
    const w = { ...d, label: null, at: liveDay() }, key = decisionKey(w);
    if (!key) return;
    updateStoredList("liveDecisions", l => l.filter(x => decisionKey(x) !== key).concat(w).slice(-5000));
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
                    else if (existing && existing.sha && existing.size > 0) doc = await ghRequest("GET", `${path}?ref=main`, { raw: true, timeout: 60000 }); // over 1 MB
                    if (!doc || !Array.isArray(doc.decisions)) throw new Error(`${path} isn't a decisions file; not overwriting it`);
                    const keys = new Set(list.map(decisionKey));
                    doc.decisions = doc.decisions.filter(d => !keys.has(decisionKey(d))).concat(list);
                    await ghRequest("PUT", path, { body: {
                        message: `Browser decisions ${day}: ${list.filter(d => d.label === 1).length} filter, ${list.filter(d => d.label === 0).length} don't` +
                            (list.some(d => d.label == null) ? `, ${list.filter(d => d.label == null).length} withdrawn` : ""),
                        content: btoa(unescape(encodeURIComponent(JSON.stringify(doc)))), branch: "main",
                        ...(existing && existing.sha ? { sha: existing.sha } : {})
                    } });
                    // Drop what was saved, unless it changed meanwhile (a newer decision on the same image).
                    const saved = new Set(list.map(d => decisionKey(d) + "|" + d.label + "|" + d.at));
                    updateStoredList("liveDecisions", l => l.filter(d => !saved.has(decisionKey(d) + "|" + d.label + "|" + d.at)));
                    log(`Saved ${list.length} decision(s) to ${path}`);
                    break;
                } catch (e) {
                    const delay = retryDelayFor(e, attempt);
                    if (delay == null) throw e;
                    await sleep(delay);
                }
            }
        }
    } catch (e) {
        warn("Couldn't save your decisions yet (kept for later):", e.message);
    } finally {
        liveFlushing = false;
    }
}

// The new list and the moves: lists/hashes2.txt, lists/transferred.txt ("old hash new hash" per line) and
// the repository's progress (transfers/progress.json). An old hash leaves your list once its new hash is on
// your new list (or you took that new hash off). The new hashes of old hashes you took off on this device,
// and new hashes you took off, aren't added. Not there yet (404): the repository hasn't started the move.
async function syncNewList(base, serverLegacy) {
    const get = async name => {
        const r = await gmGet(base + name, { type: "text", timeout: 60000 });
        if (r.status === 404) return null;
        if (r.status !== 200) throw new Error(`${name}: HTTP ${r.status}`);
        return r.text || "";
    };
    const [t2, tt, tp] = await Promise.all([get("lists/hashes2.txt"), get("lists/transferred.txt"), get("transfers/progress.json").catch(() => null)]);
    const st = GM_getValue("listSync", {});
    if (t2 == null || tt == null) { GM_setValue("listSync", { ...st, progress: null }); return; }
    const pairs = new Map();
    for (const line of tt.split("\n")) {
        const [L, h2] = line.trim().toLowerCase().split(/\s+/);
        if (HASH_RE.test(L || "") && HASH_RE.test(h2 || "")) pairs.set(L, h2);
    }
    const removedOld = storedSet("removedHashes"), removed2 = storedSet("removedHashes2");
    const skip = new Set([...pairs].filter(([L]) => removedOld.has(L)).map(([, h2]) => h2));
    const server2 = validHashes(t2.split(/\s+/));
    const added2 = addToList2(server2.filter(h => !removed2.has(h) && !skip.has(h)));
    const list2 = new Set(readStoredList2());
    const leaving = readStoredList().filter(L => pairs.has(L) && (list2.has(pairs.get(L)) || removed2.has(pairs.get(L))));
    if (leaving.length) removeFromList(leaving);
    // Your own × hashes keep their "no pop-up" mark in their new form.
    const manual = storedSet("manualHashes");
    const manual2 = leaving.filter(L => manual.has(L)).map(L => pairs.get(L)).filter(h => !manual.has(h));
    if (manual2.length) updateStoredList("manualHashes", l => l.concat(manual2).slice(-20000));
    // Old hashes only this browser has (on neither of the repository's lists): the collector can't look for
    // their images, so they move only with Transfer here, unless you send them (settings).
    let localOnly = st.localOnly || [];
    if (serverLegacy) localOnly = readStoredList().filter(L => !serverLegacy.has(L) && !pairs.has(L)).slice(0, 5000);
    let progress = null;
    try { progress = tp ? JSON.parse(tp) : null; } catch (e) { /* shown as not available */ }
    GM_setValue("listSync", { ...st, at2: Date.now(), size2: server2.length, added2: (st.added2 || 0) + added2, moved: (st.moved || 0) + leaving.length, progress, localOnly });
    if (added2 || leaving.length) {
        recheckPage();
        log(`List sync: ${added2} new hashes added (your new list ${list2.size}); ${leaving.length} old hashes moved to the new hash and left your list (${readStoredList().length} old hashes left)`);
    }
}
function transferText() {
    const st = GM_getValue("listSync", {}), p = st.progress;
    const mine = `This browser: ${readStoredList2().length} new hashes; ${readStoredList().length} old hashes not moved yet` +
        (st.localOnly?.length ? `, ${st.localOnly.length} of them not in the repository (it can't look for their images)` : "") + ".";
    if (!p) return `Move to the new hash: ${st.at2 ? "not started in the repository yet" : "not synced yet"}. ${mine}`;
    const by = p.movedBy || {};
    const parts = [["known", "their own image"], ["md5list", "your MD5 list"], ["approved", "your OK"], ["browser", "Transfer in a browser"]]
        .filter(([k]) => by[k]).map(([k, t]) => `${by[k]} by ${t}`);
    return `Move to the new hash (repository, ${new Date(p.at).toLocaleString()}): ${p.moved} of ${p.oldHashes} old hashes moved` + (parts.length ? ` (${parts.join(", ")})` : "") +
        `; ${p.waitingForYou} waiting for your OK; ${p.notSeenYet} not matched by any image yet. ${mine}`;
}
function updateTransferStatus() {
    const el = document.querySelector("#fourfilter-transfer-status");
    if (el) el.textContent = transferText();
    const st = GM_getValue("listSync", {}), b = document.querySelector("#fourfilter-send-local");
    if (b) { const n = (st.localOnly || []).length; b.style.display = n && settings.githubToken ? "" : "none"; b.textContent = `Send those ${n} to the repository`; }
}
// Sends the old hashes only this browser has to the repository's list (as decisions), so the collector
// looks for their images too. The collector doesn't take back a hash you removed in any browser.
function sendLocalOnly() {
    const st = GM_getValue("listSync", {}), list = new Set(readStoredList());
    const send = (st.localOnly || []).filter(h => list.has(h));
    for (const h of send) recordDecision({ hash: h, label: 1, kind: "legacy" });
    GM_setValue("listSync", { ...st, localOnly: [] });
    updateTransferStatus();
    log(`Sending ${send.length} old hashes only this browser had`);
    flushLiveDecisions();
}

// Downloads through the userscript manager (no CORS restrictions).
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

// ------------------------------------------------------------------ list sync
// The collector publishes the whole list as decided so far (lists/hashes.txt on the data branch: accepted
// reviews, data/filters.txt, and the decisions every browser saved). New entries are added to this
// device's list, so a hash accepted or filtered elsewhere is hidden here too, and a fresh install gets the
// whole list. Nothing is removed from yours by the sync, and hashes you took off here stay off.
// The first sync on a list that isn't empty adds nothing: it can't tell hashes you removed before this
// version from ones you never had, so it sets them aside and offers to add them ("Add the N left off").
const LIST_SYNC_MS = 6 * 3600e3;
let listSyncRunning = false;
function listSyncText() {
    const st = GM_getValue("listSync", {});
    if (!settings.syncList && !st.at) return "List sync: off";
    if (st.error) return `List sync: couldn't check (${st.error})`;
    if (!st.at) return "List sync: not run yet";
    return `List sync: checked ${new Date(st.checkedAt || st.at).toLocaleString()}; the repository's list has ${st.size} hashes; ` +
        `${st.added || 0} added to yours since ${new Date(st.since || st.at).toLocaleDateString()}` + (st.leftOff ? `; ${st.leftOff} left off at the first sync` : "");
}
async function syncList({ force = false, takeLeftOff = false } = {}) {
    if (listSyncRunning) return;
    const st = GM_getValue("listSync", {});
    if (!force && Date.now() - (st.checkedAt || 0) < LIST_SYNC_MS) return;
    listSyncRunning = true;
    const status = () => {
        const el = document.querySelector("#fourfilter-sync-status");
        if (el) el.textContent = listSyncText();
        const b = document.querySelector("#fourfilter-sync-take-left"), s2 = GM_getValue("listSync", {});
        if (b) { b.style.display = s2.leftOff ? "" : "none"; b.textContent = `Add the ${s2.leftOff} left off`; }
        updateTransferStatus();
    };
    const base = `https://raw.githubusercontent.com/${settings.githubRepo || "FC12322221/4filter"}/data/`;
    let serverLegacy = null;
    try {
        const r = await gmGet(base + "lists/hashes.txt", { type: "text", headers: !takeLeftOff && st.etag ? { "If-None-Match": st.etag } : {}, timeout: 60000 });
        if (r.status === 304) GM_setValue("listSync", { ...st, checkedAt: Date.now(), error: null });
        else {
        if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
        // Empty is possible now: the old hashes on it move to the new list (hashes2.txt) over time.
        const server = validHashes((r.text || "").split(/\s+/));
        const local = new Set(readStoredList());
        if (takeLeftOff) {
            const left = new Set(st.leftOffList || []);
            updateStoredList("removedHashes", l => l.filter(h => !left.has(h)));
        }
        const removed = storedSet("removedHashes"), moved = storedSet("movedHashes");
        let add = server.filter(h => !local.has(h) && !removed.has(h) && !moved.has(h)), leftOff = st.leftOff || 0, leftOffList = st.leftOffList || [];
        if (!st.at && local.size) {
            // First sync on an existing list: set the differences aside instead of adding them.
            rememberRemovedHashes(add);
            leftOff = add.length; leftOffList = add; add = [];
            log(`List sync: first sync; ${leftOff} hashes on the repository's list aren't on yours and were left off (you may have removed them)`);
        }
        if (takeLeftOff) { leftOff = 0; leftOffList = []; }
        const etag = ((r.headers || "").match(/^etag:\s*(.*)$/im) || [])[1];
        if (add.length) {
            filteredImageHashes = readStoredList();
            const have = new Set(filteredImageHashes);
            for (const h of add) if (!have.has(h)) { filteredImageHashes.push(h); have.add(h); }
            GM_setValue("filteredImageHashes", filteredImageHashes);
            rebuildHashBinaries();
            recheckPage();
            log(`List sync: added ${add.length} hashes from the repository's list (yours now ${filteredImageHashes.length})`);
        }
        GM_setValue("listSync", { ...st, etag: etag && etag.trim(), at: Date.now(), checkedAt: Date.now(), since: st.since || Date.now(), size: server.length,
            added: (st.added || 0) + add.length, lastAdded: add.length, leftOff, leftOffList, error: null });
        serverLegacy = new Set(server);
        }
        await syncNewList(base, serverLegacy);
    } catch (e) {
        warn("List sync failed:", e.message);
        GM_setValue("listSync", { ...GM_getValue("listSync", {}), checkedAt: Date.now(), error: e.message });
    } finally {
        listSyncRunning = false;
        status();
    }
}

// ------------------------------------------------------------------ 4filter review screen
// Candidates come from the GitHub repo (candidates/<batch>.json). Your decisions go back
// to the repo as feedback/<batch>.json, which the collector and future reviews learn from.
//
// Decisions are first stored locally in a "pending feedback" queue, then uploaded one batch at a
// time. A batch leaves the queue only once GitHub has confirmed it, so a failed or interrupted
// save loses nothing: it is retried from the review screen ("Retry saving") and on the next page load.

// rejected: tiles you rejected. Spot checks (tiles the reviewer passed over, sent to you to measure its
// misses) and held-back checks (a sample of the "not sure" picks held back from you, to measure what
// that misses) are the other way round: rejected unless you click them, kept in checkYes.
// waiting: batches left for the next screen (settings.reviewChunk).
let reviewState = { files: [], items: [], waiting: 0, previewNote: "", rejected: new Set(GM_getValue("reviewRejected", [])), checkYes: new Set(GM_getValue("reviewCheckYes", [])) };
const isRejected = c => c.check ? !reviewState.checkYes.has(c.id) : reviewState.rejected.has(c.id);

// ---- encrypted previews
// The repository is public, so the stored previews are encrypted: "enc1:"/"enc2:" + base64 of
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

// "enc1:" + base64 of the encrypted data URL, or (since 2026-12-25) "enc2:<mime>:" + base64 of the
// encrypted image bytes. Either way the result is a data URL.
async function decryptPreview(s) {
    if (typeof s !== "string") return s;
    const m = s.match(/^enc2:([\w.+-]+\/[\w.+-]+):/);
    if (!s.startsWith("enc1:") && !m) return s;
    const bytes = Uint8Array.from(atob(s.slice(m ? m[0].length : 5)), ch => ch.charCodeAt(0));
    const key = await getFilterKey();
    const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(4, 16) }, key, bytes.slice(16)));
    if (!m) return new TextDecoder().decode(plain);
    let bin = "";
    for (let i = 0; i < plain.length; i += 0x8000) bin += String.fromCharCode.apply(null, plain.subarray(i, i + 0x8000));
    return `data:${m[1]};base64,${btoa(bin)}`;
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

// The .json files in some top-level folders of main. The contents API lists at most 1,000 files per
// folder (candidates/ passes that within weeks, and the newest batches would silently drop off the end);
// the git trees API has no such cap (100,000 entries).
async function listRepoDirs(dirs) {
    const root = await ghRequest("GET", "git/trees/main");
    const out = {};
    await Promise.all(dirs.map(async d => {
        const e = root && Array.isArray(root.tree) ? root.tree.find(t => t.path === d && t.type === "tree") : null;
        const t = e ? await ghRequest("GET", `git/trees/${e.sha}`) : null;
        if (t && t.truncated) warn(`GitHub cut the listing of ${d}/ short; some batches may be missing`);
        out[d] = t && Array.isArray(t.tree) ? t.tree.filter(x => x.type === "blob" && x.path.endsWith(".json")).map(x => ({ name: x.path, sha: x.sha, size: x.size })) : [];
    }));
    return out;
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

// Several batches' decisions as one commit (git data API): 5 requests whatever the number of batches,
// instead of 2 per batch, and one commit (and one guard run) instead of one per batch.
async function saveFeedbackInOneCommit(entries, report) {
    const files = entries.map(e => ({ path: `feedback/${e.name}`, mode: "100644", type: "blob", content: JSON.stringify(e.fb, null, 1) }));
    const acc = entries.reduce((n, e) => n + e.fb.accepted.length, 0), rej = entries.reduce((n, e) => n + e.fb.rejected.length, 0);
    const message = `Feedback for ${entries.length} batches (${entries[0].batch} … ${entries[entries.length - 1].batch}): ${acc} accepted, ${rej} rejected`;
    for (let attempt = 1; ; attempt++) {
        try {
            const ref = await ghRequest("GET", "git/ref/heads/main");
            const head = ref && ref.object && ref.object.sha;
            if (!head) throw new Error("couldn't read main's latest commit"); // then: one batch at a time
            const commit = await ghRequest("GET", `git/commits/${head}`);
            const tree = await ghRequest("POST", "git/trees", { body: { base_tree: commit.tree.sha, tree: files } });
            if (tree.sha === commit.tree.sha) return "already saved";
            const next = await ghRequest("POST", "git/commits", { body: { message, tree: tree.sha, parents: [head] } });
            await ghRequest("PATCH", "git/refs/heads/main", { body: { sha: next.sha, force: false } }); // 422 if main moved meanwhile: retried
            return "saved";
        } catch (e) {
            const delay = retryDelayFor(e, attempt);
            if (delay == null) throw e;
            report(`Saving: ${e.message}. Retrying in ${Math.round(delay / 1000)} s…`);
            await sleep(delay);
        }
    }
}

// Upload everything in the pending queue: several batches as one commit, else (or if that fails) one
// batch at a time. Only one upload runs at once.
let feedbackFlush = null;
function flushPendingFeedback(report = () => {}) {
    if (!feedbackFlush) {
        feedbackFlush = doFlushPendingFeedback(report)
            .catch(e => { logError("Saving feedback failed unexpectedly:", e); return { saved: 0, already: 0, failed: [{ batch: "all", message: e.message }] }; })
            .finally(() => { feedbackFlush = null; forgetPendingList(); updateRetryButton(); updateReviewBadge(); });
    }
    return feedbackFlush;
}

async function doFlushPendingFeedback(report) {
    const queue = loadPendingFeedback();
    const result = { saved: 0, already: 0, failed: [] };
    if (!queue.length) return result;
    const t0 = performance.now();
    log(`Saving decisions for ${queue.length} batch(es): ${queue.map(q => q.batch).join(", ")}`);
    if (queue.length > 1) {
        report(`Saving your decisions to GitHub (${queue.length} batches in one commit)…`);
        try {
            const outcome = await saveFeedbackInOneCommit(queue, report);
            const names = new Set(queue.map(q => q.name));
            storePendingFeedback(loadPendingFeedback().filter(q => !names.has(q.name)));
            if (outcome === "saved") result.saved = queue.length; else result.already = queue.length;
            log(`Saved ${queue.length} batches in one commit (${outcome}) in ${Math.round(performance.now() - t0)} ms`);
            return result;
        } catch (e) {
            if (e.fatal || [401, 403, 404].includes(e.status) && !isRateLimit(e)) {
                logError(`Saving in one commit failed: ${e.message}`);
                queue.forEach(q => result.failed.push({ batch: q.batch, message: explainGitHubError(e) }));
                return result;
            }
            warn(`Saving in one commit failed (${e.message}); saving the batches one at a time instead`);
        }
    }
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
// Every page load updates the badge, so its answer is kept for a few minutes rather than asking GitHub
// each time; the review screen always asks.
const REVIEW_LIST_MAX_AGE_MS = 10 * 60e3;
async function pendingBatchFiles({ fresh = false } = {}) {
    const queued = new Set(loadPendingFeedback().map(q => q.name));
    const cached = GM_getValue("reviewPendingCache", null);
    if (!fresh && cached && cached.repo === settings.githubRepo && Date.now() - cached.at < REVIEW_LIST_MAX_AGE_MS && Array.isArray(cached.files))
        return cached.files.filter(f => !queued.has(f.name));
    const listing = await listRepoDirs(["candidates", "feedback"]);
    const done = new Set(listing.feedback.map(f => f.name));
    const files = listing.candidates.filter(f => !done.has(f.name)).map(f => ({ name: f.name }));
    GM_setValue("reviewPendingCache", { at: Date.now(), repo: settings.githubRepo, files });
    return files.filter(f => !queued.has(f.name));
}
const forgetPendingList = () => GM_setValue("reviewPendingCache", null);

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
    const nextBtn = dlg.querySelector("#fourfilter-review-next");
    if (nextBtn) nextBtn.style.display = "none";
    if (!dlg.open) dlg.showModal(); // "Next batches" reloads it while it's open
    try {
        // Oldest batches first (a batch's name is the time it was made), whole batches only, until the
        // next would go over settings.reviewChunk images (always at least one): with a backlog you work
        // through it a screen at a time, and Accept saves just what's on the screen.
        const files = (await pendingBatchFiles({ fresh: true })).slice().sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
        const cap = Math.max(0, parseInt(settings.reviewChunk, 10) || 0);
        log(`Review: ${files.length} batch(es) waiting: ${files.map(f => f.name).join(", ") || "none"}; at most ${cap || "all"} images at a time`);
        // Clicks are kept per tile until their batch is saved; drop those whose batch is no longer
        // waiting (decided on another device).
        const stem = s => s.split("-").slice(0, 2).join("-");
        const live = new Set(files.map(f => stem(f.name.replace(/\.json$/, ""))));
        for (const [set, key] of [[reviewState.rejected, "reviewRejected"], [reviewState.checkYes, "reviewCheckYes"]]) {
            const stale = [...set].filter(id => !live.has(stem(id)));
            if (stale.length) { stale.forEach(id => set.delete(id)); GM_setValue(key, [...set]); }
        }
        reviewState.files = [];
        reviewState.items = [];
        let next = 0, full = false;
        while (next < files.length && !full) {
            const group = files.slice(next, next + (cap ? 4 : files.length));
            next += group.length;
            const docs = await Promise.all(group.map(f => ghRequest("GET", `contents/candidates/${f.name}?ref=main`, { raw: true, timeout: 60000 })));
            for (let i = 0; i < group.length; i++) {
                const b = docs[i];
                if (!b || !Array.isArray(b.candidates)) { warn(`Review: ${group[i].name} vanished or is malformed; skipped.`); continue; }
                if (cap && reviewState.files.length && reviewState.items.length + b.candidates.length > cap) { full = true; break; }
                reviewState.files.push({ name: group[i].name, batch: b.batch });
                b.candidates.forEach(c => reviewState.items.push({ ...c, batch: b.batch }));
            }
        }
        reviewState.waiting = files.length - reviewState.files.length; // left for the next screen (or skipped as malformed)
        if (reviewState.waiting) log(`Review: showing the oldest ${reviewState.files.length} batch(es); ${reviewState.waiting} wait for the next screen`);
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
        // The doubtful ones first: you rejected about a quarter of the picks marked "not sure" and about
        // 1 in 40 of the others. Within each group, lowest model score first (batches since 2026-12-25
        // carry the score), else the batch's own order.
        reviewState.items = reviewState.items.map((c, i) => [c, i])
            .sort(([a, i], [b, j]) => reviewRank(a) - reviewRank(b) || (a.score ?? 2) - (b.score ?? 2) || i - j)
            .map(([c]) => c);
        log(`Review: ${reviewState.items.length} candidates loaded, ${reviewState.rejected.size} rejections remembered from earlier`);
        renderReview();
    } catch (e) {
        logError("Review: loading candidates failed:", e);
        setReviewStatus(explainGitHubError(e), true);
    }
}

// Archives that keep full-size images, by board: each archive's "files" list in 4chan X's
// src/Archive/archives.json (github.com/ccd0/4chan-x, the list 4chan X itself redirects with), copied
// 2026-12-28. The 4plebs credits page (archive.4plebs.org/_/articles/credits/) points to the same
// archives but was last updated in 2017 and still lists dead ones. Every archive here serves
// https://<domain>/<board>/full_image/<tim><ext> (the URL 4chan X builds), which redirects to the image.
// Order within a board: the order of that list. Plain <img> loads, so no @connect is needed.
const FULL_IMAGE_ARCHIVES = {
    "archive.4plebs.org": ["adv", "f", "hr", "mlpol", "mo", "o", "pol", "s4s", "sp", "tg", "trv", "tv", "x"],
    "warosu.org": ["3", "biz", "cgl", "ck", "diy", "fa", "ic", "jp", "lit", "sci", "vr", "vt"],
    "desuarchive.org": ["a", "aco", "an", "c", "cgl", "co", "d", "fit", "g", "his", "int", "k", "m", "mlp", "mu", "q", "qa", "r9k", "tg", "trash", "vr"],
    "boards.fireden.net": ["cm", "co", "ic", "sci", "vip", "y"],
    "arch.b4k.dev": ["qb", "v", "vg", "vm", "vmg", "vp", "vrpg", "vst"],
    "archived.moe": ["can", "cock", "con", "fap", "fitlit", "gd", "mlpol", "mo", "mtv", "outsoc", "po", "q", "qb", "qst", "spa", "vint", "vip"],
    "thebarchive.com": ["b", "bant"],
    "archiveofsins.com": ["h", "hc", "hm", "i", "lgbt", "r", "s", "soc", "t", "u"],
    "archive.palanq.win": ["bant", "c", "e", "i", "n", "news", "out", "p", "pw", "qst", "toy", "vip", "vp", "vt", "w", "wg", "wsr"],
    "eientei.xyz": ["3", "i", "sci", "xs"]
};
const archiveFullImageUrls = (board, tim, ext) => Object.entries(FULL_IMAGE_ARCHIVES)
    .filter(([, boards]) => boards.includes(board))
    .map(([domain]) => `https://${domain}/${board}/full_image/${tim}${ext}`);

// Large preview while hovering a tile: full image from 4chan, else from an archive that keeps full
// images for that board, else 4chan's thumbnail, else the stored preview. With no extension known (old
// hashes waiting from before 2.12), the image extensions are tried in turn. c.full: an archive's own link
// to the full image (old hashes found on an archive by MD5). caption: overrides the default caption.
const IMAGE_EXT_RE = /^\.(jpe?g|png|gif|webp)$/i;
function showReviewHover(c, boxSelector = "#fourfilter-review-hover", caption = null) {
    const box = document.querySelector(boxSelector);
    if (!box) return;
    const img = box.querySelector("img");
    const sources = [];
    if (c.full) sources.push(c.full);
    if (c.board && c.tim) {
        const exts = c.ext ? (IMAGE_EXT_RE.test(c.ext) ? [c.ext] : []) : [".jpg", ".png", ".gif", ".webp"];
        for (const ext of exts) sources.push(`https://i.4cdn.org/${c.board}/${c.tim}${ext}`);
        for (const ext of exts.slice(0, 2)) sources.push(...archiveFullImageUrls(c.board, c.tim, ext));
        sources.push(`https://i.4cdn.org/${c.board}/${c.tim}s.jpg`);
    }
    if (c.preview) sources.push(c.preview);
    if (!sources.length) return;
    let i = 0;
    img.onerror = () => { if (++i < sources.length) img.src = sources[i]; };
    img.src = sources[0];
    box.querySelector(".fourfilter-hover-caption").textContent = caption ??
        (`/${c.board}/ thread ${c.thread}` + (c.ext && !IMAGE_EXT_RE.test(c.ext) ? ` (${c.ext} video: showing thumbnail)` : "") + (c.unsure ? " · not sure" : ""));
    box.style.display = "block";
}

function hideReviewHover() {
    clearTimeout(reviewHoverTimer);
    for (const box of document.querySelectorAll("#fourfilter-review-hover, #fourfilter-transfer-hover")) {
        box.style.display = "none"; box.querySelector("img").removeAttribute("src");
    }
}

let reviewHoverTimer = null;
const reviewRank = c => c.unsure ? 0 : c.check ? 2 : 1; // not sure, picked, spot checks
function reviewTileTitle(c) {
    const why = c.model ? `The reviewer passed over this one, but the model is fairly sure (score ${Number(c.score).toFixed(2)}). `
        : c.unsure ? "Not sure. " : "";
    const onOff = isRejected(c) ? "Left off your list; click if it IS pepe/wojak" : "You said it IS pepe/wojak; click to undo";
    if (c.held) return `Held back: the reviewer wasn't sure and the model scores it ${c.score != null ? Number(c.score).toFixed(2) : "low"}; a sample of these is shown to measure what holding them back misses. ${onOff}. /${c.board}/ thread ${c.thread}`;
    if (c.check) return `Spot check: the reviewer passed over this one. ${onOff}. /${c.board}/ thread ${c.thread}`;
    return why + "Click to " + (reviewState.rejected.has(c.id) ? "un-reject" : "reject") + `. /${c.board}/ thread ${c.thread}` +
        (c.score != null ? ` · model score ${Number(c.score).toFixed(3)}` : "");
}
function renderReview() {
    const dlg = document.querySelector("#fourfilter-review-dialog");
    const grid = dlg.querySelector("#fourfilter-review-grid");
    grid.textContent = "";
    hideReviewHover();
    const groups = [
        ["Not sure: look at these closely", c => c.unsure],
        ["Picked", c => !c.unsure && !c.check],
        ["Spot checks: the reviewer passed over these. They're left off your list unless you click one that IS pepe/wojak", c => c.check && !c.held],
        ["Held back: a sample of the \"not sure\" picks the model doubts, which you've mostly rejected. Left off your list unless you click one that IS pepe/wojak", c => c.held]
    ].map(([label, test]) => [label, reviewState.items.filter(test)]).filter(([, items]) => items.length);
    for (const [label, items] of groups) {
        if (groups.length > 1) {
            const h = document.createElement("div");
            h.className = "fourfilter-review-group";
            h.textContent = `${label} (${items.length})`;
            grid.appendChild(h);
        }
        for (const c of items) grid.appendChild(reviewTile(c));
    }
    updateReviewCounts();
}
function reviewTile(c) {
        const tile = document.createElement("div");
        tile.className = "fourfilter-tile" + (isRejected(c) ? " rejected" : "") + (c.unsure ? " unsure" : "") + (c.check ? " check" : "");
        tile.title = reviewTileTitle(c);
        const img = document.createElement("img");
        // Real 4chan thumbnail while it still exists; the stored preview otherwise.
        const fallback = c.preview || "";
        img.src = c.tim ? `https://i.4cdn.org/${c.board}/${c.tim}s.jpg` : fallback;
        img.addEventListener("error", () => { if (fallback && img.src !== fallback) img.src = fallback; }, { once: true });
        img.loading = "lazy";
        tile.appendChild(img);
        tile.addEventListener("mouseenter", () => { clearTimeout(reviewHoverTimer); reviewHoverTimer = setTimeout(() => showReviewHover(c), 150); });
        tile.addEventListener("mouseleave", hideReviewHover);
        if (c.unsure) {
            const q = document.createElement("span");
            q.className = "fourfilter-q";
            q.textContent = "?";
            tile.appendChild(q);
        }
        if (c.check) {
            const k = document.createElement("span");
            k.className = "fourfilter-c";
            k.textContent = c.held ? "held" : "check";
            tile.appendChild(k);
        }
        if (c.model) {
            const m = document.createElement("span");
            m.className = "fourfilter-m";
            m.textContent = "model";
            tile.appendChild(m);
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
            const set = c.check ? reviewState.checkYes : reviewState.rejected;
            if (set.has(c.id)) set.delete(c.id); else set.add(c.id);
            GM_setValue(c.check ? "reviewCheckYes" : "reviewRejected", [...set]);
            tile.classList.toggle("rejected", isRejected(c));
            tile.title = reviewTileTitle(c);
            updateReviewCounts();
        });
        return tile;
}
function updateReviewCounts() {
    const dlg = document.querySelector("#fourfilter-review-dialog");
    const total = reviewState.items.length;
    const rej = reviewState.items.filter(isRejected).length;
    const unsure = reviewState.items.filter(c => c.unsure).length, checks = reviewState.items.filter(c => c.check && !c.held).length;
    const held = reviewState.items.filter(c => c.held).length;
    const unsaved = loadPendingFeedback().length;
    const offUnlessClicked = [checks && `${checks} spot check${checks === 1 ? "" : "s"}`, held && `${held} held back`].filter(Boolean).join(" and ");
    const waiting = reviewState.waiting
        ? ` Oldest ${reviewState.files.length} batch${reviewState.files.length === 1 ? "" : "es"} shown; ${reviewState.waiting} more wait for the next screen.` : "";
    setReviewStatus((total
        ? `${total} candidates (${unsure} marked "?" = not sure` + (offUnlessClicked ? `; ${offUnlessClicked}, left off unless you click them` : "") + `). Click images to reject them; ${rej} rejected.` + waiting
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
        const accepted = reviewState.items.filter(c => !isRejected(c));
        const rejected = reviewState.items.filter(isRejected);
        log(`Accept clicked: ${accepted.length} accepted, ${rejected.length} rejected, across ${reviewState.files.length} batch(es)`);
        setReviewStatus("Adding hashes to your filter list…");

        // 1. Add accepted hashes locally (this is what actually filters). Every one is kept, even when a
        // near-copy is already listed: the collector counts them all as known, so a hash dropped here
        // would leave its neighbourhood neither hidden nor sent for review. The index keeps a larger
        // list cheap.
        // A candidate with a usable new hash goes on the new list (the repository moves its old hash
        // there too, since it knows the image); one without, on the old list.
        const newHashOf = c => typeof c.hash2 === "string" && HASH_RE.test(c.hash2) && (c.q2 == null || c.q2 >= H2_MIN_QUALITY) ? c.hash2.toLowerCase() : null;
        filteredImageHashes = readStoredList();
        const have = new Set(filteredImageHashes), before = filteredImageHashes.length;
        const have2 = new Set(readStoredList2()), add2 = [];
        let covered = 0;
        for (const c of accepted) {
            const h2 = newHashOf(c);
            if (h2) { if (have2.has(h2)) covered++; else { have2.add(h2); add2.push(h2); } continue; }
            const h = typeof c.hash === "string" ? c.hash.trim().toLowerCase() : "";
            if (!HASH_RE.test(h) || have.has(h)) { covered++; continue; }
            have.add(h);
            filteredImageHashes.push(h);
        }
        GM_setValue("filteredImageHashes", filteredImageHashes);
        rebuildHashBinaries();
        const added = filteredImageHashes.length - before + addToList2(add2);
        log(`Step 1: added ${added} hashes (list now ${filteredImageHashes.length}), ${covered} already listed (${since()})`);

        // 2. Hide matching images already on this page.
        let hidden = 0;
        document.querySelectorAll("img[data-fourfilter-ahash]").forEach(img => {
            const post = getPostFromImg(img);
            if (post && !isPostHidden(post) && !isUnfiltered(imageKey(img)) && (findHashMatch(img.getAttribute("data-fourfilter-ahash")) || findHash2Match(attrHash2(img)))) { hidePost(null, post, false); hidden++; }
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
                    rejected: rejected.filter(c => c.batch === f.batch).map(c => ({ id: c.id, hash: c.hash, unsure: !!c.unsure, ...(c.check ? { check: true } : {}), ...(c.held ? { held: true } : {}) }))
                }
            });
        }
        storePendingFeedback(queue);
        log(`Step 3: ${reviewState.files.length} batch(es) of decisions stored locally; uploading`);

        // The decisions are safe in the queue now, so the review screen can be cleared. Only the clicks
        // on these batches are forgotten: clicks on batches that weren't on this screen (a bigger screen
        // earlier) stay for when they come back.
        const done = new Set(reviewState.items.map(c => c.id));
        reviewState.rejected = new Set([...reviewState.rejected].filter(id => !done.has(id)));
        GM_setValue("reviewRejected", [...reviewState.rejected]);
        reviewState.checkYes = new Set([...reviewState.checkYes].filter(id => !done.has(id)));
        GM_setValue("reviewCheckYes", [...reviewState.checkYes]);
        const waiting = reviewState.waiting;
        reviewState.items = [];
        reviewState.files = [];
        reviewState.waiting = 0;
        renderReview();

        summary = `Added ${added} hashes` + (covered ? ` (${covered} were already on your list)` : "") + ` (${hidden} posts on this page hidden).` +
            (waiting ? ` ${waiting} batch${waiting === 1 ? "" : "es"} still waiting: "Next batches" shows the next screen.` : "");
        const nextBtn = dlg.querySelector("#fourfilter-review-next");
        if (nextBtn) nextBtn.style.display = waiting ? "" : "none";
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

// ---- old hashes waiting for your OK (transfers/pending.json on the data branch: one image per old hash,
// written by the collector). Decisions go out with your other browser decisions (feedback/live-<day>.json).
const TRANSFER_SCREEN = 150; // tiles per screen
let transferState = { items: [], ok: new Set(), wrong: new Set(), total: 0 };
const transferKey = t => t.legacy + "|" + t.md5;
function setTransferStatus(text, isError = false) {
    const el = document.querySelector("#fourfilter-transfer-status");
    if (el) { el.textContent = text; el.classList.toggle("error", !!isError); }
}
async function openTransfers() {
    const dlg = document.querySelector("#fourfilter-transfer-dialog");
    if (!dlg) return;
    dlg.querySelector("#fourfilter-transfer-grid").textContent = "";
    setTransferStatus("Loading…");
    if (!dlg.open) dlg.showModal();
    // Decided here already, or no longer on this browser's list: the collector catches up within the hour.
    const decided = storedSet("transferDecided"), mine = new Set(readStoredList()), moved = storedSet("movedHashes");
    const usable = t => HASH_RE.test(t.legacy || "") && HASH_RE.test(t.h2 || "") && !decided.has(transferKey(t)) && !moved.has(t.legacy) && !isUnfilteredTransfer(t);
    // The repository's list (best effort: the ones seen in this browser show even when it can't be loaded).
    let remote = [], remoteNote = "";
    try {
        const url = `https://raw.githubusercontent.com/${settings.githubRepo || "FC12322221/4filter"}/data/transfers/pending.json`;
        const r = await gmGet(url, { type: "text", timeout: 120000 });
        if (r.status === 200) remote = (JSON.parse(r.text || "{}").transfers || []).filter(t => t && usable(t));
        else if (r.status !== 404) throw new Error(`HTTP ${r.status}`);
    } catch (e) {
        logError("Old hashes waiting: loading the repository's list failed:", e);
        remoteNote = ` The repository's list couldn't be loaded (${e.message}); only those seen in this browser are shown.`;
    }
    // Seen in this browser: still on your list, and not already waiting from the repository (one image per old hash).
    const remoteLegacy = new Set(remote.map(t => t.legacy));
    const local = GM_getValue("localTransfers", []).filter(t => t && usable(t) && mine.has(t.legacy) && !remoteLegacy.has(t.legacy))
        .sort((a, b) => (a.d1 ?? 99) - (b.d1 ?? 99));
    const stale = GM_getValue("localTransfers", []).filter(t => !t || !mine.has(t.legacy) || moved.has(t.legacy)).map(t => t && t.legacy);
    if (stale.length) dropLocalTransfers(stale);
    const all = [...local, ...remote];
    if (!all.length) { transferState = { items: [], ok: new Set(), wrong: new Set(), total: 0 }; renderTransfers("Nothing waiting for you." + remoteNote); return; }
    transferState = { items: all.slice(0, TRANSFER_SCREEN), ok: new Set(), wrong: new Set(), total: all.length, local: local.length, notMine: remote.filter(t => !mine.has(t.legacy)).length };
    let undecrypted = 0;
    await Promise.all(transferState.items.map(async t => {
        if (t.local) return; // its preview is a plain copy made on this computer
        try { t.preview = await decryptPreview(t.preview); } catch (e) { t.preview = null; undecrypted++; }
        // Whether the file is on your MD5 list: encrypted in the repository, like the previews.
        try { t.md5list = t.note ? (await decryptPreview(t.note)) === "1" : false; } catch (e) { t.md5list = false; }
        // An archive's full-image link (encrypted: it would show which file of your MD5 list this is).
        try { t.full = t.full ? await decryptPreview(t.full) : null; if (!/^https:\/\//.test(t.full || "")) t.full = null; } catch (e) { t.full = null; }
    }));
    transferState.note = (undecrypted ? ` ${undecrypted} stored preview(s) couldn't be decrypted (passphrase?): those tiles are blank once 4chan's thumbnail is gone.` : "") + remoteNote;
    renderTransfers();
}
function renderTransfers(emptyText = null) {
    const grid = document.querySelector("#fourfilter-transfer-grid");
    if (!grid) return;
    hideReviewHover();
    grid.textContent = "";
    for (const t of transferState.items) grid.appendChild(transferTile(t));
    updateTransferCounts(emptyText);
}
function updateTransferCounts(emptyText = null) {
    const { items, ok, wrong, total } = transferState;
    const save = document.querySelector("#fourfilter-transfer-save");
    if (save) save.disabled = !ok.size && !wrong.size;
    if (!items.length) { setTransferStatus(emptyText || "Nothing waiting for you."); return; }
    setTransferStatus(`${total} old hash${total === 1 ? "" : "es"} waiting` + (transferState.local ? ` (${transferState.local} seen in this browser, shown first)` : "") + (total > items.length ? `, the first ${items.length} shown (closest matches first within each day)` : "") +
        `. Selected to move: ${ok.size}; marked wrong: ${wrong.size}.` + (transferState.note || ""));
}
function transferTile(t) {
    const k = transferKey(t);
    const tile = document.createElement("div");
    tile.className = "fourfilter-tile" + (transferState.ok.has(k) ? " move-ok" : "") + (transferState.wrong.has(k) ? " move-wrong" : "");
    tile.title = `Old hash ${t.legacy.slice(0, 12)}… matched at distance ${t.d1} (/${t.board}/, ${t.at})` + (t.md5list ? "; this file is on your MD5 list" : "") + (t.local ? "; seen in this browser" : "");
    const img = document.createElement("img");
    const fallback = t.preview || "";
    img.src = t.tim ? `https://i.4cdn.org/${t.board}/${t.tim}s.jpg` : fallback;
    img.addEventListener("error", () => { if (fallback && img.src !== fallback) img.src = fallback; }, { once: true });
    img.loading = "lazy";
    tile.appendChild(img);
    const d = document.createElement("span");
    d.className = "fourfilter-d1";
    d.textContent = String(t.d1) + (t.md5list ? " · MD5 list" : "") + (t.local ? " · here" : "");
    tile.appendChild(d);
    const w = document.createElement("button");
    w.type = "button";
    w.className = "fourfilter-wrong";
    w.textContent = "wrong";
    w.title = "Not something this old hash should filter";
    w.addEventListener("click", e => {
        e.stopPropagation();
        if (transferState.wrong.has(k)) transferState.wrong.delete(k); else { transferState.wrong.add(k); transferState.ok.delete(k); }
        tile.classList.toggle("move-wrong", transferState.wrong.has(k));
        tile.classList.toggle("move-ok", transferState.ok.has(k));
        updateTransferCounts();
    });
    tile.appendChild(w);
    if (t.thread && t.post) {
        const link = document.createElement("a");
        link.className = "fourfilter-link";
        link.href = `https://boards.4chan.org/${t.board}/thread/${t.thread}#p${t.post}`;
        link.target = "_blank";
        link.rel = "noopener";
        link.textContent = "↗";
        link.title = "Open the post (thread may have expired)";
        link.addEventListener("click", e => e.stopPropagation());
        tile.appendChild(link);
    }
    const where = t.board ? `/${t.board}/` + (t.thread ? ` thread ${t.thread}` : "") : "found on an archive by MD5";
    const caption = `Old hash distance ${t.d1} · ${where}` + (t.md5list ? " · on your MD5 list" : "") + (t.local ? " · seen here" : "");
    tile.addEventListener("mouseenter", () => { clearTimeout(reviewHoverTimer); reviewHoverTimer = setTimeout(() => showReviewHover(t, "#fourfilter-transfer-hover", caption), 150); });
    tile.addEventListener("mouseleave", hideReviewHover);
    tile.addEventListener("click", () => {
        if (transferState.ok.has(k)) transferState.ok.delete(k); else { transferState.ok.add(k); transferState.wrong.delete(k); }
        tile.classList.toggle("move-ok", transferState.ok.has(k));
        tile.classList.toggle("move-wrong", transferState.wrong.has(k));
        updateTransferCounts();
    });
    return tile;
}
function saveTransfers() {
    const ok = transferState.items.filter(t => transferState.ok.has(transferKey(t)));
    const wrong = transferState.items.filter(t => transferState.wrong.has(transferKey(t)));
    if (!ok.length && !wrong.length) return;
    // This browser at once: the new hashes on, the old hashes off (the repository does the same from the decisions).
    const added = addToList2(ok.map(t => t.h2));
    ok.forEach(t => unRemoveHash2(t.h2));
    removeFromList(ok.map(t => t.legacy));
    rememberMovedHashes(ok.map(t => t.legacy));
    const manual = storedSet("manualHashes");
    const manual2 = ok.filter(t => manual.has(t.legacy) && !manual.has(t.h2)).map(t => t.h2);
    if (manual2.length) updateStoredList("manualHashes", l => l.concat(manual2).slice(-20000));
    for (const t of ok) recordDecision({ kind: "transfer", legacy: t.legacy, hash2: t.h2, q2: t.q2, md5: t.md5, label: 1, via: t.local ? "browser" : "review", d1: t.d1 });
    for (const t of wrong) recordDecision({ kind: "transfer", legacy: t.legacy, md5: t.md5, label: 0, d1: t.d1 });
    updateStoredList("transferDecided", l => [...new Set(l.concat([...ok, ...wrong].map(transferKey)))].slice(-20000));
    // Seen in this browser: off the waiting list once decided (a wrong one waits for its next match).
    const doneLocal = new Set([...ok, ...wrong].filter(t => t.local).map(transferKey));
    if (doneLocal.size) updateStoredList("localTransfers", l => l.filter(x => !doneLocal.has(transferKey(x))));
    recheckPage();
    const done = new Set([...ok, ...wrong].map(transferKey));
    transferState.items = transferState.items.filter(t => !done.has(transferKey(t)));
    transferState.total -= done.size;
    transferState.ok = new Set(); transferState.wrong = new Set();
    renderTransfers(`Moved ${ok.length} old hash${ok.length === 1 ? "" : "es"} (${added} new hashes added); ${wrong.length} marked wrong. Nothing else waiting on this screen.`);
    log(`Old hashes waiting: ${ok.length} moved, ${wrong.length} marked wrong`);
    clearTimeout(liveFlushTimer);
    flushLiveDecisions();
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
            <button type="button" id="fourfilter-review-next" style="display:none">Next batches</button>
            <button type="button" id="fourfilter-review-retry" style="display:none">Retry saving</button>
            <button type="button" id="fourfilter-review-transfers" title="Images that matched an old hash whose own image isn't known: OK them to move those old hashes to the new hash">Old hashes waiting</button>
        </div>
        <div id="fourfilter-review-hover"><img alt=""><div class="fourfilter-hover-caption"></div></div>
    `;
    document.body.appendChild(dlg);
    const tdlg = document.createElement("dialog");
    tdlg.id = "fourfilter-transfer-dialog";
    tdlg.innerHTML = `
        <span class="fourfilter-review-close" title="Close">❌</span>
        <h3>4filter: old hashes waiting to move to the new hash</h3>
        <div id="fourfilter-transfer-help">Each image matched one of your old hashes whose own image isn't known: found by the collector, or while you browsed (marked "here", shown first). Click an image if it's something that old hash should filter: the old hash then moves to the new hash, using this image, and leaves your list. Mark it "wrong" if it isn't: the old hash stays, and its next match is shown instead. Images you don't click wait for next time. The number is the old hash's distance (of 256 bits): at 5 or more, the image is often a different picture from the one the old hash was made from (about half the time, measured on old hashes whose image was known), so moving it can leave copies of that other picture unfiltered until you × one.</div>
        <div id="fourfilter-transfer-status"></div>
        <div id="fourfilter-transfer-grid"></div>
        <div class="fourfilter-review-actions">
            <button type="button" id="fourfilter-transfer-all">Select all not marked wrong</button>
            <button type="button" id="fourfilter-transfer-save">Save</button>
        </div>
        <div id="fourfilter-transfer-hover"><img alt=""><div class="fourfilter-hover-caption"></div></div>
    `;
    document.body.appendChild(tdlg);
    tdlg.querySelector(".fourfilter-review-close").addEventListener("click", () => tdlg.close());
    tdlg.addEventListener("close", hideReviewHover);
    tdlg.querySelector("#fourfilter-transfer-all").addEventListener("click", () => {
        for (const t of transferState.items) if (!transferState.wrong.has(transferKey(t))) transferState.ok.add(transferKey(t));
        renderTransfers();
    });
    tdlg.querySelector("#fourfilter-transfer-save").addEventListener("click", saveTransfers);
    dlg.querySelector("#fourfilter-review-transfers").addEventListener("click", () => { dlg.close(); openTransfers(); });
    dlg.querySelector(".fourfilter-review-close").addEventListener("click", () => dlg.close());
    dlg.addEventListener("close", hideReviewHover);
    dlg.querySelector("#fourfilter-review-accept").addEventListener("click", acceptAllRemaining);
    dlg.querySelector("#fourfilter-review-next").addEventListener("click", openReview);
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

    // Browser decisions not saved yet (the page was left or reloaded first): save them now.
    if (GM_getValue("liveDecisions", []).length && settings.githubRepo && settings.githubToken) setTimeout(flushLiveDecisions, 4000);
    // Decisions left over from an earlier failed or interrupted save: try them again quietly.
    const leftover = loadPendingFeedback().length;
    if (leftover && settings.githubRepo && settings.githubToken) {
        log(`${leftover} batch(es) of decisions from an earlier session haven't reached GitHub; retrying in the background`);
        setTimeout(() => flushPendingFeedback(), 3000);
    }
}

// MD5s sent to 4chan X's filter before: not sent again, so its settings aren't opened (a visible flicker)
// on every page with a match that 4chan X hadn't hidden yet when 4filter looked. Each added line carries
// a timestamp, so the old de-duplication of whole lines never caught a repeat.
function update4chanXFilter(md5s) {
    if (!md5s) return;
    if (!Array.isArray(md5s)) md5s = [md5s];
    const sent = storedSet("sentTo4chanX");
    md5s = [...new Set(md5s.filter(m => m && !sent.has(m)))];
    if (md5s.length === 0) return;
    const timestamp = new Date().toISOString().slice(0, 19).replace("T", " ");
    updateStoredList("sentTo4chanX", l => l.concat(md5s.filter(m => !l.includes(m))).slice(-20000));
    edit4chanXFilter(lines => {
        const add = md5s.filter(m => !lines.some(l => l.includes(`/${m}/`)))
            .map(m => `/${m}/${settings.addTo4chanXFilterNoStub ? ";stub:no;" : ""} # Auto-filtered ${timestamp}`);
        return add.length ? lines.concat(add) : lines;
    });
}

function remove4chanXFilter(md5s) {
    if (!md5s) return;
    if (!Array.isArray(md5s)) md5s = [md5s];
    md5s = md5s.filter(Boolean);
    if (md5s.length === 0) return;
    updateStoredList("sentTo4chanX", l => l.filter(m => !md5s.includes(m)));
    edit4chanXFilter(lines => lines.filter(line => !md5s.some(m => line.includes(`/${m}/`))));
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

// One shared canvas for all images, set up for frequent pixel reads; a second one, at the thumbnail's own
// size, for the new hash.
let hashCtx = null, hash2Ctx = null;

async function getImageHash(url) {
    if (!url) return null;
    return new Promise((resolve0) => {
        let img = new Image();
        const timer = setTimeout(() => { img.src = ""; resolve0(null); }, 15000);
        const resolve = v => { clearTimeout(timer); resolve0(v); };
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
                // The new hash: the thumbnail drawn at its own size (as the collector does), not shrunk.
                let r = { hash, h2: null, h2m: null, q2: null };
                try {
                    const w = img.naturalWidth, h = img.naturalHeight;
                    if (w > 0 && h > 0 && w * h <= 4e6) {
                        if (!hash2Ctx) hash2Ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
                        const c = hash2Ctx.canvas;
                        if (c.width !== w || c.height !== h) { c.width = w; c.height = h; } else hash2Ctx.clearRect(0, 0, w, h);
                        hash2Ctx.drawImage(img, 0, 0);
                        const x = hash2(hash2Ctx.getImageData(0, 0, w, h).data, w, h);
                        r = { hash, h2: x.hash, h2m: x.mirror, q2: x.quality };
                    }
                } catch (e) {
                    hash2Ctx = null; // the old hash still counts
                }
                resolve(r);
            } catch (e) {
                hashCtx = null; // a failed read can leave the canvas unusable; start fresh next time
                resolve(null);
            }
        };
        img.onerror = () => resolve(null);
        img.src = url;
    });
}

// The new hash: a copy of lib/hash2.mjs's hash2 (the collector's), kept identical (tools/userscript_test
// compares them). A PDQ-style 256-bit hash (after Meta's PDQ): luminance, area-averaged to 64x64, the
// 16x16 lowest non-constant 2D DCT coefficients, each bit = coefficient above their median; `mirror` is
// the hash of the horizontally mirrored image, `quality` (0-100) is low for near-flat images.
function hash2(rgba, w, h) {
    const N = 64, K = 16;
    const Y = new Float64Array(w * h);
    for (let i = 0, p = 0; i < w * h; i++, p += 4) Y[i] = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
    // Area-average to N x N (each output cell is the exact average of the input area it covers).
    const weights = (inN) => {
        const scale = inN / N, out = [];
        for (let o = 0; o < N; o++) {
            const s = o * scale, e = (o + 1) * scale, list = [];
            for (let i = Math.floor(s); i < Math.min(inN, Math.ceil(e)); i++) {
                const wgt = Math.min(e, i + 1) - Math.max(s, i);
                if (wgt > 0) list.push(i, wgt / (e - s));
            }
            out.push(list);
        }
        return out;
    };
    const wx = weights(w), wy = weights(h);
    const rows = new Float64Array(h * N);
    for (let y = 0; y < h; y++) for (let o = 0; o < N; o++) {
        const l = wx[o]; let v = 0;
        for (let k = 0; k < l.length; k += 2) v += Y[y * w + l[k]] * l[k + 1];
        rows[y * N + o] = v;
    }
    const B = new Float64Array(N * N);
    for (let o = 0; o < N; o++) for (let x = 0; x < N; x++) {
        const l = wy[o]; let v = 0;
        for (let k = 0; k < l.length; k += 2) v += rows[l[k] * N + x] * l[k + 1];
        B[o * N + x] = v;
    }
    let grad = 0;
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
        if (x + 1 < N) grad += Math.abs(B[y * N + x + 1] - B[y * N + x]);
        if (y + 1 < N) grad += Math.abs(B[(y + 1) * N + x] - B[y * N + x]);
    }
    const quality = Math.min(100, Math.floor(grad / 90));
    // C = D B D^T with D[i][j] = sqrt(2/N) cos(pi (i+1)(2j+1) / 2N): frequencies 1..16, no constant term.
    const D = new Float64Array(K * N);
    for (let i = 0; i < K; i++) for (let j = 0; j < N; j++) D[i * N + j] = Math.sqrt(2 / N) * Math.cos(Math.PI * (i + 1) * (2 * j + 1) / (2 * N));
    const T = new Float64Array(K * N); // D B
    for (let i = 0; i < K; i++) for (let x = 0; x < N; x++) { let v = 0; for (let j = 0; j < N; j++) v += D[i * N + j] * B[j * N + x]; T[i * N + x] = v; }
    const C = new Float64Array(K * K); // (D B) D^T: C[v][u], v vertical, u horizontal frequency index
    for (let v = 0; v < K; v++) for (let u = 0; u < K; u++) { let s = 0; for (let x = 0; x < N; x++) s += T[v * N + x] * D[u * N + x]; C[v * K + u] = s; }
    const bits = c => {
        const sorted = Array.from(c).sort((a, b) => a - b), med = (sorted[127] + sorted[128]) / 2;
        let hex = '';
        for (let i = 0; i < 256; i += 4) hex += ((c[i] > med) << 3 | (c[i + 1] > med) << 2 | (c[i + 2] > med) << 1 | (c[i + 3] > med)).toString(16);
        return hex;
    };
    const M = Float64Array.from(C, (val, idx) => (idx % K) % 2 === 0 ? -val : val); // u = 0 is frequency 1 (odd)
    return { hash: bits(C), mirror: bits(M), quality };
}

function hexToWords(hex) {
    if (typeof hex !== "string" || !hex.length || hex.length % 8) return null;
    const w = new Uint32Array(hex.length / 8);
    for (let i = 0; i < hex.length; i++) {
        const c = hex.charCodeAt(i);
        const v = c >= 48 && c <= 57 ? c - 48 : c >= 97 && c <= 102 ? c - 87 : c >= 65 && c <= 70 ? c - 55 : -1;
        if (v < 0) return null;
        w[i >> 3] = ((w[i >> 3] << 4) | v) >>> 0;
    }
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
