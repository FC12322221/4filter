// For reviewing: decrypt a batch's contact sheets into a local folder (never inside the repo).
//   FILTER_KEY=... DATA_DIR=data-branch node view_batch.mjs <batch-id> [out-dir]
// Prints the paths of the decrypted sheets. Default out-dir: /tmp/4filter-view/<batch-id>.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decryptBuf } from './lib/secret.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data-branch'));
const [batch, outArg] = process.argv.slice(2);
if (!batch) { console.error('usage: node view_batch.mjs <batch-id> [out-dir]'); process.exit(1); }
const out = path.resolve(outArg || path.join('/tmp/4filter-view', batch));
const realRoot = fs.realpathSync(ROOT);
const realOut = (() => { try { return fs.realpathSync(out); } catch { return out; } })();
if (realOut === realRoot || realOut.startsWith(realRoot + path.sep)) { console.error('out-dir must be outside the repository'); process.exit(1); }

const dir = path.join(DATA_DIR, 'batches', batch);
const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
fs.mkdirSync(out, { recursive: true });
for (const name of manifest.sheets) {
    const plain = decryptBuf(fs.readFileSync(path.join(dir, name)));
    const dest = path.join(out, name.replace(/\.enc$/, ''));
    fs.writeFileSync(dest, plain);
    console.log(dest);
}
