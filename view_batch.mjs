// For reviewing: decrypt a batch's contact sheets into a local folder (never inside the repo).
//   FILTER_KEY=... DATA_DIR=data-branch node view_batch.mjs <batch-id> [out-dir]
// Prints the paths of the decrypted sheets. Default out-dir: /tmp/4filter-view/<batch-id>.
// Then lists the tiles that are near-identical copies of images the owner already judged, with his answer.
import fs from 'node:fs';
import path from 'node:path';
import { decryptBuf } from './lib/secret.mjs';
import { ownerHints } from './lib/owner_hints.mjs';

const ROOT = path.dirname(new URL(import.meta.url).pathname);
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data-branch'));
const [batch, outArg] = process.argv.slice(2);
if (!batch) { console.error('usage: node view_batch.mjs <batch-id> [out-dir]'); process.exit(1); }
const out = path.resolve(outArg || path.join('/tmp/4filter-view', batch));
if (out.startsWith(ROOT + path.sep)) { console.error('out-dir must be outside the repository'); process.exit(1); }

const dir = path.join(DATA_DIR, 'batches', batch);
const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
fs.mkdirSync(out, { recursive: true });
for (const name of manifest.sheets) {
    const plain = decryptBuf(fs.readFileSync(path.join(dir, name)));
    const dest = path.join(out, name.replace(/\.enc$/, ''));
    fs.writeFileSync(dest, plain);
    console.log(dest);
}

// Tiles that are near-identical copies of images the owner already judged, with his answer.
let min = 0.95;
try { min = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')).ownerMatchMin ?? min; } catch {}
const hints = ownerHints(ROOT, DATA_DIR, manifest, min);
const list = said => [...hints].filter(([, h]) => h.said === said).sort((a, b) => a[0] - b[0]).map(([n]) => n).join(',');
console.log(`owner already judged near-identical copies (similarity >= ${min}):`);
console.log(`  said no:  ${list('no') || '-'}`);
console.log(`  said yes: ${list('yes') || '-'}`);
