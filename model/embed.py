"""Image embeddings with MobileCLIP-S0 (vision encoder only), on CPU via onnxruntime.

An embedding is 512 numbers describing what an image depicts; similar images (two different wojak
drawings, say) end up close together even when their pixels differ.
Set FAKE_MODEL=1 to use a stand-in (downsampled pixels) for testing the plumbing offline.
"""
import os
import time
import urllib.request

import numpy as np
from PIL import Image

MODEL_URL = os.environ.get('MODEL_URL', 'https://huggingface.co/Xenova/mobileclip_s0/resolve/main/onnx/vision_model.onnx')
MODEL_PATH = os.path.expanduser(os.environ.get('MODEL_PATH', '~/.cache/4filter/mobileclip_s0_vision.onnx'))
SIZE = 256  # MobileCLIP-S0: shortest side to 256, centre crop 256x256, pixels scaled to 0..1


def load_model():
    if os.environ.get('FAKE_MODEL'):
        return None
    import onnxruntime as ort
    if not os.path.exists(MODEL_PATH):
        os.makedirs(os.path.dirname(MODEL_PATH), exist_ok=True)
        t = time.time()
        urllib.request.urlretrieve(MODEL_URL, MODEL_PATH + '.part')
        os.replace(MODEL_PATH + '.part', MODEL_PATH)
        print(f'downloaded model in {time.time() - t:.0f}s')
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = os.cpu_count() or 2
    return ort.InferenceSession(MODEL_PATH, sess_options=opts, providers=['CPUExecutionProvider'])


def preprocess(img):
    img = img.convert('RGB')
    w, h = img.size
    s = SIZE / min(w, h)
    img = img.resize((max(SIZE, round(w * s)), max(SIZE, round(h * s))), Image.BICUBIC)
    w, h = img.size
    left, top = (w - SIZE) // 2, (h - SIZE) // 2
    img = img.crop((left, top, left + SIZE, top + SIZE))
    return (np.asarray(img, dtype=np.float32) / 255.0).transpose(2, 0, 1)


def _fake(imgs):
    rng = np.random.default_rng(0)
    proj = rng.standard_normal((16 * 16 * 3, 512)).astype(np.float32)
    x = np.stack([np.asarray(i.convert('RGB').resize((16, 16)), dtype=np.float32).ravel() / 255 for i in imgs])
    return x @ proj


def embed(session, imgs, batch=32):
    """List of PIL images -> (n, 512) float32, each row unit length."""
    if session is None:
        out = _fake(imgs)
    else:
        name = session.get_inputs()[0].name
        outs = [o.name for o in session.get_outputs()]
        pick = outs.index('image_embeds') if 'image_embeds' in outs else 0
        parts = []
        for i in range(0, len(imgs), batch):
            x = np.stack([preprocess(im) for im in imgs[i:i + batch]])
            parts.append(session.run(None, {name: x})[pick])
        out = np.concatenate(parts).astype(np.float32)
    out /= np.linalg.norm(out, axis=1, keepdims=True) + 1e-9
    return out
