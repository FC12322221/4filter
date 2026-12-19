// One-off lookup: find a post (by the text of a reply quoting it, or by number) and report its
// MD5 and 4filter hash. Reads lookup/request.json: {"board","thread","replyText"?, "post"?}
import fs from 'node:fs';
import { firefox } from 'playwright';

const req = JSON.parse(fs.readFileSync('lookup/request.json', 'utf8'));
const src = fs.readFileSync('collect.mjs', 'utf8');
const PAGE_CODE = src.match(/const PAGE_CODE = `([\s\S]*?)`;/)[1];
const UA = { 'User-Agent': '4filter/0.1 (one-off lookup)' };
const strip = h => (h || '').replace(/<br>/g, '\n').replace(/<[^>]+>/g, '').replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&quot;/g, '"').replace(/&#039;/g, "'").replace(/&amp;/g, '&');

const out = { request: req, matches: [] };
const r = await fetch(`https://a.4cdn.org/${req.board}/thread/${req.thread}.json`, { headers: UA });
if (!r.ok) { out.error = `thread fetch HTTP ${r.status}`; }
else {
    const posts = (await r.json()).posts;
    const byNo = new Map(posts.map(p => [p.no, p]));
    let targets = [];
    if (req.post) targets = [Number(req.post)];
    if (req.replyText) {
        const needle = req.replyText.toLowerCase();
        for (const p of posts) {
            const text = strip(p.com);
            if (!text.toLowerCase().includes(needle)) continue;
            out.replies = (out.replies || []).concat({ no: p.no, text: text.slice(0, 300) });
            for (const m of text.matchAll(/>>(\d+)/g)) targets.push(Number(m[1]));
        }
    }
    const browser = await firefox.launch();
    const page = await browser.newPage();
    await page.setContent('<!doctype html><title>lookup</title>');
    await page.addScriptTag({ content: PAGE_CODE });
    for (const no of [...new Set(targets)]) {
        const p = byNo.get(no);
        if (!p) { out.matches.push({ post: no, note: 'not in this thread' }); continue; }
        const m = { post: no, comment: strip(p.com).slice(0, 200), filename: p.filename && p.filename + p.ext, md5: p.md5, tim: p.tim, ext: p.ext };
        if (p.tim) {
            const t = await fetch(`https://i.4cdn.org/${req.board}/${p.tim}s.jpg`, { headers: UA });
            if (t.ok) {
                const b64 = Buffer.from(await t.arrayBuffer()).toString('base64');
                const res = await page.evaluate(u => window.hashAndPreview(u, 64), 'data:image/jpeg;base64,' + b64);
                m.hash = res.hash;
            } else m.thumbError = t.status;
        }
        out.matches.push(m);
    }
    await browser.close();
}
fs.mkdirSync('lookup-out', { recursive: true });
fs.writeFileSync('lookup-out/result.json', JSON.stringify(out, null, 1));
console.log(JSON.stringify(out, null, 1));
