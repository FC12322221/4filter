"""Image embeddings on CPU via onnxruntime (vision encoders only).

An embedding is a few hundred numbers describing what an image depicts; similar images (two different
wojak drawings, say) end up close together even when their pixels differ.

Several encoders are listed below. config.json picks the one that sorts batches ("embeddingModel");
"shadowModels" are computed alongside it and stored with the labels, so model/evaluate.py can compare
them on the same real labels before any switch. A shadow model that fails to load is skipped.
Set FAKE_MODEL=1 to use a stand-in (downsampled pixels) for testing the plumbing offline.
"""
import os
import time
import urllib.request

import numpy as np
from PIL import Image

HF = 'https://huggingface.co/Xenova/{}/resolve/main/onnx/vision_model.onnx'
CLIP_MEAN, CLIP_STD = (0.48145466, 0.4578275, 0.40821073), (0.26862954, 0.26130258, 0.27577711)
MODELS = {
    # name: (download URL, input size, mean, std); mean/std None = pixels scaled to 0..1 only
    'mobileclip_s0': (HF.format('mobileclip_s0'), 256, None, None),
    'mobileclip_s2': (HF.format('mobileclip_s2'), 256, None, None),
    'mobileclip_b': (HF.format('mobileclip_b'), 224, None, None),
    'clip_b16': (HF.format('clip-vit-base-patch16'), 224, CLIP_MEAN, CLIP_STD),
    'siglip_b16': (HF.format('siglip-base-patch16-224'), 224, (0.5, 0.5, 0.5), (0.5, 0.5, 0.5)),
}
DEFAULT = 'mobileclip_s0'
CACHE = os.path.expanduser(os.environ.get('MODEL_DIR', '~/.cache/4filter'))


class Model:
    def __init__(self, name, session):
        self.name, self.session = name, session
        self.url, self.size, self.mean, self.std = MODELS[name]


def load_model(name=DEFAULT):
    """Returns a Model, or None when FAKE_MODEL is set."""
    if os.environ.get('FAKE_MODEL'):
        return None
    import onnxruntime as ort
    url = MODELS[name][0]
    path = os.path.join(CACHE, f'{name}_vision.onnx')
    if not os.path.exists(path):
        os.makedirs(CACHE, exist_ok=True)
        t = time.time()
        urllib.request.urlretrieve(url, path + '.part')
        os.replace(path + '.part', path)
        print(f'downloaded {name} in {time.time() - t:.0f}s')
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = os.cpu_count() or 2
    return Model(name, ort.InferenceSession(path, sess_options=opts, providers=['CPUExecutionProvider']))


def preprocess(img, size, mean, std):
    img = img.convert('RGB')
    w, h = img.size
    s = size / min(w, h)
    img = img.resize((max(size, round(w * s)), max(size, round(h * s))), Image.BICUBIC)
    w, h = img.size
    left, top = (w - size) // 2, (h - size) // 2
    img = img.crop((left, top, left + size, top + size))
    x = np.asarray(img, dtype=np.float32) / 255.0
    if mean is not None:
        x = (x - np.array(mean, np.float32)) / np.array(std, np.float32)
    return x.transpose(2, 0, 1)


def _fake(imgs):
    rng = np.random.default_rng(0)
    proj = rng.standard_normal((16 * 16 * 3, 512)).astype(np.float32)
    x = np.stack([np.asarray(i.convert('RGB').resize((16, 16)), dtype=np.float32).ravel() / 255 for i in imgs])
    return x @ proj


def _pick_output(session):
    """Index of the image-embedding output: projected embeds if present, else the pooled output."""
    outs = [o.name for o in session.get_outputs()]
    for want in ('image_embeds', 'pooler_output'):
        if want in outs:
            return outs.index(want)
    return 0


def embed(model, imgs, batch=32):
    """List of PIL images -> (n, d) float32, each row unit length."""
    if model is None:
        out = _fake(imgs)
    else:
        s = model.session
        name, pick = s.get_inputs()[0].name, _pick_output(s)
        parts = []
        for i in range(0, len(imgs), batch):
            x = np.stack([preprocess(im, model.size, model.mean, model.std) for im in imgs[i:i + batch]])
            y = s.run(None, {name: x})[pick]
            if y.ndim == 3:  # token outputs: mean-pool
                y = y.mean(axis=1)
            parts.append(y)
        out = np.concatenate(parts).astype(np.float32)
    out /= np.linalg.norm(out, axis=1, keepdims=True) + 1e-9
    return out
