"""Train the classifier the userscript runs in the browser ("live model") and publish it.

    python model/live_export.py <repo root> <data-branch dir>

The browser computes the same mobileclip_s0 embedding the server does (the same ONNX file, and the
same Pillow-compatible resizing), then scores it with the small network trained here. That catches
pepes/wojaks the moment they are posted, before any hash of them is on the list.

Labels: every labelled row's mobileclip_s0 embedding (reviewer labels, overridden by the owner's
decisions), plus the owner's decisions on the live model's own calls (feedback/live-*.json), which
carry their embeddings because those images never reach a batch.

Model: three MLPs (512 -> 256 ReLU -> 1, scikit-learn's defaults for this repo's "mlp" classifier),
averaged. Thresholds come from 5-fold out-of-fold scores (one network per fold): "hide" is the lowest
score whose share of true matches among everything at or above it is at least liveHidePrecision
(default 0.99), "blur" the same at liveBlurPrecision (default 0.95). Out-of-fold precision runs a little
high: checked by choosing thresholds on labels before 2026-12-22 and applying them after, a 0.99
target gave 0.975 precision and caught 63% of the pepes/wojaks the review kept, 0.98 gave 0.957 and
70%, 0.97 gave 0.948 and 74%, 0.95 gave 0.913 and 80%, 0.90 gave 0.83 and 89% (precision counted
against reviewer labels, whose misses count as errors, so a little understated). Over the collector's
whole stream (every board it scans) that was about 12 wrong hides and 57 wrong blurs a day.

Writes <data-branch>/live/model.json; skipped when the labels and settings haven't changed.
"""
import base64
import glob
import hashlib
import json
import os
import sys
import time

import numpy as np
from sklearn.model_selection import StratifiedKFold
from sklearn.neural_network import MLPClassifier

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import dequantize, feedback_labels, load_config, read_json, row_vector, training_path  # noqa: E402

MODEL = 'mobileclip_s0'
SEEDS = (0, 1, 2)
FORMAT = 1


def live_decisions(root):
    """The owner's decisions on the live model's calls: (id, vector, label), latest decision per image.
    A later decision on the same image replaces an earlier one; one with label null (an undo) withdraws it."""
    found = []
    for path in sorted(glob.glob(os.path.join(root, 'feedback', 'live-*.json'))):
        for i, d in enumerate((read_json(path, {}) or {}).get('decisions', [])):
            found.append((str(d.get('at') or ''), path, i, d))
    out = {}
    for _, _, _, d in sorted(found, key=lambda x: x[:3]):
        key = 'live-' + str(d.get('md5') or d.get('hash'))
        if d.get('label') is None:
            out.pop(key, None)
            continue
        e, lab = d.get('emb'), d.get('label')
        if not e or lab not in (0, 1) or (d.get('model') or MODEL) != MODEL:
            continue
        out[key] = (dequantize(e[0], e[1]), int(lab))
    return [(k, v, l) for k, (v, l) in out.items()]


def load(root, data_dir):
    overrides = feedback_labels(root)
    X, y, digest = [], [], hashlib.sha256()
    path = training_path(data_dir)
    for line in open(path) if os.path.exists(path) else []:
        r = json.loads(line)
        label = overrides.get(r['id'], r['label'])
        v = row_vector(r, MODEL) if label is not None else None
        if v is None:
            continue
        X.append(v)
        y.append(int(label))
        digest.update(f"{r['id']}:{int(label)};".encode())
    live = live_decisions(root)
    for k, v, lab in live:
        X.append(v)
        y.append(lab)
        digest.update(f'{k}:{lab};'.encode())
    return np.stack(X), np.array(y), digest.hexdigest(), len(live)


def mlp(seed):
    return MLPClassifier(hidden_layer_sizes=(256,), alpha=1e-3, early_stopping=True, max_iter=300, random_state=seed)


def ensemble_proba(models, X):
    return np.mean([m.predict_proba(X)[:, 1] for m in models], axis=0)


def threshold_for(p, y, precision):
    """Lowest threshold whose precision (share of matches at or above it) is at least `precision`."""
    o = np.argsort(-p)
    tp = np.cumsum(y[o] == 1)
    k = np.arange(1, len(p) + 1)
    ok = np.where(tp / k >= precision)[0]
    if not len(ok):
        return None, 0.0
    i = ok.max()
    return float(p[o][i]), float(tp[i] / max(1, (y == 1).sum()))


def f16(a):
    return base64.b64encode(np.asarray(a, dtype='<f2').tobytes()).decode()


def main(root, data_dir):
    cfg = load_config(root)
    hide_prec, blur_prec = cfg.get('liveHidePrecision', 0.99), cfg.get('liveBlurPrecision', 0.95)
    out_dir = os.path.join(data_dir, 'live')
    out_path = os.path.join(out_dir, 'model.json')
    X, y, data_fp, n_live = load(root, data_dir)
    fp = hashlib.sha256(json.dumps([FORMAT, data_fp, SEEDS, hide_prec, blur_prec, 'encoder-sha256']).encode()).hexdigest()
    old = read_json(out_path, {}) or {}
    if old.get('fingerprint') == fp:
        print('live_export: labels unchanged, model.json kept')
        return
    if (y == 1).sum() < 200 or (y == 0).sum() < 200:
        print('live_export: not enough labels yet')
        return
    t = time.time()
    oof = np.zeros(len(y))
    for tr, te in StratifiedKFold(n_splits=5, shuffle=True, random_state=0).split(X, y):
        oof[te] = mlp(SEEDS[0]).fit(X[tr], y[tr]).predict_proba(X[te])[:, 1]  # one net per fold: cheaper, and a
        # single net is noisier than the averaged three, so these thresholds err on the cautious side
    hide, hide_recall = threshold_for(oof, y, hide_prec)
    blur, blur_recall = threshold_for(oof, y, blur_prec)
    models = [mlp(s).fit(X, y) for s in SEEDS]
    nets = [{'w1': f16(m.coefs_[0]), 'b1': f16(m.intercepts_[0]), 'w2': f16(m.coefs_[1][:, 0]), 'b2': float(m.intercepts_[1][0])}
            for m in models]
    # Sanity check of the exported (float16) weights against scikit-learn on a few rows.
    def run(net, x):
        w1 = np.frombuffer(base64.b64decode(net['w1']), '<f2').astype(np.float32).reshape(X.shape[1], -1)
        b1 = np.frombuffer(base64.b64decode(net['b1']), '<f2').astype(np.float32)
        w2 = np.frombuffer(base64.b64decode(net['w2']), '<f2').astype(np.float32)
        z = np.maximum(x @ w1 + b1, 0) @ w2 + net['b2']
        return 1 / (1 + np.exp(-z))
    sample = X[:200]
    gap = float(np.abs(np.mean([run(n, sample) for n in nets], axis=0) - ensemble_proba(models, sample)).max())
    if gap > 0.01:
        print(f'live_export: float16 weights change scores by up to {gap:.4f}; not publishing (model.json kept)')
        return
    # The image model the browser downloads must be the file the server embeds with: its SHA-256 lets
    # the userscript check what it got (Hugging Face's "main" can change under the same URL).
    enc_sha, enc_size = None, None
    try:
        from embed import CACHE
        enc_path = os.path.join(CACHE, f'{MODEL}_vision.onnx')
        if os.path.exists(enc_path):
            h = hashlib.sha256()
            with open(enc_path, 'rb') as f:
                for block in iter(lambda: f.read(1 << 20), b''):
                    h.update(block)
            enc_sha, enc_size = h.hexdigest(), os.path.getsize(enc_path)
    except Exception as e:  # the checksum is a safeguard, never a reason not to publish
        print(f'live_export: no checksum for the image model ({e})')
    doc = {
        'format': FORMAT, 'fingerprint': fp, 'trainedAt': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
        'version': fp[:12],
        'encoder': {'name': MODEL, 'url': 'https://huggingface.co/Xenova/mobileclip_s0/resolve/main/onnx/vision_model.onnx',
                    'input': 'pixel_values', 'output': 'image_embeds', 'size': 256, 'mean': None, 'std': None,
                    **({'sha256': enc_sha, 'bytes': enc_size} if enc_sha else {})},
        'labels': {'rows': int(len(y)), 'positives': int(y.sum()), 'live': n_live},
        'thresholds': {'hide': hide, 'blur': blur},
        'estimated': {'hidePrecision': hide_prec, 'hideRecall': round(hide_recall, 3),
                      'blurPrecision': blur_prec, 'blurRecall': round(blur_recall, 3),
                      'note': 'out-of-fold, on images the collector kept for review'},
        'nets': nets, 'float16Gap': round(gap, 5),
    }
    os.makedirs(out_dir, exist_ok=True)
    with open(out_path, 'w') as f:
        json.dump(doc, f, separators=(',', ':'))
    print(f'live_export: {len(y)} labels ({n_live} live), hide >= {hide} (recall {hide_recall:.3f}), '
          f'blur >= {blur} (recall {blur_recall:.3f}), float16 gap {gap:.5f}, {os.path.getsize(out_path) / 1e6:.2f} MB, '
          f'{time.time() - t:.0f}s')


if __name__ == '__main__':
    main(os.path.abspath(sys.argv[1]), os.path.abspath(sys.argv[2]))
