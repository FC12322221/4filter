"""How much review work could a classifier on top of image embeddings save?

Input: a JSONL file of labelled images ({"image": data-URL, "label": 1 or 0}).
Trains on part, tests on the rest (5-fold cross-validation), and reports, for several "must still
catch" levels, what share of non-pepe/wojak images could have been cleared without review.
"""
import base64
import io
import json
import sys
import time

import numpy as np
from PIL import Image
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import roc_auc_score
from sklearn.model_selection import StratifiedKFold

import os
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from embed import embed, load_model  # noqa: E402
from secret import decrypt_str  # noqa: E402


def load(path):
    imgs, labels = [], []
    for line in open(path):
        r = json.loads(line)
        imgs.append(Image.open(io.BytesIO(base64.b64decode(decrypt_str(r['image']).split(',', 1)[1]))))
        labels.append(int(r['label']))
    return imgs, np.array(labels)


def main(path, out_path):
    imgs, y = load(path)
    session = load_model()
    t = time.time()
    X = embed(session, imgs)
    ms_per_image = 1000 * (time.time() - t) / len(imgs)

    scores = np.zeros(len(y))
    folds = StratifiedKFold(n_splits=5, shuffle=True, random_state=0)
    for train, test in folds.split(X, y):
        clf = LogisticRegression(C=2.0, class_weight='balanced', max_iter=5000)
        clf.fit(X[train], y[train])
        scores[test] = clf.predict_proba(X[test])[:, 1]

    pos, neg = scores[y == 1], scores[y == 0]
    levels = {}
    for catch in (0.90, 0.95, 0.98, 1.00):
        # Highest threshold that still keeps `catch` of the real ones for review.
        thr = np.quantile(pos, 1 - catch) if catch < 1 else pos.min()
        cleared_neg = float((neg < thr).mean())
        levels[f'catch_{int(catch * 100)}pct'] = {
            'threshold': round(float(thr), 4),
            'nonmatches_cleared_without_review': round(cleared_neg, 3),
            'review_workload_left': round(float((scores >= thr).mean()), 3),
        }
    report = {
        'images': int(len(y)), 'positives': int(y.sum()), 'negatives': int((y == 0).sum()),
        'model': 'fake' if session is None else 'mobileclip_s0',
        'ms_per_image': round(ms_per_image, 1),
        'auc': round(float(roc_auc_score(y, scores)), 4),
        'levels': levels,
    }
    print(json.dumps(report, indent=1))
    json.dump(report, open(out_path, 'w'), indent=1)


if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else 'report.json')
