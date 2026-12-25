"""Thumbnails for tools/userscript_test/run.mjs: synthetic shapes and gradients (no real images) at
4chan-like sizes, saved as JPEG like 4chan's thumbnails.

    python3 tools/userscript_test/make_fixture.py <out dir>
"""
import os
import sys

import numpy as np
from PIL import Image, ImageDraw

out = os.path.abspath(sys.argv[1] if len(sys.argv) > 1 else '/tmp/ut')
os.makedirs(out, exist_ok=True)
rng = np.random.default_rng(7)
N = 12
for i in range(N):
    w, h = int(rng.integers(90, 251)), int(rng.integers(90, 251))
    im = Image.new('RGB', (w, h), tuple(int(v) for v in rng.integers(0, 256, 3)))
    d = ImageDraw.Draw(im)
    for _ in range(6):
        x0, y0 = int(rng.integers(0, w)), int(rng.integers(0, h))
        d.ellipse([x0, y0, x0 + int(rng.integers(10, 80)), y0 + int(rng.integers(10, 80))], fill=tuple(int(v) for v in rng.integers(0, 256, 3)))
    im.save(os.path.join(out, f'{1000 + i}s.jpg'), quality=int(rng.integers(60, 95)))
print(f'fixture in {out}: {N} thumbnails')
