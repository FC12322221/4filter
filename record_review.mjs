// Records a review: node record_review.mjs <batch-id> --flagged 1,2,3 [--unsure 4,5] [--force] [--reviewer <name>]
// --reviewer is stored in the review; "model" (auto_review.mjs) means no one looked at the sheets, which
// model/learn.py and collect.mjs treat differently (only the owner's decisions become labels).
// Numbers may be separated by commas and/or spaces; "--flagged none" records a batch with no picks.
// Reads the batch manifest from $DATA_DIR/batches/<batch>/ and writes reviews/<batch>.json and
// candidates/<batch>.json (what the userscript's review screen shows).
//
// Also sends the owner the tiles the reviewer passed over but the model is confident about
// (score >= config routeToOwnerScore, default 0.8): they become "not sure" picks marked model: true,
// so a reviewer's miss reaches the owner instead of quietly becoming a negative label and a
// "passed over" hash. If the owner has already decided this batch (feedback/<batch>.json exists), new
// picks go to candidates/<batch>-added.json, which his review screen shows as a batch of its own.
// "Not sure" picks of the kinds he rejects more often than not are held back from his screen (see
// "held back" below); a sample of them still goes to him as checks.
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data-branch'));
const CONFIG = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
const usage = 'usage: node record_review.mjs <batch-id> --flagged 1,2,3 [--unsure 4,5] [--force] [--reviewer <name>]';
const die = msg => { console.error(msg); process.exit(1); };

// ---- arguments: strict, so a typo can't silently drop picks
const [batch, ...rest] = process.argv.slice(2);
if (!batch || batch.startsWith('--')) die(usage);
const lists = { '--flagged': null, '--unsure': null };
let force = false, current = null, reviewer = null, wantReviewer = false;
for (const tok of rest) {
    if (wantReviewer) { if (tok.startsWith('--')) die(`--reviewer needs a name\n${usage}`); reviewer = tok; wantReviewer = false; continue; }
    if (tok === '--reviewer') { if (reviewer) die('--reviewer given twice'); wantReviewer = true; current = null; continue; }
    if (tok === '--force') { force = true; current = null; continue; }
    if (tok in lists) { if (lists[tok]) die(`${tok} given twice`); lists[tok] = []; current = tok; continue; }
    if (tok.startsWith('--')) die(`unknown option ${tok}\n${usage}`);
    if (!current) die(`"${tok}" doesn't belong to --flagged or --unsure\n${usage}`);
    for (const part of tok.split(',').map(s => s.trim()).filter(Boolean)) {
        if (part === 'none') continue;
        if (!/^\d+$/.test(part) || Number(part) < 1) die(`not a tile number: "${part}" (in ${current})`);
        lists[current].push(Number(part));
    }
}
if (wantReviewer) die(`--reviewer needs a name\n${usage}`);
if (!lists['--flagged']) die(`--flagged is required (use "--flagged none" for a batch with no picks)\n${usage}`);
const allFlagged = [...new Set(lists['--flagged'])], allUnsure = [...new Set(lists['--unsure'] || [])];

const manifest = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'batches', batch, 'manifest.json'), 'utf8'));
const byN = new Map(manifest.items.map(i => [i.n, i]));
// Layout A/B test (older batches): some images appear twice (manifest.dups). Answers on the second
// copy are kept apart in dupAnswers, for ab_report.mjs, and don't change what is flagged.
const dupByN = new Map((manifest.dups || []).map(d => [d.n, d]));
const bad = [...allFlagged, ...allUnsure].filter(n => !byN.has(n) && !dupByN.has(n));
if (bad.length) die(`not in this batch: ${bad.join(',')}`);
const overlap = allFlagged.filter(n => allUnsure.includes(n));
if (overlap.length) die(`both flagged and unsure: ${overlap.join(',')}`);
const flagged = allFlagged.filter(n => !dupByN.has(n)), unsure = allUnsure.filter(n => !dupByN.has(n));
// If only the second copy of an image was flagged (or marked unsure), the image itself still counts.
for (const d of dupByN.values()) {
    if (allFlagged.includes(d.n) && !flagged.includes(d.of)) { flagged.push(d.of); const i = unsure.indexOf(d.of); if (i >= 0) unsure.splice(i, 1); }
    else if (allUnsure.includes(d.n) && !flagged.includes(d.of) && !unsure.includes(d.of)) unsure.push(d.of);
}
const answer = n => allFlagged.includes(n) ? 'flagged' : allUnsure.includes(n) ? 'unsure' : 'none';
const dupAnswers = [...dupByN.values()].map(d => ({
    n: d.n, layout: d.layout, answer: answer(d.n), of: d.of, ofLayout: byN.get(d.of)?.layout, ofAnswer: answer(d.of),
}));

// ---- a batch with no picks although the model is sure of several: almost certainly a mistake
const sure = manifest.items.filter(it => (it.score ?? 0) >= 0.98).map(it => it.n);
if (!flagged.length && sure.length >= 3 && !force) {
    die(`nothing flagged, but the model scores ${sure.length} tiles >= 0.98 (${sure.slice(0, 12).join(',')}${sure.length > 12 ? ',…' : ''}). Add --force if that's right.`);
}

// ---- a flag on a tile the model scores low becomes "not sure": on the owner's decisions of 12-24 to
// 12-27 he rejected 27% of the reviewer's flags scored under 0.5 and 1% of those scored 0.8 or more.
// He still sees every one; only the "confident" label is withheld. config flagMinScore (0.5); 0 turns it off.
const flagMin = CONFIG.flagMinScore ?? 0.5;
const capped = flagged.filter(n => (byN.get(n).score ?? 1) < flagMin);
for (const n of capped) { flagged.splice(flagged.indexOf(n), 1); unsure.push(n); }

// ---- tiles the reviewer passed over that the model is confident about go to the owner as "not sure"
const routeAt = CONFIG.routeToOwnerScore ?? 0.8;
const routed = manifest.items.filter(it => !flagged.includes(it.n) && !unsure.includes(it.n) && (it.score ?? 0) >= routeAt).map(it => it.n);
unsure.push(...routed);

// Random samples below depend only on the batch and tile number, so recording a batch again picks the same.
const unit = s => crypto.createHash('sha256').update(s).digest().readUInt32BE(0) / 2 ** 32;

// ---- held back: "not sure" picks the owner rejects more often than not stay off his screen.
// On his decisions of 2026-12-25 to 12-28 (81 batches, 2,834 picks) he rejected 208 of the 373 picks
// that were either the reviewer's own "not sure" on a tile the model scores under 0.5, or any pick
// under 0.5 on a trial board (56%), against 150 of the other 2,461 (6.1%). Those picks were most of the
// rise in rejected picks from about 3% a day before 12-25 to 12-16% after. A flag under 0.5 on an
// established board is not held back: he accepted 78% of those.
// Held-back picks stay in the review's "not sure" list, so they get no label and a near-copy can come
// back for review; they just don't go to his screen. A random 1 in 5 (heldBackCheckRate) still goes,
// marked held: left off his list unless he clicks it, so his answers measure what holding them back
// misses (ab_report.mjs). config unsureMinScore and trialMinScore (0.5); 0 turns each rule off.
// Not applied to a model-only review (auto_review.mjs): its "not sure" band is set by autoReview.unsureAt.
const established = new Set(CONFIG.boards || []);
const unsureMin = CONFIG.unsureMinScore ?? 0.5, trialMin = CONFIG.trialMinScore ?? 0.5;
const held = reviewer === 'model' ? [] : unsure.filter(n => {
    const it = byN.get(n), s = it.score;
    if (s == null || routed.includes(n)) return false;
    if (!capped.includes(n) && s < unsureMin) return true;       // the reviewer's own "not sure"
    return established.size > 0 && !established.has(it.board) && s < trialMin; // trial board, flags included
});
const heldRate = CONFIG.heldBackCheckRate ?? 0.2;
const heldChecks = held.filter(n => unit(`held:${batch}-${n}`) < heldRate);

// ---- spot checks: a random sample of the tiles the reviewer passed over goes to the owner, marked as
// such and rejected unless he clicks it, so his answers measure (and correct) the reviewer's misses.
const spotRate = CONFIG.spotCheckRate ?? 0.01;
const spotChecks = manifest.items.filter(it => !flagged.includes(it.n) && !unsure.includes(it.n) && unit(`${batch}-${it.n}`) < spotRate).map(it => it.n);

// Second look (model/second_look.py): which of the tiles it listed got a different answer from the
// first pass, so the owner can see whether that step is catching anything.
const slPath = path.join('/tmp/4filter-view', batch, 'second-look.json');
let secondLook;
if (reviewer !== 'model' && fs.existsSync(slPath)) {  // a model-only review had no second look
    const sl = JSON.parse(fs.readFileSync(slPath, 'utf8'));
    if (sl.batch === batch) {
        const before = n => sl.firstFlagged.includes(n) ? 'flagged' : sl.firstUnsure.includes(n) ? 'unsure' : 'none';
        secondLook = { listed: sl.listed, changed: sl.listed.filter(n => before(n) !== answer(n)).map(n => ({ n, from: before(n), to: answer(n) })) };
    }
}

fs.mkdirSync(path.join(ROOT, 'reviews'), { recursive: true });
fs.mkdirSync(path.join(ROOT, 'candidates'), { recursive: true });
// Trend numbers (trend_report.mjs): random checks on the model ("audit"), how many were flagged, and
// an unbiased estimate of the matches the model cleared in this batch (each flagged check counts
// 1/auditP: the chance it had of being picked, recorded by model/score.py); how many flagged images
// were near-identical to a pepe/wojak labelled before (nearPos): reposts the hash missed.
const isFlagged = it => flagged.includes(it.n);
const audits = manifest.items.filter(it => it.audit);
const trend = {
    audits: audits.length,
    auditFlagged: audits.filter(isFlagged).length,
    ...(audits.some(it => it.auditP) ? { auditMissEstimate: Math.round(audits.filter(isFlagged).reduce((s, it) => s + 1 / (it.auditP || 1), 0) * 10) / 10 } : {}),
    ...(manifest.items.some(it => it.nearPos != null)
        ? { flaggedNearKnown: manifest.items.filter(it => isFlagged(it) && it.nearPos >= 0.95).length } : {}),
};
fs.writeFileSync(path.join(ROOT, 'reviews', batch + '.json'), JSON.stringify({
    batch, reviewed: manifest.items.length, flagged, unsure, reviewedAt: new Date().toISOString(), ...(reviewer ? { reviewer } : {}), ...trend,
    ...(routed.length ? { routedToOwner: routed } : {}), ...(capped.length ? { lowScoreToUnsure: capped } : {}), ...(spotChecks.length ? { spotChecks } : {}),
    ...(held.length ? { heldBack: held } : {}), ...(heldChecks.length ? { heldChecks } : {}),
    ...(dupAnswers.length ? { dupAnswers } : {}), ...(secondLook ? { secondLook } : {}),
}, null, 1));
// A held-back pick sent as a check goes as a check, not as "not sure": left off unless he clicks it.
const candidate = n => {
    const it = byN.get(n), heldCheck = heldChecks.includes(n);
    return {
        id: `${batch}-${n}`, hash: it.hash, md5: [it.md5, ...(it.alsoMd5 || [])],
        board: it.board, thread: it.thread, post: it.post, tim: it.tim, ext: it.ext,
        unsure: unsure.includes(n) && !heldCheck, ...(routed.includes(n) ? { model: true } : {}),
        ...(spotChecks.includes(n) || heldCheck ? { check: true } : {}), ...(heldCheck ? { held: true } : {}),
        ...(it.score != null ? { score: it.score } : {}), ...(it.h2 ? { hash2: it.h2, ...(it.q2 != null ? { q2: it.q2 } : {}) } : {}),
        preview: it.preview, ...(it.layout ? { layout: it.layout } : {}),
    };
};
const picks = [...flagged, ...unsure.filter(n => !held.includes(n)), ...spotChecks, ...heldChecks];
const candPath = path.join(ROOT, 'candidates', batch + '.json');
const decided = fs.existsSync(path.join(ROOT, 'feedback', batch + '.json'));
let note = '';
if (decided && fs.existsSync(candPath)) {
    // The owner has already decided this batch; his screen won't show it again. Picks he hasn't seen go
    // to <batch>-added.json, shown as a batch of its own; the decided file stays as he saw it.
    const seen = new Set(JSON.parse(fs.readFileSync(candPath, 'utf8')).candidates.map(c => c.id));
    const addedPath = path.join(ROOT, 'candidates', `${batch}-added.json`);
    const added = fs.existsSync(addedPath) ? JSON.parse(fs.readFileSync(addedPath, 'utf8')).candidates : [];
    const known = new Set([...seen, ...added.map(c => c.id)]);
    const fresh = picks.filter(n => !known.has(`${batch}-${n}`)).map(candidate).map(c => { delete c.layout; return c; });
    if (fresh.length) {
        if (fs.existsSync(path.join(ROOT, 'feedback', `${batch}-added.json`))) die(`${batch}-added.json was decided too; make a new file by hand`);
        fs.writeFileSync(addedPath, JSON.stringify({ batch: `${batch}-added`, candidates: added.concat(fresh) }));
        note = `; the owner already decided this batch, so ${fresh.length} new pick(s) went to candidates/${batch}-added.json`;
    } else note = '; the owner already decided this batch and saw every pick';
} else {
    fs.writeFileSync(candPath, JSON.stringify({ batch, candidates: picks.map(candidate) }));
}
console.log(`${batch}: ${manifest.items.length} reviewed, ${flagged.length} flagged, ${unsure.length} not sure` +
    (routed.length ? ` (${routed.length} of them passed over but scored >= ${routeAt} by the model: sent to the owner)` : '') +
    (capped.length ? `; ${capped.length} flag(s) on tiles scored under ${flagMin} recorded as not sure (${capped.join(',')})` : '') +
    (held.length ? `; ${held.length} not-sure pick(s) held back from the owner (${held.join(',')}), ${heldChecks.length} of them sent as checks` : '') +
    (spotChecks.length ? `; ${spotChecks.length} passed-over tile(s) sent to the owner as spot checks` : '') +
    (secondLook ? `; second look changed ${secondLook.changed.length} of ${secondLook.listed.length}` : '') + note);
