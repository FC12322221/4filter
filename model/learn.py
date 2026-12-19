"""Turn reviewed batches into training rows (run before collect.mjs, which deletes reviewed batches).

Label per image: 1 if the reviewer flagged it, 0 if passed over, None if marked "not sure" (the
owner's later accept/reject in the browser settles those; see common.feedback_labels).
Images the model cleared without review never reach a sheet, so they are never used as labels.
"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import load_config, read_json, training_path  # noqa: E402


def main(root, data_dir):
    cfg = load_config(root)
    learned_path = os.path.join(data_dir, 'state', 'learned.json')
    learned = set(read_json(learned_path, []))
    batches_dir = os.path.join(data_dir, 'batches')
    rows = []
    for bid in sorted(os.listdir(batches_dir)) if os.path.isdir(batches_dir) else []:
        review = read_json(os.path.join(root, 'reviews', bid + '.json'))
        manifest = read_json(os.path.join(batches_dir, bid, 'manifest.json'))
        if bid in learned or not review or not manifest:
            continue
        flagged, unsure = set(review.get('flagged', [])), set(review.get('unsure', []))
        for it in manifest['items']:
            if 'emb' not in it:
                continue
            label = 1 if it['n'] in flagged else (None if it['n'] in unsure else 0)
            row = {'id': f"{bid}-{it['n']}", 'q': it['emb'], 's': it['embScale'], 'label': label,
                   'm': (manifest.get('model') or {}).get('embeddingModel', 'mobileclip_s0')}
            if it.get('embx'):
                row['x'] = it['embx']  # shadow models' embeddings, for model/evaluate.py
            rows.append(row)
        learned.add(bid)

    path = training_path(data_dir)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    old = [json.loads(line) for line in open(path)] if os.path.exists(path) else []
    allrows = old + rows
    # Keep every positive/unsure; keep only the most recent negatives so the file stays small.
    neg_keep = cfg.get('maxTrainingNegatives', 10000)
    negs = [r for r in allrows if r['label'] == 0]
    drop = set(id(r) for r in negs[:-neg_keep]) if len(negs) > neg_keep else set()
    with open(path, 'w') as f:
        for r in allrows:
            if id(r) not in drop:
                f.write(json.dumps(r) + '\n')
    with open(learned_path, 'w') as f:
        json.dump(sorted(learned)[-500:], f)
    print(f'learn: {len(rows)} new training rows from reviewed batches; {len(allrows) - len(drop)} total')


if __name__ == '__main__':
    main(os.path.abspath(sys.argv[1]), os.path.abspath(sys.argv[2]))
