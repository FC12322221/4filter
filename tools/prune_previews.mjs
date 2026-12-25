// Drops the stored previews (encrypted thumbnails, ~94% of candidates/) from batches you decided more
// than CONFIG.previewRetentionDays (default 30) days ago. Everything else in those files stays: the
// hashes, MD5s and ids the collector and the reports read. Without this, candidates/ grows by ~2.8 MB a
// day, and every hourly run checks all of it out. What a preview is still used for after a decision:
// model/second_look.py shows it next to a lookalike (its cell stays empty without one).
//   node tools/prune_previews.mjs [--dry-run]
// Run weekly by .github/workflows/prune-previews.yml.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
const DAYS = CONFIG.previewRetentionDays ?? 30;
// Paused while the previews are the only copy of the exact images behind the accepted hashes (needed to
// give those hashes a successor in a new hash system without asking the owner about each one).
if (CONFIG.prunePreviews === false) { console.log('pruning paused: prunePreviews is false in config.json'); process.exit(0); }
const dry = process.argv.includes('--dry-run');
const cutoff = new Date(Date.now() - DAYS * 86400e3).toISOString().slice(0, 10).replace(/-/g, '');
const cDir = path.join(ROOT, 'candidates'), fDir = path.join(ROOT, 'feedback');
let files = 0, previews = 0, before = 0, after = 0;
for (const name of fs.readdirSync(cDir).filter(n => n.endsWith('.json')).sort()) {
    const day = name.slice(0, 8);
    if (!/^\d{8}$/.test(day) || day >= cutoff || !fs.existsSync(path.join(fDir, name))) continue; // recent or undecided
    const p = path.join(cDir, name), text = fs.readFileSync(p, 'utf8');
    const doc = JSON.parse(text);
    const n = (doc.candidates || []).filter(c => 'preview' in c).length;
    if (!n) continue;
    for (const c of doc.candidates) delete c.preview;
    const out = JSON.stringify(doc);
    files++; previews += n; before += text.length; after += out.length;
    if (!dry) fs.writeFileSync(p, out);
}
console.log(`${dry ? '(dry run) ' : ''}previews dropped from ${files} batch file(s) decided before ${cutoff} (${DAYS} days): ${previews} previews, ` +
    `${(before / 1e6).toFixed(1)} MB -> ${(after / 1e6).toFixed(1)} MB`);
