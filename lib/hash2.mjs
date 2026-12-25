// The candidate successor to the 16x16 average hash: a PDQ-style 256-bit perceptual hash (after Meta's
// PDQ: luminance, area-averaged to 64x64, the 16x16 lowest non-constant 2D DCT coefficients, each bit =
// coefficient above their median). It's computed from the thumbnail's own pixels, so it doesn't depend on
// how a browser shrinks images (the average hash does, which is why the collector hashes in Firefox).
// `mirror` is the hash of the horizontally mirrored image (odd horizontal frequencies change sign), and
// `quality` (0-100, PDQ's gradient measure) is low for near-flat images, whose hashes match too easily.
// The same function runs in the collector's page and, later, the userscript: keep it self-contained.
export function hash2(rgba, w, h) {
    const N = 64, K = 16;
    const Y = new Float64Array(w * h);
    for (let i = 0, p = 0; i < w * h; i++, p += 4) Y[i] = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
    // Area-average to N x N (each output cell is the exact average of the input area it covers).
    const weights = (inN) => {
        const scale = inN / N, out = [];
        for (let o = 0; o < N; o++) {
            const s = o * scale, e = (o + 1) * scale, list = [];
            for (let i = Math.floor(s); i < Math.min(inN, Math.ceil(e)); i++) {
                const wgt = Math.min(e, i + 1) - Math.max(s, i);
                if (wgt > 0) list.push(i, wgt / (e - s));
            }
            out.push(list);
        }
        return out;
    };
    const wx = weights(w), wy = weights(h);
    const rows = new Float64Array(h * N);
    for (let y = 0; y < h; y++) for (let o = 0; o < N; o++) {
        const l = wx[o]; let v = 0;
        for (let k = 0; k < l.length; k += 2) v += Y[y * w + l[k]] * l[k + 1];
        rows[y * N + o] = v;
    }
    const B = new Float64Array(N * N);
    for (let o = 0; o < N; o++) for (let x = 0; x < N; x++) {
        const l = wy[o]; let v = 0;
        for (let k = 0; k < l.length; k += 2) v += rows[l[k] * N + x] * l[k + 1];
        B[o * N + x] = v;
    }
    let grad = 0;
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
        if (x + 1 < N) grad += Math.abs(B[y * N + x + 1] - B[y * N + x]);
        if (y + 1 < N) grad += Math.abs(B[(y + 1) * N + x] - B[y * N + x]);
    }
    const quality = Math.min(100, Math.floor(grad / 90));
    // C = D B D^T with D[i][j] = sqrt(2/N) cos(pi (i+1)(2j+1) / 2N): frequencies 1..16, no constant term.
    const D = new Float64Array(K * N);
    for (let i = 0; i < K; i++) for (let j = 0; j < N; j++) D[i * N + j] = Math.sqrt(2 / N) * Math.cos(Math.PI * (i + 1) * (2 * j + 1) / (2 * N));
    const T = new Float64Array(K * N); // D B
    for (let i = 0; i < K; i++) for (let x = 0; x < N; x++) { let v = 0; for (let j = 0; j < N; j++) v += D[i * N + j] * B[j * N + x]; T[i * N + x] = v; }
    const C = new Float64Array(K * K); // (D B) D^T: C[v][u], v vertical, u horizontal frequency index
    for (let v = 0; v < K; v++) for (let u = 0; u < K; u++) { let s = 0; for (let x = 0; x < N; x++) s += T[v * N + x] * D[u * N + x]; C[v * K + u] = s; }
    const bits = c => {
        const sorted = Array.from(c).sort((a, b) => a - b), med = (sorted[127] + sorted[128]) / 2;
        let hex = '';
        for (let i = 0; i < 256; i += 4) hex += ((c[i] > med) << 3 | (c[i + 1] > med) << 2 | (c[i + 2] > med) << 1 | (c[i + 3] > med)).toString(16);
        return hex;
    };
    const M = Float64Array.from(C, (val, idx) => (idx % K) % 2 === 0 ? -val : val); // u = 0 is frequency 1 (odd)
    return { hash: bits(C), mirror: bits(M), quality };
}

// Hamming distance between two 64-hex-character hashes.
export function hexDistance(a, b) {
    let d = 0;
    for (let i = 0; i < 64; i += 8) {
        let x = (parseInt(a.substr(i, 8), 16) ^ parseInt(b.substr(i, 8), 16)) >>> 0;
        x -= (x >>> 1) & 0x55555555; x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
        d += Math.imul((x + (x >>> 4)) & 0x0F0F0F0F, 0x01010101) >>> 24;
    }
    return d;
}
