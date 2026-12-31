// 4filter collector
// Reads 4chan's read-only JSON API, finds images not seen before and not already covered by the
// filter list, hashes them exactly the way the 4filter userscript does (same canvas code,
// run in Firefox), and lays them out as numbered contact sheets for review.
//
// Layout (DATA_DIR is a branch that is overwritten every run, so it never accumulates history):
//   data/filters.txt                    accepted hashes (main branch)
//   reviews/<batch>.json                review results (main branch)
//   $DATA_DIR/state/threads.json        last-modified per thread, so unchanged threads are skipped
//   $DATA_DIR/state/seen/<day>.txt      MD5s already handled, one file per UTC day last seen
//   $DATA_DIR/state/queue.json          new images waiting for a batch slot
//   $DATA_DIR/state/stats.json          per-board numbers
//   $DATA_DIR/lists/hashes.txt          the whole list as decided so far, for the userscript on every device
//   $DATA_DIR/batches/<batch>/          sheet-NN.jpg.enc + manifest.json, removed once reviewed
//
// Everything image-bearing written to the repository is encrypted with FILTER_KEY (lib/secret.mjs):
// sheets as whole files, previews as "enc2:" strings (lib/secret.mjs). Thumbnails in THUMBS_DIR stay on the runner.

import fs from 'node:fs';
import path from 'node:path';
import { firefox, chromium } from 'playwright';
import { encryptBuf, encryptStr, encryptPreview, decryptStr, decryptBuf } from './lib/secret.mjs';
import { hexDistance } from './lib/hash2.mjs';
// The candidate new hash (lib/hash2.mjs), run in the page next to the old one: measured, not used yet.
const HASH2_SRC = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), 'lib', 'hash2.mjs'), 'utf8').replace(/^export /gm, '');

const ROOT = path.dirname(new URL(import.meta.url).pathname);
const CONFIG = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data-branch'));
const API = (process.env.FOURCHAN_API || 'https://a.4cdn.org').replace(/\/$/, '');
const IMG = (process.env.FOURCHAN_IMG || 'https://i.4cdn.org').replace(/\/$/, '');
const BROWSER = process.env.BROWSER || 'firefox';
const API_GAP_MS = Number(process.env.API_GAP_MS || 1100); // 4chan API rule: max 1 request per second
// Thumbnails come from the CDN (not the API), so a few are fetched in parallel; the gap still caps
// the overall rate (125 ms = at most 8 thumbnails a second).
const IMG_GAP_MS = Number(process.env.IMG_GAP_MS || 125);
const IMG_CONCURRENCY = Number(process.env.IMG_CONCURRENCY || 6);
const NOW = Date.now();
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

/* ------------------------------------------------------------------ files */

const readJson = (p, fallback) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; } };
const writeJson = (p, v) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(v)); };

const statePath = n => path.join(DATA_DIR, 'state', n);
const threadsState = readJson(statePath('threads.json'), {});
const seen = loadSeen();                                 // seenKey(md5) -> time last seen (ms)
let queue = readJson(statePath('queue.json'), []);       // [{md5, board, tim, thread, post, count, t}]
const stats = readJson(statePath('stats.json'), {});
const cleared = readJson(statePath('cleared.json'), {});  // hash -> timestamp: reviewed and not flagged
// (state/negmd5.json, a list of confidently cleared MD5s, was retired on 2026-12-25: every entry was
// also in `seen`, which reposts keep fresh, so it only cost ~9 MB of state per run. Removed below.)

// seen: every file handled before, by MD5, with the time it was last seen; reposts refresh it, so
// files that keep coming back stay remembered. Stored as state/seen/<YYYYMMDD>.txt, one MD5 per line,
// by UTC day. A day's file is written once that day and then left alone (a file seen again is added
// to the newer day; the newest day wins when loading), so old days never need uploading again, and
// each file stays far below GitHub's per-file limit. Whole days are dropped after
// CONFIG.seenRetentionDays, or oldest first if there are more than CONFIG.maxSeen files.
const dayOf = t => new Date(t).toISOString().slice(0, 10).replace(/-/g, '');
// Kept by the first 11 characters of the MD5 (66 of its 128 bits), not all 24: the seen files shrink by
// half (they were 24 MB of the data branch, which every run checks out). Two different files share a
// key with odds of about 1 in 10^14 per new file at a million keys, and the cost would be one file not
// downloaded. Anything that isn't a 24-character MD5 is kept whole.
function seenKey(md5) { return md5.length === 24 ? md5.slice(0, 11) : md5; } // a declaration: loadSeen runs above it
function loadSeen() {
    const m = new Map(), dir = statePath('seen');
    if (fs.existsSync(dir)) {
        for (const f of fs.readdirSync(dir).filter(n => /^\d{8}\.txt$/.test(n)).sort()) {
            const t = Date.UTC(+f.slice(0, 4), +f.slice(4, 6) - 1, +f.slice(6, 8));
            for (const md5 of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) if (md5) m.set(seenKey(md5), t);
        }
    } else {
        for (const [k, t] of Object.entries(readJson(statePath('seen.json'), {}))) m.set(seenKey(k), t); // older format
    }
    return m;
}
function saveSeen() {
    const dir = statePath('seen'), today = dayOf(NOW), byNum = new Map();
    for (const [md5, t] of seen) {
        const k = Math.floor(t / 86400e3); // day number: cheaper than formatting millions of dates
        (byNum.get(k) || byNum.set(k, []).get(k)).push(md5);
    }
    const days = new Map([...byNum].map(([k, list]) => [dayOf(k * 86400e3), list]));
    fs.mkdirSync(dir, { recursive: true });
    for (const f of fs.readdirSync(dir)) if (!days.has(f.slice(0, 8))) fs.rmSync(path.join(dir, f));
    for (const [d, list] of days) {
        const file = path.join(dir, d + '.txt');
        // Today's file is rewritten every run; earlier days only when first written, or once to the short keys.
        const longKeys = () => { const fd = fs.openSync(file, 'r'), b = Buffer.alloc(32); fs.readSync(fd, b, 0, 32, 0); fs.closeSync(fd); return b.toString().split('\n')[0].length === 24; };
        if (d === today || !fs.existsSync(file) || longKeys()) fs.writeFileSync(file, list.sort().join('\n') + '\n');
    }
    fs.rmSync(statePath('seen.json'), { force: true });
}
// How long ago exact reposts were last seen, for the trend history: shows whether a longer memory
// would save downloads.
const REPOST_AGE_BUCKETS = [[1, '<1d'], [3, '1-3d'], [7, '3-7d'], [14, '7-14d'], [30, '14-30d'], [Infinity, '30d+']];
const repostAge = {};
function noteRepostAge(t) {
    const days = (NOW - t) / 86400e3;
    const k = REPOST_AGE_BUCKETS.find(([max]) => days < max)[1];
    repostAge[k] = (repostAge[k] || 0) + 1;
}

function loadHashes(file) {
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8').split(/[\s,]+/).map(s => s.trim().toLowerCase()).filter(s => /^[0-9a-f]{64}$/.test(s));
}
// Your review decisions (feedback/<batch>.json, written by the userscript's review screen).
function loadDecisions() {
    const accepted = [], rejected = [], pending = [], acceptedCands = [], pending2 = [];
    const md5s = new Set(); // files already decided or awaiting a decision: exact reposts need no download
    const fbDir = path.join(ROOT, 'feedback'), cDir = path.join(ROOT, 'candidates');
    const decidedFiles = new Set(fs.existsSync(fbDir) ? fs.readdirSync(fbDir).filter(n => n.endsWith('.json')) : []);
    // Flagged candidates you haven't reviewed yet: near-copies of these shouldn't be sent for review again.
    if (fs.existsSync(cDir)) for (const f of fs.readdirSync(cDir).filter(n => n.endsWith('.json') && !decidedFiles.has(n))) {
        const cands = readJson(path.join(cDir, f), null);
        if (cands) for (const c of cands.candidates) { pending.push(c.hash); if (c.hash2) pending2.push(c.hash2); for (const m of [].concat(c.md5 || [])) md5s.add(m); }
    }
    for (const f of decidedFiles) {
        const fb = readJson(path.join(fbDir, f), null);
        const cands = readJson(path.join(cDir, f), null);
        if (!fb || !cands) continue;
        const byId = new Map(cands.candidates.map(c => [c.id, c]));
        for (const id of fb.accepted || []) { const c = byId.get(id); if (c) { accepted.push(c.hash); acceptedCands.push(c); for (const m of [].concat(c.md5 || [])) md5s.add(m); } }
        // Rejections judged from unreadable previews aren't used to suppress anything.
        if (!fb.ignoreRejections) for (const r of fb.rejected || []) { const c = byId.get(r.id); if (c) { rejected.push(c.hash); for (const m of [].concat(c.md5 || [])) md5s.add(m); } }
    }
    // Your decisions in the browser have the last word on a hash (see loadBrowserDecisions).
    const browser = loadBrowserDecisions(fbDir);
    for (const m of browser.md5s) md5s.add(m);
    const browserYes = [...browser.byHash].filter(([, l]) => l === 1).map(([h]) => h);
    const browserNo = [...browser.byHash].filter(([, l]) => l === 0).map(([h]) => h);
    // The list as decided so far (published as lists/hashes.txt): data/filters.txt, accepted candidates
    // and what you filtered in the browser, minus every hash whose latest browser decision is "don't".
    const list = [...new Set([...loadHashes(path.join(ROOT, 'data', 'filters.txt')), ...accepted, ...browserYes])]
        .filter(h => /^[0-9a-f]{64}$/.test(h) && browser.byHash.get(h) !== 0);
    return {
        accepted, pending, md5s, list, browserYes, browserNo, examples: browser.examples, acceptedCands, pending2,
        transferDecisions: browser.transferDecisions, manualH2: browser.manualH2,
        rejected: [...rejected.filter(h => browser.byHash.get(h) !== 1), ...browserNo],
    };
}
// feedback/live-<day>.json, written by the userscript: {decisions: [{md5, hash, label, kind, at}]}.
// label 1 = filter it, 0 = don't, null = an undo of an earlier decision on that image. kind: "live" (✓/✗
// on the live model's calls; also when missing), "manual" (the hide button), "unfilter" (shown again from
// the corner panel: the image's own hash), "removehash" (a stored hash taken off the list), "legacy" (an
// old hash only that browser had, sent so the collector looks for its images: never overrides a removal),
// "transfer" / "removehash2" (the move to the new hash; see below). The latest decision per hash counts
// (by day, then file, then order in the file).
function loadBrowserDecisions(fbDir) {
    const found = [];
    if (fs.existsSync(fbDir)) for (const f of fs.readdirSync(fbDir).filter(n => /^live-.*\.json$/.test(n)).sort()) {
        const doc = readJson(path.join(fbDir, f), null);
        (Array.isArray(doc?.decisions) ? doc.decisions : []).forEach((d, i) => { if (d && typeof d === 'object') found.push([String(d.at || ''), f, i, d]); });
    }
    found.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0) || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) || a[2] - b[2]);
    const byHash = new Map(), hashOfMd5 = new Map(), md5s = new Set();
    const examples = new Map(); // md5 or hash -> your latest decision naming its thumbnail (board, tim)
    const transferDecisions = [], manualH2 = new Map(); // your transfer OKs and rejections; new hashes of your ×
    for (const [, , , d] of found) {
        if (d.kind === 'transfer' || d.kind === 'removehash2') { transferDecisions.push(d); continue; }
        const dh = typeof d.hash === 'string' ? d.hash.toLowerCase() : '';
        if (d.kind === 'legacy' && byHash.get(dh) === 0) continue;
        if ((d.kind === 'manual' || d.label == null) && /^[0-9a-f]{64}$/.test(dh)) {
            if (d.label === 1 && /^[0-9a-f]{64}$/i.test(d.hash2 || '') && !(d.q2 < (CONFIG.newHashMinQuality ?? 50))) manualH2.set(dh, d.hash2.toLowerCase()); else manualH2.delete(dh);
        }
        const exKey = (typeof d.md5 === 'string' && d.md5) || (typeof d.hash === 'string' && d.hash.toLowerCase()) || null;
        if (exKey && d.label == null) examples.delete(exKey);
        else if (exKey && (d.label === 0 || d.label === 1) && /^\w+$/.test(String(d.board || '')) && Number.isSafeInteger(d.tim))
            examples.set(exKey, { key: exKey, board: d.board, tim: d.tim, label: d.label, kind: d.kind || 'live', hash: /^[0-9a-f]{64}$/i.test(d.hash || '') ? d.hash.toLowerCase() : null, matched: d.matched || null });
        else if (exKey) examples.delete(exKey); // a later decision without a thumbnail replaces it
        const md5 = typeof d.md5 === 'string' && d.md5 ? d.md5 : null;
        let hash = typeof d.hash === 'string' ? d.hash.trim().toLowerCase() : '';
        if (!/^[0-9a-f]{64}$/.test(hash)) hash = (md5 && hashOfMd5.get(md5)) || ''; // an undo may name only the file
        if (md5 && hash) hashOfMd5.set(md5, hash);
        if (md5 && (d.label === 0 || d.label === 1)) md5s.add(md5);
        if (!hash) continue;
        if (d.label === 0 || d.label === 1) byHash.set(hash, d.label);
        else if (d.label == null) byHash.delete(hash);
    }
    return { byHash, md5s, examples: [...examples.values()], transferDecisions, manualH2 };
}
const decisions = loadDecisions();

/* ------------------------------------------------------------------ the move to the new hash */
// Every old hash ("legacy") moves to the new hash list (lib/hash2.mjs) once it has a successor: the new
// hash of an image it stands for. Until then it stays on the live list and keeps filtering as before.
//   automatic: entries from images you accepted (their own image, state/v2_successors.json), your ×
//              (the image you pressed it on), and a file on your MD5 list that an old hash matches;
//   your OK:   any other match of an old hash goes to transfers/pending.json, shown on your review
//              screen; the Transfer button in the corner pop-up does the same from your own browsing.
// state/transfers.json: legacy -> {h2, how, src, at}. A moved old hash leaves lists/hashes.txt (live)
// and is listed in lists/transferred.txt; data/legacy-archive.txt on main keeps every old hash.
const successors = readJson(statePath('v2_successors.json'), {});
const transfers = readJson(statePath('transfers.json'), {});
const transferQueue = readJson(statePath('transfer_queue.json'), {});      // legacy -> the match waiting for you
const transferRejected = readJson(statePath('transfer_rejected.json'), {}); // legacy -> MD5s you said were wrong matches
for (const t of Object.values(transfers)) if (t.how === 'md5list') delete t.src; // never a file name from your MD5 list
for (const t of Object.values(transferQueue)) if ('md5list' in t) { t.note = encryptStr(t.md5list ? '1' : '0'); delete t.md5list; }
const TODAY = new Date(NOW).toISOString().slice(0, 10);
const HEX64 = /^[0-9a-f]{64}$/;
const removedV2 = new Set();
for (const d of decisions.transferDecisions) {
    if (d.kind === 'removehash2') { if (HEX64.test(String(d.hash2 || '').toLowerCase())) removedV2.add(d.hash2.toLowerCase()); continue; }
    const L = String(d.legacy || '').toLowerCase();
    if (!HEX64.test(L)) continue;
    if (d.label === 1 && HEX64.test(String(d.hash2 || '').toLowerCase())) {
        if (!transfers[L]) transfers[L] = { h2: d.hash2.toLowerCase(), how: d.via === 'browser' ? 'browser' : 'approved', ...(d.md5 ? { src: d.md5 } : {}), at: String(d.at || TODAY).slice(0, 10) };
        delete transferQueue[L];
    } else if (d.label == null) { // an undo in the browser: only your own moves are taken back
        if (transfers[L] && (transfers[L].how === 'browser' || transfers[L].how === 'approved')) delete transfers[L];
    } else if (d.label === 0) {
        const md5 = d.md5 || transferQueue[L]?.md5;
        if (md5 && !(transferRejected[L] ||= []).includes(md5)) transferRejected[L].push(md5);
        if (transferQueue[L] && (!d.md5 || transferQueue[L].md5 === d.md5)) delete transferQueue[L];
    }
}
for (const L of decisions.list) {
    if (transfers[L]) continue;
    const s = successors[L];
    // A near-flat image (quality under newHashMinQuality) never matches by the new hash: its old hash stays.
    if (s && HEX64.test(s.h2) && !(s.q2 < (CONFIG.newHashMinQuality ?? 50))) transfers[L] = { h2: s.h2, how: 'known', src: s.id, at: TODAY };
    else if (decisions.manualH2.has(L)) transfers[L] = { h2: decisions.manualH2.get(L), how: 'known', src: 'x', at: TODAY };
}
const listSet = new Set(decisions.list);
const liveLegacy = decisions.list.filter(h => !transfers[h]);
const liveLegacySet = new Set(liveLegacy);
// The new list: successors of the old hashes on the list, and of ones only your browser had that you moved.
const v2Of = () => [...new Set(Object.entries(transfers)
    .filter(([L, t]) => listSet.has(L) || t.how === 'browser' || t.how === 'approved').map(([, t]) => t.h2))].filter(h => !removedV2.has(h));
const v2Known = [...new Set([...v2Of(), ...decisions.pending2])];
const v2Words = v2Known.map(h => hexToWordsEarly(h));
const knownHashes = [...new Set([...liveLegacy, ...decisions.pending])];
const rejectedWords = [...new Set(decisions.rejected)].map(h => hexToWordsEarly(h));
function hexToWordsEarly(hex) { const w = new Uint32Array(8); for (let i = 0; i < 8; i++) w[i] = parseInt(hex.substr(i * 8, 8), 16) >>> 0; return w; }

/* ------------------------------------------------------------------ hashing helpers (must match the userscript) */

const hexToWords = hex => { const w = new Uint32Array(8); for (let i = 0; i < 8; i++) w[i] = parseInt(hex.substr(i * 8, 8), 16) >>> 0; return w; };
const popcount32 = x => { x -= (x >>> 1) & 0x55555555; x = (x & 0x33333333) + ((x >>> 2) & 0x33333333); return Math.imul((x + (x >>> 4)) & 0x0F0F0F0F, 0x01010101) >>> 24; };
const rev16 = v => { v = ((v >>> 1) & 0x5555) | ((v & 0x5555) << 1); v = ((v >>> 2) & 0x3333) | ((v & 0x3333) << 2); v = ((v >>> 4) & 0x0F0F) | ((v & 0x0F0F) << 4); return ((v >>> 8) & 0x00FF) | ((v & 0x00FF) << 8); };
const flipWords = w => Uint32Array.from(w, x => ((rev16(x >>> 16) << 16) | rev16(x & 0xFFFF)) >>> 0);
function distance(a, b, limit = 999) {
    let d = 0;
    for (let k = 0; k < 8; k++) { d += popcount32(a[k] ^ b[k]); if (d > limit) return d; }
    return d;
}
const knownWords = knownHashes.map(hexToWords);
function matchesList(w, list, limit = CONFIG.hammingDistance) {
    const wf = CONFIG.matchMirrored ? flipWords(w) : null;
    for (const k of list) {
        if (distance(w, k, limit) <= limit) return true;
        if (wf && distance(wf, k, limit) <= limit) return true;
    }
    return false;
}
// Already filtered by the new hash: within newHashDistance (32 of 256) of the new list, mirrored too;
// near-flat images (quality under newHashMinQuality, 50) never match by the new hash.
function matchesV2(res) {
    if (!res || !res.h2 || (res.q2 ?? 0) < (CONFIG.newHashMinQuality ?? 50)) return false;
    const T = CONFIG.newHashDistance ?? 32, a = hexToWords(res.h2), b = hexToWords(res.h2m);
    for (const k of v2Words) if (distance(a, k, T) <= T || distance(b, k, T) <= T) return true;
    return false;
}
// "Already filtered": within knownDistance if set, else hammingDistance. It should equal the
// userscript's Hamming distance setting (15), since anything within that is hidden in the browser.
const matchesKnown = w => matchesList(w, knownWords, CONFIG.knownDistance ?? CONFIG.hammingDistance);
// The list entry an image matched (nearest), for the new-hash measurement.
function knownEntry(w) {
    const wf = flipWords(w);
    let best = null;
    for (let i = 0; i < knownWords.length; i++) {
        const d = Math.min(distance(w, knownWords[i], 64), distance(wf, knownWords[i], 64));
        if (!best || d < best.d) best = { entry: knownHashes[i], d };
    }
    return best;
}
// Near-blank hashes (mostly white or mostly dark images) and the looser distance would let one rejected
// screenshot skip unrelated white-background drawings; same rules as the passed-over list below.
let rejectedInformative = null;
const matchesRejected = w => matchesList(w, rejectedInformative ||= rejectedWords.filter(informativeWords), CONFIG.clearedDistance);

// Images already reviewed and passed over. Near-blank hashes (mostly white or mostly dark images,
// e.g. text screenshots) are left out, and a stricter distance is used, so a passed-over
// screenshot can't hide a white-background wojak drawing.
function informativeWords(w) { let ones = 0; for (const x of w) ones += popcount32(x); return ones > 56 && ones < 200; }
const isInformative = hex => informativeWords(hexToWords(hex));
let clearedWords = null;
function matchesCleared(w) {
    clearedWords ||= Object.keys(cleared).map(hexToWords);
    const limit = CONFIG.clearedDistance;
    const wf = CONFIG.matchMirrored ? flipWords(w) : null;
    for (const k of clearedWords) {
        if (distance(w, k, limit) <= limit) return true;
        if (wf && distance(wf, k, limit) <= limit) return true;
    }
    return false;
}

/* ------------------------------------------------------------------ polite HTTP */

let lastApi = 0, lastImg = 0;
const metrics = { apiRequests: 0, api304: 0, imgRequests: 0, imgBytes: 0, phases: {} };
// Per-board counts for this run only, appended to state/history.jsonl (see writeHistory) so trends
// over weeks can be seen. Keys: posts (image posts read), files (distinct files among them),
// seen (exact reposts of a file handled before), md5 (exact reposts of a decided or confidently
// cleared file), inQueue (already waiting), queued (new files), trialDrop, dead, failed, retry,
// known (near-copy of a filtered image), rejected, cleared (near-copy of a passed-over image),
// toModel (sent to the model), reread (posts already handled in an earlier run), merged (near-duplicates merged within the batch).
const runBoards = {};
const inc = (board, key, n = 1) => { const b = runBoards[board] ||= {}; b[key] = (b[key] || 0) + n; };
const phase = (name, t0) => { metrics.phases[name] = Math.round((Date.now() - t0) / 100) / 10; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
// Requests of one kind take turns through a chain, so parallel callers still respect the gap.
const slots = { api: Promise.resolve(), img: Promise.resolve() };
function throttle(kind) {
    const gap = kind === 'api' ? API_GAP_MS : IMG_GAP_MS;
    const turn = slots[kind].then(async () => {
        const last = kind === 'api' ? lastApi : lastImg;
        const wait = last + gap - Date.now();
        if (wait > 0) await sleep(wait);
        if (kind === 'api') lastApi = Date.now(); else lastImg = Date.now();
    });
    slots[kind] = turn;
    return turn;
}
const HEADERS = { 'User-Agent': CONFIG.userAgent };

async function getJson(url, ifModifiedSince) {
    await throttle('api');
    const headers = { ...HEADERS };
    if (ifModifiedSince) headers['If-Modified-Since'] = ifModifiedSince;
    const r = await fetch(url, { headers, signal: AbortSignal.timeout(30000) });
    metrics.apiRequests++;
    if (r.status === 304) { metrics.api304++; return { notModified: true }; }
    if (r.status === 404) return { gone: true };
    if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
    return { json: await r.json(), lastModified: r.headers.get('last-modified') };
}

async function getImage(url) {
    await throttle('img');
    const r = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(30000) });
    metrics.imgRequests++;
    if (!r.ok) { await r.body?.cancel(); throw Object.assign(new Error(`HTTP ${r.status} for ${url}`), { status: r.status }); }
    const buf = Buffer.from(await r.arrayBuffer());
    metrics.imgBytes += buf.length;
    return buf;
}

/* ------------------------------------------------------------------ 1. find new images */

// Established boards are CONFIG.boards. With CONFIG.trialAllWorksafe, every other work-safe board
// (4chan's boards.json, ws_board 1) is a trial board, unless it's in CONFIG.excludeBoards. Trial boards
// send at most CONFIG.trialCapPerRun images per run to review: enough to measure a hit rate.
// Adult boards are never added automatically.
let BOARDS = [...CONFIG.boards];
const TRIAL = new Set();
async function loadBoards() {
    if (!CONFIG.trialAllWorksafe) return;
    try {
        const r = await getJson(`${API}/boards.json`);
        const exclude = new Set([...(CONFIG.excludeBoards || []), ...CONFIG.boards]);
        for (const b of r.json.boards) if (b.ws_board === 1 && !exclude.has(b.board)) TRIAL.add(b.board);
        // Trial boards in order of expected value: matches found per minute of scanning, times the hours
        // since the board was last scanned (fast boards lose images when skipped; nothing is starved).
        // Boards without data yet get the median yield, so they still get measured.
        const yieldOf = b => { const st = stats[b] || {}; return st.scanSeconds ? ((st.flagged || 0) + 1) / (st.scanSeconds / 60 + 1) : null; };
        const known = [...TRIAL].map(yieldOf).filter(v => v != null).sort((a, b) => a - b);
        const median = known.length ? known[Math.floor(known.length / 2)] : 1;
        const hours = b => { const t = stats[b] && stats[b].lastPolled; return t ? Math.min(24, (NOW - t) / 3600e3) : 24; };
        const priority = b => (yieldOf(b) ?? median) * hours(b);
        BOARDS = [...CONFIG.boards, ...[...TRIAL].sort((a, b) => priority(b) - priority(a))];
    } catch (e) { log(`boards.json failed (${e.message}); established boards only`); }
}
const scanDeadline = () => NOW + (CONFIG.scanBudgetMinutes || 30) * 60e3;
let deadline = Infinity;

async function scanBoard(board) {
    const bs = threadsState[board] ||= { lastModified: null, threads: {} };
    const st = stats[board] ||= { runs: 0, threadsFetched: 0, postsWithImages: 0, newImages: 0, alreadyFiltered: 0, queued: 0, reviewed: 0, flagged: 0 };
    st.runs++;

    // Slow trial boards: if the last few polls found few new files per hour, poll less often.
    // Established boards are always polled.
    const recent = st.recentNew || [];
    if (isQuiet(board, st) && st.lastPolled && NOW - st.lastPolled < CONFIG.quietIntervalHours * 3600e3) {
        log(`/${board}/: quiet board, skipped until ${CONFIG.quietIntervalHours}h after its last poll`);
        return;
    }
    const hoursSincePoll = st.lastPolled ? Math.max(0.1, (NOW - st.lastPolled) / 3600e3) : 1;
    const notePoll = n => {
        (st.recentNew = recent).push(n); st.recentNew = st.recentNew.slice(-10);
        (st.recentHours ||= []).push(Math.round(hoursSincePoll * 100) / 100); st.recentHours = st.recentHours.slice(-10);
    };
    st.lastPolled = NOW;
    const queuedBefore = st.queued;

    // The catalog lists every live thread with its image count, in one request. Threads whose
    // image count hasn't gone up since last time (text-only replies) are not re-read.
    const list = await getJson(`${API}/${board}/catalog.json`, bs.lastModified);
    if (list.notModified) { log(`/${board}/: nothing changed since last run`); notePoll(0); return; }
    bs.lastModified = list.lastModified;

    const live = {};
    for (const page of list.json) for (const t of page.threads) live[t.no] = { images: t.images || 0, opImage: !!t.tim, entry: t };
    // A thread is re-read if its image count went up, or if its last replies show an image newer than
    // the last post handled (the count can stand still when other images were deleted).
    const newestImage = no => Math.max(0, ...(live[no].entry.last_replies || []).filter(p => p.tim).map(p => p.no));
    const changed = Object.keys(live).filter(no => {
        const prev = bs.threads[no];
        return !prev || typeof prev !== 'object' || live[no].images > prev.images || (prev.last && newestImage(no) > prev.last);
    });
    st.threadsSkippedNoNewImages = (st.threadsSkippedNoNewImages || 0) + Object.keys(live).length - changed.length;
    log(`/${board}/: ${Object.keys(live).length} threads, ${changed.length} with new images`);

    const counts = new Map(); // md5 -> {count, first post}
    // Highest post number handled per thread, so posts read before (a thread fetched in full again)
    // aren't counted as new posts or as reposts in the trend history.
    const lastPost = {};
    const addPost = (p, no) => {
        // Spoilered images are included: 4chan still makes their real thumbnail (<tim>s.jpg), and the
        // userscript (2.3.0 on) hashes spoilered posts by that thumbnail, so their hashes match.
        if (!p.tim || !p.md5 || p.filedeleted) return;
        const prevLast = bs.threads[no]?.last;
        if (prevLast && p.no <= prevLast) { inc(board, 'reread'); return; }
        lastPost[no] = Math.max(lastPost[no] || 0, p.no);
        st.postsWithImages++;
        inc(board, 'posts');
        const isOp = p.resto === 0;
        const c = counts.get(p.md5);
        if (c) { c.count++; if (isOp) c.op = true; }
        else counts.set(p.md5, { md5: p.md5, board, tim: p.tim, ext: p.ext, thread: Number(no), post: p.no, count: 1, op: isOp });
    };
    // The catalog carries each thread's last 5 replies. If every image added since the last check is
    // among them (usual on an hourly schedule), take them from there instead of fetching the thread.
    // Image counts come from the same catalog snapshot, so the newest N images are the last N image
    // posts in last_replies.
    const fromCatalog = no => {
        const e = live[no].entry, prev = bs.threads[no];
        const imgs = (e.last_replies || []).filter(p => p.tim);
        const isNew = !prev || typeof prev !== 'object';
        const need = isNew ? live[no].images : live[no].images - prev.images;
        // Images newer than the last post handled; when that's known, every one of them is taken
        // (deleted images elsewhere in the thread make the count difference smaller than this).
        const fresh = !isNew && prev.last ? imgs.filter(p => p.no > prev.last) : imgs.slice(Math.max(0, imgs.length - need));
        if (need > fresh.length) return false;  // more new images than the catalog shows: read the thread
        if (isNew) addPost({ ...e, resto: 0 }, no);
        for (const p of fresh) addPost(p, no);
        return true;
    };
    const threadEntry = no => {
        const last = Math.max(bs.threads[no]?.last || 0, lastPost[no] || 0);
        return last ? { images: live[no].images, last } : { images: live[no].images };
    };
    let stopped = false;
    for (const no of changed) {
        if (fromCatalog(no)) { st.threadsFromCatalog = (st.threadsFromCatalog || 0) + 1; metrics.threadsFromCatalog = (metrics.threadsFromCatalog || 0) + 1; bs.threads[no] = threadEntry(no); continue; }
        if (Date.now() > deadline) { stopped = true; break; }
        let res;
        try { res = await getJson(`${API}/${board}/thread/${no}.json`); }
        catch (e) { log(`  thread ${no}: ${e.message}`); continue; }
        if (res.gone) continue;
        st.threadsFetched++;
        for (const p of res.json.posts) addPost(p, no);
        bs.threads[no] = threadEntry(no);
    }
    // Stopped by the time limit: clear the catalog date so the next run doesn't get "not modified"
    // and skip the threads this run didn't reach.
    if (stopped) { bs.lastModified = null; log(`/${board}/: time limit reached mid-board`); }
    // Forget threads that have fallen off the board.
    for (const no of Object.keys(bs.threads)) if (!(no in live)) delete bs.threads[no];

    const queued = new Map(queue.map(q => [q.md5, q]));
    for (const item of counts.values()) {
        inc(board, 'files');
        const lastSeen = seen.get(seenKey(item.md5));
        if (lastSeen) { inc(board, 'seen'); noteRepostAge(lastSeen); seen.set(seenKey(item.md5), NOW); continue; }
        if (decisions.md5s.has(item.md5)) {
            seen.set(seenKey(item.md5), NOW);
            st.skippedByMd5 = (st.skippedByMd5 || 0) + 1; metrics.skippedByMd5 = (metrics.skippedByMd5 || 0) + 1;
            inc(board, 'md5');
            continue;
        }
        const q = queued.get(item.md5);
        if (q) { q.count += item.count; if (item.op) q.op = true; inc(board, 'inQueue'); continue; }
        queue.push({ ...item, t: NOW });
        st.queued++;
        inc(board, 'queued');
    }
    notePoll(st.queued - queuedBefore);
}

// A trial board is quiet when its last CONFIG.quietPolls polls queued fewer than CONFIG.quietThreshold
// new files per hour between polls (polls recorded before hours were kept count as an hour each).
function isQuiet(board, st) {
    if (CONFIG.boards.includes(board)) return false;
    const k = CONFIG.quietPolls, n = (st.recentNew || []).slice(-k);
    if (n.length < k) return false;
    const h = (st.recentHours || []).slice(-k);
    const hours = n.reduce((sum, _, i) => sum + (h[h.length - n.length + i] ?? 1), 0);
    return n.reduce((a, b) => a + b, 0) / Math.max(hours, 0.1) < CONFIG.quietThreshold;
}

/* ------------------------------------------------------------------ 2. hash, filter, build sheets */

const PAGE_CODE = `
window.hashAndPreview = async function (dataUrl, previewSize) {
    const img = new Image();
    img.src = dataUrl;
    await img.decode();
    // Identical to the userscript: 16x16 drawImage, gray = round((r+g+b)/3), bit = gray > mean.
    const size = 16;
    const c = document.createElement('canvas');
    c.width = size; c.height = size;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, size, size);
    const data = ctx.getImageData(0, 0, size, size).data;
    const grays = [];
    for (let i = 0; i < data.length; i += 4) grays.push(Math.round((data[i] + data[i + 1] + data[i + 2]) / 3));
    const avg = grays.reduce((a, b) => a + b, 0) / grays.length;
    const bits = grays.map(v => v > avg ? '1' : '0').join('');
    let hash = '';
    for (let i = 0; i < bits.length; i += 4) hash += parseInt(bits.substr(i, 4), 2).toString(16);

    // Small preview for the import screen.
    const p = document.createElement('canvas');
    const s = Math.min(previewSize / img.naturalWidth, previewSize / img.naturalHeight, 1);
    p.width = Math.max(1, Math.round(img.naturalWidth * s));
    p.height = Math.max(1, Math.round(img.naturalHeight * s));
    p.getContext('2d').drawImage(img, 0, 0, p.width, p.height);
    // WebP: about a fifth smaller than JPEG at the same setting (measured on 300 stored previews).
    let preview = p.toDataURL('image/webp', 0.7);
    if (!preview.startsWith('data:image/webp')) preview = p.toDataURL('image/jpeg', 0.7); // no WebP encoder here
    // The new hash, from the thumbnail's own pixels, and from its preview (to measure how far apart those are).
    const f = document.createElement('canvas');
    f.width = img.naturalWidth; f.height = img.naturalHeight;
    const fctx = f.getContext('2d', { willReadFrequently: true });
    fctx.drawImage(img, 0, 0);
    const h2 = hash2(fctx.getImageData(0, 0, f.width, f.height).data, f.width, f.height);
    const h2p = hash2(p.getContext('2d').getImageData(0, 0, p.width, p.height).data, p.width, p.height);
    return { hash, preview, h2: h2.hash, h2m: h2.mirror, q2: h2.quality, h2p: h2p.hash };
};
window.hash2Of = async function (dataUrl) {
    const img = new Image();
    img.src = dataUrl;
    await img.decode();
    const f = document.createElement('canvas');
    f.width = img.naturalWidth; f.height = img.naturalHeight;
    const ctx = f.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0);
    return hash2(ctx.getImageData(0, 0, f.width, f.height).data, f.width, f.height);
};

window.drawSheet = async function (tiles, opts) {
    const { cols, rows, tile, label } = opts;
    const c = document.createElement('canvas');
    c.width = cols * tile;
    c.height = rows * (tile + label);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#1b1b1b';
    ctx.fillRect(0, 0, c.width, c.height);
    for (let i = 0; i < tiles.length; i++) {
        const x = (i % cols) * tile, y = Math.floor(i / cols) * (tile + label);
        const img = new Image();
        img.src = tiles[i].dataUrl;
        await img.decode();
        const s = Math.min((tile - 4) / img.naturalWidth, (tile - 4) / img.naturalHeight);
        const w = img.naturalWidth * s, h = img.naturalHeight * s;
        ctx.drawImage(img, x + (tile - w) / 2, y + label + (tile - h) / 2, w, h);
        ctx.fillStyle = '#ffd400';
        ctx.fillRect(x, y, tile, label);
        ctx.fillStyle = '#000';
        ctx.font = 'bold ' + (label - 4) + 'px sans-serif';
        ctx.textBaseline = 'top';
        ctx.fillText(String(tiles[i].n), x + 4, y + 2);
        ctx.strokeStyle = '#444';
        ctx.strokeRect(x + 0.5, y + 0.5, tile - 1, tile + label - 1);
    }
    return c.toDataURL('image/jpeg', 0.82);
};
`;

// ---- the new hash, measured for three days before anything uses it (see lib/hash2.mjs)
// state/v2_successors.json: for each list entry that came from an image you accepted, that image's new
// hash ("successor"), from the candidate's own thumbnail hash when it has one, else from its stored
// preview (the same picture at 96 px). state/v2_matches.jsonl: every image the old hash filtered, with
// the entry it matched and how far its new hash is from that entry's successor. Up to 40 of them a run
// go to model/score.py as "probes", so the image model can say whether they're the same picture.
// The owner's 4chan X MD5 filter (data/md5list.enc, encrypted: it shows what he filters): a file on it is
// one he filters, exactly. "own": lines he added himself; "auto": lines 4filter added (hash matches he
// didn't un-filter, and his ×). Used only to measure, for now: how often his exact files come back, and
// which list entries they match (those could later move to the new hash without asking him).
const md5List = (() => {
    try { const j = JSON.parse(decryptBuf(fs.readFileSync(path.join(ROOT, 'data', 'md5list.enc'))).toString()); return { own: new Set(j.own), auto: new Set(j.auto) }; }
    catch { return { own: new Set(), auto: new Set() }; }
})();
const md5ListKind = md5 => md5List.own.has(md5) ? 'own' : md5List.auto.has(md5) ? 'auto' : null;
async function buildSuccessors(page) {
    if (!process.env.FILTER_KEY) return;
    const todo = decisions.acceptedCands.filter(c => c.hash && !successors[c.hash]);
    let added = 0;
    for (let i = 0; i < todo.length; i += 100) {
        const chunk = todo.slice(i, i + 100);
        const fromPreview = chunk.filter(c => !c.hash2 && c.preview);
        for (const c of chunk.filter(c => c.hash2)) { successors[c.hash] = { h2: c.hash2, id: c.id, src: 'thumb' }; added++; }
        const urls = fromPreview.map(c => { try { return decryptStr(c.preview); } catch { return null; } });
        const res = await page.evaluate(async list => Promise.all(list.map(u => u ? window.hash2Of(u).catch(() => null) : null)), urls);
        fromPreview.forEach((c, k) => { if (res[k]) { successors[c.hash] = { h2: res[k].hash, id: c.id, src: 'preview', q2: res[k].quality }; added++; } });
    }
    if (added) { writeJson(statePath('v2_successors.json'), successors); log(`new hash: ${added} successor(s) computed (${Object.keys(successors).length} in all)`); }
}
// An old hash on the live list matched this image. A file on your MD5 list (one you filter) moves the entry
// now when the old hash is a close match (distance up to md5ListMoveDistance, 4: the same picture 90% of
// the time or more, measured on entries whose image was known; at 5-15 it was about half). Otherwise the
// image waits for your OK on the review screen, one image per entry at a time, never one you already said
// was a wrong match for it.
function offerTransfer(q, r, w) {
    const k = knownEntry(w), L = k && k.entry;
    if (!L || !liveLegacySet.has(L) || transfers[L] || (r.res.q2 ?? 0) < (CONFIG.newHashMinQuality ?? 50)) return;
    const onList = !!md5ListKind(q.md5);
    // Which files are on your MD5 list is never written in the clear (the data branch is public): no file
    // name for these moves, and every waiting image carries the same-sized encrypted note ("1" = on it).
    if (onList && k.d <= (CONFIG.md5ListMoveDistance ?? 4)) { transfers[L] = { h2: r.res.h2, how: 'md5list', at: TODAY }; delete transferQueue[L]; return; }
    if (transferQueue[L] || (transferRejected[L] || []).includes(q.md5)) return;
    transferQueue[L] = { h2: r.res.h2, q2: r.res.q2, d1: k.d, md5: q.md5, board: q.board, tim: q.tim, ext: q.ext, thread: q.thread, post: q.post,
        note: encryptStr(onList ? '1' : '0'), preview: encryptPreview(r.res.preview), at: TODAY };
}
function measureHash2(matched, chosen) {
    const succ = Object.entries(successors).map(([entry, s]) => ({ entry, id: s.id, h2: s.h2 }));
    const near = (h, hm) => {
        let best = null;
        for (const s of succ) { const d = Math.min(hexDistance(h, s.h2), hexDistance(hm, s.h2)); if (!best || d < best.d) best = { d, e: s.entry, id: s.id }; }
        return best;
    };
    const day = new Date(NOW).toISOString().slice(0, 10), lines = [], probes = [];
    for (const { q, r, w } of matched) {
        const k = knownEntry(w), s = successors[k.entry];
        const d2 = s ? Math.min(hexDistance(r.res.h2, s.h2), hexDistance(r.res.h2m, s.h2)) : null;
        lines.push(JSON.stringify({ t: day, md5: q.md5, board: q.board, tim: q.tim, entry: k.entry, d1: k.d, h2: r.res.h2, q2: r.res.q2, ...(s ? { src: s.id, d2 } : {}) }));
        if (s && probes.length < 40) probes.push({ entry: k.entry, src: s.id, d1: k.d, d2, q2: r.res.q2, dataUrl: r.dataUrl });
    }
    // New images: how near each is, in the new hash, to an image you accepted (kept when within 64 of 256).
    for (const it of chosen) if (it.h2) { const b = near(it.h2, it.h2m); if (b && b.d <= 64) it.v2 = b; }
    // Files on your MD5 list this run: filtered by the old hash, or not (sent to the model).
    const onList = matched.filter(({ q }) => md5ListKind(q.md5)).length, offList = chosen.filter(it => md5ListKind(it.md5)).length;
    if (onList || offList) { metrics.md5listMatched = onList; metrics.md5listNotMatched = offList; }
    const file = statePath('v2_matches.jsonl');
    let old = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
    // Rows written 2026-12-26 to 12-29 said which files were on your MD5 list, in the clear: taken out.
    const leaked = old.some(l => l.includes('"md5list"'));
    if (leaked) old = old.map(l => { if (!l.includes('"md5list"')) return l; const { md5list, ...rest } = JSON.parse(l); return JSON.stringify(rest); });
    if (lines.length || leaked) fs.writeFileSync(file, old.concat(lines).slice(-30000).join('\n') + '\n');
    return { probes };
}

async function buildBatch(page) {
    // Catalog images on priority boards always go first and are never held back by the cap;
    // everything else is most-reposted first, up to the cap.
    const priority = new Set(CONFIG.priorityBoards || []);
    const isCatalog = q => q.op && priority.has(q.board);
    const trialOrder = (a, b) => TRIAL.has(a.board) && TRIAL.has(b.board) ? (a.md5 < b.md5 ? -1 : a.md5 > b.md5 ? 1 : 0) : 0;
    queue.sort((a, b) => isCatalog(b) - isCatalog(a) || b.count - a.count || a.t - b.t || trialOrder(a, b));
    const items = [];
    const cap = CONFIG.maxReviewPerRun;
    let capped = 0;     // reviewable images counted against the cap
    const trialCap = CONFIG.trialCapPerRun || 50, trialTaken = {};
    let trialDropped = 0;
    const trialFull = q => TRIAL.has(q.board) && (trialTaken[q.board] || 0) >= trialCap;
    const remaining = [];
    let skippedKnown = 0, skippedRejected = 0, skippedCleared = 0, failed = 0, deadSkipped = 0, retried = 0;
    const h2Matched = []; // already filtered (old hash): logged for the new-hash measurement

    // A thread that has fallen off the board takes its thumbnails with it (usually within hours on
    // fast boards). Once one of its thumbnails 404s, the rest of that thread's queue is dropped
    // without requesting them. Threads still live are never written off this way, since a single
    // 404 there is just one deleted post.
    const isLive = q => !!threadsState[q.board]?.threads?.[q.thread];
    const deadThreads = new Set();
    const threadKey = q => `${q.board}/${q.thread}`;

    async function fetchAndHash(q) {
        if (deadThreads.has(threadKey(q))) return { dead: true };
        let bytes;
        try { bytes = await getImage(`${IMG}/${q.board}/${q.tim}s.jpg`); }
        catch (e) {
            if (e.status === 404) { if (!isLive(q)) deadThreads.add(threadKey(q)); return { failed: true }; }
            return { retry: true }; // rate limit, server or network error: try again next run
        }
        const dataUrl = 'data:image/jpeg;base64,' + bytes.toString('base64');
        try { return { dataUrl, res: await page.evaluate(([u, s]) => window.hashAndPreview(u, s), [dataUrl, CONFIG.previewSize]) }; }
        catch (e) { return { failed: true }; }
    }
    async function pool(list, fn, n) {
        const out = new Array(list.length);
        let next = 0;
        await Promise.all(Array.from({ length: Math.min(n, list.length) }, async () => {
            while (next < list.length) { const i = next++; out[i] = await fn(list[i]); }
        }));
        return out;
    }

    // Work through the queue in order, a chunk at a time: fetch and hash a chunk in parallel, then
    // apply the filters and the cap in queue order, exactly as one-at-a-time processing would.
    const CHUNK = IMG_CONCURRENCY * 8;
    let pos = 0;
    while (pos < queue.length) {
        const chunk = [], inChunk = {};
        while (pos < queue.length && chunk.length < CHUNK) {
            const q = queue[pos++];
            if (TRIAL.has(q.board) && (trialTaken[q.board] || 0) + (inChunk[q.board] || 0) >= trialCap) { trialDropped++; inc(q.board, 'trialDrop'); continue; }
            if (!isCatalog(q) && capped >= cap) { remaining.push(q); continue; }
            if (deadThreads.has(threadKey(q))) { deadSkipped++; inc(q.board, 'dead'); continue; }
            inChunk[q.board] = (inChunk[q.board] || 0) + 1;
            chunk.push(q);
        }
        const results = await pool(chunk, fetchAndHash, IMG_CONCURRENCY);
        for (let k = 0; k < chunk.length; k++) {
            const q = chunk[k], r = results[k];
            if (!isCatalog(q) && capped >= cap && !r.failed && !r.dead) { remaining.push(q); continue; }
            if (r.retry) { retried++; inc(q.board, 'retry'); remaining.push(q); continue; }
            if (r.dead) { deadSkipped++; inc(q.board, 'dead'); continue; }
            if (r.failed) { failed++; inc(q.board, 'failed'); continue; }
            seen.set(seenKey(q.md5), NOW);
            const st = stats[q.board];
            const w = hexToWords(r.res.hash);
            const oldMatch = matchesKnown(w);
            if (oldMatch || matchesV2(r.res)) {
                skippedKnown++; inc(q.board, oldMatch ? 'known' : 'known2'); if (st) st.alreadyFiltered++;
                if (oldMatch && r.res.h2) { h2Matched.push({ q, r, w }); offerTransfer(q, r, w); }
                continue;
            }
            if (matchesRejected(w)) { skippedRejected++; inc(q.board, 'rejected'); if (st) st.previouslyRejected = (st.previouslyRejected || 0) + 1; continue; }
            if (matchesCleared(w)) { skippedCleared++; inc(q.board, 'cleared'); if (st) st.previouslyCleared = (st.previouslyCleared || 0) + 1; continue; }
            if (trialFull(q)) { trialDropped++; inc(q.board, 'trialDrop'); continue; }
            if (st) st.newImages++;
            inc(q.board, 'toModel');
            if (!isCatalog(q)) capped++;
            if (TRIAL.has(q.board)) trialTaken[q.board] = (trialTaken[q.board] || 0) + 1;
            items.push({ ...q, hash: r.res.hash, preview: r.res.preview, dataUrl: r.dataUrl, h2: r.res.h2, h2m: r.res.h2m, q2: r.res.q2, h2p: r.res.h2p });
        }
    }
    // Trial boards keep no backlog: whatever of theirs wasn't taken this run is dropped, not queued.
    queue = remaining.filter(q => { if (!TRIAL.has(q.board)) return true; trialDropped++; inc(q.board, 'trialDrop'); return false; });
    Object.assign(metrics, { failed, retried, deadSkipped, deadThreads: deadThreads.size, trialBoards: TRIAL.size, trialDropped });

    // Collapse near-duplicates within the batch: accepting one hash covers the others anyway.
    const reps = [];
    for (const it of items) {
        const w = hexToWords(it.hash);
        const wf = flipWords(w);
        const rep = reps.find(r => distance(w, r.w, CONFIG.hammingDistance) <= CONFIG.hammingDistance
            || distance(wf, r.w, CONFIG.hammingDistance) <= CONFIG.hammingDistance);
        if (rep) { rep.item.count += it.count; rep.item.alsoMd5.push(it.md5); inc(it.board, 'merged'); }
        else reps.push({ w, item: { ...it, alsoMd5: [] } });
    }
    const chosen = reps.map(r => r.item);
    const h2 = measureHash2(h2Matched, chosen);

    // Images you × or un-filtered in the browser: fetched once, not reviewed, embedded by model/score.py
    // with your answer as the label (model/learn.py). Up to 50 a run; one whose file is gone is dropped.
    const ownerState = readJson(statePath('owner_examples.json'), {});
    const owner = [], ownerH2 = [];
    for (const ex of decisions.examples.filter(e => !ownerState[e.key]).slice(0, 50)) {
        let bytes;
        try { bytes = await getImage(`${IMG}/${ex.board}/${ex.tim}s.jpg`); }
        catch (e) { if (e.status === 404) ownerState[ex.key] = 'gone'; continue; }
        const dataUrl = 'data:image/jpeg;base64,' + bytes.toString('base64');
        owner.push({ ...ex, dataUrl });
        ownerState[ex.key] = 'fetched';
        // The new-hash measurement's best test cases: a × on a copy the old hash missed (would the new
        // hash have caught it?) and an un-filter of an old-hash false match (would it have matched too?).
        try {
            const h = await page.evaluate(u => window.hash2Of(u), dataUrl);
            const succ = Object.entries(successors);
            let best = null;
            for (const [entry, s] of succ) { const d = Math.min(hexDistance(h.hash, s.h2), hexDistance(h.mirror, s.h2)); if (!best || d < best.d) best = { d, entry, src: s.id }; }
            const old = ex.hash ? knownEntry(hexToWords(ex.hash)) : null, m = ex.matched && successors[ex.matched];
            if (ex.label === 1 && ex.hash && listSet.has(ex.hash) && !transfers[ex.hash] && h.quality >= (CONFIG.newHashMinQuality ?? 50))
                transfers[ex.hash] = { h2: h.hash, how: 'known', src: 'x', at: TODAY };
            ownerH2.push(JSON.stringify({ t: new Date(NOW).toISOString().slice(0, 10), kind: ex.kind, label: ex.label, key: ex.key, h2: h.hash, q2: h.quality,
                ...(old ? { d1: old.d, entry1: old.entry } : {}), ...(best ? { d2: best.d, entry2: best.entry, src2: best.src } : {}),
                ...(ex.matched ? { matched: ex.matched, ...(m ? { d2matched: Math.min(hexDistance(h.hash, m.h2), hexDistance(h.mirror, m.h2)) } : {}) } : {}) }));
        } catch (e) { /* the measurement is optional */ }
    }
    if (ownerH2.length) {
        const file = statePath('v2_owner.jsonl');
        fs.writeFileSync(file, (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '') + ownerH2.join('\n') + '\n');
    }
    if (owner.length) log(`${owner.length} image(s) you decided on in the browser fetched for training`);
    log(`batch: ${chosen.length} to review (${items.length - chosen.length} near-duplicates merged), ${skippedKnown} already filtered, ${skippedRejected} near-copies of rejected images, ${skippedCleared} near-copies of images already passed over, ${failed} failed, ${deadSkipped} skipped from ${deadThreads.size} dead threads, ${queue.length} still queued`);
    // No batch this run: the fetched ones wait for the next run that has one.
    if (!chosen.length) { for (const o of owner) delete ownerState[o.key]; writeJson(statePath('owner_examples.json'), ownerState); return null; }
    writeJson(statePath('owner_examples.json'), ownerState);

    const id = new Date(NOW).toISOString().slice(0, 19).replace(/[-:T]/g, '').replace(/^(\d{8})/, '$1-');
    const dir = path.join(DATA_DIR, 'batches', id);
    fs.mkdirSync(dir, { recursive: true });
    const thumbsDir = process.env.THUMBS_DIR ? path.join(path.resolve(process.env.THUMBS_DIR), id) : null;
    if (thumbsDir) {
        fs.mkdirSync(thumbsDir, { recursive: true });
        chosen.forEach((it, i) => fs.writeFileSync(path.join(thumbsDir, `${i + 1}.jpg`), Buffer.from(it.dataUrl.split(',')[1], 'base64')));
        owner.forEach((o, i) => fs.writeFileSync(path.join(thumbsDir, `owner-${i + 1}.jpg`), Buffer.from(o.dataUrl.split(',')[1], 'base64')));
        h2.probes.forEach((p, i) => fs.writeFileSync(path.join(thumbsDir, `probe-${i + 1}.jpg`), Buffer.from(p.dataUrl.split(',')[1], 'base64')));
    }
    const perSheet = CONFIG.cols * CONFIG.rows;
    const sheets = [];
    // With THUMBS_DIR set, model/score.py redraws the sheets after sorting, so drawing them here
    // would be thrown away.
    for (let s = 0; !thumbsDir && s * perSheet < chosen.length; s++) {
        const slice = chosen.slice(s * perSheet, (s + 1) * perSheet).map((it, i) => ({ n: s * perSheet + i + 1, dataUrl: it.dataUrl }));
        const jpg = await page.evaluate(([t, o]) => window.drawSheet(t, o), [slice, { cols: CONFIG.cols, rows: CONFIG.rows, tile: CONFIG.tile, label: CONFIG.label }]);
        const name = `sheet-${String(s + 1).padStart(2, '0')}.jpg.enc`;
        fs.writeFileSync(path.join(dir, name), encryptBuf(Buffer.from(jpg.split(',')[1], 'base64')));
        sheets.push(name);
    }
    writeJson(path.join(dir, 'manifest.json'), {
        batch: id,
        created: new Date(NOW).toISOString(),
        sheets,
        items: chosen.map((it, i) => ({
            n: i + 1, hash: it.hash, md5: it.md5, alsoMd5: it.alsoMd5, board: it.board, tim: it.tim, ext: it.ext,
            thread: it.thread, post: it.post, count: it.count, catalog: isCatalog(it), preview: encryptPreview(it.preview),
            ...(it.h2 ? { h2: it.h2, q2: it.q2, h2p: it.h2p } : {}), ...(it.v2 ? { v2: it.v2 } : {}),
        })),
        ...(thumbsDir && h2.probes.length ? { probes: h2.probes.map((p, i) => ({ i: i + 1, entry: p.entry, src: p.src, d1: p.d1, d2: p.d2, q2: p.q2 })) } : {}),
        ...(owner.length ? { owner: owner.map((o, i) => ({ i: i + 1, key: o.key, label: o.label, kind: o.kind, board: o.board, tim: o.tim })) } : {}),
    });
    return { id, count: chosen.length, sheets: sheets.length };
}

/* ------------------------------------------------------------------ 3. housekeeping */

function applyReviews() {
    // Batches with a review on main are done: drop their sheets and fold the results into stats.
    const reviewsDir = path.join(ROOT, 'reviews');
    const done = new Set(fs.existsSync(reviewsDir) ? fs.readdirSync(reviewsDir).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)) : []);
    const batchesDir = path.join(DATA_DIR, 'batches');
    if (!fs.existsSync(batchesDir)) return;
    for (const id of fs.readdirSync(batchesDir)) {
        if (!done.has(id)) continue;
        const review = readJson(path.join(reviewsDir, id + '.json'), null);
        const manifest = readJson(path.join(batchesDir, id, 'manifest.json'), null);
        if (review && manifest) {
            const flagged = new Set(review.flagged || []);
            const unsure = new Set(review.unsure || []);
            // After a model-only review (auto_review.mjs) only the tiles the model was nearly certain of are
            // skipped from now on: the rest of what it passed over gets another look when it comes back.
            const clearBelow = review.reviewer === 'model' ? (CONFIG.autoReview?.negativeBelow ?? 0.1) : (CONFIG.clearedMaxScore ?? 0.5);
            for (const it of manifest.items) {
                const st = stats[it.board] ||= {};
                st.reviewed = (st.reviewed || 0) + 1;
                if (flagged.has(it.n)) st.flagged = (st.flagged || 0) + 1;
                // Passed over: near-copies are skipped from now on. Not when the model was fairly sure it
                // was a match: that's where reviewer misses are, and the next copy deserves another look.
                else if (!unsure.has(it.n) && isInformative(it.hash) && !((it.score ?? 0) >= clearBelow)) cleared[it.hash] = NOW;
            }
        }
        fs.rmSync(path.join(batchesDir, id), { recursive: true, force: true });
        log(`batch ${id}: reviewed, sheets removed`);
    }
}

function pruneSeen() {
    const cutoff = NOW - CONFIG.seenRetentionDays * 86400e3;
    for (const [k, t] of seen) if (t < cutoff) seen.delete(k);
    // Count cap, a safety net only: whole days go, least recently seen first.
    const maxSeen = CONFIG.maxSeen || 6000000;
    if (seen.size > maxSeen) {
        const perDay = new Map(), day = t => Math.floor(t / 86400e3);
        for (const t of seen.values()) perDay.set(day(t), (perDay.get(day(t)) || 0) + 1);
        let left = seen.size;
        const drop = new Set();
        for (const d of [...perDay.keys()].sort((a, b) => a - b)) { if (left <= maxSeen) break; drop.add(d); left -= perDay.get(d); }
        for (const [k, t] of seen) if (drop.has(day(t))) seen.delete(k);
    }
    for (const [k, t] of Object.entries(cleared)) if (t < cutoff) delete cleared[k];
    const qCutoff = NOW - CONFIG.queueRetentionDays * 86400e3;
    queue = queue.filter(q => q.t >= qCutoff);
}

// lists/hashes.txt: the whole list as decided so far, sorted, one per line (an unchanged list leaves the
// file byte-identical). The userscript adds new entries from it to its own list, so a hash accepted or
// filtered in one browser reaches the others, and a fresh install gets the whole list.
function writeList() {
    const dir = path.join(DATA_DIR, 'lists');
    fs.mkdirSync(dir, { recursive: true });
    const write = (name, list) => { list = [...new Set(list)].sort(); fs.writeFileSync(path.join(dir, name), list.length ? list.join('\n') + '\n' : ''); };
    const live = decisions.list.filter(h => !transfers[h]);
    write('hashes.txt', live);                                            // old hashes still live
    write('hashes2.txt', v2Of());                                         // the new list
    // "old hash new hash" per line: the userscript drops the old hash once the new one is on its new list.
    write('transferred.txt', Object.keys(transfers).filter(L => listSet.has(L) || ['browser', 'approved'].includes(transfers[L].how)).map(L => `${L} ${transfers[L].h2}`));
    // Every old hash ever on the list, moved or not (data/legacy-archive.txt on main is the first snapshot).
    const archivePath = path.join(dir, 'legacy-archive.txt');
    write('legacy-archive.txt', [...loadHashes(archivePath), ...loadHashes(path.join(ROOT, 'data', 'legacy-archive.txt')), ...decisions.list]);
    // Waiting for you: one image per old hash, for the review screen (previews encrypted).
    for (const L of Object.keys(transferQueue)) if (transfers[L] || !liveLegacySet.has(L)) delete transferQueue[L];
    const tdir = path.join(DATA_DIR, 'transfers');
    fs.mkdirSync(tdir, { recursive: true });
    const pending = Object.entries(transferQueue).map(([legacy, t]) => ({ legacy, ...t })).sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.d1 - b.d1));
    writeJson(path.join(tdir, 'pending.json'), { updated: TODAY, transfers: pending });
    const how = {};
    for (const L of decisions.list) if (transfers[L]) how[transfers[L].how] = (how[transfers[L].how] || 0) + 1;
    const started = stats._transfer?.startedAt || TODAY;
    const unseen = live.filter(L => !transferQueue[L]);
    const progress = { at: new Date(NOW).toISOString(), startedAt: started, oldHashes: decisions.list.length, moved: decisions.list.length - live.length, movedBy: how,
        waitingForYou: pending.length, notSeenYet: unseen.length, entriesWithWrongMatches: Object.keys(transferRejected).filter(L => live.includes(L)).length };
    writeJson(path.join(tdir, 'progress.json'), progress);
    stats._transfer = progress;
    // After 60 days, the old hashes never matched are listed for you to decide on.
    if ((Date.parse(TODAY) - Date.parse(started)) / 86400e3 >= 60) write('../transfers/unseen.txt', unseen); else fs.rmSync(path.join(tdir, 'unseen.txt'), { force: true });
    writeJson(statePath('transfers.json'), transfers);
    writeJson(statePath('transfer_queue.json'), transferQueue);
    writeJson(statePath('transfer_rejected.json'), transferRejected);
}

/* ------------------------------------------------------------------ archives: can they find your MD5-list files? */
// One-time test (config archiveProbe): asks a few FoolFuuka archives for a handful of files on your MD5
// list, by MD5, one request every 1.5 s, and fetches one thumbnail per archive that found any. Writes only
// counts (state/archive_probe.json, public): no MD5, board or post. If archives answer, a slow lookup can
// find the images behind old hashes nobody has posted since.
async function archiveProbe() {
    const all = [...md5List.own, ...md5List.auto];
    if (!all.length) return;
    const crypto = await import('node:crypto');
    const sample = all.map(m => [crypto.createHash('sha256').update('probe|' + m).digest('hex'), m]).sort().slice(0, CONFIG.archiveProbeFiles ?? 6).map(([, m]) => m);
    const archives = CONFIG.archiveProbeSites ?? ['archive.4plebs.org', 'desuarchive.org', 'archived.moe', 'thebarchive.com', 'arch.b4k.dev', 'archive.palanq.win'];
    const out = { at: new Date().toISOString(), files: sample.length, archives: {} };
    const t0 = Date.now();
    for (const site of archives) {
        const res = out.archives[site] = { statuses: {}, json: 0, found: 0, errors: [] };
        let thumb = null;
        for (const md5 of sample) {
            if (Date.now() - t0 > 150e3) { res.errors.push('stopped: time budget'); break; }
            await sleep(1500);
            try {
                const r = await fetch(`https://${site}/_/api/chan/search/?image=${encodeURIComponent(md5)}`, { headers: HEADERS, signal: AbortSignal.timeout(20000), redirect: 'follow' });
                res.statuses[r.status] = (res.statuses[r.status] || 0) + 1;
                const text = await r.text();
                let j = null; try { j = JSON.parse(text); } catch { if (res.errors.length < 3) res.errors.push(`not JSON (${r.headers.get('content-type') || '?'}, ${text.length} bytes${/cloudflare|cf-ray|challenge/i.test(text) ? ', Cloudflare page' : ''})`); }
                if (!j) continue;
                res.json++;
                if (j.error && res.errors.length < 3) res.errors.push(`error: ${String(j.error).slice(0, 80)}`);
                const links = [];
                (function walk(v) { if (v && typeof v === 'object') { if (typeof v.thumb_link === 'string') links.push(v.thumb_link); Object.values(v).forEach(walk); } })(j);
                if (links.length) { res.found++; thumb ||= links[0]; }
            } catch (e) { if (res.errors.length < 3) res.errors.push(String(e.name || e.message).slice(0, 60)); }
        }
        if (thumb) {
            try {
                const r = await fetch(thumb, { headers: HEADERS, signal: AbortSignal.timeout(20000), redirect: 'follow' });
                const b = Buffer.from(await r.arrayBuffer());
                res.thumb = { status: r.status, type: r.headers.get('content-type') || '?', bytes: b.length, jpeg: b[0] === 0xff && b[1] === 0xd8 };
            } catch (e) { res.thumb = { error: String(e.name || e.message).slice(0, 60) }; }
        }
    }
    writeJson(statePath('archive_probe.json'), out);
    log(`archive probe: ${Object.entries(out.archives).map(([s, r]) => `${s} ${r.found}/${out.files} found (${JSON.stringify(r.statuses)})`).join('; ')}`);
}

/* ------------------------------------------------------------------ archives: the files on your MD5 list */
// The images behind old hashes nobody has posted since: files on your MD5 list ("auto" lines first: they
// include your × presses, which made old hashes), looked up by MD5 in an archive's search, a few per run
// (config archiveLookup: sites, perRun, budgetSeconds, gapMs between requests). Only desuarchive.org: in
// the 2026-12-29 probe from GitHub Actions it was the one archive that answered searches and served
// thumbnails; a site that stops answering with JSON is left alone for the rest of the run. A found
// thumbnail is hashed like any image: an old hash on the live list within md5ListMoveDistance (4) moves to
// the new hash, one at 5-15 waits for your OK. Nothing names the file in public: state/archive_lookup.json
// is keyed by a keyed hash of the MD5 (FILTER_KEY), waiting images from here carry no MD5, board or post,
// and stats._archiveLookup holds totals only.
async function archiveLookup(page) {
    const cfg = CONFIG.archiveLookup || {};
    const { createHmac } = await import('node:crypto');
    const key = md5 => createHmac('sha256', process.env.FILTER_KEY || '').update(md5).digest('base64url').slice(0, 16);
    const st = readJson(statePath('archive_lookup.json'), { done: {} });
    const order = [...[...md5List.auto].map(m => [0, key(m), m]), ...[...md5List.own].filter(m => !md5List.auto.has(m)).map(m => [1, key(m), m])]
        .filter(([, k]) => !st.done[k]).sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : 1));
    const sites = (cfg.sites || ['desuarchive.org']).map(x => /^https?:\/\//.test(x) ? x : `https://${x}`);
    const tally = st.tally ||= { lookedUp: 0, found: 0, moved: 0, waiting: 0, coveredAlready: 0, noMatch: 0, thumbFailed: 0 };
    const bySite = st.sites ||= {};
    const t0 = Date.now(), budget = (cfg.budgetSeconds ?? 90) * 1000, gap = cfg.gapMs ?? 1500;
    const quiet = new Set(); // stopped answering with JSON this run
    let n = 0;
    for (const [, k, md5] of order) {
        if (n >= (cfg.perRun ?? 30) || Date.now() - t0 > budget || quiet.size === sites.length) break;
        n++;
        let outcome = 'n'; // not found
        for (const site of sites) {
            if (quiet.has(site)) continue;
            const s = bySite[site] ||= { asked: 0, found: 0, thumbs: 0, thumbFailed: 0, notJson: 0 };
            await sleep(gap);
            let j = null;
            s.asked++;
            try {
                const r = await fetch(`${site}/_/api/chan/search/?image=${encodeURIComponent(md5)}`, { headers: HEADERS, signal: AbortSignal.timeout(20000) });
                const text = await r.text();
                try { j = JSON.parse(text); } catch { s.notJson++; quiet.add(site); continue; }
            } catch { continue; }
            let thumb = null, full = null;
            (function walk(v) {
                if (thumb || !v || typeof v !== 'object') return;
                if (typeof v.thumb_link === 'string' && /^https?:\/\//.test(v.thumb_link)) {
                    thumb = v.thumb_link;
                    if (typeof v.media_link === 'string' && /^https:\/\//.test(v.media_link)) full = v.media_link;
                } else Object.values(v).forEach(walk);
            })(j);
            if (!thumb) continue;
            s.found++;
            let buf = null;
            try {
                await sleep(gap);
                const r = await fetch(thumb, { headers: HEADERS, signal: AbortSignal.timeout(20000) });
                const b = Buffer.from(await r.arrayBuffer());
                if (r.ok && b[0] === 0xff && b[1] === 0xd8) buf = b;
            } catch { /* counted below */ }
            if (!buf) { s.thumbFailed++; outcome = 't'; continue; }
            s.thumbs++;
            const res = await page.evaluate(([u, z]) => window.hashAndPreview(u, z), ['data:image/jpeg;base64,' + buf.toString('base64'), CONFIG.previewSize]);
            outcome = 'f'; // found; no live old hash near it
            if (matchesV2(res)) { outcome = 'c'; break; }
            const near = knownEntry(hexToWords(res.hash)), L = near && near.entry;
            if (!L || near.d > (CONFIG.knownDistance ?? CONFIG.hammingDistance) || !liveLegacySet.has(L) || transfers[L] || (res.q2 ?? 0) < (CONFIG.newHashMinQuality ?? 50)) break;
            if (near.d <= (CONFIG.md5ListMoveDistance ?? 4)) { transfers[L] = { h2: res.h2, how: 'md5list', at: TODAY }; delete transferQueue[L]; outcome = 'm'; }
            else if (!transferQueue[L]) {
                transferQueue[L] = { h2: res.h2, q2: res.q2, d1: near.d, md5: 'a:' + k, note: encryptStr('1'), preview: encryptPreview(res.preview), at: TODAY };
                // The archive's full-image link, for the hover on the "old hashes waiting" screen: encrypted,
                // since in the clear it would show which file of the MD5 list this is.
                if (full) transferQueue[L].full = encryptStr(full);
                outcome = 'q';
            }
            break;
        }
        st.done[k] = outcome;
        tally.lookedUp++;
        if (!['n', 't'].includes(outcome)) tally.found++;
        if (outcome === 'm') tally.moved++; else if (outcome === 'q') tally.waiting++; else if (outcome === 'c') tally.coveredAlready++;
        else if (outcome === 'f') tally.noMatch++; else if (outcome === 't') tally.thumbFailed++;
    }
    st.left = order.length - n;
    writeJson(statePath('archive_lookup.json'), st);
    stats._archiveLookup = { ...tally, left: st.left, thisRun: n, sites: bySite };
    log(`archive lookup: ${n} of your MD5-list files looked up this run (${st.left} left); so far ${tally.found} found, ${tally.moved} old hashes moved, ${tally.waiting} waiting for you`);
}

/* ------------------------------------------------------------------ trend history */

// state/history.jsonl: one compact line per run, kept for CONFIG.historyMaxRuns runs (default 9000,
// about a year of hourly runs, a few MB). Unlike stats._history it isn't cut to 60, so trends over
// weeks stay visible even though the data branch itself keeps no git history. model/score.py adds
// the model's numbers to the same line; trend_report.mjs reads it.
function historyLine(r, boards) {
    const p = r.phases || {};
    return {
        t: r.at, batch: r.batch ? r.batch.id : null, queue: r.queued, seen: r.seen,
        jobSec: r.jobSecondsSoFar, scanSec: p.scanBoards, hashSec: p.hashAndSheets,
        api: r.apiRequests, img: r.imgRequests, imgBytes: r.imgBytes, ...(r.repostAge ? { repostAge: r.repostAge } : {}),
        ...(boards ? { boards } : {}),
    };
}
function writeHistory(stats) {
    const file = statePath('history.jsonl');
    let lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
    if (!lines.length) {
        // First run with this file: seed it from the last 60 runs kept in stats.json (no per-board split).
        const models = new Map((stats._modelHistory || []).map(m => [m.batch, m]));
        lines = (stats._history || []).map(h => {
            const line = historyLine(h);
            const m = line.batch && models.get(line.batch);
            if (m) line.model = { images: m.images, autoCleared: m.autoCleared, audited: m.audited, kept: m.kept, threshold: m.threshold, positives: m.trainingPositives, negatives: m.trainingNegatives };
            return JSON.stringify(line);
        });
    }
    lines.push(JSON.stringify(historyLine(stats._lastRun, runBoards)));
    const max = CONFIG.historyMaxRuns || 9000;
    fs.writeFileSync(file, lines.slice(-max).join('\n') + '\n');
}

/* ------------------------------------------------------------------ main */

async function main() {
    encryptStr('check'); // fail now, not after an hour of work, if FILTER_KEY is missing
    log(`known hashes: ${knownHashes.length} (${decisions.accepted.length} accepted, ${decisions.browserYes.length} filtered in the browser, ${decisions.pending.length} awaiting your review); rejected: ${decisions.rejected.length} (${decisions.browserNo.length} in the browser); established boards: ${CONFIG.boards.join(', ')}`);
    stats._reviewAccuracy = { accepted: decisions.accepted.length, rejected: decisions.rejected.length, browserFilter: decisions.browserYes.length, browserDont: decisions.browserNo.length };
    log(`new hash: ${decisions.list.length - liveLegacy.length} of ${decisions.list.length} old hashes moved, ${v2Known.length} on the new list`);
    applyReviews();
    let t0 = Date.now();
    await loadBoards();
    deadline = scanDeadline();
    for (const b of BOARDS) {
        if (Date.now() > deadline) { log(`scan time limit: /${b}/ and later boards wait for the next run`); break; }
        const tb = Date.now();
        try { await scanBoard(b); } catch (e) { log(`/${b}/ failed: ${e.message}`); metrics.errors = (metrics.errors || []).concat(`/${b}/: ${e.message}`); }
        if (stats[b]) stats[b].scanSeconds = (stats[b].scanSeconds || 0) + (Date.now() - tb) / 1000;
    }
    phase('scanBoards', t0);
    t0 = Date.now();

    // Firefox is what the userscript's hashes must match; the others are only for local testing.
    const browser = BROWSER === 'chrome' ? await chromium.launch({ channel: 'chrome' })
        : BROWSER === 'chromium' ? await chromium.launch()
        : await firefox.launch();
    let batch = null;
    try {
        const page = await browser.newPage();
        await page.setContent('<!doctype html><title>4filter</title>');
        await page.addScriptTag({ content: HASH2_SRC + '\n' + PAGE_CODE });
        phase('launchBrowser', t0);
        t0 = Date.now();
        try { await buildSuccessors(page); } catch (e) { log(`new hash: successors failed (${e.message})`); }
        batch = await buildBatch(page);
        phase('hashAndSheets', t0);
        if (CONFIG.archiveLookup?.enabled) {
            t0 = Date.now();
            try { await archiveLookup(page); } catch (e) { log(`archive lookup failed: ${e.message}`); }
            phase('archiveLookup', t0);
        }
    } finally {
        await browser.close();
    }

    pruneSeen();
    writeJson(statePath('threads.json'), threadsState);
    saveSeen();
    writeJson(statePath('cleared.json'), cleared);
    fs.rmSync(statePath('negmd5.json'), { force: true });
    fs.rmSync(path.join(DATA_DIR, 'live'), { recursive: true, force: true }); // the browser model's classifier, retired 2026-12-25
    writeJson(statePath('queue.json'), queue);
    const jobStart = Number(process.env.JOB_START || 0) * 1000;
    stats._boards = Object.fromEntries(BOARDS.map(b => {
        const st = stats[b] || {};
        return [b, {
            newImagesLastPolls: st.recentNew || [],
            reviewed: st.reviewed || 0, flagged: st.flagged || 0,
            hitRate: st.reviewed ? Math.round(1000 * (st.flagged || 0) / st.reviewed) / 10 + '%' : null,
            alreadyFiltered: st.alreadyFiltered || 0,
            scanMinutes: Math.round((st.scanSeconds || 0) / 6) / 10,
            matchesPerScanMinute: st.scanSeconds ? Math.round(100 * (st.flagged || 0) / (st.scanSeconds / 60)) / 100 : null,
            ...(TRIAL.has(b) ? { trial: true } : {}),
            quiet: isQuiet(b, st),
        }];
    }));
    stats._lastRun = {
        at: new Date(NOW).toISOString(), batch, queued: queue.length, seen: seen.size,
        collectorSeconds: Math.round((Date.now() - NOW) / 1000),
        jobSecondsSoFar: jobStart ? Math.round((Date.now() - jobStart) / 1000) : null,
        ...metrics, repostAge,
    };
    writeList(); // after the batch: this run's moves to the new hash are in
    if (CONFIG.archiveProbe && !fs.existsSync(statePath('archive_probe.json'))) await archiveProbe().catch(e => log(`archive probe failed: ${e.message}`));
    writeHistory(stats);
    (stats._history ||= []).push(stats._lastRun);
    stats._history = stats._history.slice(-60);
    writeJson(statePath('stats.json'), stats);
    log(batch ? `wrote batch ${batch.id}: ${batch.count} images on ${batch.sheets} sheet(s)` : 'no new batch');
}

main().catch(e => { console.error(e); process.exit(1); });
