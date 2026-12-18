// Runs HTDemucs stem separation off the main thread.
//
// Two engines:
//  - "pieces" (preferred, needs WebGPU): HTDemucs cut into 21 small mixed-precision pieces (~126 MB).
//    In low-memory mode only one piece is loaded at a time, which is what lets phones finish without the
//    browser killing the tab. See chained.ts.
//  - "single" (fallback without WebGPU): demucs-web's single fp32 file (~172 MB) on multithreaded WebAssembly.
// Both reuse demucs-web's DemucsProcessor for the audio pre/post-processing.

import * as ort from 'onnxruntime-web';
import { CONSTANTS, DemucsProcessor } from 'demucs-web';
import { resample, toMono } from './dsp';
import { ChainedModel, MANIFEST_FILE, PIECES_BASE_URL, PIECES_TOTAL_BYTES, type Manifest } from './chained';
import { STEM_NAMES, type StemName, type Stem, type WorkerRequest, type WorkerResponse } from './protocol';

// Typed view of the worker global (the DOM lib is in scope, not the WebWorker lib).
const ctx = self as unknown as {
  postMessage(msg: unknown, transfer: Transferable[]): void;
  onmessage: ((e: MessageEvent<WorkerRequest>) => void) | null;
  crossOriginIsolated: boolean;
};

const SINGLE_MODEL_URL = CONSTANTS.DEFAULT_MODEL_URL;
const MODEL_CACHE = 'musictabify-models-v1';

// Load ONNX Runtime's wasm + glue from standalone files (see scripts/copy-ort.mjs). If the glue stays bundled
// inside this worker, multithreaded WebAssembly hangs while starting its helper threads.
const ORT_BASE = new URL(`${import.meta.env.BASE_URL}ort/`, self.location.origin).href;
ort.env.wasm.wasmPaths = {
  mjs: `${ORT_BASE}ort-wasm-simd-threaded.jsep.mjs`,
  wasm: `${ORT_BASE}ort-wasm-simd-threaded.jsep.wasm`,
};
ort.env.wasm.numThreads = ctx.crossOriginIsolated ? Math.min(navigator.hardwareConcurrency || 4, 8) : 1;

function post(msg: WorkerResponse, transfer: Transferable[] = []) {
  ctx.postMessage(msg, transfer);
}

class DownloadError extends Error {}

// ---------- Downloading with the Cache API ----------

let cachePromise: Promise<Cache | null> | null = null;
function openCache(): Promise<Cache | null> {
  cachePromise ??= caches.open(MODEL_CACHE).catch(() => null); // unavailable in some private modes
  return cachePromise;
}

/** In-memory fallback when the Cache API is unavailable. */
const memoryStore = new Map<string, ArrayBuffer>();

/**
 * Fetch a URL, reporting bytes as they arrive, into one buffer. A clone of the response is streamed to the
 * Cache API so it never has to be downloaded again.
 */
async function download(url: string, onBytes: (n: number) => void, keep: boolean): Promise<ArrayBuffer | null> {
  let res: Response;
  try {
    res = await fetch(url);
  } catch (e) {
    throw new DownloadError((e as Error).message);
  }
  if (!res.ok || !res.body) throw new DownloadError(`HTTP ${res.status}`);
  const cache = await openCache();
  const cacheWrite = cache ? cache.put(url, res.clone()).catch(() => {}) : null;
  const total = Number(res.headers.get('Content-Length')) || 0;
  const reader = res.body.getReader();
  const needBytes = keep || !cache;
  let buf = needBytes ? new Uint8Array(total || 1 << 20) : null;
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (buf) {
      if (loaded + value.length > buf.length) {
        const bigger = new Uint8Array(Math.max(buf.length * 2, loaded + value.length));
        bigger.set(buf.subarray(0, loaded));
        buf = bigger;
      }
      buf.set(value, loaded);
    }
    loaded += value.length;
    onBytes(value.length);
  }
  if (cacheWrite) await cacheWrite;
  if (!buf) return null;
  const out = loaded === buf.length ? buf.buffer : buf.slice(0, loaded).buffer;
  if (!cache) memoryStore.set(url, out);
  return out;
}

async function cached(url: string): Promise<ArrayBuffer | null> {
  const mem = memoryStore.get(url);
  if (mem) return mem;
  const cache = await openCache();
  const hit = cache ? await cache.match(url) : undefined;
  return hit ? hit.arrayBuffer() : null;
}

async function isCached(url: string): Promise<boolean> {
  if (memoryStore.has(url)) return true;
  const cache = await openCache();
  return !!(cache && (await cache.match(url)));
}

// ---------- Engines ----------

async function hasWebGpu(): Promise<boolean> {
  const gpu = (navigator as unknown as { gpu?: { requestAdapter(): Promise<unknown> } }).gpu;
  if (!gpu) return false;
  try {
    return !!(await gpu.requestAdapter());
  } catch {
    return false;
  }
}

/** Make sure every piece is in the cache, with one combined progress bar. */
async function ensurePieces(): Promise<Manifest> {
  const manifestUrl = PIECES_BASE_URL + MANIFEST_FILE;
  let manifestBytes = await cached(manifestUrl);
  manifestBytes ??= await download(manifestUrl, () => {}, true);
  const manifest = JSON.parse(new TextDecoder().decode(manifestBytes!)) as Manifest;

  const missing: string[] = [];
  for (const p of manifest.pieces) if (!(await isCached(PIECES_BASE_URL + p.file))) missing.push(p.file);
  if (missing.length === 0) {
    post({ type: 'progress', stage: 'download', value: 1, detail: 'cached' });
    return manifest;
  }
  const already = ((manifest.pieces.length - missing.length) / manifest.pieces.length) * PIECES_TOTAL_BYTES;
  let loaded = already;
  for (const file of missing) {
    await download(PIECES_BASE_URL + file, (n) => {
      loaded += n;
      post({ type: 'progress', stage: 'download', value: Math.min(0.99, loaded / PIECES_TOTAL_BYTES) });
    }, false);
  }
  post({ type: 'progress', stage: 'download', value: 1 });
  return manifest;
}

interface Engine {
  key: string;
  label: string;
  processor: DemucsProcessor;
  dispose: () => Promise<void>;
}

let engine: Engine | null = null;
let currentPiece = { index: 0, total: 21 };
let currentSegment = { index: 0, total: 1 };

function processorCallbacks() {
  return {
    onProgress: ({ currentSegment: seg, totalSegments }: { progress: number; currentSegment: number; totalSegments: number }) => {
      currentSegment = { index: seg, total: totalSegments };
      post({ type: 'progress', stage: 'separate', value: seg / totalSegments, detail: `section ${seg}/${totalSegments}` });
    },
    onLog: (phase: string, message: string) => post({ type: 'log', message: `[${phase}] ${message}` }),
  };
}

async function piecesEngine(lowMemory: boolean): Promise<Engine> {
  const manifest = await ensurePieces();
  post({ type: 'progress', stage: 'load', value: 0, detail: lowMemory ? 'low-memory mode' : 'GPU' });
  const model = new ChainedModel({
    ort,
    manifest,
    lowMemory,
    getPiece: async (file) => {
      const bytes = await cached(PIECES_BASE_URL + file);
      if (bytes) return bytes;
      return (await download(PIECES_BASE_URL + file, () => {}, true))!;
    },
    log: (m) => post({ type: 'log', message: m }),
    onPiece: (i, n) => {
      currentPiece = { index: i, total: n };
      // Fine-grained progress inside a section: each piece is a small step.
      const done = (currentSegment.index + i / n) / Math.max(1, currentSegment.total);
      post({
        type: 'progress',
        stage: 'separate',
        value: Math.min(1, done),
        detail: `section ${Math.min(currentSegment.index + 1, currentSegment.total)}/${currentSegment.total} · step ${i}/${n}`,
      });
    },
  });
  await model.warmUp();
  const processor = new DemucsProcessor({ ort, ...processorCallbacks() });
  // DemucsProcessor only calls session.inputNames / outputNames / run, which ChainedModel provides.
  (processor as unknown as { session: unknown }).session = model;
  post({ type: 'progress', stage: 'load', value: 1, detail: lowMemory ? 'low-memory mode' : 'GPU' });
  return {
    key: `pieces:${lowMemory}`,
    label: lowMemory ? 'webgpu-lowmem' : 'webgpu',
    processor,
    dispose: () => model.release(),
  };
}

async function singleEngine(): Promise<Engine> {
  let bytes = await cached(SINGLE_MODEL_URL);
  if (bytes) post({ type: 'progress', stage: 'download', value: 1, detail: 'cached' });
  else {
    let loaded = 0;
    bytes = await download(SINGLE_MODEL_URL, (n) => {
      loaded += n;
      post({ type: 'progress', stage: 'download', value: Math.min(0.99, loaded / 172_000_000) });
    }, true);
    post({ type: 'progress', stage: 'download', value: 1 });
  }
  post({ type: 'progress', stage: 'load', value: 0, detail: 'CPU' });
  const processor = new DemucsProcessor({
    ort,
    sessionOptions: { executionProviders: ['wasm'], enableCpuMemArena: false, enableMemPattern: false },
    ...processorCallbacks(),
  });
  await processor.loadModel(bytes!);
  bytes = null;
  memoryStore.delete(SINGLE_MODEL_URL);
  post({ type: 'progress', stage: 'load', value: 1, detail: 'CPU' });
  return { key: 'single', label: 'wasm', processor, dispose: async () => {} };
}

/** Always prefer the GPU; the CPU engine is used when there is no GPU or the GPU run fails. */
async function getEngine(req: WorkerRequest, forceCpu = false): Promise<Engine> {
  const gpu = !forceCpu && (await hasWebGpu());
  if (!gpu && req.lowMemory) {
    throw new Error(
      'Low-memory splitting needs WebGPU, which this browser doesn’t have turned on. On iPhone, update to the latest iOS; otherwise use "Analyze without splitting".',
    );
  }
  const key = gpu ? `pieces:${req.lowMemory}` : 'single';
  if (engine?.key === key) return engine;
  if (engine) {
    await engine.dispose();
    engine = null;
  }
  try {
    engine = gpu ? await piecesEngine(req.lowMemory) : await singleEngine();
  } catch (e) {
    if (e instanceof DownloadError) {
      throw new Error(
        `Couldn't download the stem separation model from Hugging Face (${e.message}). Check your connection, or use "Analyze without splitting".`,
      );
    }
    throw e;
  }
  return engine;
}

ctx.onmessage = async (e: MessageEvent<WorkerRequest>) => {
  const req = e.data;
  if (req.type !== 'separate') return;
  try {
    const t0 = performance.now();
    currentSegment = { index: 0, total: 1 };
    currentPiece = { index: 0, total: 21 };
    let eng = await getEngine(req);
    let result;
    try {
      result = await eng.processor.separate(req.left, req.right);
    } catch (err) {
      // GPU failed mid-run. Fall back to the CPU engine, except in low-memory mode, where the single big
      // CPU model would just run out of memory instead.
      if (eng.key === 'single' || req.lowMemory) throw err;
      post({ type: 'log', message: `GPU failed (${(err as Error).message}); retrying on CPU.` });
      eng = await getEngine(req, true);
      result = await eng.processor.separate(req.left, req.right);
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
    post({ type: 'result', backend: eng.label, seconds, stems, mono22k }, transfer);
  } catch (err) {
    const msg = (err as Error)?.message ?? String(err);
    post({ type: 'log', message: `piece ${currentPiece.index}/${currentPiece.total}, section ${currentSegment.index}/${currentSegment.total}` });
    post({ type: 'error', message: msg });
  }
};
