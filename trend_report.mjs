// Trend report: is the work shrinking as more images are recognised as seen before?
//   DATA_DIR=data-branch node trend_report.mjs [--week] [--board pol]
//
// Collector side (state/history.jsonl on the data branch, one line per hourly run):
//   posts/h     new image posts read per hour (posts already handled in an earlier run excluded)
//   repost%     share of distinct files skipped as exact reposts (same MD5 handled before)
//   known%      of the files downloaded and hashed, the share that was a near-copy of a filtered,
//               rejected or passed-over image (the hash filter at work)
//   model/h     new images the model scored per hour; picks/h and checks/h are what it kept for review
//   min/h       GitHub Actions minutes per hour of wall time
// Review side (reviews/, candidates/, feedback/ on main, back to the first batch):
//   reviewed, flagged, accepted by the owner, checks (random audit images) and how many of those were
//   flagged, and near% = share of flagged images near-identical to a pepe/wojak labelled before
//   (reposts the hash missed). A falling flagged count and a rising near% mean the library of known
//   images is catching up with what gets posted.
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.dirname(new URL(import.meta.url).pathname);
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data-branch'));
const args = process.argv.slice(2);
const WEEK = args.includes('--week');
const BOARD = args.includes('--board') ? args[args.indexOf('--board') + 1] : null;

const readJson = p => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
const files = d => fs.existsSync(path.join(ROOT, d)) ? fs.readdirSync(path.join(ROOT, d)).filter(f => f.endsWith('.json')) : [];
// Period key: UTC day, or the Monday of the UTC week with --week.
const period = iso => {
    if (!WEEK) return iso.slice(0, 10);
    const d = new Date(iso.slice(0, 10) + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
    return d.toISOString().slice(0, 10);
};
const batchTime = id => id.replace(/^(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)?.*$/, (m, a, b, c, d, e, f) => `${a}-${b}-${c}T${d}:${e}:${f || '00'}Z`);
const pct = (a, b) => b ? (100 * a / b).toFixed(1) + '%' : '-';
const rate = (a, h) => h ? (a / h).toFixed(a / h < 10 ? 1 : 0) : '-';
function table(head, rows) {
    const w = head.map((h, i) => Math.max(h.length, ...rows.map(r => String(r[i]).length)));
    const line = r => r.map((c, i) => i ? String(c).padStart(w[i]) : String(c).padEnd(w[i])).join('  ');
    console.log(line(head)); for (const r of rows) console.log(line(r));
}

/* ---------------- collector side */
const histFile = path.join(DATA_DIR, 'state', 'history.jsonl');
const hist = fs.existsSync(histFile) ? fs.readFileSync(histFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
const per = new Map();
for (let i = 1; i < hist.length; i++) {
    const h = hist[i], prev = hist[i - 1];
    if (h.queue > 0 || prev.queue > 0) continue; // backlog runs aren't comparable to normal ones
    const hours = (Date.parse(h.t) - Date.parse(prev.t)) / 3600e3;
    if (!(hours > 0) || hours > 6) continue;     // a gap (e.g. Actions outage) isn't one run's worth
    const p = per.get(period(h.t)) || { hours: 0, runs: 0, split: 0, posts: 0, files: 0, exact: 0, hashed: 0, known: 0, model: 0, picks: 0, checks: 0, jobSec: 0 };
    p.hours += hours; p.runs++; p.jobSec += h.jobSec || 0;
    const boards = h.boards ? Object.entries(h.boards).filter(([b]) => !BOARD || b === BOARD) : null;
    if (boards) {
        p.split++;
        for (const [, c] of boards) {
            p.posts += c.posts || 0; p.files += c.files || 0;
            p.exact += (c.seen || 0) + (c.md5 || 0) + (c.inQueue || 0);
            const matched = (c.known || 0) + (c.rejected || 0) + (c.cleared || 0);
            p.known += matched; p.hashed += matched + (c.toModel || 0);
        }
    }
    const m = h.model;
    if (m) {
        if (BOARD) { const k = (m.keptByBoard || {})[BOARD]; if (k) { p.picks += k[0]; p.checks += k[1]; } }
        else { p.model += m.images || 0; p.picks += (m.kept || 0) - (m.audited || 0); p.checks += m.audited || 0; }
    }
    per.set(period(h.t), p);
}
console.log(`Collector${BOARD ? ` (/${BOARD}/)` : ''}, per ${WEEK ? 'week' : 'UTC day'}, normal runs only${hist.length ? '' : ': no state/history.jsonl yet'}`);
if (per.size) table(
    ['period', 'hours', 'posts/h', 'repost%', 'known%', ...(BOARD ? [] : ['model/h']), 'picks/h', 'checks/h', ...(BOARD ? [] : ['min/h'])],
    [...per].sort().map(([d, p]) => {
        // Per-board counts exist only from the first run with the new collector; scale them to the
        // hours those runs cover rather than the whole period.
        const splitHours = p.runs ? p.hours * p.split / p.runs : 0;
        return [d, p.hours.toFixed(1), p.split ? rate(p.posts, splitHours) : '-', p.split ? pct(p.exact, p.files) : '-',
            p.split ? pct(p.known, p.hashed) : '-', ...(BOARD ? [] : [rate(p.model, p.hours)]), rate(p.picks, p.hours),
            rate(p.checks, p.hours), ...(BOARD ? [] : [(p.jobSec / 60 / p.hours).toFixed(1)])];
    }));

// Exact reposts by how long ago the file was last seen: how much a longer memory (seenRetentionDays)
// saves. Reposts older than the memory can't appear here; they are downloaded again instead.
const ages = new Map();
for (const h of hist) if (h.repostAge) {
    const a = ages.get(period(h.t)) || {};
    for (const [k, n] of Object.entries(h.repostAge)) a[k] = (a[k] || 0) + n;
    ages.set(period(h.t), a);
}
if (ages.size) {
    const keys = ['<1d', '1-3d', '3-7d', '7-14d', '14-30d', '30d+'];
    console.log('\nExact reposts (all boards) by time since the file was last seen');
    table(['period', ...keys], [...ages].sort().map(([d, a]) => {
        const tot = keys.reduce((s, k) => s + (a[k] || 0), 0);
        return [d, ...keys.map(k => pct(a[k] || 0, tot))];
    }));
}

/* ---------------- review side */
const fb = new Map(files('feedback').map(f => [f, readJson(path.join(ROOT, 'feedback', f))]));
const rv = new Map();
for (const f of files('reviews')) {
    const r = readJson(path.join(ROOT, 'reviews', f));
    const c = readJson(path.join(ROOT, 'candidates', f));
    if (!r) continue;
    const d = period(batchTime(r.batch));
    const p = rv.get(d) || { batches: 0, reviewed: 0, flagged: 0, accepted: 0, decided: 0, checks: 0, checkHits: 0, checkKnown: 0, near: 0, nearKnown: 0 };
    p.batches++;
    const decision = fb.get(f);
    const accepted = new Set(decision?.accepted || []);
    const cands = (c?.candidates || []).filter(k => !k.unsure && !k.check && (!BOARD || k.board === BOARD)); // checks aren't picks
    if (BOARD) p.reviewed += cands.length; else p.reviewed += r.reviewed;
    p.flagged += cands.length;
    if (decision) { p.decided += cands.length; p.accepted += cands.filter(k => accepted.has(k.id)).length; }
    if (!BOARD && r.audits != null) { p.checkKnown++; p.checks += r.audits; p.checkHits += r.auditFlagged || 0; }
    if (!BOARD && r.flaggedNearKnown != null) { p.nearKnown += r.flagged.length; p.near += r.flaggedNearKnown; }
    rv.set(d, p);
}
console.log(`\nReviews${BOARD ? ` (/${BOARD}/: flagged and accepted only)` : ''}, by batch ${WEEK ? 'week' : 'day'}`);
table(['period', 'batches', ...(BOARD ? [] : ['reviewed']), 'flagged', 'accepted', ...(BOARD ? [] : ['checks', 'check hits', 'near%'])],
    [...rv].sort().map(([d, p]) => [d, p.batches, ...(BOARD ? [] : [p.reviewed]), p.flagged,
        p.decided ? `${p.accepted} (${pct(p.accepted, p.decided)})` : '-',
        ...(BOARD ? [] : [p.checkKnown ? p.checks : '-', p.checkKnown ? p.checkHits : '-', p.nearKnown ? pct(p.near, p.nearKnown) : '-'])]));
