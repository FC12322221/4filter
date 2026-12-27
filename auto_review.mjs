// Model-only review: no reviewer reads the sheets. For every batch on the data branch that has no
// review on main, the picks come from the model's score alone and are recorded with record_review.mjs
// (reviewer "model"), so the owner's review screen gets them exactly as it gets a reviewer's.
//   DATA_DIR=data-branch node auto_review.mjs [--force]
// Runs only when config autoReview.enabled is true (--force runs it anyway, for testing on a copy).
// config autoReview: flagAt (score for a confident pick), unsureAt (lowest score sent as "not sure"),
// negativeBelow (passed-over tiles under this score become negative training rows and are skipped
// when they come back; between negativeBelow and unsureAt they stay unlabelled: see model/learn.py).
// Measured on the owner's decisions of 2026-12-25/26 (48 batches, scores from the model of the time):
// unsureAt 0.4 sends about 24 picks a batch, 11% of them wrong, and misses about 16% of the images the
// reviewer and owner found; 0.3 sends 27 (17% wrong, misses 12%); 0.5 sends 22 (8% wrong, misses 19%).
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data-branch'));
const CONFIG = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
const A = CONFIG.autoReview || {};
if (!A.enabled && !process.argv.includes('--force')) { console.log('auto_review: autoReview.enabled is off'); process.exit(0); }
const flagAt = A.flagAt ?? 0.8, unsureAt = A.unsureAt ?? 0.4;
if (!(unsureAt <= flagAt)) { console.error('auto_review: autoReview.unsureAt must not be above flagAt'); process.exit(1); }

const batchesDir = path.join(DATA_DIR, 'batches');
const ids = fs.existsSync(batchesDir) ? fs.readdirSync(batchesDir).sort() : [];
let done = 0;
for (const bid of ids) {
    if (fs.existsSync(path.join(ROOT, 'reviews', bid + '.json'))) continue;
    const mPath = path.join(batchesDir, bid, 'manifest.json');
    if (!fs.existsSync(mPath)) continue;
    const items = JSON.parse(fs.readFileSync(mPath, 'utf8')).items;
    const score = it => it.score ?? 0;
    const flagged = items.filter(it => score(it) >= flagAt).map(it => it.n);
    const unsure = items.filter(it => score(it) >= unsureAt && score(it) < flagAt).map(it => it.n);
    const args = [path.join(ROOT, 'record_review.mjs'), bid, '--flagged', flagged.length ? flagged.join(',') : 'none',
        ...(unsure.length ? ['--unsure', unsure.join(',')] : []), '--reviewer', 'model'];
    const r = spawnSync(process.execPath, args, { env: { ...process.env, DATA_DIR }, stdio: 'inherit' });
    if (r.status !== 0) { console.error(`auto_review: recording ${bid} failed`); process.exit(1); }
    done++;
}
console.log(`auto_review: ${done} batch(es) recorded (flagged >= ${flagAt}, not sure >= ${unsureAt})`);
