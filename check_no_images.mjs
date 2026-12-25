// Safety net before anything is pushed to the public repository: fails if any file under the given
// folders is a plain image, or contains an unencrypted image data URL.
//   node check_no_images.mjs <dir> [<dir> ...]
import fs from 'node:fs';
import path from 'node:path';

const SIGNATURES = [
    ['jpeg', [0xff, 0xd8, 0xff]], ['png', [0x89, 0x50, 0x4e, 0x47]], ['gif', [0x47, 0x49, 0x46, 0x38]],
    ['webp', [0x52, 0x49, 0x46, 0x46]], ['bmp', [0x42, 0x4d]],
];
const SKIP = new Set(['.git', 'node_modules', 'data-branch', '.claude']);
const CODE = new Set(['.js', '.mjs', '.py', '.md', '.yml', '.yaml']);
const bad = [];
let checked = 0;

function walk(p) {
    const st = fs.lstatSync(p);
    if (st.isDirectory()) { for (const n of fs.readdirSync(p)) if (!SKIP.has(n)) walk(path.join(p, n)); return; }
    if (!st.isFile()) return;
    checked++;
    const buf = fs.readFileSync(p);
    for (const [kind, sig] of SIGNATURES) if (buf.length >= sig.length && sig.every((b, i) => buf[i] === b)) bad.push(`${p}: ${kind} image`);
    // Source files mention "data:image/" in code; only data files can carry an image that way.
    if (!CODE.has(path.extname(p)) && buf.includes('data:image/')) bad.push(`${p}: contains an unencrypted image data URL`);
}

const dirs = process.argv.slice(2);
if (!dirs.length) { console.error('usage: node check_no_images.mjs <dir> [...]'); process.exit(2); }
for (const d of dirs) if (fs.existsSync(d)) walk(d);
if (bad.length) { console.error(`Refusing: ${bad.length} unencrypted image(s) found:\n` + bad.slice(0, 50).join('\n')); process.exit(1); }
console.log(`check_no_images: ${checked} files, no plain images`);
