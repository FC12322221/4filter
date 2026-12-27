"""The reviewer's track record against the owner's decisions, shown before each first pass.

    FILTER_KEY=... python3 model/reviewer_brief.py <repo root> [out-dir] [--days 3]
    python3 model/reviewer_brief.py <repo root> --by-day [--days 10]     (a table per day and reviewer)

Each review run starts with no memory of earlier runs, and the guide carries no notes about the owner's
feedback. This is how his decisions reach the next reviewer: from reviews/, candidates/ and feedback/
(batches he has decided, from the last --days days), it prints how often he rejected the reviewer's
flags in each model-score band and how often he rejected its "not sure" picks, and saves
<out>/track-record.jpg: the most recent flags he rejected, each with its model score, then a few
flags he approved although the model scored them low (so the sheet shows both sides of the line).
view_batch.mjs runs it; <out> defaults to /tmp/4filter-view/_track-record and must be outside the repo.
"""
import glob
import json
import os
import sys
from datetime import datetime, timedelta, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import read_json  # noqa: E402

from second_look import cell, image_of  # noqa: E402
from PIL import Image, ImageFont  # noqa: E402

BANDS = [(0, 0.3), (0.3, 0.5), (0.5, 0.8), (0.8, 1.01)]
REJECTED_SHOWN, APPROVED_SHOWN, COLS = 21, 7, 7


def collect(root, days):
    since = (datetime.now(timezone.utc) - timedelta(days=days)).strftime('%Y%m%d-%H%M%S')
    flags, unsure, batches = [], [], 0
    for path in sorted(glob.glob(os.path.join(root, 'feedback', '2*.json'))):
        bid = os.path.basename(path)[:-5]
        if bid < since:
            continue
        fb = read_json(path, {}) or {}
        cands = (read_json(os.path.join(root, 'candidates', bid + '.json'), {}) or {}).get('candidates', [])
        if not cands:
            continue
        batches += 1
        # Who reviewed it: record_review.mjs --reviewer <name>; reviews before 2026-12-28 mostly carry none
        # (Claude's scheduled runs). See TRANSITION.md.
        who = (read_json(os.path.join(root, 'reviews', bid + '.json'), {}) or {}).get('reviewer') or 'not named'
        acc = set(fb.get('accepted', []))
        rej = set() if fb.get('ignoreRejections') else {r['id'] for r in fb.get('rejected', [])}
        for c in cands:
            if c.get('check') or c.get('model') or (c['id'] not in acc and c['id'] not in rej):
                continue  # spot checks and model-routed picks aren't the reviewer's calls; undecided: no answer
            row = {'id': c['id'], 'score': c.get('score'), 'rejected': c['id'] in rej, 'preview': c.get('preview'),
                   'who': who}
            (unsure if c.get('unsure') else flags).append(row)
    return flags, unsure, batches


def by_day(root, days):
    """One line per day of batches: the owner's rejections of the reviewer's flags, "not sure" picks and
    all picks, and who reviewed (TRANSITION.md uses this to compare reviewers)."""
    flags, unsure, _ = collect(root, days)
    pct = lambda k, n: f'{k}/{n} ({100 * k / n:.1f}%)' if n else '-'
    print(f'{"day":10s} {"reviewer":12s} {"flags rejected":>20s} {"not sure rejected":>20s} {"all picks rejected":>20s}')
    keys = sorted({(r['id'][:8], r['who']) for r in flags + unsure})
    for day, who in keys:
        f = [r for r in flags if r['id'][:8] == day and r['who'] == who]
        u = [r for r in unsure if r['id'][:8] == day and r['who'] == who]
        print(f'{day:10s} {who:12s} {pct(sum(r["rejected"] for r in f), len(f)):>20s} '
              f'{pct(sum(r["rejected"] for r in u), len(u)):>20s} {pct(sum(r["rejected"] for r in f + u), len(f + u)):>20s}')


def main(root, argv):
    days = float(argv[argv.index('--days') + 1]) if '--days' in argv else 3
    if '--by-day' in argv:
        return by_day(root, days)
    pos = [a for i, a in enumerate(argv) if not a.startswith('--') and (i == 0 or argv[i - 1] != '--days')]
    out = os.path.abspath(pos[0]) if pos else '/tmp/4filter-view/_track-record'
    real_root = os.path.realpath(root)
    if os.path.realpath(out) == real_root or os.path.realpath(out).startswith(real_root + os.sep):
        sys.exit('out-dir must be outside the repository')
    flags, unsure, batches = collect(root, days)
    if not flags and not unsure:
        print('Track record: no batches decided by the owner in the last %g days.' % days)
        return
    pct = lambda k, n: f'{k}/{n} ({100 * k / n:.0f}%)' if n else '0/0'
    print(f'Track record, last {days:g} days ({batches} batches the owner decided). '
          'Read this before judging: it is his answer to earlier reviewers\' calls.')
    print('  Flags he rejected, by model score:')
    for lo, hi in BANDS:
        b = [f for f in flags if f['score'] is not None and lo <= f['score'] < hi]
        print(f'    score {lo:.1f}-{min(hi, 1):.1f}: {pct(sum(f["rejected"] for f in b), len(b))}')
    print(f'  "Not sure" picks he rejected: {pct(sum(u["rejected"] for u in unsure), len(unsure))}'
          f' ({len(unsure) / max(1, batches):.1f} per batch)')
    names = sorted({r['who'] for r in flags + unsure})
    if len(names) > 1:
        print('  By reviewer (flags / "not sure" / all picks he rejected):')
        for name in names:
            f = [r for r in flags if r['who'] == name]
            u = [r for r in unsure if r['who'] == name]
            print(f'    {name}: {pct(sum(r["rejected"] for r in f), len(f))} / {pct(sum(r["rejected"] for r in u), len(u))}'
                  f' / {pct(sum(r["rejected"] for r in f + u), len(f + u))}')
    cap = (read_json(os.path.join(root, 'config.json'), {}) or {}).get('flagMinScore', 0.5)
    print(f'  A flag on a tile the model scores under {cap} is recorded as "not sure" (record_review.mjs),'
          ' and the second look shows each one again.')

    rejected = [f for f in flags if f['rejected']][-REJECTED_SHOWN:][::-1]
    approved_low = [f for f in flags if not f['rejected'] and (f['score'] or 0) < 0.5][-APPROVED_SHOWN:][::-1]
    shown = [(f, 'he REJECTED') for f in rejected] + [(f, 'he approved') for f in approved_low]
    if not shown:
        return
    try:
        font = ImageFont.load_default(size=13)
    except TypeError:
        font = ImageFont.load_default()
    cells = []
    for f, what in shown:
        try:
            im = image_of(f['preview'])
        except Exception:
            im = None
        cells.append(cell(im, f"{what}  {f['score']:.2f}" if f['score'] is not None else what, font))
    rows = (len(cells) + COLS - 1) // COLS
    w, h = cells[0].size
    sheet = Image.new('RGB', (COLS * (w + 4), rows * (h + 4)), (60, 60, 60))
    for i, c in enumerate(cells):
        sheet.paste(c, ((i % COLS) * (w + 4), (i // COLS) * (h + 4)))
    os.makedirs(out, exist_ok=True)
    path = os.path.join(out, 'track-record.jpg')
    sheet.save(path, quality=88)
    print(f'  Flags he rejected (newest first), then low-scoring flags he approved: {path}')


if __name__ == '__main__':
    a = sys.argv[1:]
    if not a:
        sys.exit(__doc__)
    main(os.path.abspath(a[0]), a[1:])
