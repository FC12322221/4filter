"""Fixture for tools/live_test/run.mjs: a stand-in image model with the real one's interface
(pixel_values [N,3,256,256] -> image_embeds [N,512]), synthetic test images (shapes and gradients,
no real images), a classifier in live/model.json's format, and the scores Python expects for each
image (Pillow preprocessing + onnxruntime, i.e. exactly what the server does).

    python3 tools/live_test/make_fixture.py <out dir>
"""
import base64, hashlib, json, os, sys
import numpy as np
from PIL import Image, ImageDraw
import onnx, onnxruntime as ort
from onnx import helper, TensorProto, numpy_helper

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', 'model'))
from embed import preprocess  # noqa: E402

out = os.path.abspath(sys.argv[1]); os.makedirs(out, exist_ok=True)
rng = np.random.default_rng(7)

# Stand-in image model: two strided convolutions, global pooling, projection to 512.
inits, nodes, prev, cin = [], [], 'pixel_values', 3
for i, (c, s) in enumerate([(16, 4), (32, 4)]):
    inits += [numpy_helper.from_array((rng.standard_normal((c, cin, 3, 3)) * 0.3).astype(np.float32), f'w{i}'),
              numpy_helper.from_array(np.zeros(c, np.float32), f'b{i}')]
    nodes += [helper.make_node('Conv', [prev, f'w{i}', f'b{i}'], [f'c{i}'], kernel_shape=[3, 3], pads=[1, 1, 1, 1], strides=[s, s]),
              helper.make_node('Relu', [f'c{i}'], [f'r{i}'])]
    prev, cin = f'r{i}', c
inits.append(numpy_helper.from_array((rng.standard_normal((cin, 512)) * 0.2).astype(np.float32), 'proj'))
nodes += [helper.make_node('GlobalAveragePool', [prev], ['gp']), helper.make_node('Flatten', ['gp'], ['fl']),
          helper.make_node('MatMul', ['fl', 'proj'], ['image_embeds'])]
g = helper.make_graph(nodes, 'standin', [helper.make_tensor_value_info('pixel_values', TensorProto.FLOAT, ['N', 3, 256, 256])],
                      [helper.make_tensor_value_info('image_embeds', TensorProto.FLOAT, ['N', 512])], inits)
m = helper.make_model(g, opset_imports=[helper.make_opsetid('', 17)]); m.ir_version = 8
onnx.save(m, os.path.join(out, 'encoder.onnx'))

# Synthetic thumbnails of 4chan-like sizes, saved as JPEG like 4chan's thumbnails.
N = 12
for i in range(N):
    w, h = int(rng.integers(90, 251)), int(rng.integers(90, 251))
    im = Image.new('RGB', (w, h), tuple(int(v) for v in rng.integers(0, 256, 3)))
    d = ImageDraw.Draw(im)
    for _ in range(6):
        x0, y0 = int(rng.integers(0, w)), int(rng.integers(0, h))
        d.ellipse([x0, y0, x0 + int(rng.integers(10, 80)), y0 + int(rng.integers(10, 80))], fill=tuple(int(v) for v in rng.integers(0, 256, 3)))
    im.save(os.path.join(out, f'{1000 + i}s.jpg'), quality=int(rng.integers(60, 95)))

sess = ort.InferenceSession(os.path.join(out, 'encoder.onnx'), providers=['CPUExecutionProvider'])
E = []
for i in range(N):
    x = preprocess(Image.open(os.path.join(out, f'{1000 + i}s.jpg')), 256, None, None)[None]
    v = sess.run(None, {'pixel_values': x})[0][0]
    E.append(v / (np.linalg.norm(v) + 1e-9))
E = np.stack(E).astype(np.float32)

# Classifier: two small nets in live/model.json's format (float16 weights), and Python's scores.
def f16(a): return base64.b64encode(np.asarray(a, dtype='<f2').tobytes()).decode()
nets, P = [], []
for k in range(2):
    H = 8
    w1 = (rng.standard_normal((512, H)) * 2).astype(np.float16).astype(np.float32)
    b1 = (rng.standard_normal(H) * 0.1).astype(np.float16).astype(np.float32)
    w2 = (rng.standard_normal(H) * 3).astype(np.float16).astype(np.float32)
    b2 = 0.0
    z = np.maximum(E @ w1 + b1, 0) @ w2 + b2
    nets.append({'w1': f16(w1), 'b1': f16(b1), 'w2': f16(w2), 'b2': b2}); P.append(1 / (1 + np.exp(-z)))
p = np.mean(P, axis=0)
order = np.sort(p)
blur, hide = float((order[3] + order[4]) / 2), float((order[8] + order[9]) / 2)  # 8 blurred or more, 3 hidden
enc_bytes = open(os.path.join(out, 'encoder.onnx'), 'rb').read()
doc = {'format': 1, 'fingerprint': 'test', 'version': 'test0001', 'trainedAt': '2026-12-25T00:00:00Z',
       'encoder': {'name': 'mobileclip_s0', 'url': 'https://huggingface.co/Xenova/mobileclip_s0/resolve/main/onnx/vision_model.onnx',
                   'input': 'pixel_values', 'output': 'image_embeds', 'size': 256, 'mean': None, 'std': None,
                   'sha256': hashlib.sha256(enc_bytes).hexdigest(), 'bytes': len(enc_bytes)},
       'labels': {'rows': 123, 'positives': 45, 'live': 0}, 'thresholds': {'hide': hide, 'blur': blur}, 'nets': nets}
json.dump(doc, open(os.path.join(out, 'model.json'), 'w'))

# A retrained classifier (same image model, other weights): the browser should re-score cached
# embeddings with it rather than run the image model again. Scores from the int8 embeddings it caches.
def q8(v):
    s = 127 / (np.abs(v).max() or 1); q = np.round(v * s).astype(np.int8).astype(np.float32) / s
    return q / (np.linalg.norm(q) or 1)
Eq = np.stack([q8(v) for v in E])
nets2, P2 = [], []
for k in range(2):
    w1 = (rng.standard_normal((512, 8)) * 2).astype(np.float16).astype(np.float32)
    b1 = (rng.standard_normal(8) * 0.1).astype(np.float16).astype(np.float32)
    w2 = (rng.standard_normal(8) * 3).astype(np.float16).astype(np.float32)
    z = np.maximum(Eq @ w1 + b1, 0) @ w2
    nets2.append({'w1': f16(w1), 'b1': f16(b1), 'w2': f16(w2), 'b2': 0.0}); P2.append(1 / (1 + np.exp(-z)))
p2 = np.mean(P2, axis=0)
doc2 = dict(doc, version='test0002', fingerprint='test2', nets=nets2)
json.dump(doc2, open(os.path.join(out, 'model2.json'), 'w'))
json.dump({'scores': [float(v) for v in p], 'blur': blur, 'hide': hide, 'embeddings': E.tolist(), 'scores2': [float(v) for v in p2]},
          open(os.path.join(out, 'expected.json'), 'w'))
print(f'fixture in {out}: {N} images, blur >= {blur:.3f}, hide >= {hide:.3f}, scores {np.round(p, 3).tolist()}')
