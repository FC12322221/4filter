// End-to-end test of collect.mjs against a mock 4chan (JSON API and thumbnail CDN on localhost), in
// Chromium (collect.mjs's BROWSER=chromium test mode; production hashes in Firefox).
//   node tools/collect_test/run.mjs
// Checks: established boards are polled every run (never "quiet"), trial boards are capped, images
// dropped by the cap or lost to a dead thread are not marked seen (a repost elsewhere is processed),
// a new image is found in a thread whose image count didn't change because another was deleted, and
// the retired negmd5.json is removed.
import fs from 'node:fs';
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WORK = fs.mkdtempSync('/tmp/collect-test-');
let failures = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures++; };

// ---- a copy of the repository's collector with a small test configuration
for (const f of ['collect.mjs', 'lib/secret.mjs', 'lib/hash2.mjs']) { fs.mkdirSync(path.dirname(path.join(WORK, f)), { recursive: true }); fs.copyFileSync(f === 'collect.mjs' && process.env.COLLECT_MJS ? process.env.COLLECT_MJS : path.join(REPO, f), path.join(WORK, f)); }
const cfg = JSON.parse(fs.readFileSync(path.join(REPO, 'config.json'), 'utf8'));
Object.assign(cfg, { boards: ['est'], priorityBoards: [], trialAllWorksafe: true, trialCapPerRun: 5, excludeBoards: [], scanBudgetMinutes: 5, quietPolls: 3, quietThreshold: 5 });
cfg.archiveProbe = false; cfg.archiveLookup = { enabled: false }; // never asks real archives from a test
fs.writeFileSync(path.join(WORK, 'config.json'), JSON.stringify(cfg));
for (const d of ['data', 'feedback', 'candidates', 'reviews']) fs.mkdirSync(path.join(WORK, d), { recursive: true });
// collect.mjs imports playwright as a module: use the repository's copy, or wherever Node finds it.
fs.mkdirSync(path.join(WORK, 'node_modules'), { recursive: true });
const pw = (() => { try { return path.dirname(createRequire(path.join(REPO, 'x.js')).resolve('playwright/package.json')); } catch { return null; } })();
if (pw) fs.symlinkSync(pw, path.join(WORK, 'node_modules', 'playwright'));
fs.writeFileSync(path.join(WORK, 'data/filters.txt'), '');
const DATA = path.join(WORK, 'data-branch'); fs.mkdirSync(path.join(DATA, 'state'), { recursive: true });
fs.writeFileSync(path.join(DATA, 'state/negmd5.json'), '{"x":1}');

// ---- thumbnails: distinct synthetic images (so their hashes differ), made with Pillow
const IMGDIR = path.join(WORK, 'img');
execFileSync('python3', ['-c', `
import os, random
from PIL import Image, ImageDraw
out = ${JSON.stringify(IMGDIR)}; os.makedirs(out, exist_ok=True); r = random.Random(3)
for i in range(400):
    im = Image.new('RGB', (r.randint(120, 250), r.randint(120, 250)), tuple(r.randrange(256) for _ in range(3)))
    d = ImageDraw.Draw(im)
    for _ in range(8):
        x, y = r.randrange(im.width), r.randrange(im.height)
        d.rectangle([x, y, x + r.randint(20, 90), y + r.randint(20, 90)], fill=tuple(r.randrange(256) for _ in range(3)))
    im.save(os.path.join(out, f'{i}.jpg'), quality=85)
`]);

// ---- the mock 4chan
let tim = 1700000000000;
// MD5s like 4chan's: base64 of 16 bytes (the collector keeps the first 11 characters as seen keys).
const md5Of = x => crypto.createHash('md5').update(String(x)).digest('base64');
const img = () => { const t = tim++; return { tim: t, ext: '.jpg', md5: md5Of(t), file: (t - 1700000000000) % 400 }; };
const boards = { est: { threads: new Map() }, trl: { threads: new Map() } };
let postNo = 1000;
function addThread(b, nImages) {
    const no = postNo++, op = { no, resto: 0, ...img() };
    const posts = [op];
    for (let i = 1; i < nImages; i++) posts.push({ no: postNo++, resto: no, ...img() });
    boards[b].threads.set(no, posts);
    return no;
}
function addReply(b, no, withImage = true, md5) {
    const p = { no: postNo++, resto: no, ...(withImage ? img() : {}) };
    if (md5) p.md5 = md5;
    boards[b].threads.get(no).push(p); return p;
}
const thumbFile = new Map();
const catalog = b => [{ page: 1, threads: [...boards[b].threads].map(([no, posts]) => {
    const imgs = posts.filter(p => p.tim && !p.filedeleted);
    for (const p of imgs) thumbFile.set(`${b}/${p.tim}`, p.file);
    return { ...posts[0], images: imgs.length - 1, replies: posts.length - 1, last_replies: posts.slice(1).slice(-5) };
}) }];
const archiveFiles = new Map(), archiveAsked = [];
const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    let m;
    if (u.pathname === '/api/boards.json') return res.end(JSON.stringify({ boards: [{ board: 'est', ws_board: 1 }, { board: 'trl', ws_board: 1 }] }));
    if ((m = u.pathname.match(/^\/api\/(\w+)\/catalog\.json$/)) && boards[m[1]]) return res.end(JSON.stringify(catalog(m[1])));
    if ((m = u.pathname.match(/^\/api\/(\w+)\/thread\/(\d+)\.json$/))) {
        const posts = boards[m[1]]?.threads.get(Number(m[2]));
        if (!posts) { res.statusCode = 404; return res.end(); }
        for (const p of posts) if (p.tim) thumbFile.set(`${m[1]}/${p.tim}`, p.file);
        return res.end(JSON.stringify({ posts: posts.filter(p => !p.filedeleted) }));
    }
    // A stand-in for a FoolFuuka archive: search by MD5, and its thumbnails.
    if (u.pathname === '/arch/_/api/chan/search/') {
        archiveAsked.push(u.searchParams.get('image'));
        const f = archiveFiles.get(u.searchParams.get('image'));
        return res.end(JSON.stringify(f == null ? { error: 'No results found.' } : { 0: { posts: [{ num: 1, media: { thumb_link: `${base}/arch/thumb/${f}.jpg` } }] } }));
    }
    if ((m = u.pathname.match(/^\/arch\/thumb\/(\d+)\.jpg$/))) { res.setHeader('Content-Type', 'image/jpeg'); return res.end(fs.readFileSync(path.join(IMGDIR, `${m[1]}.jpg`))); }
    if ((m = u.pathname.match(/^\/img\/(\w+)\/(\d+)s\.jpg$/))) {
        const f = thumbFile.get(`${m[1]}/${m[2]}`);
        if (f == null) { res.statusCode = 404; return res.end(); }
        res.setHeader('Content-Type', 'image/jpeg'); return res.end(fs.readFileSync(path.join(IMGDIR, `${f}.jpg`)));
    }
    res.statusCode = 404; res.end();
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

// Asynchronous, so this process can keep answering the collector's requests.
const run = (label, extraEnv = {}) => new Promise((resolve, reject) => {
    execFile('node', ['collect.mjs'], { cwd: WORK, encoding: 'utf8', env: { ...process.env, ...extraEnv,
        DATA_DIR: DATA, BROWSER: 'chromium', FOURCHAN_API: `${base}/api`, FOURCHAN_IMG: `${base}/img`,
        API_GAP_MS: '0', IMG_GAP_MS: '0', FILTER_KEY: 'test-passphrase' } }, (err, out, errOut) => {
        fs.writeFileSync(path.join(WORK, `log-${label}.txt`), out + (errOut || ''));
        err ? reject(Object.assign(err, { out, errOut })) : resolve(out);
    });
});
const seenKeys = () => new Set(fs.readdirSync(path.join(DATA, 'state/seen')).flatMap(f => fs.readFileSync(path.join(DATA, 'state/seen', f), 'utf8').split('\n').filter(Boolean)));
const seenSet = () => { const k = seenKeys(); return { has: md5 => k.has(md5.slice(0, 11)), keys: k }; };
const successors9 = () => JSON.parse(fs.readFileSync(path.join(DATA, 'state/v2_successors.json'), 'utf8'));
const batches = () => fs.existsSync(path.join(DATA, 'batches')) ? fs.readdirSync(path.join(DATA, 'batches')) : [];
const manifestMd5s = () => new Set(batches().flatMap(b => JSON.parse(fs.readFileSync(path.join(DATA, 'batches', b, 'manifest.json'), 'utf8')).items.flatMap(i => [i.md5, ...(i.alsoMd5 || [])])));

// Run 1: an established board with 3 threads, a trial board with 12 images (cap 5).
const e1 = addThread('est', 4), e2 = addThread('est', 3); addThread('est', 2);
const t1 = addThread('trl', 6); addThread('trl', 6);
await run('1');
const s1 = seenSet(), m1 = manifestMd5s();
const trlAll = [...boards.trl.threads.values()].flat().filter(p => p.tim).map(p => p.md5);
const trlIn = trlAll.filter(x => m1.has(x)), trlOut = trlAll.filter(x => !m1.has(x));
check(trlIn.length === 5, `trial board capped at 5 images (${trlIn.length} of ${trlAll.length} in the batch)`);
check(trlOut.length > 0 && trlOut.every(x => !s1.has(x)), `the ${trlOut.length} trial images dropped by the cap are not marked seen`);
check([...boards.est.threads.values()].flat().every(p => m1.has(p.md5) || s1.has(p.md5)), 'every established-board image was processed');
check(!fs.existsSync(path.join(DATA, 'state/negmd5.json')), 'the retired negmd5.json was removed');

// A dropped trial image is reposted on the established board: it must now be processed.
const reposted = trlOut[0];
addReply('est', e1, true, reposted);
// Thread e2: one image deleted and one new posted, so the image count stays the same.
const e2posts = boards.est.threads.get(e2); e2posts[1].filedeleted = 1;
const fresh = addReply('est', e2, true);
await run('2');
const m2 = manifestMd5s(), s2 = seenSet();
check(m2.has(reposted) || s2.has(reposted), 'a repost of an image the cap had dropped is processed');
check(m2.has(fresh.md5), 'a new image is found in a thread whose image count stayed the same (another image deleted)');

// Runs 3-5 in quick succession with almost nothing new: the established board is still polled each time.
let polled = 0;
for (let i = 3; i <= 5; i++) { addReply('est', e1, i === 4); const out = await run(String(i)); if (!/\/est\/: quiet board/.test(out)) polled++; }
check(polled === 3, `the established board was polled in all 3 quiet runs (${polled})`);
const stats = JSON.parse(fs.readFileSync(path.join(DATA, 'state/stats.json'), 'utf8'));
check(Array.isArray(stats.est.recentHours) && stats.est.recentHours.length === stats.est.recentNew.length, 'hours between polls are recorded with the new-file counts');

// The seen files hold 11-character keys; a day file in the old format (whole MD5s) is rewritten once.
{
    const dir = path.join(DATA, 'state/seen');
    const old = path.join(dir, '20261201.txt');
    const full = [md5Of('old-a'), md5Of('old-b')];
    fs.writeFileSync(old, full.join('\n') + '\n');
    const cfgNow = JSON.parse(fs.readFileSync(path.join(WORK, 'config.json'), 'utf8'));
    cfgNow.seenRetentionDays = 400; fs.writeFileSync(path.join(WORK, 'config.json'), JSON.stringify(cfgNow));
    await run('5b');
    const lines = fs.existsSync(old) ? fs.readFileSync(old, 'utf8').split('\n').filter(Boolean) : [];
    const all = [...seenKeys()];
    check(lines.length === 2 && lines.every(l => l.length === 11) && full.every(m => lines.includes(m.slice(0, 11))) && all.every(k => k.length === 11),
        `seen files hold 11-character keys; an old day file was rewritten to them (${lines.join(' ')})`);
}

// Run 6: your decisions in the browser count, and the whole list is published as lists/hashes.txt.
const exThread = addThread('est', 3);                       // something new, so the run makes a batch
const exTim = boards.est.threads.get(exThread)[1].tim;      // an image you × in the browser
// The new hash: an image from run 1 goes on the list (as an accepted candidate with a preview), and an
// exact copy of it is posted again under another MD5, so the old hash filters it and the run logs it.
const firstBatch = batches().sort()[0], firstItem = JSON.parse(fs.readFileSync(path.join(DATA, 'batches', firstBatch, 'manifest.json'), 'utf8')).items[0];
const firstPost = [...boards.est.threads.values(), ...boards.trl.threads.values()].flat().find(p => p.md5 === firstItem.md5);
boards.est.threads.get(exThread).push({ no: postNo++, resto: exThread, tim: tim++, ext: '.jpg', md5: md5Of('copy-of-first'), file: firstPost.file });
// And a copy of another run-1 image whose old hash has no known source (only in filters.txt) and whose
// file isn't on the MD5 list: it waits for the owner's OK.
const secondItem = JSON.parse(fs.readFileSync(path.join(DATA, 'batches', firstBatch, 'manifest.json'), 'utf8')).items[1];
const secondPost = [...boards.est.threads.values(), ...boards.trl.threads.values()].flat().find(p => p.md5 === secondItem.md5);
boards.est.threads.get(exThread).push({ no: postNo++, resto: exThread, tim: tim++, ext: '.jpg', md5: md5Of('copy-of-second'), file: secondPost.file });
process.env.FILTER_KEY = 'test-passphrase';
const { encryptPreview } = await import(path.join(REPO, 'lib/secret.mjs'));
const firstPreview = encryptPreview('data:image/jpeg;base64,' + fs.readFileSync(path.join(IMGDIR, `${firstPost.file}.jpg`)).toString('base64'));
const { encryptBuf, decryptStr } = await import(path.join(REPO, 'lib/secret.mjs'));
fs.writeFileSync(path.join(WORK, 'data/md5list.enc'), encryptBuf(Buffer.from(JSON.stringify({ own: [md5Of('copy-of-first')], auto: [] }))));
{
    const H = c => c.repeat(64);
    fs.writeFileSync(path.join(WORK, 'data/filters.txt'), `${H('1')}\n${H('2')}\n${secondItem.hash}\n`);
    fs.writeFileSync(path.join(WORK, 'candidates/20261224-000000.json'), JSON.stringify({ batch: '20261224-000000', candidates: [
        { id: '20261224-000000-1', hash: H('a'), md5: ['acc-1=='], board: 'est', unsure: false },
        { id: '20261224-000000-3', hash: firstItem.hash, md5: [firstItem.md5], board: 'est', unsure: false, preview: firstPreview },
        { id: '20261224-000000-2', hash: H('b'), md5: ['rej-1=='], board: 'est', unsure: false }] }));
    fs.writeFileSync(path.join(WORK, 'feedback/20261224-000000.json'), JSON.stringify({ batch: '20261224-000000', accepted: ['20261224-000000-1', '20261224-000000-3'], rejected: [{ id: '20261224-000000-2', hash: H('b') }] }));
    fs.writeFileSync(path.join(WORK, 'feedback/live-20261224.json'), JSON.stringify({ live: true, decisions: [
        { md5: 'man-1==', hash: H('c'), label: 1, kind: 'manual', at: '2026-12-24' },        // hide button: on the list
        { md5: null, hash: H('2'), label: 0, kind: 'removehash', at: '2026-12-24' },         // a filters.txt hash taken off
        { md5: 'liv-0==', hash: H('d'), label: 0, kind: 'live', at: '2026-12-24' },          // ✗ on a live call: not listed
        { md5: 'man-2==', hash: H('e'), label: 1, kind: 'manual', at: '2026-12-24' }] }));
    fs.writeFileSync(path.join(WORK, 'feedback/live-20261225.json'), JSON.stringify({ live: true, decisions: [
        { md5: 'man-2==', hash: null, label: null, at: '2026-12-25' },                       // ...then undone (names only the file)
        { md5: null, hash: H('b'), label: 1, kind: 'manual', at: '2026-12-25' },          // filtered after all, despite the review
        { md5: 'thumb-yes==', hash: H('f'), label: 1, kind: 'manual', at: '2026-12-25', board: 'est', tim: exTim },  // names its thumbnail
        { md5: 'thumb-gone==', hash: H('9'), label: 0, kind: 'unfilter', at: '2026-12-25', board: 'est', tim: 999 }] })); // file gone (404)
    const out = await run('6', { THUMBS_DIR: path.join(WORK, 'thumbs') });
    const listFile = path.join(DATA, 'lists/hashes.txt');
    const got = fs.existsSync(listFile) ? fs.readFileSync(listFile, 'utf8') : null;
    // Moved to the new list at once, so off the live old list: the first image's old hash (a copy of it is
    // on the MD5 list) and H('f') (your ×: the collector fetched that exact image).
    const want = [H('1'), H('a'), H('b'), H('c'), secondItem.hash].sort().join('\n') + '\n';
    check(got === want, `lists/hashes.txt = filters.txt + accepted + browser "filter it", minus "don't", undone and moved to the new hash (${got === null ? 'missing' : got.split('\n').filter(Boolean).length + ' hashes'})`);
    check(/3 filtered in the browser/.test(out) && /\(3 in the browser\)/.test(out), 'the run counts the browser decisions (3 filter it, 3 don\'t)');
    const st = JSON.parse(fs.readFileSync(path.join(DATA, 'state/owner_examples.json'), 'utf8'));
    const newest = batches().sort().pop(), man = JSON.parse(fs.readFileSync(path.join(DATA, 'batches', newest, 'manifest.json'), 'utf8'));
    const thumb = path.join(WORK, 'thumbs', newest, 'owner-1.jpg');
    check(st['thumb-yes=='] === 'fetched' && st['thumb-gone=='] === 'gone' && man.owner?.length === 1 && man.owner[0].key === 'thumb-yes==' && man.owner[0].label === 1 && fs.existsSync(thumb),
        'the image you × was fetched for training (in the batch, not for review), the one 4chan no longer has was dropped');
    const succ = JSON.parse(fs.readFileSync(path.join(DATA, 'state/v2_successors.json'), 'utf8'))[firstItem.hash];
    const items = man.items, hex = /^[0-9a-f]{64}$/;
    check(!!succ && succ.src === 'preview' && hex.test(succ.h2) && items.every(i => hex.test(i.h2) && hex.test(i.h2p) && Number.isInteger(i.q2)),
        `new hash: every new image has one (and its preview's); the accepted image got a successor from its preview (${succ && succ.h2.slice(0, 12)}…)`);
    const matches = fs.readFileSync(path.join(DATA, 'state/v2_matches.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    const m = matches.find(x => x.md5 === md5Of('copy-of-first'));
    check(!!m && m.entry === firstItem.hash && m.d1 === 0 && m.src === '20261224-000000-3' && m.d2 <= 16 && !('md5list' in m) && man.probes?.some(p => p.entry === firstItem.hash),
        `the copy filtered by the old hash is logged with its entry; new-hash distance to the successor ${m && m.d2} (taken from a 96-px preview), and it's a probe for the model`);
    const own = fs.readFileSync(path.join(DATA, 'state/v2_owner.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).find(x => x.key === 'thumb-yes==');
    check(!!own && /^[0-9a-f]{64}$/.test(own.h2) && own.d1 === 0 && Number.isInteger(own.d2) && own.label === 1,
        `an image you × is measured too: its new hash and distances to the old list (${own && own.d1}) and to the nearest successor (${own && own.d2})`);
    const lists = n => fs.readFileSync(path.join(DATA, 'lists', n), 'utf8').split('\n').filter(Boolean);
    const moved = JSON.parse(fs.readFileSync(path.join(DATA, 'state/transfers.json'), 'utf8'));
    check(moved[firstItem.hash]?.how === 'md5list' && !('src' in moved[firstItem.hash]) && lists('transferred.txt').includes(`${firstItem.hash} ${moved[firstItem.hash].h2}`) && lists('hashes2.txt').includes(moved[firstItem.hash].h2),
        'old hash matched closely (distance 0) by a file on your MD5 list: moved at once (off the live list, "old new" in transferred.txt, its new hash on the new list)');
    const pend = JSON.parse(fs.readFileSync(path.join(DATA, 'transfers/pending.json'), 'utf8')).transfers;
    const p2 = pend.find(t => t.legacy === secondItem.hash);
    check(!!p2 && p2.md5 === md5Of('copy-of-second') && /^enc[12]:/.test(p2.preview) && /^[0-9a-f]{64}$/.test(p2.h2) && lists('hashes.txt').includes(secondItem.hash)
        && decryptStr(p2.note) === '0' && !('md5list' in p2),
        'old hash with no known source matched by another file: waits for your OK (still live meanwhile), with an encrypted preview and an encrypted "on your MD5 list" note');
    check(!fs.readFileSync(path.join(DATA, 'state/v2_matches.jsonl'), 'utf8').includes('md5list') && !JSON.stringify(moved).includes(md5Of('copy-of-first')),
        'nothing on the public data branch says which files are on your MD5 list');
    // You approve it on the review screen.
    fs.writeFileSync(path.join(WORK, 'feedback/live-20261226.json'), JSON.stringify({ live: true, decisions: [
        { kind: 'transfer', legacy: secondItem.hash, hash2: p2.h2, md5: p2.md5, label: 1, md5: null, hash: null, at: '2026-12-26' }] }));
    await run('7');
    const moved7 = JSON.parse(fs.readFileSync(path.join(DATA, 'state/transfers.json'), 'utf8'));
    const prog = JSON.parse(fs.readFileSync(path.join(DATA, 'transfers/progress.json'), 'utf8'));
    check(moved7[secondItem.hash]?.how === 'approved' && !lists('hashes.txt').includes(secondItem.hash) && lists('hashes2.txt').includes(p2.h2)
        && !JSON.parse(fs.readFileSync(path.join(DATA, 'transfers/pending.json'), 'utf8')).transfers.some(t => t.legacy === secondItem.hash)
        && prog.moved === 3 && prog.movedBy.approved === 1 && prog.movedBy.md5list === 1 && prog.movedBy.known === 1 && moved7[H('f')]?.src === 'x',
        `your OK moved it; progress: ${prog.moved} of ${prog.oldHashes} moved, ${prog.waitingForYou} waiting for you, ${prog.notSeenYet} not seen yet`);
    const before8 = ['hashes.txt', 'hashes2.txt', 'transferred.txt'].map(n => fs.readFileSync(path.join(DATA, 'lists', n), 'utf8')).join('|');
    await run('8');
    check(['hashes.txt', 'hashes2.txt', 'transferred.txt'].map(n => fs.readFileSync(path.join(DATA, 'lists', n), 'utf8')).join('|') === before8, 'a run with nothing new writes the same lists, byte for byte');
    // Undo of that OK (a withdrawal) puts the old hash back; an old hash sent from a browser joins the list,
    // but one you removed doesn't come back that way; the archive keeps every old hash, moved or not.
    const sent = 'cd'.repeat(32);
    fs.writeFileSync(path.join(WORK, 'feedback/live-20261227.json'), JSON.stringify({ live: true, decisions: [
        { kind: 'transfer', legacy: secondItem.hash, label: null, md5: null, hash: null, at: '2026-12-27' },
        { kind: 'legacy', hash: sent, label: 1, md5: null, at: '2026-12-27' },
        { kind: 'legacy', hash: H('2'), label: 1, md5: null, at: '2026-12-27' }] }));
    await run('9');
    const moved9 = JSON.parse(fs.readFileSync(path.join(DATA, 'state/transfers.json'), 'utf8'));
    check(!moved9[secondItem.hash] && lists('hashes.txt').includes(secondItem.hash) && !lists('transferred.txt').some(l => l.startsWith(secondItem.hash)) && !lists('hashes2.txt').includes(p2.h2),
        'undoing your OK in the browser took the move back: the old hash is live again, its new hash off the new list');
    check(lists('hashes.txt').includes(sent) && !lists('hashes.txt').includes(H('2')), 'an old hash sent from a browser joined the list; one removed earlier (H(2), "don\'t") stayed off');
    const arch = lists('legacy-archive.txt');
    check(arch.includes(firstItem.hash) && arch.includes(secondItem.hash) && arch.includes(H('f')) && arch.includes(sent), `the archive keeps every old hash, moved or not (${arch.length})`);
    // The archive lookup: an old hash nobody has posted since, whose file is on your MD5 list and in an archive.
    const newestB = batches().sort().pop(), it = JSON.parse(fs.readFileSync(path.join(DATA, 'batches', newestB, 'manifest.json'), 'utf8')).items.find(i => !successors9()[i.hash]);
    const file = thumbFile.get(`${it.board}/${it.tim}`);
    fs.appendFileSync(path.join(WORK, 'data/filters.txt'), it.hash + '\n');
    fs.writeFileSync(path.join(WORK, 'data/md5list.enc'), encryptBuf(Buffer.from(JSON.stringify({ own: [md5Of('copy-of-first'), 'arch-1==', 'arch-2=='], auto: ['arch-3=='] }))));
    archiveFiles.set('arch-1==', file);
    const c10 = JSON.parse(fs.readFileSync(path.join(WORK, 'config.json'), 'utf8'));
    c10.archiveLookup = { enabled: true, sites: [`${base}/arch`], perRun: 30, budgetSeconds: 60, gapMs: 0 };
    fs.writeFileSync(path.join(WORK, 'config.json'), JSON.stringify(c10));
    await run('10');
    const moved10 = JSON.parse(fs.readFileSync(path.join(DATA, 'state/transfers.json'), 'utf8'));
    const look = fs.readFileSync(path.join(DATA, 'state/archive_lookup.json'), 'utf8'), lj = JSON.parse(look);
    const al = JSON.parse(fs.readFileSync(path.join(DATA, 'state/stats.json'), 'utf8'))._archiveLookup;
    check(moved10[it.hash]?.how === 'md5list' && !moved10[it.hash].src && lists('transferred.txt').includes(`${it.hash} ${moved10[it.hash].h2}`) && archiveAsked[0] === 'arch-3==' && archiveAsked.length === 4,
        `archive lookup: the archive's copy of an MD5-list file matched an old hash nobody had posted since (distance 0): moved; "auto" lines asked first (${archiveAsked.length} asked)`);
    check(Object.keys(lj.done).length === 4 && !/arch-|=/.test(Object.keys(lj.done).join('')) && !look.includes(md5Of('copy-of-first')) && al.lookedUp === 4 && al.found === 1 && al.moved === 1 && al.left === 0,
        `nothing it keeps names the files (keyed hashes only); totals in stats: ${JSON.stringify({ lookedUp: al.lookedUp, found: al.found, moved: al.moved, left: al.left })}`);
    await run('11');
    check(archiveAsked.length === 4, 'a file looked up once is not asked about again');
}

server.close();
console.log(failures ? `${failures} check(s) failed (logs in ${WORK})` : `all checks passed (logs in ${WORK})`);
process.exit(failures ? 1 : 0);
