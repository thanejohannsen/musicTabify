// Runs HTDemucs (via demucs-web + ONNX Runtime Web) off the main thread.

import * as ort from 'onnxruntime-web';
import { CONSTANTS, DemucsProcessor } from 'demucs-web';
import { resample, toMono } from './dsp';
import { STEM_NAMES, type StemName, type Stem, type WorkerRequest, type WorkerResponse } from './protocol';

// Typed view of the worker global (the DOM lib is in scope, not the WebWorker lib).
const ctx = self as unknown as {
  postMessage(msg: unknown, transfer: Transferable[]): void;
  onmessage: ((e: MessageEvent<WorkerRequest>) => void) | null;
  crossOriginIsolated: boolean;
};

const MODEL_URL = CONSTANTS.DEFAULT_MODEL_URL;
const MODEL_CACHE = 'musictabify-models-v1';

// Vite bundles ONNX Runtime's .wasm next to this worker, so it is served from the same origin.
ort.env.wasm.numThreads = ctx.crossOriginIsolated ? Math.min(navigator.hardwareConcurrency || 4, 8) : 1;

function post(msg: WorkerResponse, transfer: Transferable[] = []) {
  ctx.postMessage(msg, transfer);
}

/**
 * Download the model once and keep it in the Cache API so later visits skip the ~170 MB download.
 * Written to avoid holding more than one copy of the model in memory at a time (phones are tight on RAM).
 */
async function fetchModel(): Promise<ArrayBuffer> {
  let cache: Cache | null = null;
  try {
    cache = await caches.open(MODEL_CACHE);
    const hit = await cache.match(MODEL_URL);
    if (hit) {
      post({ type: 'progress', stage: 'download', value: 1, detail: 'cached' });
      return await hit.arrayBuffer();
    }
  } catch {
    cache = null; // Cache API unavailable (e.g. private mode); just download.
  }
  const res = await fetch(MODEL_URL);
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
  if (cache) {
    // Let the browser stream a second copy straight to disk.
    cache.put(MODEL_URL, res.clone()).catch(() => {});
  }
  const total = Number(res.headers.get('Content-Length')) || 0;
  const reader = res.body.getReader();
  let buf = new Uint8Array(total || 180_000_000);
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (loaded + value.length > buf.length) {
      const bigger = new Uint8Array(Math.max(buf.length * 1.25, loaded + value.length));
      bigger.set(buf.subarray(0, loaded));
      buf = bigger;
    }
    buf.set(value, loaded);
    loaded += value.length;
    post({ type: 'progress', stage: 'download', value: Math.min(1, loaded / (total || 172_000_000)) });
  }
  return loaded === buf.length ? buf.buffer : buf.slice(0, loaded).buffer;
}

let processor: DemucsProcessor | null = null;
let processorBackend = '';

async function getProcessor(forceCpu: boolean): Promise<DemucsProcessor> {
  const wantBackend = forceCpu || !('gpu' in navigator) ? 'wasm' : 'webgpu';
  if (processor && processorBackend === wantBackend) return processor;
  processor = null; // let the old session be garbage-collected first
  let modelBytes: ArrayBuffer | null;
  try {
    modelBytes = await fetchModel();
  } catch (err) {
    throw new Error(
      `Couldn't download the stem separation model from Hugging Face (${(err as Error).message}). Check your connection, or use "Analyze without splitting".`,
    );
  }
  post({ type: 'progress', stage: 'load', value: 0, detail: wantBackend });
  const p = new DemucsProcessor({
    ort,
    sessionOptions: {
      executionProviders: wantBackend === 'webgpu' ? ['webgpu'] : ['wasm'],
      enableCpuMemArena: false,
      enableMemPattern: false,
    },
    onProgress: ({ progress, currentSegment, totalSegments }) =>
      post({ type: 'progress', stage: 'separate', value: progress, detail: `segment ${currentSegment}/${totalSegments}` }),
    onLog: (phase, message) => post({ type: 'log', message: `[${phase}] ${message}` }),
  });
  await p.loadModel(modelBytes);
  modelBytes = null; // ONNX Runtime has its own copy now
  post({ type: 'progress', stage: 'load', value: 1, detail: wantBackend });
  processor = p;
  processorBackend = wantBackend;
  return p;
}

ctx.onmessage = async (e: MessageEvent<WorkerRequest>) => {
  const req = e.data;
  if (req.type !== 'separate') return;
  try {
    const t0 = performance.now();
    let result;
    try {
      const p = await getProcessor(req.forceCpu);
      result = await p.separate(req.left, req.right);
    } catch (err) {
      if (processorBackend === 'wasm' || req.forceCpu || (err as Error).message.startsWith("Couldn't download")) throw err;
      post({ type: 'log', message: `WebGPU failed (${(err as Error).message}); retrying on CPU.` });
      processor = null;
      const p = await getProcessor(true);
      result = await p.separate(req.left, req.right);
    }
    const seconds = (performance.now() - t0) / 1000;

    post({ type: 'progress', stage: 'resample', value: 0 });
    const stems = {} as Record<StemName, Stem>;
    const mono22k = {} as Record<StemName, Float32Array>;
    for (const name of STEM_NAMES) {
      stems[name] = result[name];
      mono22k[name] = resample(toMono(result[name].left, result[name].right), CONSTANTS.SAMPLE_RATE, 22050);
    }
    post({ type: 'progress', stage: 'resample', value: 1 });

    const transfer: Transferable[] = [];
    for (const name of STEM_NAMES) transfer.push(stems[name].left.buffer, stems[name].right.buffer, mono22k[name].buffer);
    post({ type: 'result', backend: processorBackend, seconds, stems, mono22k }, transfer);
  } catch (err) {
    post({ type: 'error', message: (err as Error)?.message ?? String(err) });
  }
};
