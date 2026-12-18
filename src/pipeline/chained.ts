// HTDemucs cut into 21 small ONNX pieces (mixed fp16/fp32, ~126 MB total), run one after another.
// Model: https://huggingface.co/monteslu/htdemucs-web-onnx (MIT).
//
// Why: the single-file model needs well over 1 GB while loading and running, which makes iPhone Safari kill
// the tab. In low-memory mode we create one piece's session, run it, release it, and move on, so only one
// piece's weights (largest ~22 MB) are ever loaded. That is slower but keeps peak memory far lower.
//
// ChainedModel mimics the bits of an ort.InferenceSession that demucs-web's DemucsProcessor uses
// (inputNames, outputNames, run), so the processor's pre/post-processing is reused unchanged.

import type * as ortTypes from 'onnxruntime-web';

export const PIECES_BASE_URL = 'https://huggingface.co/monteslu/htdemucs-web-onnx/resolve/main/';
export const MANIFEST_FILE = 'htdemucs_split_manifest.json';
/** Approximate total download, for the progress bar. */
export const PIECES_TOTAL_BYTES = 126_000_000;

export interface Manifest {
  pieces: { file: string; inputs: string[]; outputs: string[] }[];
  outputs: { freq: string; time: string };
}

/** Piece 0's normalisation ops produce NaN on WebGPU unless they run on the CPU (per the model card). */
const PIECE0_CPU_NODES = [
  '/ReduceMean', '/Sub', '/Pow', '/ReduceMean_1', '/Clip', '/Sqrt', '/Add', '/Div',
  '/ReduceMean_2', '/Sub_1', '/Pow_1', '/ReduceMean_3', '/Clip_1', '/Sqrt_1', '/Add_1', '/Div_1',
];

type Ort = typeof ortTypes;
type Tensor = ortTypes.Tensor;

export interface ChainedOptions {
  ort: Ort;
  manifest: Manifest;
  /** Returns the bytes of one piece file (from cache or network). */
  getPiece: (file: string) => Promise<ArrayBuffer>;
  /** Release each piece's session right after it runs. */
  lowMemory: boolean;
  onPiece?: (index: number, total: number) => void;
  log?: (message: string) => void;
}

export class ChainedModel {
  readonly inputNames = ['mix', 'mag'];
  readonly outputNames: string[];
  private readonly sessions = new Map<number, ortTypes.InferenceSession>();
  /** For each tensor name, the index of the last piece that reads it (so we can free it right after). */
  private readonly lastUse = new Map<string, number>();
  private readonly opts: ChainedOptions;

  constructor(opts: ChainedOptions) {
    this.opts = opts;
    this.outputNames = [opts.manifest.outputs.freq, opts.manifest.outputs.time];
    opts.manifest.pieces.forEach((p, i) => p.inputs.forEach((name) => this.lastUse.set(name, i)));
  }

  private async session(i: number): Promise<ortTypes.InferenceSession> {
    const cached = this.sessions.get(i);
    if (cached) return cached;
    const { ort, manifest, getPiece, lowMemory } = this.opts;
    const bytes = await getPiece(manifest.pieces[i].file);
    this.opts.log?.(`load piece ${i} (${(bytes.byteLength / 1e6).toFixed(1)} MB)`);
    const session = await ort.InferenceSession.create(new Uint8Array(bytes), {
      executionProviders: [i === 0 ? { name: 'webgpu', forceCpuNodeNames: PIECE0_CPU_NODES } : 'webgpu'],
      graphOptimizationLevel: 'all',
      enableCpuMemArena: !lowMemory,
      enableMemPattern: !lowMemory,
    });
    if (!lowMemory) this.sessions.set(i, session);
    return session;
  }

  /** Load every piece up front (fast mode), so the first segment doesn't pay for it. */
  async warmUp(): Promise<void> {
    if (this.opts.lowMemory) return;
    for (let i = 0; i < this.opts.manifest.pieces.length; i++) await this.session(i);
  }

  async run(feeds: Record<string, Tensor>): Promise<Record<string, Tensor>> {
    const { manifest, lowMemory, onPiece } = this.opts;
    const live = new Map<string, Tensor>(Object.entries(feeds));
    const keep = new Set(this.outputNames);
    const n = manifest.pieces.length;

    for (let i = 0; i < n; i++) {
      const piece = manifest.pieces[i];
      const session = await this.session(i);
      const inputs: Record<string, Tensor> = {};
      for (const name of piece.inputs) {
        const t = live.get(name);
        if (!t) throw new Error(`Split model: piece ${i} is missing input "${name}"`);
        inputs[name] = t;
      }
      // Never two runs in flight at once (the model card warns this corrupts results on WebGPU).
      const t0 = performance.now();
      const out = await session.run(inputs);
      this.opts.log?.(`ran piece ${i} in ${Math.round(performance.now() - t0)} ms`);
      for (const name of piece.outputs) {
        if (!out[name]) throw new Error(`Split model: piece ${i} did not produce "${name}"`);
        live.set(name, out[name]);
      }
      if (lowMemory) await session.release();

      // Free tensors nobody downstream needs.
      for (const [name, t] of live) {
        if (!keep.has(name) && (this.lastUse.get(name) ?? -1) <= i && !piece.outputs.includes(name)) {
          if (!(name in feeds)) t.dispose();
          live.delete(name);
        }
      }
      onPiece?.(i + 1, n);
      // Give the GPU / UI a breather between pieces.
      await new Promise((r) => setTimeout(r, 0));
    }

    const result: Record<string, Tensor> = {};
    for (const name of this.outputNames) {
      const t = live.get(name);
      if (!t) throw new Error(`Split model: missing final output "${name}"`);
      result[name] = t;
    }
    return result;
  }

  async release(): Promise<void> {
    for (const s of this.sessions.values()) await s.release();
    this.sessions.clear();
  }
}
