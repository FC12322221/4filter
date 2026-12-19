"""Which image model sorts batches best? Compares the sorting model with the shadow models.

    python model/evaluate.py <repo root> <data-branch dir> [report.json]

Uses the labelled rows in state/training.jsonl (reviewer labels, overridden by the owner's decisions),
restricted to rows that every compared model has an embedding for, so all models are judged on the
same images. For each model: 5-fold cross-validated AUC, and at several "must still catch" levels,
what share of non-matches would be cleared without review (higher = less review work).
"""
import json
import os
import sys

import numpy as np
from sklearn.metrics import roc_auc_score
from sklearn.model_selection import StratifiedKFold

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import CLASSIFIERS, feedback_labels, load_config, make_classifier, read_json, row_vector, training_path  # noqa: E402


def cross_val_scores(X, y, clf_name='logreg'):
    scores = np.zeros(len(y))
    for train, test in StratifiedKFold(n_splits=5, shuffle=True, random_state=0).split(X, y):
        clf = make_classifier(clf_name).fit(X[train], y[train])
        scores[test] = clf.predict_proba(X[test])[:, 1]
    return scores


def summarize(scores, y):
    pos, neg = scores[y == 1], scores[y == 0]
    levels = {}
    for catch in (0.95, 0.98, 0.99):
        thr = np.quantile(pos, 1 - catch)
        levels[f'catch_{int(catch * 100)}pct'] = {
            'nonmatches_cleared_without_review': round(float((neg < thr).mean()), 3),
            'review_workload_left': round(float((scores >= thr).mean()), 3),
        }
    return {'auc': round(float(roc_auc_score(y, scores)), 4), 'levels': levels}


def main(root, data_dir, out_path):
    cfg = load_config(root)
    first = cfg.get('embeddingModel', 'mobileclip_s0')
    models = [first] + [m for m in cfg.get('shadowModels', []) if m != first]
    overrides = feedback_labels(root)
    rows = []
    path = training_path(data_dir)
    for line in open(path) if os.path.exists(path) else []:
        r = json.loads(line)
        label = overrides.get(r['id'], r['label'])
        if label is not None:
            rows.append((r, int(label)))

    have = {m: sum(1 for r, _ in rows if row_vector(r, m) is not None) for m in models}
    usable = [m for m in models if have[m]]
    common = [(r, l) for r, l in rows if all(row_vector(r, m) is not None for m in usable)]
    y = np.array([l for _, l in common], dtype=int)
    timing = (read_json(os.path.join(data_dir, 'state', 'stats.json'), {}) or {}).get('_modelTiming', {})
    report = {'sortingModel': first, 'labelledRows': len(rows), 'rowsPerModel': have,
              'comparedRows': len(common), 'positives': int(y.sum()), 'negatives': int((y == 0).sum()),
              'msPerImage': timing, 'models': {}}
    if len(common) >= 100 and 20 <= y.sum() <= len(y) - 20:
        for m in usable:
            X = np.stack([row_vector(r, m) for r, _ in common])
            report['models'][m] = summarize(cross_val_scores(X, y), y)
    else:
        report['note'] = 'not enough rows labelled by every model yet'

    # Classifiers, on the sorting model's embeddings over all of its labelled rows.
    own = [(row_vector(r, first), l) for r, l in rows]
    own = [(v, l) for v, l in own if v is not None]
    yc = np.array([l for _, l in own], dtype=int)
    report['classifiers'] = {'current': cfg.get('classifier', 'logreg'), 'rows': len(own), 'results': {}}
    if len(own) >= 100 and 20 <= yc.sum() <= len(yc) - 20:
        Xc = np.stack([v for v, _ in own])
        for name in CLASSIFIERS:
            try:
                report['classifiers']['results'][name] = summarize(cross_val_scores(Xc, yc, name), yc)
            except Exception as e:
                report['classifiers']['results'][name] = {'error': str(e)[:200]}
    print(json.dumps(report, indent=1))
    with open(out_path, 'w') as f:
        json.dump(report, f, indent=1)


if __name__ == '__main__':
    main(os.path.abspath(sys.argv[1]), os.path.abspath(sys.argv[2]), sys.argv[3] if len(sys.argv) > 3 else 'report.json')
