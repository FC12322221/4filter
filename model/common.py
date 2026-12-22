"""Shared helpers for the pre-sorting model: compact vector storage and the labelled training set."""
import base64
import hashlib
import glob
import json
import os

import numpy as np


def quantize(v):
    """Unit vector -> (base64 int8, scale). 512 bytes instead of 2 KB, with negligible loss."""
    m = float(np.abs(v).max()) or 1.0
    s = 127.0 / m
    q = np.round(v * s).astype(np.int8)
    return base64.b64encode(q.tobytes()).decode(), s


def dequantize(q, s):
    v = np.frombuffer(base64.b64decode(q), dtype=np.int8).astype(np.float32) / s
    return v / (np.linalg.norm(v) + 1e-9)


def read_json(path, default=None):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def load_config(root):
    return read_json(os.path.join(root, 'config.json'), {})


def feedback_labels(root):
    """Owner's decisions from the browser review screen: candidate id -> 1 (accepted) / 0 (rejected)."""
    labels = {}
    for path in sorted(glob.glob(os.path.join(root, 'feedback', '*.json'))):
        fb = read_json(path, {})
        for cid in fb.get('accepted', []):
            labels[cid] = 1
        if not fb.get('ignoreRejections'):
            for r in fb.get('rejected', []):
                labels[r['id']] = 0
    return labels


def training_path(data_dir):
    return os.path.join(data_dir, 'state', 'training.jsonl')


def row_vector(r, model):
    """A training row's embedding from the given model, or None if that model wasn't run on it."""
    if r.get('m', 'mobileclip_s0') == model:
        return dequantize(r['q'], r['s'])
    x = (r.get('x') or {}).get(model)
    return dequantize(*x) if x else None


def load_training(root, data_dir, model='mobileclip_s0', fingerprint=False):
    """Rows from reviewed batches, with the owner's decisions overriding the reviewer's.

    With fingerprint=True, also returns a digest of exactly the stored rows and labels used. It's
    taken from the stored (quantized) data, not the decoded vectors, so it is the same on any machine.
    """
    overrides = feedback_labels(root)
    X, y = [], []
    digest = hashlib.sha256()
    path = training_path(data_dir)
    if os.path.exists(path):
        for line in open(path):
            r = json.loads(line)
            label = overrides.get(r['id'], r['label'])
            v = row_vector(r, model) if label is not None else None
            if v is None:
                continue
            X.append(v)
            y.append(int(label))
            if fingerprint:
                stored = [r['q'], r['s']] if r.get('m', 'mobileclip_s0') == model else r['x'][model]
                digest.update(json.dumps([r['id'], stored, int(label)]).encode())
    if not X:
        X, y = np.zeros((0, 512), np.float32), np.zeros(0, int)
    else:
        X, y = np.stack(X), np.array(y)
    return (X, y, digest.hexdigest()) if fingerprint else (X, y)


CLASSIFIERS = ('logreg', 'logreg_strong', 'logreg_weak', 'svm_rbf', 'mlp', 'knn')


def make_classifier(name='logreg'):
    """A scikit-learn classifier with predict_proba, by config name (see CLASSIFIERS)."""
    from sklearn.linear_model import LogisticRegression
    if name == 'logreg':
        return LogisticRegression(C=2.0, class_weight='balanced', max_iter=5000)
    if name == 'logreg_strong':
        return LogisticRegression(C=10.0, class_weight='balanced', max_iter=5000)
    if name == 'logreg_weak':
        return LogisticRegression(C=0.5, class_weight='balanced', max_iter=5000)
    if name == 'svm_rbf':
        # Platt-scaled probabilities, built the supported way (SVC(probability=True) is deprecated).
        from sklearn.calibration import CalibratedClassifierCV
        from sklearn.svm import SVC
        return CalibratedClassifierCV(SVC(C=4.0, kernel='rbf', class_weight='balanced', random_state=0),
                                      method='sigmoid', cv=5, ensemble=False)
    if name == 'mlp':
        from sklearn.neural_network import MLPClassifier
        return MLPClassifier(hidden_layer_sizes=(256,), alpha=1e-3, early_stopping=True, max_iter=300, random_state=0)
    if name == 'knn':
        from sklearn.neighbors import KNeighborsClassifier
        return KNeighborsClassifier(n_neighbors=15, weights='distance', metric='cosine')
    raise ValueError(f'unknown classifier {name}')
