// End-to-end test of the userscript's live model in Chromium, with no network: a mock 4chan thread,
// a stand-in for the userscript manager's GM_* functions (GM_xmlhttpRequest answered here in Node,
// like a manager would bypass CORS), and stand-ins for GitHub, Hugging Face and jsDelivr.
//   python3 tools/live_test/make_fixture.py /tmp/lt && node tools/live_test/run.mjs /tmp/lt
// Checks: the browser's scores equal Python's (server preprocessing + onnxruntime), blur/hide follow
// the thresholds, ✓ and ✗ do what they say and are saved as feedback/live-<day>.json in the format
// model/live_export.py reads, files are cached between page loads, and the hash list still wins.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright'); // the repo's own dependency, or a global install

const FIX = path.resolve(process.argv[2] || '/tmp/lt');
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const ORT = fs.readFileSync(path.join(ROOT, 'userscript/vendor/ort-1.31.1-wasm-classic.js'), 'utf8');
const USERSCRIPT = fs.readFileSync(path.join(ROOT, 'userscript/4filter.user.js'), 'utf8');
const WASM = process.env.ORT_WASM || path.join(ROOT, 'node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm');
const expected = JSON.parse(fs.readFileSync(path.join(FIX, 'expected.json'), 'utf8'));
const N = expected.scores.length;
let failures = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures++; };

// ---- fake servers (answer GM_xmlhttpRequest calls made by the userscript)
const hits = {};
const feedbackFiles = {};
const fake = { classifier: 'model.json', badEncoder: false, list: null }; // what the fake servers hand out
const repoFiles = {};                                            // the fake repo's main: path -> text
const git = { head: 'c0', trees: [], commits: [], puts: [] };
function serve(method, url, headers, body) {
    const u = new URL(url);
    hits[u.pathname] = (hits[u.pathname] || 0) + 1;
    if (u.host === 'raw.githubusercontent.com' && u.pathname === '/FC12322221/4filter/data/live/model.json') {
        const etag = `"${fake.classifier}"`;
        if (headers && headers['If-None-Match'] === etag) return { status: 304, headers: { etag } };
        return { status: 200, headers: { etag }, body: fs.readFileSync(path.join(FIX, fake.classifier)) };
    }
    if (u.host === 'raw.githubusercontent.com' && u.pathname === '/FC12322221/4filter/main/userscript/vendor/ort-1.31.1-wasm-classic.js') return { status: 200, body: Buffer.from(ORT) };
    if (u.host === 'raw.githubusercontent.com' && u.pathname === '/FC12322221/4filter/data/lists/hashes.txt') {
        if (fake.list == null) return { status: 404, body: Buffer.from('404: Not Found') };
        const etag = '"l' + fake.list.length + '"';
        if (headers && headers['If-None-Match'] === etag) return { status: 304, headers: { etag } };
        return { status: 200, headers: { etag }, body: Buffer.from(fake.list) };
    }
    if (u.host === 'cdn.jsdelivr.net' && u.pathname.endsWith('/ort-wasm-simd-threaded.wasm')) return { status: 200, body: fs.readFileSync(WASM) };
    if (u.host === 'huggingface.co' && u.pathname.endsWith('/vision_model.onnx')) {
        const b = Buffer.from(fs.readFileSync(path.join(FIX, 'encoder.onnx')));
        if (fake.badEncoder) b[b.length - 1] ^= 1;
        return { status: 200, body: b };
    }
    if (u.host === 'api.github.com') {
        const api = u.pathname.replace(/^\/repos\/FC12322221\/4filter\//, '');
        const json = (v, status = 200) => ({ status, body: Buffer.from(JSON.stringify(v)) });
        // Folder listings through the git trees API (the contents API stops at 1,000 files).
        if (api === 'git/trees/main' && method === 'GET') return json({ tree: ['candidates', 'feedback'].map(d => ({ path: d, type: 'tree', sha: 'tree-' + d })) });
        const sub = api.match(/^git\/trees\/tree-(candidates|feedback)$/);
        if (sub) return json({ truncated: false, tree: Object.keys(repoFiles).filter(f => f.startsWith(sub[1] + '/')).map(f => ({ path: f.slice(sub[1].length + 1), type: 'blob', sha: 'b', size: repoFiles[f].length })) });
        // One commit for several files: ref -> commit -> tree (inline contents) -> commit -> ref.
        if (api === 'git/ref/heads/main' && method === 'GET') return json({ object: { sha: git.head } });
        if (api.startsWith('git/commits/') && method === 'GET') return json({ sha: git.head, tree: { sha: 'tree-of-' + git.head } });
        if (api === 'git/trees' && method === 'POST') { const b = JSON.parse(body); git.trees.push(b); return json({ sha: 'tree' + git.trees.length }, 201); }
        if (api === 'git/commits' && method === 'POST') { const b = JSON.parse(body); git.commits.push(b); return json({ sha: 'commit' + git.commits.length }, 201); }
        if (api === 'git/refs/heads/main' && method === 'PATCH') {
            const b = JSON.parse(body), c = git.commits[Number(b.sha.slice(6)) - 1], t = c && git.trees[Number(c.tree.slice(4)) - 1];
            if (!t) return json({ message: 'Reference update failed' }, 422);
            for (const f of t.tree) repoFiles[f.path] = f.content;
            git.head = b.sha;
            return json({ object: { sha: b.sha } });
        }
        const m = api.match(/^contents\/(.*)$/);
        const file = m && m[1];
        if (file === 'candidates' || file === 'feedback') return { status: 200, body: Buffer.from('[]') };
        if (file && file in repoFiles && method === 'GET') {
            const raw = /raw/.test(headers.Accept || '');
            return raw ? { status: 200, body: Buffer.from(repoFiles[file]) } : json({ content: Buffer.from(repoFiles[file]).toString('base64'), sha: 'x', size: repoFiles[file].length });
        }
        if (file && file.startsWith('feedback/') && !file.startsWith('feedback/live-') && method === 'PUT') {
            const b = JSON.parse(body);
            repoFiles[file] = Buffer.from(b.content, 'base64').toString('utf8');
            git.puts.push(file);
            return json({}, 201);
        }
        if (file && file.startsWith('feedback/live-')) {
            if (method === 'GET') {
                const f = feedbackFiles[file];
                return f ? { status: 200, body: Buffer.from(JSON.stringify({ content: f.content, sha: f.sha })) } : { status: 404, body: Buffer.from('{"message":"Not Found"}') };
            }
            if (method === 'PUT') {
                const b = JSON.parse(body);
                feedbackFiles[file] = { content: b.content, sha: 'sha' + Date.now(), message: b.message };
                return { status: 201, body: Buffer.from('{}') };
            }
        }
    }
    return { status: 404, body: Buffer.from('not found') };
}

// ---- the mock thread page
const page4chan = () => `<!doctype html><html><head><title>/pol/</title></head><body>
<div class="navLinks desktop">[<a href="#">Return</a>]</div>
<div class="board"><div class="thread" id="t1">
${expected.scores.map((_, i) => `<div class="postContainer replyContainer" id="pc${1000 + i}"><div class="post reply" id="p${1000 + i}">
  <div class="postInfo desktop"><span class="postNum desktop"><a>No.</a><a>${1000 + i}</a></span></div>
  <div class="file"><a class="fileThumb" href="https://i.4cdn.org/pol/${1000 + i}.jpg"><img src="https://i.4cdn.org/pol/${1000 + i}s.jpg" data-md5="md5-${1000 + i}=="></a></div>
  <blockquote class="postMessage">post ${i}</blockquote></div></div>`).join('\n')}
</div></div></body></html>`;

const GM_SHIM = store => `
(() => {
  const store = ${JSON.stringify(store)};
  window.__gmStore = store;
  window.GM_getValue = (k, d) => k in store ? JSON.parse(JSON.stringify(store[k])) : d;
  window.GM_setValue = (k, v) => { store[k] = JSON.parse(JSON.stringify(v)); };
  window.GM_addValueChangeListener = () => {};
  window.GM_addStyle = css => { const s = document.createElement('style'); s.textContent = css; document.head.appendChild(s); };
  window.GM_xmlhttpRequest = o => {
    window.__nodeXhr({ method: o.method || 'GET', url: o.url, headers: o.headers || {}, body: o.data || null }).then(r => {
      const bin = atob(r.body64 || ''); const bytes = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const text = new TextDecoder().decode(bytes);
      o.onload && o.onload({ status: r.status, response: o.responseType === 'arraybuffer' ? bytes.buffer : text, responseText: text,
                             responseHeaders: Object.entries(r.headers || {}).map(([k, v]) => k + ': ' + v).join('\\r\\n') });
    }, e => o.onerror && o.onerror({ error: String(e) }));
  };
})();`;

async function loadPage(context, store, { noWorker = false } = {}) {
    const page = await context.newPage();
    page.on('console', m => { if (/error|fail/i.test(m.text()) && !/favicon/.test(m.text())) console.log('   [page]', m.text().slice(0, 200)); });
    await page.route('https://boards.4chan.org/**', r => r.fulfill({ status: 200, contentType: 'text/html', body: page4chan() }));
    await page.route('https://i.4cdn.org/**', r => {
        const f = path.join(FIX, path.basename(new URL(r.request().url()).pathname));
        return fs.existsSync(f) ? r.fulfill({ status: 200, contentType: 'image/jpeg', headers: { 'Access-Control-Allow-Origin': '*' }, body: fs.readFileSync(f) }) : r.fulfill({ status: 404 });
    });
    await page.goto('https://boards.4chan.org/pol/thread/1');
    await page.evaluate(GM_SHIM(store));
    // A page whose content security policy refuses workers: new Worker throws, as browsers do then.
    if (noWorker) await page.evaluate(() => { window.Worker = function () { throw new DOMException("refused by the page's content security policy (test)", "SecurityError"); }; });
    await page.evaluate(ORT);          // what @require does
    await page.addScriptTag({ content: USERSCRIPT });
    await page.waitForFunction(n => typeof LIVE !== 'undefined' && (LIVE.state === 'error' || (LIVE.state === 'ready' && !LIVE.running && LIVE.queue.length === 0 && LIVE.judged >= n)), store.__expectJudged ?? 1, { timeout: 120000 });
    return page;
}
const freshContext = async () => {
    const c = await context.browser().newContext();
    await c.exposeBinding('__nodeXhr', (src, req) => {
        const r = serve(req.method, req.url, req.headers, req.body);
        return { status: r.status, headers: r.headers || {}, body64: r.body ? Buffer.from(r.body).toString('base64') : '' };
    });
    return c;
};

const context = await (await chromium.launch()).newContext();
await context.exposeBinding('__nodeXhr', (src, req) => {
    const r = serve(req.method, req.url, req.headers, req.body);
    return { status: r.status, headers: r.headers || {}, body64: r.body ? Buffer.from(r.body).toString('base64') : '' };
});

// ---- run 1: blur mode
let store = { settings: { liveMode: 'blur', githubRepo: 'FC12322221/4filter', githubToken: 'test-token', showNewFilterPopup: true }, __expectJudged: N };
let page = await loadPage(context, store);
const state1 = await page.evaluate(() => ({ state: LIVE.state, error: LIVE.error, judged: LIVE.judged, status: liveStatusText(), engine: LIVE.engine && LIVE.engine.kind }));
check(state1.state === 'ready', `live model ready (${state1.status}${state1.error ? '; ' + state1.error : ''})`);
check(state1.engine === 'worker', `the image model ran in a background worker (${state1.engine})`);
const got = await page.evaluate(() => [...document.querySelectorAll('a.fileThumb > img')].map(i => ({ p: Number(i.getAttribute('data-fourfilter-live')), blurred: i.classList.contains('fourfilter-live-blurred') })));
const gap = Math.max(...got.map((g, i) => Math.abs(g.p - expected.scores[i])));
check(gap < 2e-3, `browser scores equal Python's (largest difference ${gap.toExponential(2)}; scores are written with 3 decimals)`);
const wantBlur = expected.scores.map(p => p >= expected.blur);
check(got.every((g, i) => g.blurred === wantBlur[i]), `blurred exactly the ${wantBlur.filter(Boolean).length} images scoring >= blur (${expected.blur.toFixed(3)})`);
check(await page.evaluate(() => document.querySelectorAll('.fourfilter-live-badge').length) === wantBlur.filter(Boolean).length, 'a ✓/✗ badge on each blurred image');
{
    const sel = `#pc${1000 + wantBlur.indexOf(true)} img`;
    const filt = () => page.evaluate(s => getComputedStyle(document.querySelector(s)).filter, sel);
    await page.hover(sel); await page.waitForTimeout(150);
    const early = await filt();
    await page.waitForTimeout(600);
    const rested = await filt();
    await page.mouse.move(0, 0); await page.waitForTimeout(300);
    const left = await filt();
    check(early !== 'none' && rested === 'none' && left !== 'none', `a blurred image shows itself while the pointer rests on it, and blurs again after (${early} → ${rested} → ${left})`);
}
const blurredIdx = wantBlur.map((b, i) => b ? i : -1).filter(i => i >= 0);
const okIdx = blurredIdx[0], noIdx = blurredIdx[1];
await page.click(`#pc${1000 + okIdx} .fourfilter-live-badge .ok`);
await page.click(`#pc${1000 + noIdx} .fourfilter-live-badge .no`);
const after = await page.evaluate(([a, b]) => ({
    okHidden: document.querySelector(`#pc${1000 + a}`).classList.contains('hidden'),
    noBlurred: document.querySelector(`#pc${1000 + b} img`).classList.contains('fourfilter-live-blurred'),
    okHash: document.querySelector(`#pc${1000 + a} img`).getAttribute('data-fourfilter-ahash'),
    list: GM_getValue('filteredImageHashes', []), rejected: GM_getValue('liveRejected', []), pending: GM_getValue('liveDecisions', [])
}), [okIdx, noIdx]);
check(after.okHidden && after.list.includes(after.okHash), '✓ hid the post and put its hash on the list');
check(!after.noBlurred && after.rejected.includes(`md5-${1000 + noIdx}==`), '✗ showed the image and remembered not to flag it again');
check(after.pending.length === 2 && after.pending.map(d => d.label).sort().join() === '0,1', 'both verdicts queued for saving');
await page.evaluate(() => flushLiveDecisions());
const fname = Object.keys(feedbackFiles)[0];
const saved = fname && JSON.parse(Buffer.from(feedbackFiles[fname].content, 'base64').toString('utf8'));
check(!!saved && saved.live === true && saved.decisions.length === 2, `saved to ${fname} (${feedbackFiles[fname]?.message})`);
const cos = saved.decisions.map(d => {
    const q = Buffer.from(d.emb[0], 'base64'); const v = Array.from(new Int8Array(q.buffer, q.byteOffset, q.length), x => x / d.emb[1]);
    const i = Number(d.md5.slice(4, 8)) - 1000, e = expected.embeddings[i];
    const dot = v.reduce((s, x, k) => s + x * e[k], 0), n = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
    return dot / n;
});
check(cos.every(c => c > 0.999), `saved embeddings match the server's (cosine ${cos.map(c => c.toFixed(5)).join(', ')})`);
check((await page.evaluate(() => GM_getValue('liveDecisions', []).length)) === 0, 'saved verdicts left the queue');
fs.writeFileSync(path.join(FIX, 'saved-live-feedback.json'), JSON.stringify(saved));
store = await page.evaluate(() => window.__gmStore);
await page.close();

// ---- run 2: hide mode, same browser profile (files should come from the cache)
const before = { ...hits };
store.settings.liveMode = 'hide';
const judged2 = N - 2; // the ✓ one is now hidden by its hash, the ✗ one is skipped
store.__expectJudged = judged2;
page = await loadPage(context, store);
const r2 = await page.evaluate(() => ({
    judged: LIVE.judged, hidden: LIVE.hidden, blurred: LIVE.blurred, fromCache: LIVE.fromCache, engineUsed: !!(LIVE.engine || LIVE.engineStarting || LIVE.times.length),
    posts: [...document.querySelectorAll('div.postContainer')].map(pc => ({ hidden: pc.classList.contains('hidden'), blurred: !!pc.querySelector('img.fourfilter-live-blurred') })),
    panel: document.querySelectorAll('#fourfilter-new-filter-panel .item .live-no').length
}));
const fetched = k => (hits[k] || 0) - (before[k] || 0);
check(fetched('/Xenova/mobileclip_s0/resolve/main/onnx/vision_model.onnx') === 0 && fetched('/npm/onnxruntime-web@1.31.1/dist/ort-wasm-simd-threaded.wasm') === 0, 'image model and runtime came from the cache');
check(r2.fromCache === judged2 && !r2.engineUsed, `images judged before were scored from the cache, without starting the image model (${r2.fromCache} of ${judged2})`);
const wantHide = expected.scores.map((p, i) => i !== noIdx && (i === okIdx || p >= expected.hide));
const wantBlur2 = expected.scores.map((p, i) => i !== noIdx && i !== okIdx && p >= expected.blur && p < expected.hide);
check(r2.posts.every((x, i) => x.hidden === wantHide[i]), `hid the hash match and the ${wantHide.filter(Boolean).length - 1} images scoring >= hide (${expected.hide.toFixed(3)})`);
check(r2.posts.every((x, i) => x.blurred === wantBlur2[i]), `blurred the ${wantBlur2.filter(Boolean).length} images between blur and hide`);
check(r2.panel === wantHide.filter(Boolean).length - 1, `live hides listed in the corner panel (${r2.panel})`);
const hiddenByLive = wantHide.map((h, i) => h && i !== okIdx ? i : -1).filter(i => i >= 0);
await page.click('#fourfilter-new-filter-panel .item .live-no');
const r3 = await page.evaluate(i => ({ shown: !document.querySelector(`#pc${1000 + i}`).classList.contains('hidden'), pending: GM_getValue('liveDecisions', []) }), hiddenByLive[0]);
check(r3.shown && r3.pending.length === 1 && r3.pending[0].label === 0, '✗ in the panel showed the post again and queued the verdict');
store = await page.evaluate(() => window.__gmStore);
await page.close();

// ---- run 2b: the classifier was retrained: cached embeddings are re-scored, the image model isn't run
fake.classifier = 'model2.json';
store.settings.liveMode = 'blur';
const judged2b = N - 3; // the ✓ one is hidden by its hash; the two ✗ ones are skipped
store.__expectJudged = judged2b;
// The classifier is re-checked every 3 hours: make this page load check now.
page = await (async () => {
    const pg = await context.newPage();
    await pg.route('https://boards.4chan.org/**', r => r.fulfill({ status: 200, contentType: 'text/html', body: page4chan() }));
    await pg.route('https://i.4cdn.org/**', r => {
        const f = path.join(FIX, path.basename(new URL(r.request().url()).pathname));
        return fs.existsSync(f) ? r.fulfill({ status: 200, contentType: 'image/jpeg', headers: { 'Access-Control-Allow-Origin': '*' }, body: fs.readFileSync(f) }) : r.fulfill({ status: 404 });
    });
    await pg.goto('https://boards.4chan.org/pol/thread/1');
    await pg.evaluate(() => new Promise(res => { const r = indexedDB.open('fourfilter-live', 1); r.onsuccess = () => { const tx = r.result.transaction('files', 'readwrite'); const st = tx.objectStore('files'); const g = st.get('classifier'); g.onsuccess = () => { const v = g.result; if (v) { v.checkedAt = 0; st.put(v, 'classifier'); } }; tx.oncomplete = () => { r.result.close(); res(); }; }; }));
    await pg.close();
    return loadPage(context, store);
})();
const r2b = await page.evaluate(() => ({ version: LIVE.model.version, fromCache: LIVE.fromCache, engineUsed: !!(LIVE.engine || LIVE.engineStarting || LIVE.times.length),
    scores: [...document.querySelectorAll('a.fileThumb > img')].map(i => i.getAttribute('data-fourfilter-live')) }));
const gap2 = Math.max(...r2b.scores.map((v, i) => v == null ? 0 : Math.abs(Number(v) - expected.scores2[i])));
check(r2b.version === 'test0002' && r2b.fromCache === judged2b && !r2b.engineUsed && gap2 < 2e-3,
    `a retrained classifier re-scored the cached images without the image model (${r2b.fromCache} re-scored, largest difference from Python ${gap2.toExponential(2)})`);
await page.close();
fake.classifier = 'model.json';

// ---- run 3: live model off: nothing downloaded or judged, the hash list works as before
const before3 = { ...hits };
store = await (async () => { const s = JSON.parse(JSON.stringify(store)); s.settings.liveMode = 'off'; return s; })();
const p3 = await context.newPage();
await p3.route('https://boards.4chan.org/**', r => r.fulfill({ status: 200, contentType: 'text/html', body: page4chan() }));
await p3.route('https://i.4cdn.org/**', r => {
    const f = path.join(FIX, path.basename(new URL(r.request().url()).pathname));
    return fs.existsSync(f) ? r.fulfill({ status: 200, contentType: 'image/jpeg', headers: { 'Access-Control-Allow-Origin': '*' }, body: fs.readFileSync(f) }) : r.fulfill({ status: 404 });
});
await p3.goto('https://boards.4chan.org/pol/thread/1');
await p3.evaluate(GM_SHIM(store));
await p3.evaluate(ORT);
await p3.addScriptTag({ content: USERSCRIPT });
await p3.waitForFunction(() => document.querySelectorAll('img[data-fourfilter-ahash]').length > 0, null, { timeout: 30000 });
await p3.waitForTimeout(1500);
const pageHashes = await p3.evaluate(() => [...document.querySelectorAll('a.fileThumb > img')].map(i => i.getAttribute('data-fourfilter-ahash')));
const r4 = await p3.evaluate(i => ({ state: LIVE.state, judged: LIVE.judged, okHidden: document.querySelector(`#pc${1000 + i}`).classList.contains('hidden'),
    others: [...document.querySelectorAll('div.postContainer')].filter(pc => pc.classList.contains('hidden')).length, blurred: document.querySelectorAll('.fourfilter-live-blurred').length }), okIdx);
const fetched3 = Object.keys(hits).filter(k => (hits[k] || 0) !== (before3[k] || 0) && !k.includes('/contents/'));
check(r4.state === 'off' && r4.judged === 0 && r4.blurred === 0 && fetched3.length === 0, `live model off: nothing downloaded or judged (${fetched3.join(', ') || 'no requests'})`);
check(r4.okHidden && r4.others === 1, 'live model off: the hash list still hides the image put on it with ✓, and nothing else');

// ---- run 4: a page that refuses workers: the image model runs on the page itself, same scores
{
    const ctx = await freshContext();
    const st = { settings: { liveMode: 'blur', githubRepo: 'FC12322221/4filter', showNewFilterPopup: true }, __expectJudged: N };
    const pg = await loadPage(ctx, st, { noWorker: true });
    const r = await pg.evaluate(() => ({ state: LIVE.state, error: LIVE.error, engine: LIVE.engine && LIVE.engine.kind,
        scores: [...document.querySelectorAll('a.fileThumb > img')].map(i => Number(i.getAttribute('data-fourfilter-live'))) }));
    const g = Math.max(...r.scores.map((v, i) => Math.abs(v - expected.scores[i])));
    check(r.state === 'ready' && r.engine === 'main' && g < 2e-3, `no workers allowed: judged on the page itself, same scores (${r.engine}; ${r.error || 'largest difference ' + g.toExponential(2)})`);
    await ctx.close();
}
// ---- run 5: an image model that isn't the expected file (SHA-256) is refused, not cached or used
{
    fake.badEncoder = true;
    const ctx = await freshContext();
    const st = { settings: { liveMode: 'blur', githubRepo: 'FC12322221/4filter', showNewFilterPopup: true }, __expectJudged: 1 };
    const pg = await loadPage(ctx, st);
    const r = await pg.evaluate(async () => ({ state: LIVE.state, error: LIVE.error, judged: LIVE.judged,
        cached: await new Promise(res => { const o = indexedDB.open('fourfilter-live', 1); o.onsuccess = () => { const g = o.result.transaction('files').objectStore('files').get(LIVE.model.encoder.url); g.onsuccess = () => res(!!g.result); }; }) }));
    check(r.state === 'error' && /SHA-256/.test(r.error || '') && r.judged === 0 && !r.cached, `an image model with the wrong SHA-256 was refused (${(r.error || r.state).slice(0, 110)})`);
    fake.badEncoder = false;
    await ctx.close();
}

// ---- run 6: review screen: the doubtful picks first, one tile changes per click, two batches saved as one commit
{
    const cand = (batch, n, extra) => ({ id: `${batch}-${n}`, hash: (n.toString(16).padStart(2, '0') + batch.slice(-2)).repeat(16).slice(0, 64), md5: [`m${batch}-${n}==`],
        board: 'pol', thread: 1, post: 1000 + n, tim: 900000 + n, ext: '.jpg', unsure: false, ...extra });
    repoFiles['candidates/20261225-000001.json'] = JSON.stringify({ batch: '20261225-000001', candidates: [
        cand('20261225-000001', 1, { score: 0.999 }), cand('20261225-000001', 2, { score: 0.91 }), cand('20261225-000001', 3, { score: 0.62, unsure: true }),
        cand('20261225-000001', 4, { score: 0.85, unsure: true, model: true })] });
    repoFiles['candidates/20261225-000002.json'] = JSON.stringify({ batch: '20261225-000002', candidates: [
        cand('20261225-000002', 1, { score: 0.995 }), cand('20261225-000002', 2, { score: 0.7 })] });
    repoFiles['candidates/20261224-000009.json'] = JSON.stringify({ batch: '20261224-000009', candidates: [cand('20261224-000009', 1, {})] });
    repoFiles['feedback/20261224-000009.json'] = JSON.stringify({ batch: '20261224-000009', accepted: ['20261224-000009-1'], rejected: [] }); // decided already
    const ctx = await freshContext();
    const st = { settings: { liveMode: 'off', githubRepo: 'FC12322221/4filter', githubToken: 'test-token', showNewFilterPopup: true } };
    const pg = await ctx.newPage();
    await pg.route('https://boards.4chan.org/**', r => r.fulfill({ status: 200, contentType: 'text/html', body: page4chan() }));
    await pg.route('https://i.4cdn.org/**', r => r.fulfill({ status: 404 }));
    await pg.goto('https://boards.4chan.org/pol/thread/1');
    await pg.evaluate(GM_SHIM(st));
    await pg.evaluate(ORT);
    await pg.addScriptTag({ content: USERSCRIPT });
    await pg.waitForFunction(() => /2 batches to review/.test(document.querySelector('#fourfilter-review-btn')?.textContent || ''), null, { timeout: 30000 });
    check(true, 'badge counts the 2 undecided batches (listed through the git trees API)');
    await pg.evaluate(() => openReview());
    await pg.waitForFunction(() => document.querySelectorAll('.fourfilter-tile').length === 6, null, { timeout: 30000 });
    const order = await pg.evaluate(() => [...document.querySelectorAll('.fourfilter-tile')].map(t => ({ title: t.title, sure: t.classList.contains('sure'), model: !!t.querySelector('.fourfilter-m') })));
    const ids = await pg.evaluate(() => reviewState.items.map(c => c.id.slice(-4)));
    check(ids.join() === '01-3,01-4,02-2,01-2,02-1,01-1', `doubtful first, then lowest score first (${ids.join(' ')})`);
    check(order[1].model && order.filter(o => o.model).length === 1, 'the model\'s own pick is labelled');
    const same = await pg.evaluate(() => { const t = document.querySelectorAll('.fourfilter-tile')[2]; t.click(); return t === document.querySelectorAll('.fourfilter-tile')[2] && t.classList.contains('rejected'); });
    check(same, 'a click marks that tile rejected without rebuilding the grid');
    await pg.evaluate(() => acceptAllRemaining());
    await pg.waitForFunction(() => !feedbackFlush && loadPendingFeedback().length === 0, null, { timeout: 30000 });
    const fb1 = JSON.parse(repoFiles['feedback/20261225-000001.json'] || 'null'), fb2 = JSON.parse(repoFiles['feedback/20261225-000002.json'] || 'null');
    check(git.commits.length === 1 && git.puts.length === 0 && fb1 && fb2 && fb1.accepted.length === 4 && fb2.accepted.length === 1 && fb2.rejected.map(r => r.id).join() === '20261225-000002-2',
        `both batches saved in one commit (${git.commits.map(c => c.message).join('; ')})`);
    const list = await pg.evaluate(() => GM_getValue('filteredImageHashes', []));
    check(list.length === 5, `the 5 accepted hashes went on the list (${list.length})`);
    await ctx.close();
}

// ---- run 7: decisions in the browser are saved, and the repository's list is synced in
{
    const H = i => pageHashes[i];
    const other = 'ab'.repeat(32);
    fake.list = [H(4), H(6), other].sort().join('\n') + '\n';
    for (const k of Object.keys(feedbackFiles)) delete feedbackFiles[k];
    const ctx = await freshContext();
    const st = { settings: { liveMode: 'off', githubRepo: 'FC12322221/4filter', githubToken: 'test-token', showNewFilterPopup: true, syncList: true },
                 filteredImageHashes: [H(3)] };
    const pg = await ctx.newPage();
    await pg.route('https://boards.4chan.org/**', r => r.fulfill({ status: 200, contentType: 'text/html', body: page4chan() }));
    await pg.route('https://i.4cdn.org/**', r => {
        const f = path.join(FIX, path.basename(new URL(r.request().url()).pathname));
        return fs.existsSync(f) ? r.fulfill({ status: 200, contentType: 'image/jpeg', headers: { 'Access-Control-Allow-Origin': '*' }, body: fs.readFileSync(f) }) : r.fulfill({ status: 404 });
    });
    await pg.goto('https://boards.4chan.org/pol/thread/1');
    await pg.evaluate(GM_SHIM(st));
    await pg.evaluate(ORT);
    await pg.addScriptTag({ content: USERSCRIPT });
    await pg.waitForFunction(() => (GM_getValue('listSync', {}).at || 0) > 0, null, { timeout: 30000 });
    const hiddenIdx = () => pg.evaluate(() => [...document.querySelectorAll('div.postContainer')].map((pc, i) => pc.classList.contains('hidden') ? i : -1).filter(i => i >= 0));
    const s1 = await pg.evaluate(() => ({ list: GM_getValue('filteredImageHashes', []), sync: GM_getValue('listSync', {}) }));
    check(s1.list.length === 1 && s1.sync.leftOff === 3 && (await hiddenIdx()).join() === '3',
        `first sync on an existing list adds nothing and sets the ${s1.sync.leftOff} differences aside (they may be hashes you removed)`);
    await pg.evaluate(() => syncList({ force: true, takeLeftOff: true }));
    const s2 = await pg.evaluate(() => GM_getValue('filteredImageHashes', []));
    check(s2.length === 4 && (await hiddenIdx()).join() === '3,4,6', `"Add the 3 left off" added them, and the page hid the 2 matching images at once (${(await hiddenIdx()).join(' ')})`);
    // Remove hash (corner panel) on the image hidden by H(3); the hide button on image 8; then undo that.
    await pg.click('#fourfilter-new-filter-panel .item:first-child .removehash');
    await pg.dblclick('#pc1008 .fourfilter-hide-button');
    const pend1 = await pg.evaluate(() => GM_getValue('liveDecisions', []));
    await pg.click('#fourfilter-undo-toast button');
    const pend2 = await pg.evaluate(() => GM_getValue('liveDecisions', []));
    const kinds = pend1.map(d => d.kind + ':' + d.label).sort().join(' ');
    check(kinds === 'manual:1 removehash:0 unfilter:0' && pend1.every(d => !d.emb && /^\d{4}-\d\d-\d\d$/.test(d.at) && !('board' in d)),
        `hide button, un-filter and Remove hash are queued as decisions, without embedding, time or board (${kinds})`);
    const undo = pend2.find(d => d.label === null);
    check(!!undo && undo.md5 === 'md5-1008==' && undo.hash === H(8) && !pend2.some(d => d.kind === 'manual'), 'undoing the hide replaced its decision with a withdrawal naming the file and the hash');
    // A later sync doesn't bring back the hash you took off.
    fake.list = [H(3), H(4), H(6), other].sort().join('\n') + '\n';
    await pg.evaluate(() => syncList({ force: true }));
    const s3 = await pg.evaluate(() => GM_getValue('filteredImageHashes', []));
    check(!s3.includes(H(3)) && s3.length === 3, `a later sync left off the hash you removed on this device (${s3.length} on the list)`);
    await pg.evaluate(() => flushLiveDecisions());
    const day = Object.keys(feedbackFiles).find(f => f.startsWith('feedback/live-'));
    const doc = day && JSON.parse(Buffer.from(feedbackFiles[day].content, 'base64').toString('utf8'));
    check(!!doc && doc.decisions.length === 3 && /Browser decisions/.test(feedbackFiles[day].message), `saved to ${day} (${feedbackFiles[day]?.message})`);
    await ctx.close();
    // A fresh install (empty list) takes the whole list at the first sync.
    const ctx2 = await freshContext();
    const pg2 = await ctx2.newPage();
    await pg2.route('https://boards.4chan.org/**', r => r.fulfill({ status: 200, contentType: 'text/html', body: page4chan() }));
    await pg2.route('https://i.4cdn.org/**', r => r.fulfill({ status: 404 }));
    await pg2.goto('https://boards.4chan.org/pol/thread/1');
    await pg2.evaluate(GM_SHIM({ settings: { liveMode: 'off', githubRepo: 'FC12322221/4filter', syncList: true } }));
    await pg2.evaluate(ORT);
    await pg2.addScriptTag({ content: USERSCRIPT });
    await pg2.waitForFunction(() => (GM_getValue('listSync', {}).at || 0) > 0, null, { timeout: 30000 });
    const s4 = await pg2.evaluate(() => GM_getValue('filteredImageHashes', []));
    check(s4.length === 4, `a fresh install took the whole list (${s4.length} hashes)`);
    await ctx2.close();
}
await context.browser().close();
console.log(failures ? `${failures} check(s) failed` : 'all checks passed');
process.exit(failures ? 1 : 0);
