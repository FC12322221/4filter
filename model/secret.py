"""Same encryption as lib/secret.mjs (see there for the format). Needs FILTER_KEY to write."""
import base64
import hashlib
import os

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

MAGIC = b'4FE1'
PREFIX = 'enc1:'
_key = None


def _get_key():
    global _key
    if _key is None:
        p = os.environ.get('FILTER_KEY')
        if not p:
            raise RuntimeError('FILTER_KEY is not set: refusing to write unencrypted images')
        _key = hashlib.pbkdf2_hmac('sha256', p.encode(), b'4filter-v1', 200000, 32)
    return _key


def encrypt_bytes(data):
    iv = os.urandom(12)
    return MAGIC + iv + AESGCM(_get_key()).encrypt(iv, data, None)


def decrypt_bytes(data):
    if not data.startswith(MAGIC):
        return data  # plain (old or local) data passes through
    return AESGCM(_get_key()).decrypt(data[4:16], data[16:], None)


def encrypt_str(s):
    if s is None or s.startswith(PREFIX):
        return s
    return PREFIX + base64.b64encode(encrypt_bytes(s.encode())).decode()


def decrypt_str(s):
    """enc1: the encrypted string itself; enc2:<mime>: an encrypted image, returned as a data URL."""
    if isinstance(s, str) and s.startswith(PREFIX):
        return decrypt_bytes(base64.b64decode(s[len(PREFIX):])).decode()
    if isinstance(s, str) and s.startswith('enc2:'):
        mime, b64 = s[5:].split(':', 1)
        return f'data:{mime};base64,' + base64.b64encode(decrypt_bytes(base64.b64decode(b64))).decode()
    return s
