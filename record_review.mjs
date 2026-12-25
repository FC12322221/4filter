// Records a review: node record_review.mjs <batch-id> --flagged 1,2,3 --unsure 4,5
// Reads the batch manifest from $DATA_DIR/batches/<batch>/ and writes reviews/<batch>.json and
// candidates/<batch>.json (what the userscript's review screen shows).
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.dirname(new URL(import.meta.url).pathname);
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data-branch'));
const [batch, ...rest] = process.argv.slice(2);
const arg = name => {
    const i = rest.indexOf(name);
    return i >= 0 && rest[i + 1] ? rest[i + 1].split(',').map(s => Number(s.trim())).filter(Boolean) : [];
};
if (!batch) { console.error('usage: node record_review.mjs <batch-id> --flagged 1,2 --unsure 3'); process.exit(1); }

const manifest = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'batches', batch, 'manifest.json'), 'utf8'));
const byN = new Map(manifest.items.map(i => [i.n, i]));
// Layout A/B test: some images appear twice (manifest.dups). Answers on the second copy are kept
// apart in dupAnswers, for ab_report.mjs, and don't change what is flagged.
const dupByN = new Map((manifest.dups || []).map(d => [d.n, d]));
const allFlagged = arg('--flagged'), allUnsure = arg('--unsure');
const flagged = allFlagged.filter(n => !dupByN.has(n)), unsure = allUnsure.filter(n => !dupByN.has(n));
// If only the second copy of an image was flagged (or marked unsure), the image itself still counts:
// a miss on one layout shouldn't lose the pick. dupAnswers below keeps both raw answers for the test.
for (const d of dupByN.values()) {
    if (allFlagged.includes(d.n) && !flagged.includes(d.of)) { flagged.push(d.of); const i = unsure.indexOf(d.of); if (i >= 0) unsure.splice(i, 1); }
    else if (allUnsure.includes(d.n) && !flagged.includes(d.of) && !unsure.includes(d.of)) unsure.push(d.of);
}
const answer = n => allFlagged.includes(n) ? 'flagged' : allUnsure.includes(n) ? 'unsure' : 'none';
const dupAnswers = [...dupByN.values()].map(d => ({
    n: d.n, layout: d.layout, answer: answer(d.n), of: d.of, ofLayout: byN.get(d.of)?.layout, ofAnswer: answer(d.of),
}));
const bad = [...allFlagged, ...allUnsure].filter(n => !byN.has(n) && !dupByN.has(n));
if (bad.length) { console.error('not in this batch:', bad.join(',')); process.exit(1); }
const overlap = allFlagged.filter(n => allUnsure.includes(n));
if (overlap.length) { console.error('both flagged and unsure:', overlap.join(',')); process.exit(1); }

// Second look (model/second_look.py): which of the tiles it listed got a different answer from the
// first pass, so the owner can see whether that step is catching anything.
const slPath = path.join('/tmp/4filter-view', batch, 'second-look.json');
let secondLook;
if (fs.existsSync(slPath)) {
    const sl = JSON.parse(fs.readFileSync(slPath, 'utf8'));
    const before = n => sl.firstFlagged.includes(n) ? 'flagged' : sl.firstUnsure.includes(n) ? 'unsure' : 'none';
    secondLook = { listed: sl.listed, changed: sl.listed.filter(n => before(n) !== answer(n)).map(n => ({ n, from: before(n), to: answer(n) })) };
}

fs.mkdirSync(path.join(ROOT, 'reviews'), { recursive: true });
fs.mkdirSync(path.join(ROOT, 'candidates'), { recursive: true });
// Trend numbers (trend_report.mjs): how many images were random checks on the model ("audit") and
// how many of those were flagged, and how many flagged images were near-identical to a pepe/wojak
// labelled before (nearPos, the embedding similarity model/score.py stored): reposts the hash missed.
const isFlagged = it => flagged.includes(it.n);
const trend = {
    audits: manifest.items.filter(it => it.audit).length,
    auditFlagged: manifest.items.filter(it => it.audit && isFlagged(it)).length,
    ...(manifest.items.some(it => it.nearPos != null)
        ? { flaggedNearKnown: manifest.items.filter(it => isFlagged(it) && it.nearPos >= 0.95).length } : {}),
};
fs.writeFileSync(path.join(ROOT, 'reviews', batch + '.json'), JSON.stringify({
    batch, reviewed: manifest.items.length, flagged, unsure, reviewedAt: new Date().toISOString(), ...trend,
    ...(dupAnswers.length ? { dupAnswers } : {}), ...(secondLook ? { secondLook } : {}),
}, null, 1));
const candidates = [...flagged, ...unsure].map(n => {
    const it = byN.get(n);
    return {
        id: `${batch}-${n}`, hash: it.hash, md5: [it.md5, ...(it.alsoMd5 || [])],
        board: it.board, thread: it.thread, post: it.post, tim: it.tim, ext: it.ext,
        unsure: unsure.includes(n), preview: it.preview, ...(it.layout ? { layout: it.layout } : {}),
    };
});
fs.writeFileSync(path.join(ROOT, 'candidates', batch + '.json'), JSON.stringify({ batch, candidates }));
console.log(`${batch}: ${manifest.items.length} reviewed, ${flagged.length} flagged, ${unsure.length} not sure` +
    (secondLook ? `; second look changed ${secondLook.changed.length} of ${secondLook.listed.length}` : ''));
