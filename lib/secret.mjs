// Encryption for everything image-bearing that goes into the (public) repository.
//
// Key: PBKDF2-SHA256(passphrase from FILTER_KEY, salt "4filter-v1", 200,000 rounds) -> 32 bytes.
// Files:   "4FE1" + 12-byte IV + AES-256-GCM ciphertext + 16-byte tag.
// Strings: "enc1:" + base64 of the same bytes (used for preview data URLs inside JSON).
// The same format is read by model/secret.py and by the userscript (WebCrypto), so keep them in step.
import crypto from 'node:crypto';

const MAGIC = Buffer.from('4FE1');
const PREFIX = 'enc1:';
let key = null;

export function hasKey() { return !!process.env.FILTER_KEY; }

function getKey() {
    if (key) return key;
    const pass = process.env.FILTER_KEY;
    if (!pass) throw new Error('FILTER_KEY is not set: refusing to write unencrypted images');
    key = crypto.pbkdf2Sync(pass, '4filter-v1', 200000, 32, 'sha256');
    return key;
}

export function encryptBuf(buf) {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', getKey(), iv);
    const ct = Buffer.concat([c.update(buf), c.final()]);
    return Buffer.concat([MAGIC, iv, ct, c.getAuthTag()]);
}

export const isEncrypted = buf => buf.length > 32 && buf.subarray(0, 4).equals(MAGIC);

export function decryptBuf(buf) {
    if (!isEncrypted(buf)) return buf; // plain (old or local) data passes through
    const iv = buf.subarray(4, 16), tag = buf.subarray(buf.length - 16), ct = buf.subarray(16, buf.length - 16);
    const d = crypto.createDecipheriv('aes-256-gcm', getKey(), iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(ct), d.final()]);
}

export const encryptStr = s => s == null || String(s).startsWith(PREFIX) ? s : PREFIX + encryptBuf(Buffer.from(String(s))).toString('base64');
export const decryptStr = s => typeof s === 'string' && s.startsWith(PREFIX) ? decryptBuf(Buffer.from(s.slice(PREFIX.length), 'base64')).toString() : s;
