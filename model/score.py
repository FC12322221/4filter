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
import io
import json
import os
import random
import sys
import time

import numpy as np
from PIL import Image, ImageDraw, ImageFont
from sklearn.linear_model import LogisticRegression
from sklearn.model_selection import StratifiedKFold

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import dequantize, load_config, load_training, quantize, read_json  # noqa: E402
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


def pick_threshold(X, y, catch):
    scores = np.zeros(len(y))
    for train, test in StratifiedKFold(n_splits=5, shuffle=True, random_state=0).split(X, y):
        clf = LogisticRegression(C=2.0, class_weight='balanced', max_iter=5000).fit(X[train], y[train])
        scores[test] = clf.predict_proba(X[test])[:, 1]
    pos = scores[y == 1]
    thr = float(np.quantile(pos, 1 - catch)) if catch < 1 else float(pos.min())
    cleared_share = float((scores[y == 0] < thr).mean())
    return thr, cleared_share


def draw_sheets(items, thumbs, out_dir, cfg):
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
        name = f'sheet-{s // per + 1:02d}.jpg.enc'
        buf = io.BytesIO()
        sheet.save(buf, format='JPEG', quality=82)
        with open(os.path.join(out_dir, name), 'wb') as f:
            f.write(encrypt_bytes(buf.getvalue()))
        names.append(name)
    return names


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
    # Shadow models: stored with the labels for model/evaluate.py, not used for sorting.
    for m in shadows:
        name = m if isinstance(m, str) else m.name
        try:
            t = time.time()
            Es = embed(None if isinstance(m, str) else m, imgs)
            timing[name] = round(1000 * (time.time() - t) / max(1, len(imgs)), 1)
        except Exception as e:
            print(f'score: shadow model {name} failed: {e}')
            continue
        for it, v in zip(items, Es):
            it.setdefault('embx', {})[name] = list(quantize(v))

    X, y = load_training(root, data_dir, cfg.get('embeddingModel', 'mobileclip_s0'))
    real_pos = int(y.sum())
    if real_pos < cfg.get('bootstrapUntilPositives', 300):
        bx, by = bootstrap_set(data_dir, training_branch, session)
        if len(by):
            X, y = np.concatenate([X, bx]), np.concatenate([y, by])

    info = {'embeddingModel': cfg.get('embeddingModel', 'mobileclip_s0'),
            'trainingPositives': int(y.sum()), 'trainingNegatives': int((y == 0).sum()),
            'realPositives': real_pos, 'images': len(items)}
    keep = items
    if y.sum() >= cfg.get('minTrainingPositives', 50) and (y == 0).sum() >= cfg.get('minTrainingNegatives', 200):
        thr, cleared_share = pick_threshold(X, y, cfg.get('catchRate', 0.98))
        clf = LogisticRegression(C=2.0, class_weight='balanced', max_iter=5000).fit(X, y)
        scores = clf.predict_proba(E)[:, 1]
        rng = random.Random(bid)
        audit_rate = cfg.get('auditRate', 0.05)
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
        info.update({'threshold': round(thr, 4), 'catchRate': cfg.get('catchRate', 0.98),
                     'expectedNonmatchesCleared': round(cleared_share, 3),
                     'autoCleared': cleared, 'audited': audited, 'kept': len(keep)})
    else:
        info.update({'autoCleared': 0, 'kept': len(items), 'note': 'not enough labelled examples yet; sorted only'})

    for old in glob.glob(os.path.join(bdir, 'sheet-*.jpg*')):
        os.remove(old)
    for i, it in enumerate(keep, 1):
        it['n'] = i
    sheets = draw_sheets(keep, thumbs, bdir, cfg) if keep else []
    for it in keep:
        del it['_key']
    manifest.update({'items': keep, 'sheets': sheets, 'model': info})
    with open(os.path.join(bdir, 'manifest.json'), 'w') as f:
        json.dump(manifest, f)

    batch.update({'count': len(keep), 'sheets': len(sheets)})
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
