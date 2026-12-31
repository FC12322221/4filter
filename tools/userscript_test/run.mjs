// End-to-end test of the userscript in Chromium, with no network: a mock 4chan thread, a stand-in for
// the userscript manager's GM_* functions (GM_xmlhttpRequest answered here in Node, like a manager would
// bypass CORS), and a stand-in for GitHub.
//   python3 tools/userscript_test/make_fixture.py /tmp/ut && node tools/userscript_test/run.mjs /tmp/ut
// Checks: thumbnails are hashed and nothing else is requested; listed hashes hide their posts; the review
// screen (order, one tile per click, several batches in one commit, archive fallback on hover, a backlog in
// screens of at most reviewChunk images, held-back checks); your decisions (hide button,
// un-filter, Remove hash, undo) are queued and saved; the list sync (first-sync safety, "left off",
// removed hashes stay off, fresh install); the new hash (the same function as lib/hash2.mjs, computed and
// cached with the old one, matched mirrored too, Transfer and its undo, × and Remove hash on the new list,
// the sync of the new list and the moves, old hashes only this browser has, the "old hashes waiting" screen).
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
const fake = { list: null, raw: {} }; // what the fake servers hand out (raw: other data-branch files by path)
const repoFiles = {};                                            // the fake repo's main: path -> text
const git = { head: 'c0', trees: [], commits: [], puts: [] };
function serve(method, url, headers, body) {
    const u = new URL(url);
    hits[u.pathname] = (hits[u.pathname] || 0) + 1;
    if (u.host === 'raw.githubusercontent.com' && fake.raw[u.pathname] != null) return { status: 200, body: Buffer.from(fake.raw[u.pathname]) };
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
        cand('20261225-000001', 1, { score: 0.999, hash2: 'c1'.repeat(32), q2: 90 }), cand('20261225-000001', 2, { score: 0.91, hash2: 'c2'.repeat(32), q2: 20 }), cand('20261225-000001', 3, { score: 0.62, unsure: true }),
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
    const list = await pg.evaluate(() => GM_getValue('filteredImageHashes', [])), list2 = await pg.evaluate(() => GM_getValue('filteredImageHashes2', []));
    check(list.length === 5 && list2.join() === 'c1'.repeat(32), `the 6 accepted went on the lists, the spot check you clicked included: the one with a usable new hash on the new list, the others (one near-flat, quality 20) on the old list (${list.length} + ${list2.length})`);
    await ctx.close();
}

// ---- run 6b: a backlog in screens (settings.reviewChunk): oldest whole batches first, Accept saves only
// those, clicks on batches not shown are kept; held-back checks have their own group and start left off
{
    const cand = (batch, n, extra) => ({ id: `${batch}-${n}`, hash: (n.toString(16).padStart(2, '0') + batch.slice(-2) + 'c').repeat(13).slice(0, 64), md5: [`m${batch}-${n}==`],
        board: 'pol', thread: 1, post: 1000 + n, tim: 910000 + n, ext: '.jpg', unsure: false, ...extra });
    const B1 = '20261226-000001', B2 = '20261226-000002', B3 = '20261226-000003';
    repoFiles[`candidates/${B3}.json`] = JSON.stringify({ batch: B3, candidates: [cand(B3, 1, { score: 0.99 }), cand(B3, 2, { score: 0.95 })] });
    repoFiles[`candidates/${B1}.json`] = JSON.stringify({ batch: B1, candidates: [cand(B1, 1, { score: 0.99 }), cand(B1, 2, { score: 0.9 }),
        cand(B1, 3, { score: 0.3, check: true, held: true })] });
    repoFiles[`candidates/${B2}.json`] = JSON.stringify({ batch: B2, candidates: [cand(B2, 1, { score: 0.99 }), cand(B2, 2, { score: 0.97 }), cand(B2, 3, { score: 0.6, unsure: true })] });
    const commitsBefore = git.commits.length, putsBefore = git.puts.length;
    const ctx = await freshContext();
    // A rejection clicked on a B2 tile earlier (on a bigger screen) must survive saving the screen without B2.
    const st = { settings: { githubRepo: 'FC12322221/4filter', githubToken: 'test-token', filterKey: 'test-passphrase', reviewChunk: 5 },
                 reviewRejected: [`${B2}-2`, '20261224-000009-1'] }; // the second: a batch decided elsewhere
    const pg = await ctx.newPage();
    await pg.route('https://boards.4chan.org/**', r => r.fulfill({ status: 200, contentType: 'text/html', body: page4chan() }));
    await pg.route('https://i.4cdn.org/**', r => r.fulfill({ status: 404 }));
    await pg.goto('https://boards.4chan.org/pol/thread/1');
    await pg.evaluate(GM_SHIM(st));
    await pg.addScriptTag({ content: USERSCRIPT });
    await pg.waitForFunction(() => /3 batches to review/.test(document.querySelector('#fourfilter-review-btn')?.textContent || ''), null, { timeout: 30000 });
    await pg.evaluate(() => openReview());
    await pg.waitForFunction(() => document.querySelectorAll('.fourfilter-tile').length > 0 && !/Loading/.test(document.querySelector('#fourfilter-review-status').textContent), null, { timeout: 30000 });
    const s1 = await pg.evaluate(() => ({ batches: reviewState.files.map(f => f.batch), waiting: reviewState.waiting, tiles: document.querySelectorAll('.fourfilter-tile').length,
        status: document.querySelector('#fourfilter-review-status').textContent,
        held: [...document.querySelectorAll('.fourfilter-tile.check')].map(t => ({ label: t.querySelector('.fourfilter-c')?.textContent, off: t.classList.contains('rejected') })),
        groups: [...document.querySelectorAll('.fourfilter-review-group')].map(g => g.textContent) }));
    check(s1.batches.join() === B1 && s1.waiting === 2 && s1.tiles === 3 && /2 more wait for the next screen/.test(s1.status),
        `a screen of at most 5 images holds only the oldest batch (${s1.batches.join(' ')}; ${s1.waiting} waiting; "${s1.status.slice(0, 90)}")`);
    const stale = await pg.evaluate(() => GM_getValue('reviewRejected', []));
    check(stale.join() === `${B2}-2`, `a remembered click on a batch no longer waiting was dropped, the one on ${B2} kept (${stale.join(' ')})`);
    check(s1.held.length === 1 && s1.held[0].label === 'held' && s1.held[0].off && s1.groups.some(g => /^Held back/.test(g)),
        'a held-back check is labelled "held", in its own group, and starts left off the list');
    await pg.evaluate(() => [...document.querySelectorAll('.fourfilter-tile')].find(t => !t.classList.contains('check')).click()); // reject B1's first non-check tile
    await pg.evaluate(() => acceptAllRemaining());
    await pg.waitForFunction(() => !feedbackFlush && loadPendingFeedback().length === 0, null, { timeout: 30000 });
    const fb1 = JSON.parse(repoFiles[`feedback/${B1}.json`] || 'null');
    const after1 = await pg.evaluate(() => ({ next: document.querySelector('#fourfilter-review-next').style.display !== 'none', kept: GM_getValue('reviewRejected', []) }));
    check(!!fb1 && !repoFiles[`feedback/${B2}.json`] && !repoFiles[`feedback/${B3}.json`] && git.commits.length - commitsBefore + git.puts.length - putsBefore === 1 && // one batch: one PUT
        fb1.accepted.length === 1 && fb1.rejected.length === 2 && fb1.rejected.some(r => r.held && r.check) && after1.next && after1.kept.join() === `${B2}-2`,
        `Accept saved only that batch (1 accepted, 2 rejected, the held check marked held), kept the click on ${B2}, and offers "Next batches"`);
    await pg.click('#fourfilter-review-next');
    await pg.waitForFunction(b => reviewState.files.length === 2 && document.querySelectorAll('.fourfilter-tile').length === 5, B2, { timeout: 30000 });
    const s2 = await pg.evaluate(() => ({ batches: reviewState.files.map(f => f.batch), waiting: reviewState.waiting,
        rejected: reviewState.items.filter(isRejected).map(c => c.id) }));
    check(s2.batches.join() === `${B2},${B3}` && s2.waiting === 0 && s2.rejected.join() === `${B2}-2`,
        `"Next batches" shows the next ${s2.batches.length} (5 images fit), with the earlier click on ${B2} still there`);
    await pg.evaluate(() => acceptAllRemaining());
    await pg.waitForFunction(() => !feedbackFlush && loadPendingFeedback().length === 0, null, { timeout: 30000 });
    const fb2 = JSON.parse(repoFiles[`feedback/${B2}.json`] || 'null'), fb3 = JSON.parse(repoFiles[`feedback/${B3}.json`] || 'null');
    const left = await pg.evaluate(() => ({ rej: GM_getValue('reviewRejected', []), next: document.querySelector('#fourfilter-review-next').style.display !== 'none' }));
    check(!!fb2 && !!fb3 && fb2.rejected.map(r => r.id).join() === `${B2}-2` && fb3.accepted.length === 2 && left.rej.length === 0 && !left.next,
        'the second screen saved the other two batches; nothing left waiting');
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
// ---- run 8: the new hash: computed with the old one, matched (mirrored too), Transfer, ×, Remove hash,
// the sync of the new list and the moves, and the "old hashes waiting" screen
{
    const libFn = fs.readFileSync(path.join(ROOT, 'lib/hash2.mjs'), 'utf8').match(/^export function hash2\(rgba, w, h\) \{[\s\S]*?^\}\n/m)[0].replace('export ', '');
    const usFn = USERSCRIPT.match(/^function hash2\(rgba, w, h\) \{[\s\S]*?^\}\n/m);
    check(!!usFn && usFn[0] === libFn, "the userscript's new hash is the collector's (lib/hash2.mjs), character for character");
    const S = { githubRepo: 'FC12322221/4filter', githubToken: 'test-token', syncList: false, showNewFilterPopup: true, filterKey: 'test-passphrase' };
    const allHashed = pg => pg.waitForFunction(n => document.querySelectorAll('img[data-fourfilter-ahash]').length === n, N, { timeout: 30000 });
    const hiddenIdx = pg => pg.evaluate(() => [...document.querySelectorAll('div.postContainer')].map((pc, i) => pc.classList.contains('hidden') ? i : -1).filter(i => i >= 0));
    const gm = (pg, ...keys) => pg.evaluate(ks => Object.fromEntries(ks.map(k => [k, GM_getValue(k, null)])), keys);
    let ctx = await freshContext();
    let pg = await openThread(ctx, { settings: S });
    await allHashed(pg);
    const h = await pg.evaluate(() => [...document.querySelectorAll('a.fileThumb > img')].map(i => ({ h2: i.getAttribute('data-fourfilter-h2'), h2m: i.getAttribute('data-fourfilter-h2m'), q2: Number(i.getAttribute('data-fourfilter-q2')) })));
    const cache = await pg.evaluate(() => { saveHashCache(); return Object.values(GM_getValue('hashCache', {})); });
    check(h.every(x => /^[0-9a-f]{64}$/.test(x.h2) && /^[0-9a-f]{64}$/.test(x.h2m) && Number.isInteger(x.q2)) && cache.length === N && cache.every(v => v.split(',').length === 4),
        `every thumbnail got a new hash (and its mirror's) with the old one, from one download, cached together (quality ${Math.min(...h.map(x => x.q2))} to ${Math.max(...h.map(x => x.q2))})`);
    await ctx.close();
    const good = h.map((x, i) => x.q2 >= 50 ? i : -1).filter(i => i >= 0);
    if (good.length < 4) { check(false, `fixture: only ${good.length} thumbnails of quality 50+`); }
    const [iOld, iNew, iMir, iX] = good;
    const pageHashes_ = [pageHashes[iOld]], h_ = [h[iOld].h2], iOld_ = iOld;
    // An old hash, a new hash, and the mirror image's new hash on the lists; an old-format cache entry.
    ctx = await freshContext();
    pg = await openThread(ctx, { settings: S, filteredImageHashes: [pageHashes[iOld]], filteredImageHashes2: [h[iNew].h2, h[iMir].h2m],
        hashCache: { [`md5-${1000 + iX}==`]: pageHashes[iX] } });
    await allHashed(pg);
    const hid = await hiddenIdx(pg);
    const items = await pg.evaluate(() => [...document.querySelectorAll('#fourfilter-new-filter-panel .item')].map(d => ({ src: d.querySelector('img').src, text: d.textContent, transfer: !!d.querySelector('.transfer') })));
    const itemOf = i => items.find(it => it.src.includes(`/${1000 + i}s.jpg`));
    check(hid.join() === [iOld, iNew, iMir].sort((a, b) => a - b).join() && /Old hash/.test(itemOf(iOld)?.text) && itemOf(iOld)?.transfer && /New hash/.test(itemOf(iNew)?.text) && !itemOf(iNew)?.transfer && /mirrored/.test(itemOf(iMir)?.text),
        `an old hash and the new hash (one of them of the mirror image) hid exactly their posts; only the old-hash match offers Transfer (${hid.join(' ')})`);
    const xc = await pg.evaluate(k => { saveHashCache(); return GM_getValue('hashCache', {})[k]; }, `md5-${1000 + iX}==`);
    check(typeof xc === 'string' && xc.split(',').length === 4, 'a cache entry from before 2.10.0 (old hash only) was hashed again, the new hash added');
    // The old-hash match also waits on the "old hashes waiting" screen, seen in this browser.
    await pg.waitForFunction(() => (GM_getValue('localTransfers', [])[0] || {}).preview, null, { timeout: 10000 }).catch(() => {});
    let lt = await pg.evaluate(() => GM_getValue('localTransfers', []));
    check(lt.length === 1 && lt[0].legacy === pageHashes_[0] && lt[0].h2 === h_[0] && lt[0].d1 === 0 && lt[0].md5 === `md5-${1000 + iOld_}==` && lt[0].board === 'pol' && lt[0].tim === 1000 + iOld_ &&
        lt[0].thread === 1 && lt[0].post === 1000 + iOld_ && /^data:image\/jpeg/.test(lt[0].preview || '') && lt[0].local,
        'an old-hash match seen while browsing is kept for the "old hashes waiting" screen, with its post and a small preview (only old-hash matches with a usable new hash)');
    // Transfer, then undo it: the pop-up answers at once, the lists change just after.
    const clickMs = await pg.evaluate(async sel => { const b = document.querySelector(sel); const t0 = performance.now(); b.click(); return performance.now() - t0; },
        `#fourfilter-new-filter-panel .item:has(img[src*="/${1000 + iOld}s.jpg"]) .transfer`);
    const goneAtOnce = await pg.evaluate(n => !document.querySelector(`#fourfilter-new-filter-panel .item img[src*="/${n}s.jpg"]`), 1000 + iOld);
    await pg.waitForFunction(() => GM_getValue('liveDecisions', []).some(d => d.kind === 'transfer'), null, { timeout: 5000 }).catch(() => {});
    check(goneAtOnce && clickMs < 30, `Transfer: the pop-up item went at once (${clickMs.toFixed(1)} ms)`);
    let t = await gm(pg, 'filteredImageHashes', 'filteredImageHashes2', 'movedHashes', 'liveDecisions', 'localTransfers');
    check(t.localTransfers.length === 0, 'Transfer took it off the waiting screen too');
    const tr = t.liveDecisions.find(d => d.kind === 'transfer');
    check(t.filteredImageHashes.length === 0 && t.filteredImageHashes2.includes(h[iOld].h2) && t.movedHashes.includes(pageHashes[iOld]) &&
        tr && tr.legacy === pageHashes[iOld] && tr.hash2 === h[iOld].h2 && tr.label === 1 && tr.via === 'browser' && tr.d1 === 0 && tr.md5 === `md5-${1000 + iOld}==` && (await hiddenIdx(pg)).includes(iOld),
        'Transfer: the old hash left your list, the image\'s new hash joined the new one (the post stays hidden), and the move is queued as a decision');
    await pg.click('#fourfilter-undo-toast button');
    t = await gm(pg, 'filteredImageHashes', 'filteredImageHashes2', 'movedHashes', 'liveDecisions');
    lt = await pg.evaluate(() => GM_getValue('localTransfers', []));
    check(lt.length === 1 && lt[0].legacy === pageHashes_[0], 'undoing Transfer put it back on the waiting screen');
    check(t.filteredImageHashes.includes(pageHashes[iOld]) && !t.filteredImageHashes2.includes(h[iOld].h2) && !t.movedHashes.includes(pageHashes[iOld]) &&
        t.liveDecisions.some(d => d.kind === 'transfer' && d.legacy === pageHashes[iOld] && d.label === null) && !t.liveDecisions.some(d => d.kind === 'transfer' && d.label === 1),
        'undoing Transfer put the old hash back, took the new one off, and replaced the decision with a withdrawal');
    // × on an image with a usable new hash; Remove hash on the new-hash match.
    await pg.dblclick(`#pc${1000 + iX} .fourfilter-hide-button`);
    t = await gm(pg, 'filteredImageHashes', 'filteredImageHashes2', 'liveDecisions', 'manualHashes');
    const man = t.liveDecisions.find(d => d.kind === 'manual');
    check(t.filteredImageHashes2.includes(h[iX].h2) && !t.filteredImageHashes.includes(pageHashes[iX]) && man?.hash === pageHashes[iX] && man?.hash2 === h[iX].h2 && man?.q2 === h[iX].q2 && t.manualHashes.includes(h[iX].h2),
        '×: the image went on the new list only (not the old), and its decision carries the new hash');
    await pg.click(`#fourfilter-new-filter-panel .item:has(img[src*="/${1000 + iNew}s.jpg"]) .removehash`);
    t = await gm(pg, 'filteredImageHashes2', 'removedHashes2', 'liveDecisions');
    const rh2 = t.liveDecisions.find(d => d.kind === 'removehash2'), unf = t.liveDecisions.find(d => d.kind === 'unfilter');
    check(!t.filteredImageHashes2.includes(h[iNew].h2) && t.removedHashes2.includes(h[iNew].h2) && rh2?.hash2 === h[iNew].h2 && rh2?.label === 0 && unf?.matched2 === h[iNew].h2 && !unf?.matched,
        'Remove hash on a new-hash match took that new hash off (remembered on this device), queued as "removehash2"; the un-filter names the new hash it matched');
    // Saving keeps decisions on the same image apart from the move of an old hash (they used to share a key).
    await pg.evaluate(() => recordDecision({ kind: 'transfer', legacy: 'ee'.repeat(32), hash2: 'ef'.repeat(32), md5: 'md5-1003==', label: 1, via: 'browser' }));
    await pg.evaluate(() => recordDecision({ md5: 'md5-1003==', hash: 'dd'.repeat(32), label: 0, kind: 'unfilter' }));
    for (const k of Object.keys(feedbackFiles)) delete feedbackFiles[k];
    await pg.evaluate(() => flushLiveDecisions());
    const fday = Object.keys(feedbackFiles).find(f => f.startsWith('feedback/live-'));
    const fdoc = fday && JSON.parse(Buffer.from(feedbackFiles[fday].content, 'base64').toString('utf8'));
    check(!!fdoc && fdoc.decisions.some(d => d.kind === 'transfer' && d.md5 === 'md5-1003==') && fdoc.decisions.some(d => d.kind === 'unfilter' && d.md5 === 'md5-1003=='),
        `saved: a move and an un-filter naming the same file are both kept (${fdoc?.decisions.length} decisions)`);
    await ctx.close();

    // The sync: the new list and the moves. LA moved (its new hash A2 is on the new list): it leaves; LB was
    // taken off this device, so its new hash B2 isn't added; LOCAL is on neither of the repository's lists.
    const LA = 'a1'.repeat(32), LB = 'b1'.repeat(32), LIVE = 'c3'.repeat(32), LOCAL = 'd4'.repeat(32), A2 = 'a2'.repeat(32), B2 = 'b2'.repeat(32), C2 = 'c2'.repeat(32);
    fake.list = LIVE + '\n';
    const R = '/FC12322221/4filter/data/';
    fake.raw[R + 'lists/hashes2.txt'] = [A2, B2, C2].join('\n') + '\n';
    fake.raw[R + 'lists/transferred.txt'] = `${LA} ${A2}\n${LB} ${B2}\n`;
    fake.raw[R + 'transfers/progress.json'] = JSON.stringify({ at: '2026-12-29T12:00:00Z', startedAt: '2026-12-29', oldHashes: 10, moved: 2, movedBy: { known: 1, md5list: 1 }, waitingForYou: 2, notSeenYet: 6 });
    ctx = await freshContext();
    pg = await openThread(ctx, { settings: S, filteredImageHashes: [LA, LIVE, LOCAL], removedHashes: [LB], manualHashes: [LA] });
    await pg.evaluate(() => syncList({ force: true }));
    t = await gm(pg, 'filteredImageHashes', 'filteredImageHashes2', 'listSync', 'manualHashes');
    const statusText = await pg.evaluate(() => transferText());
    check(t.filteredImageHashes.sort().join() === [LIVE, LOCAL].sort().join() && t.filteredImageHashes2.sort().join() === [A2, C2].sort().join() && t.manualHashes.includes(A2) &&
        t.listSync.localOnly.join() === LOCAL && t.listSync.moved === 1 && /2 of 10 old hashes moved/.test(statusText) && /1 of them not in the repository/.test(statusText),
        `sync: the moved old hash left your list once its new hash was on, the new hash of one you took off wasn't added, the one only this browser has is counted ("${statusText.slice(0, 90)}…")`);
    await pg.evaluate(() => sendLocalOnly());
    t = await gm(pg, 'liveDecisions', 'listSync');
    check(t.liveDecisions.some(d => d.kind === 'legacy' && d.hash === LOCAL && d.label === 1) && !t.listSync.localOnly.length, 'the old hash only this browser had is sent as a "legacy" decision');
    await ctx.close();

    // The "old hashes waiting" screen: one OK, one wrong.
    const P1 = 'e1'.repeat(32), P2 = 'e2'.repeat(32), Q1 = 'f1'.repeat(32), Q2 = 'f2'.repeat(32);
    fake.raw[R + 'transfers/pending.json'] = JSON.stringify({ updated: '2026-12-29', transfers: [
        { legacy: P1, h2: Q1, q2: 80, d1: 2, md5: 'pend-1==', board: 'pol', tim: 1003, thread: 1, post: 1003, note: encryptStr('0'), preview: encryptPreview(fixtureDataUrl), at: '2026-12-29' },
        { legacy: P2, h2: Q2, q2: 70, d1: 9, md5: 'pend-2==', board: 'pol', tim: 777777, thread: 1, post: 1004, note: encryptStr('1'), preview: encryptPreview(fixtureDataUrl), at: '2026-12-29' }] });
    ctx = await freshContext();
    pg = await openThread(ctx, { settings: S, filteredImageHashes: [P1, P2] });
    await pg.evaluate(() => openTransfers());
    await pg.waitForFunction(() => document.querySelectorAll('#fourfilter-transfer-grid .fourfilter-tile').length === 2, null, { timeout: 30000 });
    await pg.waitForFunction(() => [...document.querySelectorAll('#fourfilter-transfer-grid img')].some(i => i.src.startsWith('data:image/')), null, { timeout: 10000 }).catch(() => {});
    const tiles = await pg.evaluate(() => [...document.querySelectorAll('#fourfilter-transfer-grid .fourfilter-tile')].map(t => ({ d1: t.querySelector('.fourfilter-d1').textContent, src: t.querySelector('img').src.slice(0, 30) })));
    // Hover on that screen: the full image, its extension found by trying (pending entries from before 2.12 have none).
    await pg.route('https://i.4cdn.org/pol/1003.png', r => r.fulfill({ status: 200, contentType: 'image/png', body: fs.readFileSync(path.join(FIX, '1003s.jpg')) }));
    await pg.hover('#fourfilter-transfer-grid .fourfilter-tile >> nth=0');
    await pg.waitForFunction(() => { const b = document.querySelector('#fourfilter-transfer-hover'); const i = b?.querySelector('img');
        return b && b.style.display === 'block' && i.complete && i.naturalWidth > 0; }, null, { timeout: 10000 }).catch(() => {});
    const tHover = await pg.evaluate(() => ({ src: document.querySelector('#fourfilter-transfer-hover img')?.src || '', cap: document.querySelector('#fourfilter-transfer-hover .fourfilter-hover-caption')?.textContent || '' }));
    check(tHover.src === 'https://i.4cdn.org/pol/1003.png' && /distance 2/.test(tHover.cap), `old hashes waiting: hovering a tile shows the full image (${tHover.src}; ${tHover.cap})`);
    await pg.mouse.move(0, 0);
    await pg.waitForFunction(() => document.querySelector('#fourfilter-transfer-hover').style.display === 'none', null, { timeout: 5000 }).catch(() => {});
    check(await pg.evaluate(() => document.querySelector('#fourfilter-transfer-hover').style.display === 'none'), 'old hashes waiting: the hover hides when the pointer leaves');
    // Found on an archive by MD5: no 4chan post, the archive's own (decrypted) full-image link.
    await pg.route('https://desuarchive.org/**', r => r.fulfill({ status: 200, contentType: 'image/jpeg', body: fs.readFileSync(path.join(FIX, '1000s.jpg')) }));
    await pg.evaluate(() => showReviewHover({ full: 'https://desuarchive.org/g/image/1/2/123.jpg', preview: null }, '#fourfilter-transfer-hover', 'x'));
    await pg.waitForFunction(() => { const i = document.querySelector('#fourfilter-transfer-hover img'); return i && i.complete && i.naturalWidth > 0; }, null, { timeout: 10000 }).catch(() => {});
    check(await pg.evaluate(() => document.querySelector('#fourfilter-transfer-hover img').src) === 'https://desuarchive.org/g/image/1/2/123.jpg', 'old hashes waiting: an archive find hovers with the archive\'s full image');
    await pg.evaluate(() => hideReviewHover());
    await pg.evaluate(() => document.querySelectorAll('#fourfilter-transfer-grid .fourfilter-tile')[0].click());
    await pg.evaluate(() => document.querySelectorAll('#fourfilter-transfer-grid .fourfilter-wrong')[1].click());
    for (const k of Object.keys(feedbackFiles)) delete feedbackFiles[k];
    await pg.click('#fourfilter-transfer-save'); // saved to GitHub at once
    await pg.waitForFunction(() => !liveFlushing && GM_getValue('liveDecisions', []).length === 0, null, { timeout: 30000 }).catch(() => {});
    t = await gm(pg, 'filteredImageHashes', 'filteredImageHashes2', 'transferDecided', 'movedHashes');
    const tday = Object.keys(feedbackFiles).find(f => f.startsWith('feedback/live-'));
    const saved = tday ? JSON.parse(Buffer.from(feedbackFiles[tday].content, 'base64').toString('utf8')).decisions : [];
    const ok1 = saved.find(d => d.kind === 'transfer' && d.legacy === P1), bad2 = saved.find(d => d.kind === 'transfer' && d.legacy === P2);
    check(tiles[0].d1 === '2' && /MD5 list/.test(tiles[1].d1) && tiles[1].src.startsWith('data:image/') && ok1?.label === 1 && ok1?.hash2 === Q1 && ok1?.via === 'review' &&
        bad2?.label === 0 && bad2?.md5 === 'pend-2==' && t.filteredImageHashes.join() === P2 && t.filteredImageHashes2.join() === Q1 && t.movedHashes.includes(P1) && t.transferDecided.length === 2,
        'old hashes waiting: the one you clicked moved (its new hash on, the old one off), the one marked wrong stays and is reported with its file, both saved to GitHub at once; distances and "on your MD5 list" shown, a gone thumbnail falls back to the preview');
    await pg.evaluate(() => openTransfers());
    await pg.waitForFunction(() => /Nothing waiting/.test(document.querySelector('#fourfilter-transfer-status')?.textContent || ''), null, { timeout: 30000 }).catch(() => {});
    const again = await pg.evaluate(() => document.querySelectorAll('#fourfilter-transfer-grid .fourfilter-tile').length);
    check(again === 0, 'reopened before the collector catches up: the two you decided aren\'t shown again');
    await ctx.close();

    // Seen in this browser: shown first, next to the collector's; one image per old hash (the collector's
    // wins); none for an old hash no longer on your list; still shown when the repository's list is missing.
    const L1 = 'c1'.repeat(32), L2 = 'c4'.repeat(32), L9 = 'c9'.repeat(32), N1 = 'd1'.repeat(32), N2 = 'd2'.repeat(32), N9 = 'd9'.repeat(32);
    const loc = (legacy, h2, d1, md5, extra = {}) => ({ legacy, h2, q2: 90, d1, md5, board: 'pol', tim: 1000, thread: 1, post: 1000, at: '2026-12-30', local: true, preview: fixtureDataUrl, ...extra });
    fake.raw[R + 'transfers/pending.json'] = JSON.stringify({ transfers: [
        { legacy: P1, h2: Q1, q2: 80, d1: 3, md5: 'pend-1==', board: 'pol', tim: 1003, thread: 1, post: 1003, note: encryptStr('0'), preview: encryptPreview(fixtureDataUrl), at: '2026-12-29' }] });
    ctx = await freshContext();
    pg = await openThread(ctx, { settings: S, filteredImageHashes: [P1, L1, L2], localTransfers: [loc(L2, N2, 7, 'loc-2=='), loc(L1, N1, 1, 'loc-1=='), loc(P1, N9, 0, 'loc-p=='), loc(L9, N9, 0, 'loc-9==')] }, { images: false });
    await pg.evaluate(() => openTransfers());
    await pg.waitForFunction(() => document.querySelectorAll('#fourfilter-transfer-grid .fourfilter-tile').length >= 3, null, { timeout: 30000 }).catch(() => {});
    let shown = await pg.evaluate(() => [...document.querySelectorAll('#fourfilter-transfer-grid .fourfilter-tile')].map(t => t.querySelector('.fourfilter-d1').textContent));
    const status = await pg.evaluate(() => document.querySelector('#fourfilter-transfer-status').textContent);
    check(shown.join('|') === '1 · here|7 · here|3' && /2 seen in this browser/.test(status),
        `the waiting screen shows the ones seen in this browser first (closest first), then the collector's; one per old hash, none no longer on your list (${shown.join(' | ')})`);
    await pg.evaluate(() => { document.querySelectorAll('#fourfilter-transfer-grid .fourfilter-tile')[0].click(); document.querySelectorAll('#fourfilter-transfer-grid .fourfilter-wrong')[1].click(); });
    for (const k of Object.keys(feedbackFiles)) delete feedbackFiles[k];
    await pg.click('#fourfilter-transfer-save');
    await pg.waitForFunction(() => !liveFlushing && GM_getValue('liveDecisions', []).length === 0, null, { timeout: 30000 }).catch(() => {});
    t = await gm(pg, 'filteredImageHashes', 'filteredImageHashes2', 'localTransfers');
    const tday2 = Object.keys(feedbackFiles).find(f => f.startsWith('feedback/live-'));
    const saved2 = tday2 ? JSON.parse(Buffer.from(feedbackFiles[tday2].content, 'base64').toString('utf8')).decisions : [];
    const m1 = saved2.find(d => d.kind === 'transfer' && d.legacy === L1), w2 = saved2.find(d => d.kind === 'transfer' && d.legacy === L2);
    check(m1?.label === 1 && m1?.via === 'browser' && m1?.hash2 === N1 && w2?.label === 0 && w2?.md5 === 'loc-2==' && !t.filteredImageHashes.includes(L1) && t.filteredImageHashes.includes(L2) &&
        t.filteredImageHashes2.includes(N1) && !t.localTransfers.some(x => x.legacy === L1 || x.legacy === L2),
        'one seen here moved (saved as a browser move), the one marked wrong stays on your list; both left the waiting screen');
    await ctx.close();
    delete fake.raw[R + 'transfers/pending.json'];
    ctx = await freshContext();
    pg = await openThread(ctx, { settings: S, filteredImageHashes: [L1], localTransfers: [loc(L1, N1, 1, 'loc-1==')] }, { images: false });
    await pg.evaluate(() => openTransfers());
    await pg.waitForFunction(() => document.querySelectorAll('#fourfilter-transfer-grid .fourfilter-tile').length === 1, null, { timeout: 30000 }).catch(() => {});
    shown = await pg.evaluate(() => document.querySelectorAll('#fourfilter-transfer-grid .fourfilter-tile').length);
    check(shown === 1, 'with no list from the repository, the ones seen in this browser still show');
    // Un-filter from the corner pop-up: that image isn't a match, so it leaves the waiting screen at once,
    // isn't queued there again, and the collector's entry for the same image isn't shown either.
    await pg.evaluate(() => { document.querySelector('#fourfilter-transfer-dialog')?.close();
        newFilterQueue.push({ md5: 'loc-1==', key: 'loc-1==', legacy: 'c1'.repeat(32), h2: 'd1'.repeat(32), q2: 90, distance: 1, img: null, post: null }); unfilterByIndex(newFilterQueue.length - 1); });
    lt = await pg.evaluate(() => GM_getValue('localTransfers', []));
    const requeued = await pg.evaluate(() => { queueLocalTransfer({ md5: 'loc-1==', key: 'loc-1==', legacy: 'c1'.repeat(32), h2: 'd1'.repeat(32), q2: 90, distance: 1, img: null, post: null }); return GM_getValue('localTransfers', []).length; });
    fake.raw[R + 'transfers/pending.json'] = JSON.stringify({ transfers: [
        { legacy: L1, h2: N1, q2: 80, d1: 3, md5: 'loc-1==', board: 'pol', tim: 1000, thread: 1, post: 1000, note: encryptStr('0'), preview: encryptPreview(fixtureDataUrl), at: '2026-12-29' }] });
    await pg.evaluate(() => openTransfers());
    await pg.waitForFunction(() => !/Loading/.test(document.querySelector('#fourfilter-transfer-status').textContent), null, { timeout: 30000 }).catch(() => {});
    shown = await pg.evaluate(() => document.querySelectorAll('#fourfilter-transfer-grid .fourfilter-tile').length);
    check(lt.length === 0 && requeued === 0 && shown === 0, `un-filtering an old-hash match takes it off the waiting screen, local and collector's (${lt.length} ${requeued} ${shown})`);
    delete fake.raw[R + 'transfers/pending.json'];
    await ctx.close();
    fake.raw = {};
}
await browser.close();
console.log(failures ? `${failures} check(s) failed` : 'all checks passed');
process.exit(failures ? 1 : 0);
