# Vendored for the userscript's live model

`ort-1.31.1-wasm-classic.js` is onnxruntime-web 1.31.1's `dist/ort.wasm.bundle.min.mjs` (MIT License,
Copyright (c) Microsoft Corporation; see `onnxruntime-web.LICENSE`) made loadable with `@require`:
the ES module's `export {...}` became an assignment to `globalThis.ort`, and its 11 uses of
`import.meta.url` became the module's own jsDelivr URL (they only locate files the userscript supplies
itself). Nothing else changed. The WebAssembly binary it needs is downloaded by the userscript from
`https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort-wasm-simd-threaded.wasm` and cached.

To rebuild: `npm pack onnxruntime-web@1.31.1`, then apply the two replacements described above.
