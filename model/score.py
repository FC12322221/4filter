"""Score the batch collect.mjs just wrote, clear the obvious non-matches, re-sort and redraw sheets.

- Every image gets an embedding (stored in the manifest, so it becomes training data once reviewed).
- A classifier trained on reviewed images scores each one.
- The cutoff is chosen so that, in cross-validation, `catchRate` of known pepes/wojaks score above it.
- Images below the cutoff are cleared without review, except a random `auditRate` sample that is
  kept so the model's mistakes still surface.
- Remaining images are laid out most-likely first.
Until there are enough labelled examples, nothing is cleared; images are only sorted.
"""
import base64
import glob
import hashlib
import io
import json
import os
import pickle
import random
import sys
import time

import numpy as np
from PIL import Image, ImageDraw, ImageFont
from sklearn.model_selection import StratifiedKFold

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import dequantize, load_config, load_training, make_classifier, quantize, read_json  # noqa: E402
from embed import embed, load_model  # noqa: E402
from secret import decrypt_str, encrypt_bytes  # noqa: E402


def bootstrap_set(data_dir, training_branch, session):
    """Starter labels from the first night's review (64px previews), embedded once and cached."""
    src = os.path.join(training_branch, 'bootstrap.jsonl') if training_branch else None
    if not src or not os.path.exists(src):
        return np.zeros((0, 512), np.float32), np.zeros(0, int)
    cache = os.path.join(data_dir, 'state', 'bootstrap_emb.json')
    rows = [json.loads(line) for line in open(src)]
    cached = read_json(cache)
    if cached and cached.get('count') == len(rows) and cached.get('model') == ('fake' if session is None else 'real'):
        X = np.stack([dequantize(q, s) for q, s in cached['emb']])
    else:
        imgs = [Image.open(io.BytesIO(base64.b64decode(decrypt_str(r['image']).split(',', 1)[1]))) for r in rows]
        X = embed(session, imgs)
        with open(cache, 'w') as f:
            json.dump({'count': len(rows), 'model': 'fake' if session is None else 'real',
                       'emb': [list(quantize(v)) for v in X]}, f)
    return X, np.array([int(r['label']) for r in rows])


def pick_audit_rate(root, cfg):
    """Share of cleared images kept as random checks, scaled to how often checks turn out to be hits.

    The checks measure how many pepes/wojaks the model clears by mistake. When that's rare, a small
    sample is enough to notice it getting worse, so the rate runs from auditMinRate (no hits) up to
    auditRate (hit rate at or above auditFullRateAtHits). Based on the most recent reviewed checks,
    up to auditWindow of them; with fewer than auditMinSample on record, the full rate is used.
    """
    hi = cfg.get('auditRate', 0.05)
    lo = cfg.get('auditMinRate', hi)
    full_at = cfg.get('auditFullRateAtHits', 0.02)
    window, min_sample = cfg.get('auditWindow', 1000), cfg.get('auditMinSample', 300)
    audits = hits = 0
    for path in sorted(glob.glob(os.path.join(root, 'reviews', '*.json')), reverse=True):
        r = read_json(path) or {}
        if r.get('audits') is None:
            continue
        audits += r['audits']
        hits += r.get('auditFlagged', 0)
        if audits >= window:
            break
    if audits < min_sample:
        return hi, {'audits': audits, 'hits': hits, 'note': 'too few checks on record; full rate'}
    rate = lo + (hi - lo) * min(1.0, (hits / audits) / full_at)
    return rate, {'audits': audits, 'hits': hits}


CLASSIFIER_CACHE = os.environ.get('CLASSIFIER_CACHE', os.path.expanduser('~/.cache/4filter-classifier'))
_trained = {}


def trained_classifier(X, y, cfg, data_fp):
    """The classifier and its cut-off for this training set, trained only when the set has changed.

    Cross-validating and fitting takes minutes and grows with the training set, but the set only
    changes when reviews or feedback land (a few times a day), so the result is kept in
    CLASSIFIER_CACHE (restored and saved by the workflow's Actions cache, never committed) and
    reused while the fingerprint of the labelled data and settings matches.
    Returns (classifier, threshold, cleared_share, reused).
    """
    import sklearn
    name, catch = cfg.get('classifier', 'logreg'), cfg.get('catchRate', 0.98)
    # data_fp: digest of the stored training rows (common.load_training), identical on any machine;
    # hashing the decoded float vectors isn't, since they can differ in the last bit between CPUs.
    fp = hashlib.sha256(json.dumps([data_fp, len(y), name, catch, sklearn.__version__]).encode()).hexdigest()
    if fp in _trained:
        return (*_trained[fp], True)
    meta_path = os.path.join(CLASSIFIER_CACHE, 'meta.json')
    clf_path = os.path.join(CLASSIFIER_CACHE, 'classifier.pkl')
    meta = read_json(meta_path, {}) or {}
    if meta.get('fingerprint') == fp and os.path.exists(clf_path):
        try:
            with open(clf_path, 'rb') as f:
                clf = pickle.load(f)
            _trained[fp] = (clf, meta['threshold'], meta['clearedShare'])
            print('score: training set unchanged, reusing the trained classifier')
            return (*_trained[fp], True)
        except Exception as e:  # a broken cache only costs a retrain
            print(f'score: cached classifier unusable ({e}); retraining')
    t = time.time()
    thr, cleared_share = pick_threshold(X, y, catch, name)
    clf = make_classifier(name).fit(X, y)
    print(f'score: trained the classifier in {time.time() - t:.0f}s')
    os.makedirs(CLASSIFIER_CACHE, exist_ok=True)
    with open(clf_path, 'wb') as f:
        pickle.dump(clf, f)
    with open(meta_path, 'w') as f:
        json.dump({'fingerprint': fp, 'threshold': thr, 'clearedShare': cleared_share,
                   'rows': int(len(y)), 'positives': int(np.sum(y)), 'trainedSeconds': round(time.time() - t)}, f)
    _trained[fp] = (clf, thr, cleared_share)
    return clf, thr, cleared_share, False


def pick_threshold(X, y, catch, clf_name='logreg'):
    scores = np.zeros(len(y))
    for train, test in StratifiedKFold(n_splits=5, shuffle=True, random_state=0).split(X, y):
        clf = make_classifier(clf_name).fit(X[train], y[train])
        scores[test] = clf.predict_proba(X[test])[:, 1]
    pos = scores[y == 1]
    thr = float(np.quantile(pos, 1 - catch)) if catch < 1 else float(pos.min())
    cleared_share = float((scores[y == 0] < thr).mean())
    return thr, cleared_share


def draw_sheets(items, thumbs, out_dir, cfg, first=1):
    """items: dicts with '_key' (thumbnail) and 'n' (label); cfg: cols, rows, tile, label."""
    cols, rows, tile, label = cfg['cols'], cfg['rows'], cfg['tile'], cfg['label']
    per = cols * rows
    try:
        font = ImageFont.load_default(size=label - 4)
    except TypeError:
        font = ImageFont.load_default()
    names = []
    for s in range(0, len(items), per):
        chunk = items[s:s + per]
        sheet = Image.new('RGB', (cols * tile, rows * (tile + label)), (27, 27, 27))
        d = ImageDraw.Draw(sheet)
        for i, it in enumerate(chunk):
            x, y = (i % cols) * tile, (i // cols) * (tile + label)
            im = thumbs[it['_key']].convert('RGB')
            k = min((tile - 4) / im.width, (tile - 4) / im.height)
            im = im.resize((max(1, round(im.width * k)), max(1, round(im.height * k))), Image.BICUBIC)
            sheet.paste(im, (x + (tile - im.width) // 2, y + label + (tile - im.height) // 2))
            d.rectangle([x, y, x + tile - 1, y + label - 1], fill=(255, 212, 0))
            d.text((x + 4, y + 1), str(it['n']), fill=(0, 0, 0), font=font)
            d.rectangle([x, y, x + tile - 1, y + tile + label - 1], outline=(68, 68, 68))
        name = f'sheet-{first + s // per:02d}.jpg.enc'
        buf = io.BytesIO()
        sheet.save(buf, format='JPEG', quality=82)
        with open(os.path.join(out_dir, name), 'wb') as f:
            f.write(encrypt_bytes(buf.getvalue()))
        names.append(name)
    return names


def lay_out(keep, thumbs, bdir, cfg, bid):
    """Number the kept images and draw their sheets.

    A/B test (config "denseTest"): each image is randomly shown on normal sheets (cols x rows at
    tile px) or dense sheets (denseCols x denseRows at denseTile px); its manifest item records
    which ("layout"). About denseOverlap of them are also shown a second time in the other layout,
    listed in manifest "dups" as {n, of}; record_review.mjs keeps those apart, so the two answers for
    the same image can be compared (ab_report.mjs). Normal sheets come first, then dense ones;
    within each, highest score first, so the duplicates sit among similar images.
    """
    if not keep:
        return keep, [], []
    t = cfg.get('denseTest')
    if not t:
        for i, it in enumerate(keep, 1):
            it['n'] = i
        return keep, [], draw_sheets(keep, thumbs, bdir, cfg)
    rng = random.Random('layout-' + bid)
    for it in keep:
        it['layout'] = 'dense' if rng.random() < 0.5 else 'normal'
    tiles = {'normal': [], 'dense': []}
    for it in keep:
        tiles[it['layout']].append({'item': it, 'score': it.get('score', 0)})
        if rng.random() < t.get('overlap', 0.05):
            other = 'normal' if it['layout'] == 'dense' else 'dense'
            tiles[other].append({'item': it, 'score': it.get('score', 0), 'dup': True})
    n, dups, sheets = 0, [], []
    dense_cfg = {'cols': t.get('cols', 10), 'rows': t.get('rows', 10), 'tile': t.get('tile', 100), 'label': cfg['label']}
    for layout, lcfg in (('normal', cfg), ('dense', dense_cfg)):
        order = sorted(tiles[layout], key=lambda x: -x['score'])
        drawn = []
        for x in order:
            n += 1
            if x.get('dup'):
                dups.append({'n': n, 'layout': layout, '_of': x['item']})
            else:
                x['item']['n'] = n
            drawn.append({'_key': x['item']['_key'], 'n': n})
        if drawn:
            sheets += draw_sheets(drawn, thumbs, bdir, lcfg, first=len(sheets) + 1)
    dups = [{'n': d['n'], 'layout': d['layout'], 'of': d['_of']['n']} for d in dups]
    keep.sort(key=lambda it: it['n'])
    return keep, dups, sheets


def add_to_history(data_dir, bid, info, keep):
    """Add the model's numbers to this run's line in state/history.jsonl (written by collect.mjs)."""
    path = os.path.join(data_dir, 'state', 'history.jsonl')
    if not os.path.exists(path):
        return
    with open(path) as f:
        lines = f.read().splitlines()
    for i in range(len(lines) - 1, max(-1, len(lines) - 4), -1):  # this run's line is the last one
        line = json.loads(lines[i])
        if line.get('batch') != bid:
            continue
        by_board = {}
        for it in keep:
            k = by_board.setdefault(it.get('board', '?'), [0, 0])  # [kept by the model, kept as checks]
            k[1 if it.get('audit') else 0] += 1
        line['model'] = {k: info[k] for k in ('images', 'autoCleared', 'audited', 'kept', 'threshold',
                                              'nearKnown95', 'nearKnown95Kept') if k in info}
        line['model'].update(positives=info.get('trainingPositives'), negatives=info.get('trainingNegatives'),
                             keptByBoard=by_board)
        lines[i] = json.dumps(line, separators=(',', ':'))
        with open(path, 'w') as f:
            f.write('\n'.join(lines) + '\n')
        return


def main(root, data_dir, thumbs_dir, training_branch=None):
    # Score every batch that hasn't been scored yet and hasn't been reviewed (normally just the new one).
    batches_dir = os.path.join(data_dir, 'batches')
    todo = [b for b in sorted(os.listdir(batches_dir)) if os.path.isdir(os.path.join(batches_dir, b))] if os.path.isdir(batches_dir) else []
    todo = [b for b in todo if not os.path.exists(os.path.join(root, 'reviews', b + '.json'))
            and 'model' not in (read_json(os.path.join(batches_dir, b, 'manifest.json'), {}) or {'model': 1})]
    if not todo:
        print('score: nothing to score')
        return
    cfg = load_config(root)
    session = load_model(cfg.get('embeddingModel', 'mobileclip_s0'))
    shadows = []
    for name in cfg.get('shadowModels', []):
        try:
            shadows.append(load_model(name) if not os.environ.get('FAKE_MODEL') else ('fake-' + name))
        except Exception as e:  # a shadow model is optional: never let it stop scoring
            print(f'score: shadow model {name} unavailable: {e}')
    for bid in todo:
        score_batch(root, data_dir, thumbs_dir, training_branch, bid, session, shadows)


def score_batch(root, data_dir, thumbs_dir, training_branch, bid, session, shadows=()):
    cfg = load_config(root)
    stats_path = os.path.join(data_dir, 'state', 'stats.json')
    stats = read_json(stats_path, {})
    last = (stats.get('_lastRun') or {}).get('batch') or {}
    batch = last if last.get('id') == bid else {}
    bdir = os.path.join(data_dir, 'batches', bid)
    manifest = read_json(os.path.join(bdir, 'manifest.json'))
    items = manifest['items']

    # Thumbnails saved by collect.mjs; the stored preview if one is missing.
    thumbs = {}
    for it in items:
        it['_key'] = it['n']
        p = os.path.join(thumbs_dir, bid, f"{it['n']}.jpg")
        thumbs[it['n']] = Image.open(p) if os.path.exists(p) else \
            Image.open(io.BytesIO(base64.b64decode(decrypt_str(it['preview']).split(',', 1)[1])))

    imgs = [thumbs[it['n']] for it in items]
    timing = stats.setdefault('_modelTiming', {})
    t = time.time()
    E = embed(session, imgs)
    timing[cfg.get('embeddingModel', 'mobileclip_s0')] = round(1000 * (time.time() - t) / max(1, len(imgs)), 1)
    for it, v in zip(items, E):
        it['emb'], it['embScale'] = quantize(v)

    X, y, data_fp = load_training(root, data_dir, cfg.get('embeddingModel', 'mobileclip_s0'), fingerprint=True)
    real_pos = int(y.sum())
    if real_pos < cfg.get('bootstrapUntilPositives', 300):
        bx, by = bootstrap_set(data_dir, training_branch, session)
        if len(by):
            X, y = np.concatenate([X, bx]), np.concatenate([y, by])
            data_fp += f'+bootstrap{len(by)}'

    info = {'embeddingModel': cfg.get('embeddingModel', 'mobileclip_s0'),
            'trainingPositives': int(y.sum()), 'trainingNegatives': int((y == 0).sum()),
            'realPositives': real_pos, 'images': len(items)}
    keep = items
    if y.sum() >= cfg.get('minTrainingPositives', 50) and (y == 0).sum() >= cfg.get('minTrainingNegatives', 200):
        clf, thr, cleared_share, reused = trained_classifier(X, y, cfg, data_fp)
        info['classifierReused'] = reused
        scores = clf.predict_proba(E)[:, 1]
        rng = random.Random(bid)
        audit_rate, audit_basis = pick_audit_rate(root, cfg)
        info['auditRate'] = round(audit_rate, 4)
        info['auditBasis'] = audit_basis
        keep, cleared, audited = [], 0, 0
        for it, sc in zip(items, scores):
            it['score'] = round(float(sc), 4)
            if sc >= thr:
                keep.append(it)
            elif rng.random() < audit_rate:
                it['audit'] = True
                keep.append(it)
                audited += 1
            else:
                cleared += 1
        keep.sort(key=lambda it: -it['score'])
        # Trend measure: how close each image is to a pepe/wojak already labelled (cosine of the
        # embeddings). At 0.95 or more it's almost always the same picture re-cropped or re-encoded, which
        # the 16x16 hash missed; record_review.mjs counts those among the flagged images.
        pos = X[y == 1]
        near = (E @ pos.T).max(axis=1) if len(pos) else np.zeros(len(items))
        for it, v in zip(items, near):
            it['nearPos'] = round(float(v), 3)
        info['nearKnown95'] = int((near >= 0.95).sum())
        info['nearKnown95Kept'] = sum(1 for it in keep if it['nearPos'] >= 0.95 and not it.get('audit'))
        # Confident non-matches (far below the cut-off, not kept as checks): remember their MD5s so
        # the collector skips exact reposts without downloading them (expires after negRetentionDays).
        neg_max = cfg.get('negMaxScore', 0.02)
        neg_path = os.path.join(data_dir, 'state', 'negmd5.json')
        neg = read_json(neg_path, {}) or {}
        now_ms = int(time.time() * 1000)
        added = 0
        for it, sc in zip(items, scores):
            if sc < neg_max and sc < thr and not it.get('audit'):  # never anything kept for review
                for m in [it.get('md5')] + list(it.get('alsoMd5') or []):
                    if m:
                        neg[m] = now_ms
                        added += 1
        cap = cfg.get('maxNegMd5', 500000)
        if len(neg) > cap:
            neg = dict(sorted(neg.items(), key=lambda kv: kv[1])[-cap:])
        with open(neg_path, 'w') as f:
            json.dump(neg, f)
        info['confidentNonMatchMd5sAdded'] = added
        info.update({'threshold': round(thr, 4), 'catchRate': cfg.get('catchRate', 0.98),
                     'expectedNonmatchesCleared': round(cleared_share, 3),
                     'autoCleared': cleared, 'audited': audited, 'kept': len(keep)})
    else:
        info.update({'autoCleared': 0, 'kept': len(items), 'note': 'not enough labelled examples yet; sorted only'})

    # Shadow models: stored with the labels for model/evaluate.py, not used for sorting. Only images
    # kept for review ever get labels, so only those are embedded (the rest would be wasted time).
    kept_imgs = [thumbs[it['_key']] for it in keep]
    for m in shadows:
        name = m if isinstance(m, str) else m.name
        try:
            t = time.time()
            Es = embed(None if isinstance(m, str) else m, kept_imgs)
            timing[name] = round(1000 * (time.time() - t) / max(1, len(kept_imgs)), 1)
        except Exception as e:
            print(f'score: shadow model {name} failed: {e}')
            continue
        for it, v in zip(keep, Es):
            it.setdefault('embx', {})[name] = list(quantize(v))
    for old in glob.glob(os.path.join(bdir, 'sheet-*.jpg*')):
        os.remove(old)
    keep, dups, sheets = lay_out(keep, thumbs, bdir, cfg, bid)
    for it in keep:
        del it['_key']
    manifest.update({'items': keep, 'sheets': sheets, 'model': info})
    if dups:
        manifest['dups'] = dups
    with open(os.path.join(bdir, 'manifest.json'), 'w') as f:
        json.dump(manifest, f)

    batch.update({'count': len(keep), 'sheets': len(sheets)})
    add_to_history(data_dir, bid, info, keep)
    info['batch'] = bid
    stats['_model'] = info
    hist = stats.setdefault('_modelHistory', [])
    hist.append(dict(info))
    stats['_modelHistory'] = hist[-60:]
    with open(stats_path, 'w') as f:
        json.dump(stats, f)
    if not keep:
        import shutil
        shutil.rmtree(bdir)
        if batch:
            stats['_lastRun']['batch'] = None
        with open(stats_path, 'w') as f:
            json.dump(stats, f)
    print('score:', json.dumps(info))


if __name__ == '__main__':
    a = sys.argv[1:]
    main(os.path.abspath(a[0]), os.path.abspath(a[1]), os.path.abspath(a[2]), os.path.abspath(a[3]) if len(a) > 3 else None)
