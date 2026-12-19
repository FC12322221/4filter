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
const flagged = arg('--flagged'), unsure = arg('--unsure');
const byN = new Map(manifest.items.map(i => [i.n, i]));
const bad = [...flagged, ...unsure].filter(n => !byN.has(n));
if (bad.length) { console.error('not in this batch:', bad.join(',')); process.exit(1); }
const overlap = flagged.filter(n => unsure.includes(n));
if (overlap.length) { console.error('both flagged and unsure:', overlap.join(',')); process.exit(1); }

fs.mkdirSync(path.join(ROOT, 'reviews'), { recursive: true });
fs.mkdirSync(path.join(ROOT, 'candidates'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'reviews', batch + '.json'), JSON.stringify({
    batch, reviewed: manifest.items.length, flagged, unsure, reviewedAt: new Date().toISOString(),
}, null, 1));
const candidates = [...flagged, ...unsure].map(n => {
    const it = byN.get(n);
    return {
        id: `${batch}-${n}`, hash: it.hash, md5: [it.md5, ...(it.alsoMd5 || [])],
        board: it.board, thread: it.thread, post: it.post, tim: it.tim, ext: it.ext,
        unsure: unsure.includes(n), preview: it.preview,
    };
});
fs.writeFileSync(path.join(ROOT, 'candidates', batch + '.json'), JSON.stringify({ batch, candidates }));
console.log(`${batch}: ${manifest.items.length} reviewed, ${flagged.length} flagged, ${unsure.length} not sure`);
