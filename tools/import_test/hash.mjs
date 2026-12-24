// Import test, step 2: hash each thumbnail with the collector's own in-browser code (same as the
// userscript), so the hashes are exactly what the filter would use.  node hash.mjs <work>
import fs from 'node:fs';
import path from 'node:path';
import { firefox } from 'playwright';

const WORK = process.argv[2] || 'work';
const src = fs.readFileSync('collect.mjs', 'utf8');
const PAGE_CODE = src.match(/const PAGE_CODE = `([\s\S]*?)`;/)[1];
const items = JSON.parse(fs.readFileSync(path.join(WORK, 'list.json'), 'utf8'));
const browser = await firefox.launch();
const page = await browser.newPage();
await page.setContent('<!doctype html><title>import-test</title>');
await page.addScriptTag({ content: PAGE_CODE });
const hashes = {};
let failed = 0;
for (const it of items) {
    const b64 = fs.readFileSync(path.join(WORK, 'thumbs', `${it.i}.jpg`)).toString('base64');
    try { hashes[it.i] = (await page.evaluate(([u, s]) => window.hashAndPreview(u, s), ['data:image/jpeg;base64,' + b64, 16])).hash; }
    catch { failed++; }
}
await browser.close();
fs.writeFileSync(path.join(WORK, 'hashes.json'), JSON.stringify(hashes));
console.log(`hashed ${Object.keys(hashes).length}, failed ${failed}`);
