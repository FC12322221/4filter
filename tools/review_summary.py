"""The numbers for a review run's summary (REVIEW_RUNBOOK.md, step 6).

    python3 tools/review_summary.py [<data-branch dir>] [--eval <report.json>] [--batches <id>,<id>]

Per batch (default: every batch in <data>/batches that has a review in reviews/): images reviewed, flagged,
not sure, sheets, second look (tiles listed / changed), images the model cleared without review, check
images kept (items with "audit": true) and how many of those were flagged. Then from state/stats.json:
images still queued, established boards' new images over their last polls and hit rates, trial boards
sorted by hit rate with the excludeBoards / boards candidates (at least 100 reviewed; under 5% / over 20%),
and with --eval (the eval branch's report.json) the image model and classifier with the lowest
review_workload_left at catch_98pct, next to the current ones, and any model waiting for labels.
"""
import json
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def load(path, default=None):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def opt(argv, name):
    if name in argv:
        i = argv.index(name)
        if i + 1 >= len(argv):
            sys.exit(f'{name} needs a value')
        value = argv[i + 1]
        del argv[i:i + 2]
        return value
    return None


def pct(v):
    try:
        return float(str(v).rstrip('%'))
    except (TypeError, ValueError):
        return None


def batches(data, ids):
    bdir = os.path.join(data, 'batches')
    if not ids:
        ids = [b for b in sorted(os.listdir(bdir)) if os.path.exists(os.path.join(ROOT, 'reviews', b + '.json'))] \
            if os.path.isdir(bdir) else []
    print('Batches')
    for bid in ids:
        r = load(os.path.join(ROOT, 'reviews', bid + '.json'))
        m = load(os.path.join(bdir, bid, 'manifest.json'))
        if not r or not m:
            print(f'  {bid}: {"no review" if not r else "no manifest"}')
            continue
        model = m.get('model') or {}
        audits = [it['n'] for it in m['items'] if it.get('audit')]
        flagged = set(r.get('flagged', []))
        sl = r.get('secondLook')
        held = r.get('heldBack', [])
        print(f"  {bid}: {r.get('reviewed')} reviewed, {len(flagged)} flagged, {len(r.get('unsure', []))} not sure"
              + (f" ({len(held)} held back from the owner, {len(r.get('heldChecks', []))} of them sent as checks)" if held else '') + ", "
              f"{len(m.get('sheets', []))} sheet(s); second look "
              + (f"{len(sl.get('listed', []))} listed, {len(sl.get('changed', []))} changed" if sl else 'not recorded')
              + f"; model cleared {model.get('autoCleared', '?')} without review, kept {len(audits)} as checks, "
              f"{len(flagged & set(audits))} of those flagged")


def boards(data):
    s = load(os.path.join(data, 'state', 'stats.json'), {}) or {}
    print(f"\nImages still queued: {(s.get('_lastRun') or {}).get('queued', '?')}")
    b = {k: v for k, v in (s.get('_boards') or {}).items() if isinstance(v, dict)}
    est = sorted(((k, v) for k, v in b.items() if not v.get('trial')), key=lambda kv: -sum(kv[1].get('newImagesLastPolls') or [0]))
    print('Established boards (new images over the last polls / hit rate): ' + ', '.join(
        f"{k} {sum(v.get('newImagesLastPolls') or [0])} ({len(v.get('newImagesLastPolls') or [])} polls) / {v.get('hitRate') or 'n/a'}"
        for k, v in est))
    trial = sorted(((k, v) for k, v in b.items() if v.get('trial')), key=lambda kv: -(pct(kv[1].get('hitRate')) if pct(kv[1].get('hitRate')) is not None else -1))
    print('Trial boards (reviewed / hit rate), highest first:')
    for k, v in trial:
        print(f"  {k:6s} {v.get('reviewed', 0):5d}  {v.get('hitRate') or 'n/a'}")
    big = [(k, v) for k, v in trial if (v.get('reviewed') or 0) >= 100 and pct(v.get('hitRate')) is not None]
    print('Candidates for excludeBoards (100+ reviewed, under 5%): ' + (', '.join(k for k, v in big if pct(v['hitRate']) < 5) or 'none'))
    print('Candidates for boards (100+ reviewed, over 20%): ' + (', '.join(k for k, v in big if pct(v['hitRate']) > 20) or 'none'))


def workload(entry):
    """(review_workload_left at catch_98pct, 'forward' or 'cross-validated') for one model's result."""
    for key, src in (('forward', 'forward'), (None, 'cross-validated')):
        part = entry.get(key) if key else entry
        try:
            return part['levels']['catch_98pct']['review_workload_left'], src
        except (KeyError, TypeError):
            continue
    return None, None


def find_waiting(o, out):
    if isinstance(o, dict):
        for k, v in o.items():
            if k == 'waitingForLabels':
                out.extend(v if isinstance(v, list) else [v])
            else:
                find_waiting(v, out)
    elif isinstance(o, list):
        for v in o:
            find_waiting(v, out)
    return out


def evaluation(path):
    r = load(path)
    if not r:
        print(f'\nEval report: {path} not readable')
        return
    cfg = load(os.path.join(ROOT, 'config.json'), {}) or {}

    def best(results):
        rows = [(name, *workload(v)) for name, v in results.items() if isinstance(v, dict)]
        rows = [x for x in rows if x[1] is not None]
        return min(rows, key=lambda x: x[1]) if rows else None, {x[0]: x for x in rows}

    m_best, m_all = best(r.get('models') or {})
    c = r.get('classifiers') or {}
    c_best, c_all = best(c.get('results') or {})
    cur_m = r.get('sortingModel') or cfg.get('embeddingModel')
    cur_c = c.get('current')
    fmt = lambda x: f'{x[0]} {x[1]} ({x[2]})' if x else 'n/a'
    print(f"\nEval (review_workload_left at catch_98pct, lower is better): best image model {fmt(m_best)}, current "
          f"{fmt(m_all.get(cur_m)) if cur_m in m_all else cur_m}; best classifier {fmt(c_best)}, current "
          f"{fmt(c_all.get(cur_c)) if cur_c in c_all else cur_c}")
    waiting = find_waiting(r, [])
    print('Waiting for labels: ' + (', '.join(map(str, waiting)) if waiting else 'none'))


def main(argv):
    ev = opt(argv, '--eval')
    ids = opt(argv, '--batches')
    data = os.path.abspath(argv[0]) if argv else os.path.join(ROOT, 'data-branch')
    batches(data, [x for x in ids.split(',') if x] if ids else None)
    boards(data)
    if ev:
        evaluation(ev)


if __name__ == '__main__':
    main(sys.argv[1:])
