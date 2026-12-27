"""Turn reviewed batches into training rows (run before collect.mjs, which deletes reviewed batches).

Label per image: 1 if the reviewer flagged it, 0 if passed over, None if marked "not sure" (the
owner's later accept/reject in the browser settles those; see common.feedback_labels).
Batches reviewed by the model alone (review "reviewer": "model", auto_review.mjs) are labelled only by
the owner: see the comment in main().
Each row also keeps the item's model score, whether it was a random check ("audit", with the chance it
had of being picked, "auditP") and its board, for measuring misses and evaluating models later.
Images the model cleared without review never reach a sheet, so they are never used as labels.
"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import feedback_labels, load_config, read_json, training_path  # noqa: E402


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
        # A model-only review (auto_review.mjs) is the model's own opinion: training on it would teach the
        # model its own mistakes. Its picks wait for the owner's decision (label None until then); a tile
        # it passed over is a negative only when the model was nearly certain (score under
        # autoReview.negativeBelow); other passed-over tiles are left out, except spot checks, which the
        # owner decides.
        by_model = review.get('reviewer') == 'model'
        neg_below = (cfg.get('autoReview') or {}).get('negativeBelow', 0.1)
        spot = set(review.get('spotChecks', []))
        for it in manifest['items']:
            if 'emb' not in it:
                continue
            if by_model:
                if it['n'] in flagged or it['n'] in unsure or it['n'] in spot:
                    label = None
                elif (it.get('score') or 0) < neg_below:
                    label = 0
                else:
                    continue
            else:
                label = 1 if it['n'] in flagged else (None if it['n'] in unsure else 0)
            row = {'id': f"{bid}-{it['n']}", 'q': it['emb'], 's': it['embScale'], 'label': label,
                   'm': (manifest.get('model') or {}).get('embeddingModel', 'mobileclip_s0')}
            for k in ('score', 'board'):
                if it.get(k) is not None:
                    row[k] = it[k]
            if it.get('audit'):
                row['audit'] = True
                if it.get('auditP') is not None:
                    row['auditP'] = it['auditP']
            if it.get('embx'):
                row['x'] = it['embx']  # shadow models' embeddings, for model/evaluate.py
            rows.append(row)
        learned.add(bid)

    # Images the owner × or un-filtered in the browser, embedded by score.py (labelled by his decision).
    owner_path = os.path.join(data_dir, 'state', 'owner_rows.jsonl')
    if os.path.exists(owner_path):
        rows += [json.loads(line) for line in open(owner_path) if line.strip()]

    path = training_path(data_dir)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    old = [json.loads(line) for line in open(path)] if os.path.exists(path) else []
    rows = list({r['id']: r for r in rows if r['id'].startswith('live-')}.values()) + [r for r in rows if not r['id'].startswith('live-')]
    new_ids = {r['id'] for r in rows if r['id'].startswith('live-')}
    allrows = [r for r in old if r['id'] not in new_ids] + rows  # an image decided again: the newest row
    # Keep only the most recent rows of each kind, so the file stays below GitHub's 100 MB limit (a
    # file over it would make the data branch push fail). Rows the owner decided are never dropped:
    # they are the most reliable labels, and the ones that correct the reviewer. The caps count each
    # row by its label after his decisions, so a pick he rejected counts as a negative.
    owner = feedback_labels(root)
    effective = lambda r: owner.get(r['id'], r['label'])
    drop = set()
    for label, key, default in ((0, 'maxTrainingNegatives', 10000), (1, 'maxTrainingPositives', 20000),
                                (None, 'maxTrainingUnsure', 2000)):
        group = [r for r in allrows if effective(r) == label and r['id'] not in owner]
        keep_n = cfg.get(key, default)
        if len(group) > keep_n:
            drop |= set(id(r) for r in group[:-keep_n])
    # Byte budget on top of the row caps: drop the oldest undecided rows until the file fits.
    budget = cfg.get('maxTrainingBytes', 80_000_000)
    size = sum(len(json.dumps(r)) + 1 for r in allrows if id(r) not in drop)
    for r in allrows:
        if size <= budget:
            break
        if id(r) not in drop and r['id'] not in owner:
            drop.add(id(r))
            size -= len(json.dumps(r)) + 1
    # Comparison-model embeddings (~0.7 KB each) only on the most recent rows: enough to compare models.
    # Models in keepShadowModels are kept on every row that has them: mobileclip_s0 carries the whole
    # labelled history (model/second_look.py relies on it), and the rows labelled
    # before mobileclip_b became the sorting model keep their mobileclip_b embeddings as training data.
    kept = [r for r in allrows if id(r) not in drop]
    shadow_keep = cfg.get('maxShadowRows', 8000)
    always = set(cfg.get('keepShadowModels', []))
    for r in kept[:-shadow_keep] if len(kept) > shadow_keep else []:
        x = {k: v for k, v in (r.get('x') or {}).items() if k in always}
        if x:
            r['x'] = x
        else:
            r.pop('x', None)
    with open(path, 'w') as f:
        for r in allrows:
            if id(r) not in drop:
                f.write(json.dumps(r) + '\n')
    with open(learned_path, 'w') as f:
        json.dump(sorted(learned)[-500:], f)
    if os.path.exists(owner_path):
        os.remove(owner_path)  # now in the training rows
    print(f'learn: {len(rows)} new training rows from reviewed batches; {len(allrows) - len(drop)} total')


if __name__ == '__main__':
    main(os.path.abspath(sys.argv[1]), os.path.abspath(sys.argv[2]))
