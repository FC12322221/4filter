"""Score the batch collect.mjs just wrote, clear the obvious non-matches, re-sort and redraw sheets.

- Every image gets an embedding (stored in the manifest, so it becomes training data once reviewed).
- A classifier trained on reviewed images scores each one.
- The cutoff is chosen so that, in cross-validation, `catchRate` of known pepes/wojaks score above it.
- Images below the cutoff are cleared without review, except a random sample kept as checks so the
  model's mistakes still surface (auditBandRate of those scoring from negMaxScore up, where nearly
  all misses are; auditLowRate below that).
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
from common import dequantize, load_config, load_training, make_classifier, quantize, read_json, row_vector, training_path  # noqa: E402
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
    model_key = 'fake' if session is None else getattr(session, 'name', 'real')
    if cached and cached.get('count') == len(rows) and cached.get('model') == model_key:
        X = np.stack([dequantize(q, s) for q, s in cached['emb']])
    else:
        imgs = [Image.open(io.BytesIO(base64.b64decode(decrypt_str(r['image']).split(',', 1)[1]))) for r in rows]
        X = embed(session, imgs)
        with open(cache, 'w') as f:
            json.dump({'count': len(rows), 'model': model_key,
                       'emb': [list(quantize(v)) for v in X]}, f)
    return X, np.array([int(r['label']) for r in rows])


CLASSIFIER_CACHE = os.environ.get('CLASSIFIER_CACHE', os.path.expanduser('~/.cache/4filter-classifier'))
CATCH_LEVELS = (0.97, 0.98, 0.99, 0.995)
_trained = {}


def trained_classifier(X, y, cfg, data_fp):
    """The classifier and its cut-off for this training set, trained only when the set has changed.

    Cross-validating and fitting takes minutes and grows with the training set, but the set only
    changes when reviews or feedback land (a few times a day), so the result is kept in
    CLASSIFIER_CACHE (restored and saved by the workflow's Actions cache, never committed) and
    reused while the fingerprint of the labelled data and settings matches.
    Returns (classifier, threshold, cleared_share, reused, levels); levels maps other catch rates to
    their thresholds (for logging what a different catchRate would keep).
    """
    import sklearn
    name, catch = cfg.get('classifier', 'logreg'), cfg.get('catchRate', 0.98)
    # data_fp: digest of the stored training rows (common.load_training), identical on any machine;
    # hashing the decoded float vectors isn't, since they can differ in the last bit between CPUs.
    # The classifier's settings are part of it, so changing them retrains instead of reusing a stale one.
    params = repr(sorted(make_classifier(name).get_params().items()))
    fp = hashlib.sha256(json.dumps([data_fp, len(y), name, params, catch, sklearn.__version__, 2]).encode()).hexdigest()
    if fp in _trained:
        return (*_trained[fp][:3], True, _trained[fp][3])
    meta_path = os.path.join(CLASSIFIER_CACHE, 'meta.json')
    clf_path = os.path.join(CLASSIFIER_CACHE, 'classifier.pkl')
    meta = read_json(meta_path, {}) or {}
    if meta.get('fingerprint') == fp and os.path.exists(clf_path):
        try:
            with open(clf_path, 'rb') as f:
                clf = pickle.load(f)
            _trained[fp] = (clf, meta['threshold'], meta['clearedShare'], meta.get('levels', {}))
            print('score: training set unchanged, reusing the trained classifier')
            return (*_trained[fp][:3], True, _trained[fp][3])
        except Exception as e:  # a broken cache only costs a retrain
            print(f'score: cached classifier unusable ({e}); retraining')
    t = time.time()
    clf = make_classifier(name).fit(X, y)
    levels = {}
    if hasattr(clf, 'oof_proba_'):  # out-of-fold scores come with the fit (common.PlattSVC)
        thr, cleared_share = threshold_from_scores(clf.oof_proba_, y, catch)
        levels = {str(c): round(threshold_from_scores(clf.oof_proba_, y, c)[0], 5) for c in CATCH_LEVELS}
        clf.oof_proba_ = None  # not needed in the cached pickle
    else:
        thr, cleared_share = pick_threshold(X, y, catch, name)
    print(f'score: trained the classifier in {time.time() - t:.0f}s')
    os.makedirs(CLASSIFIER_CACHE, exist_ok=True)
    with open(clf_path, 'wb') as f:
        pickle.dump(clf, f)
    with open(os.path.join(CLASSIFIER_CACHE, 'retrained'), 'w') as f:  # tells the workflow to save the cache
        f.write(fp)
    with open(meta_path, 'w') as f:
        json.dump({'fingerprint': fp, 'threshold': thr, 'clearedShare': cleared_share, 'levels': levels,
                   'rows': int(len(y)), 'positives': int(np.sum(y)), 'trainedSeconds': round(time.time() - t)}, f)
    _trained[fp] = (clf, thr, cleared_share, levels)
    return clf, thr, cleared_share, False, levels


def pick_threshold(X, y, catch, clf_name='logreg'):
    scores = np.zeros(len(y))
    for train, test in StratifiedKFold(n_splits=5, shuffle=True, random_state=0).split(X, y):
        clf = make_classifier(clf_name).fit(X[train], y[train])
        scores[test] = clf.predict_proba(X[test])[:, 1]
    return threshold_from_scores(scores, y, catch)


def threshold_from_scores(scores, y, catch):
    """Cut-off that keeps `catch` of the known matches, from out-of-fold scores; and the share of
    non-matches it clears."""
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
        used_rows = (len(chunk) + cols - 1) // cols  # a part-filled last sheet is cropped to its rows
        sheet = Image.new('RGB', (cols * tile, used_rows * (tile + label)), (27, 27, 27))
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
                                              'nearKnown95', 'nearKnown95Kept', 'keptAtCatch') if k in info}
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
    # Image models no longer configured would otherwise ride along in the workflow's model cache.
    from embed import CACHE, base_of
    in_use = {base_of(n) for n in (cfg.get('embeddingModel', 'mobileclip_s0'), *cfg.get('shadowModels', []))}
    for f in glob.glob(os.path.join(CACHE, '*_vision.onnx')):
        if os.path.basename(f)[:-len('_vision.onnx')] not in in_use:
            os.remove(f)
            print(f'score: removed unused image model {os.path.basename(f)}')
    session = load_model(cfg.get('embeddingModel', 'mobileclip_s0'))
    shadows = []
    for name in cfg.get('shadowModels', []):
        try:
            shadows.append(load_model(name, reuse=session) if not os.environ.get('FAKE_MODEL') else ('fake-' + name))
        except Exception as e:  # a shadow model is optional: never let it stop scoring
            print(f'score: shadow model {name} unavailable: {e}')
    for bid in todo:
        score_batch(root, data_dir, thumbs_dir, training_branch, bid, session, shadows)


def hash2_eval(data_dir, cfg, bid, manifest, items, E, pos_of, session, thumbs_dir, keep, shadows=(), thumbs=None):
    """The image model as referee for the new hash (collect.mjs measures it; see lib/hash2.mjs): for
    images the old hash filtered ("probes") and new images whose new hash is near an accepted one
    ("near"), the embedding similarity to that entry's source image (0.95 or more is almost always the
    same picture). Appended to state/v2_eval.jsonl; nothing here affects sorting."""
    probes = [p for p in manifest.get('probes', []) if os.path.exists(os.path.join(thumbs_dir, bid, f"probe-{p['i']}.jpg"))]
    near = [it for it in items if it.get('v2')]
    if not probes and not near:
        return
    model = cfg.get('embeddingModel', 'mobileclip_s0')
    # Sources labelled before the sorting model changed may have only mobileclip_s0 embeddings (every row
    # has those): compare in that model's terms then.
    s0 = next((m for m in shadows if (m if isinstance(m, str) else m.name).endswith('mobileclip_s0')), None)
    want = {p['src'] for p in probes} | {it['v2']['id'] for it in near}
    src, src0 = {}, {}
    path = training_path(data_dir)
    for line in open(path) if os.path.exists(path) else []:
        rid = line[8:line.index('"', 8)] if line.startswith('{"id": "') else None
        if rid in want:
            r = json.loads(line)
            v = row_vector(r, model)
            if v is not None:
                src[rid] = v
            elif s0 is not None and row_vector(r, 'mobileclip_s0') is not None:
                src0[rid] = row_vector(r, 'mobileclip_s0')
    emb0 = lambda imgs: embed(None if isinstance(s0, str) else s0, imgs) if imgs else []
    day = time.strftime('%Y-%m-%d', time.gmtime())
    out = []
    if probes:
        pimgs = [Image.open(os.path.join(thumbs_dir, bid, f"probe-{p['i']}.jpg")) for p in probes]
        P = embed(session, pimgs)
        old = [k for k, p in enumerate(probes) if p['src'] in src0]
        P0 = dict(zip(old, emb0([pimgs[k] for k in old])))
        for k, (p, v) in enumerate(zip(probes, P)):
            s = src.get(p['src'])
            cos = round(float(v @ s), 3) if s is not None else (round(float(P0[k] @ src0[p['src']]), 3) if k in P0 else None)
            out.append({'t': day, 'kind': 'probe', 'batch': bid, 'entry': p['entry'], 'src': p['src'], 'd1': p['d1'], 'd2': p['d2'], 'q2': p['q2'],
                        'cos': cos, **({'cosModel': 'mobileclip_s0'} if s is None and k in P0 else {})})
    kept = {id(it) for it in keep}
    old = [it for it in near if it['v2']['id'] not in src and it['v2']['id'] in src0]
    N0 = {id(it): v for it, v in zip(old, emb0([thumbs[it['_key']] for it in old]))}
    for it in near:
        s = src.get(it['v2']['id'])
        cos = round(float(E[pos_of[id(it)]] @ s), 3) if s is not None else \
            (round(float(N0[id(it)] @ src0[it['v2']['id']]), 3) if id(it) in N0 else None)
        out.append({'t': day, 'kind': 'near', 'batch': bid, 'md5': it.get('md5'), 'd2': it['v2']['d'], 'entry': it['v2']['e'], 'src': it['v2']['id'],
                    'q2': it.get('q2'), 'score': it.get('score'), 'kept': id(it) in kept, 'cos': cos,
                    **({'cosModel': 'mobileclip_s0'} if s is None and id(it) in N0 else {})})
    with open(os.path.join(data_dir, 'state', 'v2_eval.jsonl'), 'a') as f:
        for r in out:
            f.write(json.dumps(r) + '\n')
    print(f'score: new-hash check: {len(probes)} probe(s), {len(near)} near an accepted image')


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

    # Images the owner decided on in the browser (collect.mjs): embedded for training, never reviewed.
    owner = [o for o in manifest.get('owner', []) if os.path.exists(os.path.join(thumbs_dir, bid, f"owner-{o['i']}.jpg"))]
    owner_imgs = [Image.open(os.path.join(thumbs_dir, bid, f"owner-{o['i']}.jpg")) for o in owner]
    if owner_imgs:
        for o, v in zip(owner, embed(session, owner_imgs)):
            o['emb'], o['embScale'] = quantize(v)

    imgs = [thumbs[it['n']] for it in items]
    timing = stats.setdefault('_modelTiming', {})
    t = time.time()
    E = embed(session, imgs)
    pos_of = {id(it): k for k, it in enumerate(items)}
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
        clf, thr, cleared_share, reused, levels = trained_classifier(X, y, cfg, data_fp)
        info['classifierReused'] = reused
        scores = clf.predict_proba(E)[:, 1]
        if levels:  # what other catch rates would have kept of this batch (choosing catchRate on real counts)
            info['keptAtCatch'] = {c: int((scores >= t).sum()) for c, t in levels.items()}
        rng = random.Random(bid)
        # Random checks on cleared images, to catch and measure the model's misses. Most misses score
        # just below the threshold, so that band (from negMaxScore up) is checked far more often than
        # the near-zero scores below it; each check records its chance (auditP), so misses can still
        # be estimated without bias (sum of 1/auditP over the checks that turn out to be matches).
        band_rate, low_rate = cfg.get('auditBandRate', 0.05), cfg.get('auditLowRate', 0.001)
        neg_floor = cfg.get('negMaxScore', 0.02)
        info['auditRates'] = {'band': band_rate, 'low': low_rate, 'bandFrom': neg_floor}
        keep, cleared, audited = [], 0, 0
        for it, sc in zip(items, scores):
            it['score'] = round(float(sc), 4)
            p_audit = band_rate if sc >= neg_floor else low_rate
            if sc >= thr:
                keep.append(it)
            elif rng.random() < p_audit:
                it['audit'] = True
                it['auditP'] = p_audit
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
        info.update({'threshold': round(thr, 4), 'catchRate': cfg.get('catchRate', 0.98),
                     'expectedNonmatchesCleared': round(cleared_share, 3),
                     'autoCleared': cleared, 'audited': audited, 'kept': len(keep)})
    else:
        info.update({'autoCleared': 0, 'kept': len(items), 'note': 'not enough labelled examples yet; sorted only'})

    # Shadow models: stored with the labels for model/evaluate.py, not used for sorting. Only images
    # kept for review ever get labels, so only those are embedded (the rest would be wasted time).
    kept_imgs = [thumbs[it['_key']] for it in keep] + owner_imgs
    for m in shadows if kept_imgs else []:
        name = m if isinstance(m, str) else m.name
        try:
            t = time.time()
            Es = embed(None if isinstance(m, str) else m, kept_imgs)
            timing[name] = round(1000 * (time.time() - t) / max(1, len(kept_imgs)), 1)
        except Exception as e:
            print(f'score: shadow model {name} failed: {e}')
            continue
        for it, v in zip(keep + owner, Es):
            it.setdefault('embx', {})[name] = list(quantize(v))
    # The owner's images go to state/owner_rows.jsonl for model/learn.py, not into this batch: a batch
    # with nothing left to review is deleted below, and they mustn't go with it. Label None here:
    # common.feedback_labels supplies his latest decision (so an undo or a change of mind counts).
    if owner:
        with open(os.path.join(data_dir, 'state', 'owner_rows.jsonl'), 'a') as f:
            for o in owner:
                if 'emb' in o:
                    f.write(json.dumps({'id': 'live-' + o['key'], 'q': o['emb'], 's': o['embScale'], 'label': None,
                                        'm': cfg.get('embeddingModel', 'mobileclip_s0'), 'board': o.get('board'),
                                        'owner': o.get('kind'), **({'x': o['embx']} if o.get('embx') else {})}) + '\n')
        print(f'score: {len(owner)} image(s) you decided on in the browser embedded for training')
        manifest['owner'] = [{k: v for k, v in o.items() if k not in ('emb', 'embScale', 'embx')} for o in manifest['owner']]
    hash2_eval(data_dir, cfg, bid, manifest, items, E, pos_of, session, thumbs_dir, keep, shadows, thumbs)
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
