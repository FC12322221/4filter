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


def browser_labels(root):
    """The owner's latest decision per image in the browser (feedback/live-<day>.json: the hide button,
    un-filter, Remove hash): 'live-' + (md5 or hash) -> 1 / 0; an undo (label null) removes it."""
    found = []
    for path in sorted(glob.glob(os.path.join(root, 'feedback', 'live-*.json'))):
        for i, d in enumerate((read_json(path, {}) or {}).get('decisions', [])):
            if isinstance(d, dict):
                found.append((str(d.get('at') or ''), path, i, d))
    labels = {}
    for _, _, _, d in sorted(found, key=lambda x: x[:3]):
        if d.get('kind') in ('transfer', 'removehash2', 'legacy'):
            continue  # moves to the new hash and old hashes sent from a browser: about list entries, not about what an image is
        key = d.get('md5') or (d.get('hash') or '').lower() or None
        if not key:
            continue
        if d.get('label') in (0, 1):
            labels['live-' + key] = int(d['label'])
        else:
            labels.pop('live-' + key, None)
    return labels


def feedback_labels(root):
    """Owner's decisions: candidate id -> 1 (accepted) / 0 (rejected) from the review screen, and
    'live-<md5 or hash>' -> his latest decision in the browser (see browser_labels)."""
    labels = browser_labels(root)
    for path in sorted(glob.glob(os.path.join(root, 'feedback', '*.json'))):
        if os.path.basename(path).startswith('live-'):
            continue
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


def platt_fit(d, y):
    """Platt's sigmoid fit (with his target smoothing): P(match | d) = 1 / (1 + exp(a*d + b)).
    The same fit scikit-learn's CalibratedClassifierCV(method='sigmoid') makes."""
    from scipy.optimize import minimize
    d, y = np.asarray(d, float), np.asarray(y)
    n1, n0 = int((y == 1).sum()), int((y == 0).sum())
    t = np.where(y == 1, (n1 + 1.0) / (n1 + 2.0), 1.0 / (n0 + 2.0))

    def loss(ab):
        z = ab[0] * d + ab[1]
        # -log P(t) for P = 1/(1+e^z): log(1+e^z) - (1-t)*z, written stably
        lp = np.logaddexp(0, z)
        g = 1 / (1 + np.exp(-z)) - (1 - t)  # d loss / d z
        return float(np.sum(lp - (1 - t) * z)), np.array([np.sum(g * d), np.sum(g)])
    ab0 = np.array([0.0, np.log((n0 + 1.0) / (n1 + 1.0))])
    r = minimize(loss, ab0, jac=True, method='L-BFGS-B')
    return float(r.x[0]), float(r.x[1])


class PlattSVC:
    """RBF support vector classifier with Platt-scaled probabilities, calibrated on its own 5-fold
    out-of-fold decision values. Equivalent to CalibratedClassifierCV(SVC, method='sigmoid', cv=5,
    ensemble=False), which this replaced, in 6 SVC fits instead of 6 per call; and its out-of-fold
    probabilities (oof_proba_) give score.py its threshold without the 30 more fits that a separate
    cross-validation took. Checked on the 8,084 mobileclip_b rows of 2026-12-25: same threshold to
    within 0.001 and the same cleared share (0.695)."""

    def __init__(self, C=4.0, folds=5, n_jobs=-1):
        self.C, self.folds, self.n_jobs = C, folds, n_jobs

    def get_params(self, deep=False):
        return {'C': self.C, 'folds': self.folds, 'n_jobs': self.n_jobs}

    def set_params(self, **p):
        for k, v in p.items():
            setattr(self, k, v)
        return self

    def _svc(self):
        from sklearn.svm import SVC
        return SVC(C=self.C, kernel='rbf', class_weight='balanced', random_state=0)

    def fit(self, X, y):
        from sklearn.model_selection import StratifiedKFold, cross_val_predict
        y = np.asarray(y)
        cv = StratifiedKFold(n_splits=self.folds, shuffle=True, random_state=0)
        d = cross_val_predict(self._svc(), X, y, cv=cv, method='decision_function', n_jobs=self.n_jobs)
        self.a_, self.b_ = platt_fit(d, y)
        self.oof_proba_ = self._sigmoid(d)
        self.svc_ = self._svc().fit(X, y)
        self.classes_ = self.svc_.classes_
        return self

    def _sigmoid(self, d):
        return 1 / (1 + np.exp(self.a_ * np.asarray(d) + self.b_))

    def predict_proba(self, X):
        p = self._sigmoid(self.svc_.decision_function(X))
        return np.column_stack([1 - p, p])

    def predict(self, X):
        return (self.predict_proba(X)[:, 1] >= 0.5).astype(int)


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
        return PlattSVC(C=4.0)
    if name == 'mlp':
        from sklearn.neural_network import MLPClassifier
        return MLPClassifier(hidden_layer_sizes=(256,), alpha=1e-3, early_stopping=True, max_iter=300, random_state=0)
    if name == 'knn':
        from sklearn.neighbors import KNeighborsClassifier
        return KNeighborsClassifier(n_neighbors=15, weights='distance', metric='cosine')
    raise ValueError(f'unknown classifier {name}')
