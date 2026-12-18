// Copy ONNX Runtime's WebAssembly runtime into public/ort/ so it is served as standalone files.
// ORT's multithreading starts helper workers from its .mjs glue file; when that glue is bundled into our own
// worker, the helpers load the wrong script and the run hangs. Serving the glue separately avoids that.
import { copyFileSync, mkdirSync } from 'node:fs';
const src = 'node_modules/onnxruntime-web/dist/';
const dst = 'public/ort/';
mkdirSync(dst, { recursive: true });
for (const f of ['ort-wasm-simd-threaded.jsep.mjs', 'ort-wasm-simd-threaded.jsep.wasm']) copyFileSync(src + f, dst + f);
console.log('copied ONNX Runtime wasm files to public/ort/');
