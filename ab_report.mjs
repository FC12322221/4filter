// Layout A/B test results (normal vs dense contact sheets).
//   node ab_report.mjs            (from the repo root)
// 1. Owner rejections per layout: of the reviewer's picks shown on each layout, how many the owner
//    rejected (false positives).
// 2. Same image, both layouts: how often the two answers agree, and which layout missed when they
//    don't (one flagged it, the other didn't).
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.dirname(new URL(import.meta.url).pathname);
const read = (d, f) => JSON.parse(fs.readFileSync(path.join(ROOT, d, f), 'utf8'));
const files = d => fs.existsSync(path.join(ROOT, d)) ? fs.readdirSync(path.join(ROOT, d)).filter(f => f.endsWith('.json')) : [];

const picks = { normal: { picks: 0, decided: 0, rejected: 0 }, dense: { picks: 0, decided: 0, rejected: 0 } };
const fb = new Map(files('feedback').map(f => [f, read('feedback', f)]));
for (const f of files('candidates')) {
    const c = read('candidates', f), decision = fb.get(f);
    const rejected = new Set((decision?.rejected || []).map(r => r.id));
    for (const k of c.candidates) {
        if (!k.layout) continue;
        const p = picks[k.layout];
        p.picks++;
        if (decision) { p.decided++; if (rejected.has(k.id)) p.rejected++; }
    }
}
const pairs = { total: 0, agree: 0, onlyNormalFlagged: 0, onlyDenseFlagged: 0, unsureInvolved: 0 };
for (const f of files('reviews')) {
    for (const d of read('reviews', f).dupAnswers || []) {
        pairs.total++;
        const a = { [d.layout]: d.answer, [d.ofLayout]: d.ofAnswer };
        if (a.normal === a.dense) pairs.agree++;
        else if (a.normal === 'unsure' || a.dense === 'unsure') pairs.unsureInvolved++;
        else if (a.normal === 'flagged') pairs.onlyNormalFlagged++;
        else pairs.onlyDenseFlagged++;
    }
}
const rate = p => p.decided ? (100 * p.rejected / p.decided).toFixed(1) + '%' : 'n/a';
console.log(`Owner rejections: normal ${picks.normal.rejected}/${picks.normal.decided} (${rate(picks.normal)}), dense ${picks.dense.rejected}/${picks.dense.decided} (${rate(picks.dense)}); undecided picks: ${picks.normal.picks - picks.normal.decided + picks.dense.picks - picks.dense.decided}`);
// 3. Spot checks: passed-over tiles sent to the owner (candidates with check: true). Those he accepted
//    are pepes/wojaks the reviewer missed.
// 4. Held-back checks (check: true, held: true): the sample of held-back "not sure" picks
//    (record_review.mjs) sent to him. Those he accepted are what holding them back misses.
const spot = { decided: 0, missed: 0, waiting: 0 }, heldChk = { decided: 0, missed: 0, waiting: 0 };
for (const f of files('candidates')) {
    const decision = fb.get(f), accepted = new Set(decision?.accepted || []);
    for (const k of read('candidates', f).candidates) {
        if (!k.check) continue;
        const s = k.held ? heldChk : spot;
        if (!decision) { s.waiting++; continue; }
        s.decided++;
        if (accepted.has(k.id)) s.missed++;
    }
}
let heldTotal = 0, heldSent = 0;
for (const f of files('reviews')) {
    const r = read('reviews', f);
    heldTotal += (r.heldBack || []).length;
    heldSent += (r.heldChecks || []).length;
}
console.log(`Same image on both: ${pairs.total} pairs, ${pairs.agree} agree; flagged only on normal ${pairs.onlyNormalFlagged}, only on dense ${pairs.onlyDenseFlagged}, flagged vs unsure ${pairs.unsureInvolved}`);
console.log(`Spot checks of tiles the reviewer passed over: ${spot.decided} decided, ${spot.missed} of them pepe/wojak (the reviewer's miss rate: ${spot.decided ? (100 * spot.missed / spot.decided).toFixed(1) + '%' : 'n/a'}); ${spot.waiting} waiting for you`);
if (heldTotal) console.log(`Held-back "not sure" picks: ${heldTotal} held back, ${heldSent} sent to you as checks; ${heldChk.decided} decided, ${heldChk.missed} of them pepe/wojak` +
    (heldChk.decided ? ` (about ${Math.round(heldTotal * heldChk.missed / heldChk.decided)} of the ${heldTotal} held back would have been)` : '') + `; ${heldChk.waiting} waiting for you`);
