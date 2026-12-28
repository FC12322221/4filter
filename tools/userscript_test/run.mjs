// End-to-end test of the userscript in Chromium, with no network: a mock 4chan thread, a stand-in for
// the userscript manager's GM_* functions (GM_xmlhttpRequest answered here in Node, like a manager would
// bypass CORS), and a stand-in for GitHub.
//   python3 tools/userscript_test/make_fixture.py /tmp/ut && node tools/userscript_test/run.mjs /tmp/ut
// Checks: thumbnails are hashed and nothing else is requested; listed hashes hide their posts; the review
// screen (order, one tile per click, several batches in one commit); your decisions (hide button,
// un-filter, Remove hash, undo) are queued and saved; the list sync (first-sync safety, "left off",
// removed hashes stay off, fresh install).
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright'); // the repo's own dependency, or a global install

const FIX = path.resolve(process.argv[2] || '/tmp/ut');
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const USERSCRIPT = fs.readFileSync(path.join(ROOT, 'userscript/4filter.user.js'), 'utf8');
process.env.FILTER_KEY = 'test-passphrase';
const { encryptPreview, encryptStr } = await import(path.join(ROOT, 'lib/secret.mjs'));
const fixtureDataUrl = 'data:image/jpeg;base64,' + fs.readFileSync(path.join(FIX, '1000s.jpg')).toString('base64');
const N = fs.readdirSync(FIX).filter(f => /^\d+s\.jpg$/.test(f)).length;
let failures = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures++; };

// ---- fake servers (answer GM_xmlhttpRequest calls made by the userscript)
const hits = {};
const feedbackFiles = {};
const fake = { list: null }; // what the fake servers hand out
const repoFiles = {};                                            // the fake repo's main: path -> text
const git = { head: 'c0', trees: [], commits: [], puts: [] };
function serve(method, url, headers, body) {
    const u = new URL(url);
    hits[u.pathname] = (hits[u.pathname] || 0) + 1;
    if (u.host === 'raw.githubusercontent.com' && u.pathname === '/FC12322221/4filter/data/lists/hashes.txt') {
        if (fake.list == null) return { status: 404, body: Buffer.from('404: Not Found') };
        const etag = '"l' + fake.list.length + '"';
        if (headers && headers['If-None-Match'] === etag) return { status: 304, headers: { etag } };
        return { status: 200, headers: { etag }, body: Buffer.from(fake.list) };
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
${Array.from({ length: N }, (_, i) => `<div class="postContainer replyContainer" id="pc${1000 + i}"><div class="post reply" id="p${1000 + i}">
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

async function openThread(ctx, store, { images = true } = {}) {
    const pg = await ctx.newPage();
    pg.on('console', m => { if (/error|fail/i.test(m.text()) && !/favicon|List sync failed/.test(m.text())) console.log('   [page]', m.text().slice(0, 200)); });
    await pg.route('https://boards.4chan.org/**', r => r.fulfill({ status: 200, contentType: 'text/html', body: page4chan() }));
    await pg.route('https://i.4cdn.org/**', r => {
        const f = path.join(FIX, path.basename(new URL(r.request().url()).pathname));
        return images && fs.existsSync(f) ? r.fulfill({ status: 200, contentType: 'image/jpeg', headers: { 'Access-Control-Allow-Origin': '*' }, body: fs.readFileSync(f) }) : r.fulfill({ status: 404 });
    });
    await pg.goto('https://boards.4chan.org/pol/thread/1');
    await pg.evaluate(GM_SHIM(store));
    await pg.addScriptTag({ content: USERSCRIPT });
    return pg;
}
const browser = await chromium.launch();
const freshContext = async () => {
    const c = await browser.newContext();
    await c.exposeBinding('__nodeXhr', (src, req) => {
        const r = serve(req.method, req.url, req.headers, req.body);
        return { status: r.status, headers: r.headers || {}, body64: r.body ? Buffer.from(r.body).toString('base64') : '' };
    });
    return c;
};

// ---- run 1: every thumbnail is hashed; a listed hash hides its post; nothing but GitHub is asked for
let pageHashes;
{
    const ctx = await freshContext();
    const before = { ...hits };
    const pg = await openThread(ctx, { settings: { githubRepo: 'FC12322221/4filter', syncList: false, showNewFilterPopup: true } });
    await pg.waitForFunction(n => document.querySelectorAll('img[data-fourfilter-ahash]').length === n, N, { timeout: 30000 });
    pageHashes = await pg.evaluate(() => [...document.querySelectorAll('a.fileThumb > img')].map(i => i.getAttribute('data-fourfilter-ahash')));
    const asked = Object.keys(hits).filter(k => (hits[k] || 0) !== (before[k] || 0) && !k.includes('/git/trees'));
    check(pageHashes.every(h => /^[0-9a-f]{64}$/.test(h)) && new Set(pageHashes).size === N && asked.length === 0,
        `all ${N} thumbnails hashed; nothing else requested (${asked.join(', ') || 'no requests besides the review badge'})`);
    await ctx.close();
    const ctx2 = await freshContext();
    const pg2 = await openThread(ctx2, { settings: { githubRepo: 'FC12322221/4filter', syncList: false, showNewFilterPopup: true }, filteredImageHashes: [pageHashes[2], pageHashes[7]] });
    await pg2.waitForFunction(n => document.querySelectorAll('img[data-fourfilter-ahash]').length === n, N, { timeout: 30000 });
    const r = await pg2.evaluate(() => ({ hidden: [...document.querySelectorAll('div.postContainer')].map((pc, i) => pc.classList.contains('hidden') ? i : -1).filter(i => i >= 0),
        panel: document.querySelectorAll('#fourfilter-new-filter-panel .item').length, count: document.querySelector('#fourfilter-hidden-count')?.textContent || '' }));
    check(r.hidden.join() === '2,7' && r.panel === 2 && /2 hidden/.test(r.count), `listed hashes hid exactly their 2 posts, listed in the corner pop-up, counted in the header (${r.hidden.join(' ')}; "${r.count.trim()}")`);
    await pg2.click('#fourfilter-hidden-count');
    const shown = await pg2.evaluate(() => [...document.querySelectorAll('div.postContainer.fourfilter-revealed')].length);
    check(shown === 2, `clicking the count shows them, outlined (${shown})`);
    await ctx2.close();
}

// ---- run 6: review screen: the doubtful picks first, one tile changes per click, two batches saved as one commit
{
    const cand = (batch, n, extra) => ({ id: `${batch}-${n}`, hash: (n.toString(16).padStart(2, '0') + batch.slice(-2)).repeat(16).slice(0, 64), md5: [`m${batch}-${n}==`],
        board: 'pol', thread: 1, post: 1000 + n, tim: 900000 + n, ext: '.jpg', unsure: false, ...extra });
    repoFiles['candidates/20261225-000001.json'] = JSON.stringify({ batch: '20261225-000001', candidates: [
        cand('20261225-000001', 1, { score: 0.999 }), cand('20261225-000001', 2, { score: 0.91 }), cand('20261225-000001', 3, { score: 0.62, unsure: true }),
        cand('20261225-000001', 4, { score: 0.85, unsure: true, model: true })] });
    repoFiles['candidates/20261225-000002.json'] = JSON.stringify({ batch: '20261225-000002', candidates: [
        cand('20261225-000002', 1, { score: 0.995, preview: encryptPreview(fixtureDataUrl) }), cand('20261225-000002', 2, { score: 0.7, preview: encryptStr(fixtureDataUrl) }),
        cand('20261225-000002', 3, { score: 0.3, check: true }), cand('20261225-000002', 4, { score: 0.2, check: true })] });
    repoFiles['candidates/20261224-000009.json'] = JSON.stringify({ batch: '20261224-000009', candidates: [cand('20261224-000009', 1, {})] });
    repoFiles['feedback/20261224-000009.json'] = JSON.stringify({ batch: '20261224-000009', accepted: ['20261224-000009-1'], rejected: [] }); // decided already
    const ctx = await freshContext();
    const st = { settings: { githubRepo: 'FC12322221/4filter', githubToken: 'test-token', showNewFilterPopup: true, filterKey: 'test-passphrase' } };
    const pg = await ctx.newPage();
    await pg.route('https://boards.4chan.org/**', r => r.fulfill({ status: 200, contentType: 'text/html', body: page4chan() }));
    await pg.route('https://i.4cdn.org/**', r => r.fulfill({ status: 404 }));
    await pg.goto('https://boards.4chan.org/pol/thread/1');
    await pg.evaluate(GM_SHIM(st));
    await pg.addScriptTag({ content: USERSCRIPT });
    await pg.waitForFunction(() => /2 batches to review/.test(document.querySelector('#fourfilter-review-btn')?.textContent || ''), null, { timeout: 30000 });
    check(true, 'badge counts the 2 undecided batches (listed through the git trees API)');
    await pg.evaluate(() => openReview());
    await pg.waitForFunction(() => document.querySelectorAll('.fourfilter-tile').length === 8, null, { timeout: 30000 });
    const order = await pg.evaluate(() => [...document.querySelectorAll('.fourfilter-tile')].map(t => ({ title: t.title, sure: t.classList.contains('sure'), model: !!t.querySelector('.fourfilter-m') })));
    const ids = await pg.evaluate(() => reviewState.items.map(c => c.id.slice(-4)));
    check(ids.join() === '01-3,01-4,02-2,01-2,02-1,01-1,02-4,02-3', `doubtful first, then lowest score first, spot checks last (${ids.join(' ')})`);
    const checks = await pg.evaluate(() => [...document.querySelectorAll('.fourfilter-tile.check')].map(t => ({ rejected: t.classList.contains('rejected'), label: t.querySelector('.fourfilter-c')?.textContent })));
    check(checks.length === 2 && checks.every(c => c.rejected && c.label === 'check'), 'spot checks are marked "check" and start left off the list');
    await pg.evaluate(() => [...document.querySelectorAll('.fourfilter-tile.check')][1].click());
    check(order[1].model && order.filter(o => o.model).length === 1, 'the model\'s own pick is labelled');
    const same = await pg.evaluate(() => { const t = document.querySelectorAll('.fourfilter-tile')[2]; t.click(); return t === document.querySelectorAll('.fourfilter-tile')[2] && t.classList.contains('rejected'); });
    check(same, 'a click marks that tile rejected without rebuilding the grid');
    await pg.waitForFunction(() => [...document.querySelectorAll('.fourfilter-tile img')].filter(i => i.src.startsWith('data:image/')).length === 2, null, { timeout: 10000 }).catch(() => {});
    const shown = await pg.evaluate(() => [...document.querySelectorAll('.fourfilter-tile img')].filter(i => i.src.startsWith('data:image/')).map(i => i.src));
    check(shown.length === 2 && shown.every(u => u === shown[0]) && shown[0].length > 100, 'thumbnails gone from 4chan: both stored previews (old enc1 and new enc2 format) decrypted and shown');
    // Full image gone from 4chan: the hover falls back to the archive that keeps /pol/'s full images.
    const archiveAsked = [];
    await pg.route('https://archive.4plebs.org/**', r => { archiveAsked.push(r.request().url());
        return r.fulfill({ status: 200, contentType: 'image/jpeg', body: fs.readFileSync(path.join(FIX, '1000s.jpg')) }); });
    await pg.evaluate(() => showReviewHover(reviewState.items.find(c => c.id === '20261225-000001-1')));
    await pg.waitForFunction(() => { const i = document.querySelector('#fourfilter-review-hover img'); return i && i.complete && i.naturalWidth > 0; }, null, { timeout: 10000 }).catch(() => {});
    const hoverSrc = await pg.evaluate(() => document.querySelector('#fourfilter-review-hover img')?.src || '');
    check(hoverSrc === 'https://archive.4plebs.org/pol/full_image/900001.jpg' && archiveAsked.length === 1,
        `full image gone from 4chan: the hover shows the archive's copy (${hoverSrc})`);
    await pg.evaluate(() => hideReviewHover());
    await pg.evaluate(() => acceptAllRemaining());
    await pg.waitForFunction(() => !feedbackFlush && loadPendingFeedback().length === 0, null, { timeout: 30000 });
    const fb1 = JSON.parse(repoFiles['feedback/20261225-000001.json'] || 'null'), fb2 = JSON.parse(repoFiles['feedback/20261225-000002.json'] || 'null');
    check(git.commits.length === 1 && git.puts.length === 0 && fb1 && fb2 && fb1.accepted.length === 4 && fb2.accepted.sort().join() === '20261225-000002-1,20261225-000002-3' &&
        fb2.rejected.map(r => r.id + (r.check ? ':check' : '')).sort().join() === '20261225-000002-2,20261225-000002-4:check',
        `both batches saved in one commit (${git.commits.map(c => c.message).join('; ')})`);
    const list = await pg.evaluate(() => GM_getValue('filteredImageHashes', []));
    check(list.length === 6, `the 6 accepted hashes went on the list, the spot check you clicked included (${list.length})`);
    await ctx.close();
}

// ---- run 7: decisions in the browser are saved, and the repository's list is synced in
{
    const H = i => pageHashes[i];
    const other = 'ab'.repeat(32);
    fake.list = [H(4), H(6), other].sort().join('\n') + '\n';
    for (const k of Object.keys(feedbackFiles)) delete feedbackFiles[k];
    const ctx = await freshContext();
    const st = { settings: { githubRepo: 'FC12322221/4filter', githubToken: 'test-token', showNewFilterPopup: true, syncList: true },
                 filteredImageHashes: [H(3)] };
    const pg = await ctx.newPage();
    await pg.route('https://boards.4chan.org/**', r => r.fulfill({ status: 200, contentType: 'text/html', body: page4chan() }));
    await pg.route('https://i.4cdn.org/**', r => {
        const f = path.join(FIX, path.basename(new URL(r.request().url()).pathname));
        return fs.existsSync(f) ? r.fulfill({ status: 200, contentType: 'image/jpeg', headers: { 'Access-Control-Allow-Origin': '*' }, body: fs.readFileSync(f) }) : r.fulfill({ status: 404 });
    });
    await pg.goto('https://boards.4chan.org/pol/thread/1');
    await pg.evaluate(GM_SHIM(st));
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
    const named = pend1.filter(d => d.kind !== 'removehash').every(d => d.board === 'pol' && Number.isSafeInteger(d.tim)) && !pend1.find(d => d.kind === 'removehash').board
        && pend1.find(d => d.kind === 'unfilter').matched === H(3); // the list entry the un-filtered image matched
    check(kinds === 'manual:1 removehash:0 unfilter:0' && pend1.every(d => !d.emb && /^\d{4}-\d\d-\d\d$/.test(d.at)) && named,
        `hide button, un-filter and Remove hash are queued as decisions (day only); the first two name their thumbnail, for training (${kinds})`);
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
    await pg2.evaluate(GM_SHIM({ settings: { githubRepo: 'FC12322221/4filter', syncList: true } }));
    await pg2.addScriptTag({ content: USERSCRIPT });
    await pg2.waitForFunction(() => (GM_getValue('listSync', {}).at || 0) > 0, null, { timeout: 30000 });
    const s4 = await pg2.evaluate(() => GM_getValue('filteredImageHashes', []));
    check(s4.length === 4, `a fresh install took the whole list (${s4.length} hashes)`);
    await ctx2.close();
}
await browser.close();
console.log(failures ? `${failures} check(s) failed` : 'all checks passed');
process.exit(failures ? 1 : 0);
