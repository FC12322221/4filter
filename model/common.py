"""Shared helpers for the pre-sorting model: compact vector storage and the labelled training set."""
import base64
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


def load_training(root, data_dir, model='mobileclip_s0'):
    """Rows from reviewed batches, with the owner's decisions overriding the reviewer's."""
    overrides = feedback_labels(root)
    X, y = [], []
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
    if not X:
        return np.zeros((0, 512), np.float32), np.zeros(0, int)
    return np.stack(X), np.array(y)
