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
function serve(method, url, headers, body) {
    const u = new URL(url);
    hits[u.pathname] = (hits[u.pathname] || 0) + 1;
    if (u.host === 'raw.githubusercontent.com' && u.pathname === '/FC12322221/4filter/data/live/model.json') {
        if (headers && headers['If-None-Match'] === '"m1"') return { status: 304, headers: { etag: '"m1"' } };
        return { status: 200, headers: { etag: '"m1"' }, body: fs.readFileSync(path.join(FIX, 'model.json')) };
    }
    if (u.host === 'cdn.jsdelivr.net' && u.pathname.endsWith('/ort-wasm-simd-threaded.wasm')) return { status: 200, body: fs.readFileSync(WASM) };
    if (u.host === 'huggingface.co' && u.pathname.endsWith('/vision_model.onnx')) return { status: 200, body: fs.readFileSync(path.join(FIX, 'encoder.onnx')) };
    if (u.host === 'api.github.com') {
        const m = u.pathname.match(/^\/repos\/FC12322221\/4filter\/contents\/(.*)$/);
        const file = m && m[1];
        if (file === 'candidates' || file === 'feedback') return { status: 200, body: Buffer.from('[]') };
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

async function loadPage(context, store) {
    const page = await context.newPage();
    page.on('console', m => { if (/error|fail/i.test(m.text()) && !/favicon/.test(m.text())) console.log('   [page]', m.text().slice(0, 200)); });
    await page.route('https://boards.4chan.org/**', r => r.fulfill({ status: 200, contentType: 'text/html', body: page4chan() }));
    await page.route('https://i.4cdn.org/**', r => {
        const f = path.join(FIX, path.basename(new URL(r.request().url()).pathname));
        return fs.existsSync(f) ? r.fulfill({ status: 200, contentType: 'image/jpeg', headers: { 'Access-Control-Allow-Origin': '*' }, body: fs.readFileSync(f) }) : r.fulfill({ status: 404 });
    });
    await page.goto('https://boards.4chan.org/pol/thread/1');
    await page.evaluate(GM_SHIM(store));
    await page.evaluate(ORT);          // what @require does
    await page.addScriptTag({ content: USERSCRIPT });
    await page.waitForFunction(n => typeof LIVE !== 'undefined' && (LIVE.state === 'error' || (LIVE.state === 'ready' && !LIVE.running && LIVE.queue.length === 0 && LIVE.judged >= n)), store.__expectJudged ?? 1, { timeout: 120000 });
    return page;
}

const context = await (await chromium.launch()).newContext();
await context.exposeBinding('__nodeXhr', (src, req) => {
    const r = serve(req.method, req.url, req.headers, req.body);
    return { status: r.status, headers: r.headers || {}, body64: r.body ? Buffer.from(r.body).toString('base64') : '' };
});

// ---- run 1: blur mode
let store = { settings: { liveMode: 'blur', githubRepo: 'FC12322221/4filter', githubToken: 'test-token', showNewFilterPopup: true }, __expectJudged: N };
let page = await loadPage(context, store);
const state1 = await page.evaluate(() => ({ state: LIVE.state, error: LIVE.error, judged: LIVE.judged, status: liveStatusText() }));
check(state1.state === 'ready', `live model ready (${state1.status}${state1.error ? '; ' + state1.error : ''})`);
const got = await page.evaluate(() => [...document.querySelectorAll('a.fileThumb > img')].map(i => ({ p: Number(i.getAttribute('data-fourfilter-live')), blurred: i.classList.contains('fourfilter-live-blurred') })));
const gap = Math.max(...got.map((g, i) => Math.abs(g.p - expected.scores[i])));
check(gap < 2e-3, `browser scores equal Python's (largest difference ${gap.toExponential(2)}; scores are written with 3 decimals)`);
const wantBlur = expected.scores.map(p => p >= expected.blur);
check(got.every((g, i) => g.blurred === wantBlur[i]), `blurred exactly the ${wantBlur.filter(Boolean).length} images scoring >= blur (${expected.blur.toFixed(3)})`);
check(await page.evaluate(() => document.querySelectorAll('.fourfilter-live-badge').length) === wantBlur.filter(Boolean).length, 'a ✓/✗ badge on each blurred image');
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
    judged: LIVE.judged, hidden: LIVE.hidden, blurred: LIVE.blurred,
    posts: [...document.querySelectorAll('div.postContainer')].map(pc => ({ hidden: pc.classList.contains('hidden'), blurred: !!pc.querySelector('img.fourfilter-live-blurred') })),
    panel: document.querySelectorAll('#fourfilter-new-filter-panel .item .live-no').length
}));
const fetched = k => (hits[k] || 0) - (before[k] || 0);
check(fetched('/Xenova/mobileclip_s0/resolve/main/onnx/vision_model.onnx') === 0 && fetched('/npm/onnxruntime-web@1.31.1/dist/ort-wasm-simd-threaded.wasm') === 0, 'image model and runtime came from the cache');
const wantHide = expected.scores.map((p, i) => i !== noIdx && (i === okIdx || p >= expected.hide));
const wantBlur2 = expected.scores.map((p, i) => i !== noIdx && i !== okIdx && p >= expected.blur && p < expected.hide);
check(r2.posts.every((x, i) => x.hidden === wantHide[i]), `hid the hash match and the ${wantHide.filter(Boolean).length - 1} images scoring >= hide (${expected.hide.toFixed(3)})`);
check(r2.posts.every((x, i) => x.blurred === wantBlur2[i]), `blurred the ${wantBlur2.filter(Boolean).length} images between blur and hide`);
check(r2.panel === wantHide.filter(Boolean).length - 1, `live hides listed in the corner panel (${r2.panel})`);
const hiddenByLive = wantHide.map((h, i) => h && i !== okIdx ? i : -1).filter(i => i >= 0);
await page.click('#fourfilter-new-filter-panel .item .live-no');
const r3 = await page.evaluate(i => ({ shown: !document.querySelector(`#pc${1000 + i}`).classList.contains('hidden'), pending: GM_getValue('liveDecisions', []) }), hiddenByLive[0]);
check(r3.shown && r3.pending.length === 1 && r3.pending[0].label === 0, '✗ in the panel showed the post again and queued the verdict');
await page.close();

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
const r4 = await p3.evaluate(i => ({ state: LIVE.state, judged: LIVE.judged, okHidden: document.querySelector(`#pc${1000 + i}`).classList.contains('hidden'),
    others: [...document.querySelectorAll('div.postContainer')].filter(pc => pc.classList.contains('hidden')).length, blurred: document.querySelectorAll('.fourfilter-live-blurred').length }), okIdx);
const fetched3 = Object.keys(hits).filter(k => (hits[k] || 0) !== (before3[k] || 0) && !k.includes('/contents/'));
check(r4.state === 'off' && r4.judged === 0 && r4.blurred === 0 && fetched3.length === 0, `live model off: nothing downloaded or judged (${fetched3.join(', ') || 'no requests'})`);
check(r4.okHidden && r4.others === 1, 'live model off: the hash list still hides the image put on it with ✓, and nothing else');
await context.browser().close();
console.log(failures ? `${failures} check(s) failed` : 'all checks passed');
process.exit(failures ? 1 : 0);
