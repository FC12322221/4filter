// The owner's earlier answer for tiles that are near-identical copies of an image he already judged.
//
// His decisions (feedback/*.json on main) are kept per image id; the embeddings of those images are in
// state/training.jsonl on the data branch, and every kept tile's embedding is in its batch manifest.
// A tile whose cosine similarity to an owner-judged image is at least `min` (config "ownerMatchMin",
// default 0.95, the same level model/score.py treats as "the same picture re-cropped or re-encoded")
// gets that image's answer. Nothing is generalised: below the cut-off there is no hint at all.
import fs from 'node:fs';
import path from 'node:path';

function vec(q, s) {
    const b = Buffer.from(q, 'base64');
    const v = new Float32Array(b.length);
    let n = 0;
    for (let i = 0; i < b.length; i++) { v[i] = b.readInt8(i) / s; n += v[i] * v[i]; }
    n = Math.sqrt(n) || 1;
    for (let i = 0; i < v.length; i++) v[i] /= n;
    return v;
}

// id -> 1 (he confirmed it as pepe/wojak) or 0 (he rejected it); later files win, as in model/common.py.
export function ownerDecisions(root) {
    const dir = path.join(root, 'feedback'), out = new Map();
    if (!fs.existsSync(dir)) return out;
    for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort()) {
        const fb = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        for (const id of fb.accepted || []) out.set(id, 1);
        if (!fb.ignoreRejections) for (const r of fb.rejected || []) out.set(r.id, 0);
    }
    return out;
}

// Returns Map tile number -> { said: 'yes'|'no', sim, id } for the tiles that have a match.
export function ownerHints(root, dataDir, manifest, min = 0.95) {
    const model = manifest.model?.embeddingModel || 'mobileclip_s0';
    const decided = ownerDecisions(root);
    const trainPath = path.join(dataDir, 'state', 'training.jsonl');
    if (!decided.size || !fs.existsSync(trainPath)) return new Map();
    const refs = [];
    for (const line of fs.readFileSync(trainPath, 'utf8').split('\n')) {
        if (!line) continue;
        const r = JSON.parse(line);
        const label = decided.get(r.id);
        if (label === undefined) continue;
        const e = (r.m || 'mobileclip_s0') === model ? [r.q, r.s] : r.x?.[model];
        if (e) refs.push({ id: r.id, label, v: vec(...e) });
    }
    const hints = new Map();
    for (const it of manifest.items) {
        if (!it.emb) continue;
        const v = vec(it.emb, it.embScale);
        let best = null;
        for (const ref of refs) {
            let d = 0;
            for (let i = 0; i < v.length; i++) d += v[i] * ref.v[i];
            if (d >= min && (!best || d > best.sim)) best = { said: ref.label ? 'yes' : 'no', sim: d, id: ref.id };
        }
        if (best) hints.set(it.n, best);
    }
    for (const d of manifest.dups || []) if (hints.has(d.of)) hints.set(d.n, hints.get(d.of));
    return hints;
}
