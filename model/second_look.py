"""Second look: after a first pass over a batch, list the tiles where that pass disagrees with the
owner's own decisions or with a confident model, and show each one beside the owner's closest
decisions, so the reviewer can look again before recording.

    FILTER_KEY=... python3 model/second_look.py <repo root> <data-branch dir> <batch-id> \
        --flagged 1,2,3 [--unsure 4,5]

Listed:
- tiles not flagged (or marked unsure) that are near-identical to an image the owner approved
  (similarity >= 0.95). The opposite rule (a flagged tile near-identical to a rejection) was dropped:
  checked on his decisions to 2026-12-25, he approved all 4 later copies of images he had rejected;
- tiles passed over (neither flagged nor unsure) that resemble an image the owner approved
  (similarity >= 0.85, and closer to it than to anything he rejected) or that the model scored >= 0.8. On the 10 batches of 2026-12-24 this listed
  17 of 568 tiles, and about 8 of them turned out to be pepes/wojaks the first pass had missed.
Flagged tiles that merely resemble a rejection are not listed: tested on the owner's decisions from
12-21 to 12-23, that rule caught none of his later rejections (they are one-offs; his approvals
outnumber them 25 to 1).
- flagged tiles the model scores under config flagMinScore (0.5). On his decisions of 12-24 to 12-27 he
  rejected 27% of such flags (1% of those scored 0.8 or more); on the 11 batches of 12-27 this listed
  70 flags and 17 of the 20 he rejected. (Flagged tiles closer to a rejection than to an approval were
  tested again on those batches: 18 listed, 3 of them rejected, so still not listed.)
  record_review.mjs records such a flag as "not sure" anyway; this is the reviewer's chance to drop it.

Writes <out>/second-look.jpg (tile | closest approval | closest rejection; with more than 7 rows also
second-look-2.jpg and so on, so each sheet stays legible) and <out>/second-look.json
(the first-pass answers and the tiles listed; record_review.mjs stores which listed tiles changed).
<out> defaults to /tmp/4filter-view/<batch-id>; it must be outside the repository.
"""
import base64
import io
import json
import os
import sys

import numpy as np
from PIL import Image, ImageDraw, ImageFont

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import dequantize, feedback_labels, read_json, row_vector, training_path  # noqa: E402
from secret import decrypt_str  # noqa: E402

IDENTICAL, APPROVED_LIKE, MODEL_SURE, MAX_LISTED, CELL = 0.95, 0.85, 0.8, 30, 192


def nums(argv, name):
    if name not in argv:
        return []
    i = argv.index(name)
    return [int(x) for x in argv[i + 1].split(',') if x.strip()] if i + 1 < len(argv) else []


def owner_set(root, data_dir, model):
    """Embeddings of every image the owner judged, with his answer (1 approved, 0 rejected)."""
    decided = feedback_labels(root)
    ids, vecs, labels = [], [], []
    path = training_path(data_dir)
    for line in open(path) if os.path.exists(path) else []:
        r = json.loads(line)
        if r['id'] in decided:
            v = row_vector(r, model)
            if v is not None:
                ids.append(r['id'])
                vecs.append(v)
                labels.append(decided[r['id']])
    if not ids:
        return [], np.zeros((0, 512), np.float32), np.zeros(0, int)
    return ids, np.stack(vecs), np.array(labels)


def image_of(preview):
    if not preview:
        return None
    return Image.open(io.BytesIO(base64.b64decode(decrypt_str(preview).split(',', 1)[1]))).convert('RGB')


class Previews:
    """Stored previews of owner-judged images, from candidates/<batch>.json."""
    def __init__(self, root):
        self.root, self.cache = root, {}

    def get(self, cid):
        if cid.startswith('live-'):
            return None  # judged in the browser: no stored preview
        bid = '-'.join(cid.split('-')[:2])
        if bid not in self.cache:
            self.cache[bid] = {}
            for name in (bid + '.json', bid + '-added.json'):  # -added: picks sent after his first decision
                c = read_json(os.path.join(self.root, 'candidates', name), {}) or {}
                self.cache[bid].update({x['id']: x.get('preview') for x in c.get('candidates', [])})
        return image_of(self.cache[bid].get(cid))


def cell(im, caption, font):
    out = Image.new('RGB', (CELL, CELL + 20), (27, 27, 27))
    if im is not None:
        k = min((CELL - 4) / im.width, (CELL - 4) / im.height)
        im = im.resize((max(1, round(im.width * k)), max(1, round(im.height * k))), Image.BICUBIC)
        out.paste(im, ((CELL - im.width) // 2, 20 + (CELL - im.height) // 2))
    d = ImageDraw.Draw(out)
    d.rectangle([0, 0, CELL - 1, 19], fill=(255, 212, 0))
    d.text((4, 3), caption, fill=(0, 0, 0), font=font)
    return out


def main(root, data_dir, bid, argv):
    out =os.path.abspath(argv[argv.index('--out') + 1]) if '--out' in argv else os.path.join('/tmp/4filter-view', bid)
    real_root = os.path.realpath(root)
    if os.path.realpath(out) == real_root or os.path.realpath(out).startswith(real_root + os.sep):
        sys.exit('out-dir must be outside the repository')
    manifest = read_json(os.path.join(data_dir, 'batches', bid, 'manifest.json'))
    items = {it['n']: it for it in manifest['items']}
    dup_of = {d['n']: d['of'] for d in manifest.get('dups', [])}
    first_flagged, first_unsure = nums(argv, '--flagged'), nums(argv, '--unsure')
    # An image counts as flagged / unsure if either of its copies was (same rule as record_review.mjs).
    flagged = {dup_of.get(n, n) for n in first_flagged}
    unsure = {dup_of.get(n, n) for n in first_unsure} - flagged

    # Compare with the owner's decisions in mobileclip_s0 terms when the tiles carry it: every labelled
    # row keeps that embedding, while the sorting model's covers only the rows labelled since it was
    # adopted (and the last few thousand before).
    sorting = (manifest.get('model') or {}).get('embeddingModel', 'mobileclip_s0')
    model = 'mobileclip_s0' if any(sorting == 'mobileclip_s0' or 'mobileclip_s0' in (it.get('embx') or {})
                                   for it in items.values()) else sorting

    def vector(it):
        if model == sorting:
            return dequantize(it['emb'], it['embScale']) if 'emb' in it else None
        e = (it.get('embx') or {}).get(model)
        return dequantize(*e) if e else None

    ids, V, L = owner_set(root, data_dir, model)
    flag_min = (read_json(os.path.join(root, 'config.json'), {}) or {}).get('flagMinScore', 0.5)
    listed = []
    for n, it in sorted(items.items()):
        v = vector(it)
        if v is None or not len(L):
            continue
        s = V @ v
        yi = int(np.argmax(np.where(L == 1, s, -2)))
        ni = int(np.argmax(np.where(L == 0, s, -2))) if (L == 0).any() else None
        ys, ns = float(s[yi]), (float(s[ni]) if ni is not None else -1.0)
        score = float(it.get('score', 0))
        answer = 'flagged' if n in flagged else 'unsure' if n in unsure else 'passed'
        reason = None
        if answer != 'flagged' and ys >= IDENTICAL and ys >= ns:
            reason = 'owner approved a near-identical copy'
        elif answer == 'passed' and ys >= APPROVED_LIKE and ys >= ns:
            reason = 'resembles an owner approval'
        elif answer == 'passed' and score >= MODEL_SURE:
            reason = 'model is confident'
        elif answer == 'flagged' and score < flag_min:
            reason = f'flagged, model scores it under {flag_min}'
        if reason:
            listed.append({'n': n, 'answer': answer, 'reason': reason, 'score': round(score, 3),
                           'approvedSim': round(ys, 3), 'approvedId': ids[yi],
                           'rejectedSim': round(ns, 3), 'rejectedId': ids[ni] if ni is not None else None})
    listed.sort(key=lambda x: (-('near-identical' in x['reason']), -max(x['approvedSim'], x['score'])))
    listed = listed[:MAX_LISTED]

    os.makedirs(out, exist_ok=True)
    with open(os.path.join(out, 'second-look.json'), 'w') as f:
        json.dump({'batch': bid, 'firstFlagged': first_flagged, 'firstUnsure': first_unsure,
                   'listed': [x['n'] for x in listed]}, f)
    print(f'{bid}: second look at {len(listed)} of {len(items)} tiles')
    if not listed:
        return
    try:
        font = ImageFont.load_default(size=13)
    except TypeError:
        font = ImageFont.load_default()
    prev = Previews(root)
    rows = []
    for x in listed:
        print(f"  {x['n']}: you {x['answer']}; {x['reason']} (approval {x['approvedSim']:.2f}, "
              f"rejection {x['rejectedSim']:.2f}, model {x['score']:.2f})")
        rows.append([cell(image_of(items[x['n']].get('preview')), f"tile {x['n']} (you: {x['answer']})", font),
                     cell(prev.get(x['approvedId']), f"he approved  {x['approvedSim']:.2f}", font),
                     cell(prev.get(x['rejectedId']) if x['rejectedId'] else None,
                          f"he rejected  {x['rejectedSim']:.2f}", font)])
    # At most 7 rows a sheet: a taller image gets scaled down when viewed, and the cells become too
    # small to judge.
    for old in os.listdir(out):
        if old.startswith('second-look') and old.endswith('.jpg'):
            os.remove(os.path.join(out, old))
    for page, start in enumerate(range(0, len(rows), 7), 1):
        chunk = rows[start:start + 7]
        sheet = Image.new('RGB', (3 * CELL + 8, len(chunk) * (CELL + 24)), (60, 60, 60))
        for r, row in enumerate(chunk):
            for c, im in enumerate(row):
                sheet.paste(im, (c * (CELL + 4), r * (CELL + 24)))
        path = os.path.join(out, 'second-look.jpg' if page == 1 else f'second-look-{page}.jpg')
        sheet.save(path, quality=88)
        print(path)


if __name__ == '__main__':
    a = sys.argv[1:]
    if len(a) < 3:
        sys.exit(__doc__)
    main(os.path.abspath(a[0]), os.path.abspath(a[1]), a[2], a[3:])
