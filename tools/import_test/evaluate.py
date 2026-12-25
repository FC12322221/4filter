"""Import test, step 3: would the imported fingerprints have caught recent images, and what would
they catch by mistake?  python evaluate.py <repo root> <data dir> <work> <out>

Reads only; writes only to <out> (published to the import-test branch). Matching rules:
  hash: Hamming distance <= hammingDistance (15), mirrored too, exactly as the collector and userscript.
  emb95: cosine >= 0.95 on mobileclip_s0, the proposed near-copy rule (at that level the sampled pairs
         were all the same picture re-cropped or re-encoded).
"""
import glob
import io
import json
import os
import sys
import base64

import numpy as np
from PIL import Image

ROOT, DATA, WORK, OUT = sys.argv[1:5]
sys.path.insert(0, os.path.join(ROOT, 'model'))
from common import dequantize, feedback_labels, load_config, quantize, row_vector  # noqa: E402
from embed import embed, load_model  # noqa: E402
from secret import encrypt_str  # noqa: E402

RECENT_FROM = '20261220'
cfg = load_config(ROOT)
HD = cfg.get('hammingDistance', 15)
os.makedirs(OUT, exist_ok=True)


def bits(hexes):
    a = np.array([[int(c, 16) >> (3 - k) & 1 for c in h for k in range(4)] for h in hexes], np.float32)
    return a.reshape(len(hexes), 256)


def mirror(b):
    return b.reshape(-1, 16, 16)[:, :, ::-1].reshape(-1, 256)


def hamming_min(q, ref):
    """Min Hamming distance (plain or mirrored) from each row of q to ref, and the argmin."""
    best_d = np.full(len(q), 999.0)
    best_i = np.zeros(len(q), int)
    for qq in (q, mirror(q)):
        for s in range(0, len(qq), 2000):
            part = qq[s:s + 2000]
            d = part.sum(1)[:, None] + ref.sum(1)[None, :] - 2 * part @ ref.T
            i = d.argmin(1)
            v = d[np.arange(len(part)), i]
            better = v < best_d[s:s + 2000]
            best_d[s:s + 2000][better] = v[better]
            best_i[s:s + 2000][better] = i[better]
    return best_d, best_i


def informative(b):
    ones = b.sum(1)
    return (ones > 56) & (ones < 200)


# ---- imported images
items = json.load(open(os.path.join(WORK, 'list.json')))
hashes = json.load(open(os.path.join(WORK, 'hashes.json')))
items = [it for it in items if str(it['i']) in hashes]
# Both sides in mobileclip_s0 terms: every labelled row keeps that embedding (the sorting model
# changed to mobileclip_b on 2026-12-25 and covers only the rows labelled since).
MODEL = 'mobileclip_s0'
model = load_model(MODEL)
E = []
for s in range(0, len(items), 512):
    imgs = [Image.open(os.path.join(WORK, 'thumbs', f"{it['i']}.jpg")).convert('RGB') for it in items[s:s + 512]]
    E.append(embed(model, imgs))
E = np.concatenate(E) if E else np.zeros((0, 512), np.float32)
H = bits([hashes[str(it['i'])] for it in items])
folders = np.array([it['folder'] for it in items])

# ---- labelled images (owner decisions override the reviewer's)
over = feedback_labels(ROOT)
cand = {}
for p in glob.glob(os.path.join(ROOT, 'candidates', '*.json')):
    for c in json.load(open(p))['candidates']:
        cand[c['id']] = c['hash']
rows = []
for line in open(os.path.join(DATA, 'state', 'training.jsonl')):
    r = json.loads(line)
    v = row_vector(r, MODEL)
    lab = over.get(r['id'], r['label'])
    if v is None or lab is None:
        continue
    rows.append((r['id'], int(lab), v, r['id'] in over))
ids = np.array([r[0] for r in rows])
lab = np.array([r[1] for r in rows])
V = np.stack([r[2] for r in rows])
owner = np.array([r[3] for r in rows])
batch = np.array([i.rsplit('-', 1)[0] for i in ids])
recent_pos = (lab == 1) & (batch >= RECENT_FROM)
earlier_pos = (lab == 1) & (batch < RECENT_FROM)
neg = lab == 0

# ---- recent confirmed images: caught by the import?
rp = np.where(recent_pos)[0]
cos_imp = V[rp] @ E.T
cos_best = cos_imp.max(1)
cos_arg = cos_imp.argmax(1)
cos_earlier = (V[rp] @ V[earlier_pos].T).max(1) if earlier_pos.any() else np.zeros(len(rp))
rp_hash_ok = np.array([ids[k] in cand for k in rp])
hd_best = np.full(len(rp), 999.0)
hd_arg = np.zeros(len(rp), int)
if rp_hash_ok.any():
    d, a = hamming_min(bits([cand[ids[k]] for k in rp[rp_hash_ok]]), H)
    hd_best[rp_hash_ok], hd_arg[rp_hash_ok] = d, a
by_hash = hd_best <= HD
by_e95 = cos_best >= 0.95
by_e92 = cos_best >= 0.92
caught = by_hash | by_e95
already_e95 = cos_earlier >= 0.95   # would be caught anyway by the near-copy rule against your own labels


def per_folder(mask_rows, arg_rows):
    out = {}
    for f in np.unique(folders):
        out[f] = int(((folders[arg_rows] == f) & mask_rows).sum())
    return out


recent = {
    'recentFrom': RECENT_FROM,
    'confirmedImages': int(len(rp)),
    'withHash': int(rp_hash_ok.sum()),
    'caughtByHash': int(by_hash.sum()),
    'caughtByEmb95': int(by_e95.sum()),
    'caughtEither': int(caught.sum()),
    'caughtEitherPct': round(100 * caught.mean(), 1) if len(rp) else None,
    'similarAt92': int(by_e92.sum()),
    'caughtEitherNotAlreadyByOwnLabelsEmb95': int((caught & ~already_e95).sum()),
    'ownLabelsEmb95Alone': int(already_e95.sum()),
    'byDay': {},
    'caughtByHashPerFolder': per_folder(by_hash, hd_arg),
    'caughtByEmb95PerFolder': per_folder(by_e95, cos_arg),
}
for d in sorted(set(b[:8] for b in batch[rp])):
    m = np.array([b[:8] == d for b in batch[rp]])
    recent['byDay'][d] = {'confirmed': int(m.sum()), 'caught': int((caught & m).sum())}

# ---- what it would catch by mistake
ng = np.where(neg)[0]
cos_neg = (V[ng] @ E.T)
cn_best, cn_arg = cos_neg.max(1), cos_neg.argmax(1)
neg_hash_ok = np.array([ids[k] in cand for k in ng])
nh_best = np.full(len(ng), 999.0)
nh_arg = np.zeros(len(ng), int)
if neg_hash_ok.any():
    d, a = hamming_min(bits([cand[ids[k]] for k in ng[neg_hash_ok]]), H)
    nh_best[neg_hash_ok], nh_arg[neg_hash_ok] = d, a
cleared = list(json.load(open(os.path.join(DATA, 'state', 'cleared.json'))).keys())
CB = bits(cleared) if cleared else np.zeros((0, 256), np.float32)
ch_best, ch_arg = hamming_min(CB, H) if len(CB) else (np.zeros(0), np.zeros(0, int))
inf = informative(CB) if len(CB) else np.zeros(0, bool)
mistakes = {
    'labelledNonMatches': int(len(ng)),
    'labelledNonMatchesCaughtByEmb95': int((cn_best >= 0.95).sum()),
    'ownerRejected': int((neg & owner).sum()),
    'ownerRejectedCaughtByEmb95': int(((cn_best >= 0.95) & owner[ng]).sum()),
    'ownerRejectedCaughtByHash': int(((nh_best <= HD) & owner[ng]).sum()),
    'passedOverHashes': len(cleared),
    'passedOverWithin15': int((ch_best <= HD).sum()),
    'passedOverWithin15Informative': int(((ch_best <= HD) & inf).sum()),
    'passedOverWithin15PerFolder': {f: int(((folders[ch_arg] == f) & (ch_best <= HD)).sum()) for f in np.unique(folders)},
    'importHashesNearBlank': int((~informative(H)).sum()),
}

# ---- evidence for spot checks (encrypted previews of the imported images involved)
need = set()
matches = []
for j, k in enumerate(rp):
    if caught[j]:
        imp = int(cos_arg[j]) if by_e95[j] else int(hd_arg[j])
        need.add(imp)
        matches.append({'id': ids[k], 'import': imp, 'src': items[imp]['src'], 'cos': round(float(cos_best[j]), 3),
                        'hamming': int(hd_best[j]) if rp_hash_ok[j] else None})
false = []
for j, k in enumerate(ng):
    if cn_best[j] >= 0.95 or nh_best[j] <= HD:
        imp = int(cn_arg[j]) if cn_best[j] >= 0.95 else int(nh_arg[j])
        need.add(imp)
        false.append({'id': ids[k], 'owner': bool(owner[k]), 'import': imp, 'cos': round(float(cn_best[j]), 3),
                      'hamming': int(nh_best[j]) if neg_hash_ok[j] else None})
for j in np.where(ch_best <= HD)[0][:200]:
    imp = int(ch_arg[j])
    need.add(imp)
    false.append({'passedOverHash': cleared[j], 'informative': bool(inf[j]), 'import': imp, 'hamming': int(ch_best[j])})
previews = {}
for imp in sorted(need)[:1500]:
    im = Image.open(os.path.join(WORK, 'thumbs', f"{items[imp]['i']}.jpg"))
    im.thumbnail((96, 96))
    buf = io.BytesIO()
    im.save(buf, 'JPEG', quality=70)
    previews[imp] = encrypt_str('data:image/jpeg;base64,' + base64.b64encode(buf.getvalue()).decode())

by_folder = {f: int((folders == f).sum()) for f in np.unique(folders)}
report = {'imported': len(items), 'importedPerFolder': by_folder, 'hammingDistance': HD,
          'recent': recent, 'mistakes': mistakes}
json.dump(report, open(os.path.join(OUT, 'report.json'), 'w'), indent=1)
json.dump(matches, open(os.path.join(OUT, 'matches.json'), 'w'))
json.dump(false, open(os.path.join(OUT, 'false_matches.json'), 'w'))
json.dump(previews, open(os.path.join(OUT, 'previews.json'), 'w'))
with open(os.path.join(OUT, 'fingerprints.jsonl'), 'w') as f:
    for it, e in zip(items, E):
        q, s = quantize(e)
        f.write(json.dumps({'i': it['i'], 'src': it['src'], 'folder': it['folder'], 'md5': it['md5'],
                            'hash': hashes[str(it['i'])], 'q': q, 's': s}) + '\n')
print(json.dumps(report, indent=1))
