"""Crop numbered tiles out of a batch's decrypted contact sheets and enlarge them, for a closer look.

    python3 tools/crop_tiles.py <batch-id> <n> [<n> ...] [--data data-branch] [--view /tmp/4filter-view] [--scale 3]

Run view_batch.mjs for the batch first: this reads the sheets it decrypted from <view>/<batch-id>/ and
the batch's manifest from <data>/batches/<batch-id>/. Writes <view>/<batch-id>/crop-<numbers>.jpg (up to
12 tiles per file, 4 to a row, each enlarged --scale times, with its number label) and prints each path.
Enlarging makes a tile easier to see; it adds no detail beyond what the sheet has.
"""
import json
import os
import sys

from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PER_FILE, PER_ROW = 12, 4


def opt(argv, name, default):
    if name in argv:
        i = argv.index(name)
        if i + 1 >= len(argv):
            sys.exit(f'{name} needs a value')
        value = argv[i + 1]
        del argv[i:i + 2]
        return value
    return default


def locate(manifest, cfg):
    """Tile number -> (sheet index from 0, position on that sheet, geometry), drawn as model/score.py does:
    numbers run on across sheets; with the dense layout test, normal sheets come first, then dense ones."""
    normal = {'cols': cfg['cols'], 'rows': cfg['rows'], 'tile': cfg['tile'], 'label': cfg['label']}
    t = cfg.get('denseTest') or {}
    dense = {'cols': t.get('cols', 10), 'rows': t.get('rows', 10), 'tile': t.get('tile', 100), 'label': cfg['label']}
    layout = {it['n']: it.get('layout', 'normal') for it in manifest['items']}
    for d in manifest.get('dups', []):
        layout[d['n']] = d.get('layout', 'normal')
    where = {}
    normal_ns = sorted(n for n in layout if layout[n] != 'dense')
    per = normal['cols'] * normal['rows']
    for i, n in enumerate(normal_ns):
        where[n] = (i // per, i % per, normal)
    first_dense = (len(normal_ns) + per - 1) // per
    dper = dense['cols'] * dense['rows']
    for i, n in enumerate(sorted(n for n in layout if layout[n] == 'dense')):
        where[n] = (first_dense + i // dper, i % dper, dense)
    return where


def main(argv):
    data = opt(argv, '--data', os.path.join(ROOT, 'data-branch'))
    view = opt(argv, '--view', '/tmp/4filter-view')
    scale = float(opt(argv, '--scale', '3'))
    if len(argv) < 2:
        sys.exit(__doc__)
    bid = argv[0]
    try:
        ns = [int(x) for a in argv[1:] for x in a.replace(',', ' ').split()]
    except ValueError:
        sys.exit('tile numbers must be whole numbers')
    with open(os.path.join(data, 'batches', bid, 'manifest.json')) as f:
        manifest = json.load(f)
    with open(os.path.join(ROOT, 'config.json')) as f:
        cfg = json.load(f)
    where = locate(manifest, cfg)
    bad = [n for n in ns if n not in where]
    if bad:
        sys.exit(f'not in batch {bid}: {",".join(map(str, bad))}')
    sheets = {}
    for start in range(0, len(ns), PER_FILE):
        chunk = ns[start:start + PER_FILE]
        tiles = []
        for n in chunk:
            s, pos, g = where[n]
            name = manifest['sheets'][s].replace('.enc', '')
            path = os.path.join(view, bid, name)
            if path not in sheets:
                if not os.path.exists(path):
                    sys.exit(f'{path} not found: run view_batch.mjs for {bid} first')
                sheets[path] = Image.open(path).convert('RGB')
            x, y = (pos % g['cols']) * g['tile'], (pos // g['cols']) * (g['tile'] + g['label'])
            tile = sheets[path].crop((x, y, x + g['tile'], y + g['tile'] + g['label']))
            tiles.append(tile.resize((round(tile.width * scale), round(tile.height * scale)), Image.LANCZOS))
        w, h = max(t.width for t in tiles), max(t.height for t in tiles)
        cols = min(PER_ROW, len(tiles))
        out = Image.new('RGB', (cols * (w + 6), ((len(tiles) + cols - 1) // cols) * (h + 6)), (60, 60, 60))
        for i, t in enumerate(tiles):
            out.paste(t, ((i % cols) * (w + 6), (i // cols) * (h + 6)))
        path = os.path.join(view, bid, 'crop-' + '-'.join(map(str, chunk)) + '.jpg')
        out.save(path, quality=90)
        print(path)


if __name__ == '__main__':
    main(sys.argv[1:])
