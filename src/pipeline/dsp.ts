// Small, dependency-free DSP helpers. No DOM APIs here so they run in workers and Node.

/** Average stereo channels into one mono channel. */
export function toMono(left: Float32Array, right: Float32Array): Float32Array {
  const out = new Float32Array(left.length);
  for (let i = 0; i < left.length; i++) out[i] = 0.5 * (left[i] + right[i]);
  return out;
}

/** Sum any number of equal-length signals. */
export function mix(...signals: Float32Array[]): Float32Array {
  const out = new Float32Array(signals[0].length);
  for (const s of signals) for (let i = 0; i < out.length; i++) out[i] += s[i];
  return out;
}

/**
 * Band-limited resampling with a windowed-sinc kernel.
 * Good enough for analysis (pitch / chroma), not meant for mastering.
 */
export function resample(input: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate) return input.slice();
  const ratio = toRate / fromRate;
  const outLength = Math.floor(input.length * ratio);
  const out = new Float32Array(outLength);
  const cutoff = Math.min(1, ratio) * 0.95; // relative to the input Nyquist
  const halfWidth = 16; // taps on each side, in input samples scaled by cutoff
  const support = Math.ceil(halfWidth / cutoff);
  for (let n = 0; n < outLength; n++) {
    const center = n / ratio;
    const start = Math.max(0, Math.ceil(center - support));
    const end = Math.min(input.length - 1, Math.floor(center + support));
    let acc = 0;
    let norm = 0;
    for (let k = start; k <= end; k++) {
      const x = (k - center) * cutoff;
      const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
      const w = 0.5 + 0.5 * Math.cos((Math.PI * (k - center)) / (support + 1)); // Hann
      const h = sinc * w;
      acc += input[k] * h;
      norm += h;
    }
    out[n] = norm !== 0 ? acc / norm : 0;
  }
  return out;
}

/** In-place radix-2 FFT of a real frame. Returns magnitudes of bins 0..n/2. */
export class RealFFT {
  private readonly cos: Float32Array;
  private readonly sin: Float32Array;
  private readonly rev: Uint32Array;
  private readonly re: Float32Array;
  private readonly im: Float32Array;
  readonly size: number;

  constructor(size: number) {
    this.size = size;
    if ((size & (size - 1)) !== 0) throw new Error('FFT size must be a power of two');
    this.cos = new Float32Array(size / 2);
    this.sin = new Float32Array(size / 2);
    for (let k = 0; k < size / 2; k++) {
      this.cos[k] = Math.cos((-2 * Math.PI * k) / size);
      this.sin[k] = Math.sin((-2 * Math.PI * k) / size);
    }
    const bits = Math.log2(size);
    this.rev = new Uint32Array(size);
    for (let i = 0; i < size; i++) {
      let r = 0;
      for (let b = 0, x = i; b < bits; b++, x >>= 1) r = (r << 1) | (x & 1);
      this.rev[i] = r;
    }
    this.re = new Float32Array(size);
    this.im = new Float32Array(size);
  }

  magnitudes(frame: Float32Array, out = new Float32Array(this.size / 2 + 1)): Float32Array {
    const { size, re, im, rev, cos, sin } = this;
    for (let i = 0; i < size; i++) {
      re[i] = frame[rev[i]];
      im[i] = 0;
    }
    for (let len = 2; len <= size; len <<= 1) {
      const half = len >> 1;
      const step = size / len;
      for (let i = 0; i < size; i += len) {
        for (let j = 0; j < half; j++) {
          const c = cos[j * step];
          const s = sin[j * step];
          const a = i + j;
          const b = a + half;
          const tr = re[b] * c - im[b] * s;
          const ti = re[b] * s + im[b] * c;
          re[b] = re[a] - tr;
          im[b] = im[a] - ti;
          re[a] += tr;
          im[a] += ti;
        }
      }
    }
    for (let k = 0; k <= size / 2; k++) out[k] = Math.hypot(re[k], im[k]);
    return out;
  }
}

export function hann(size: number): Float32Array {
  const w = new Float32Array(size);
  for (let i = 0; i < size; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size);
  return w;
}

export function rms(x: Float32Array): number {
  let s = 0;
  for (let i = 0; i < x.length; i++) s += x[i] * x[i];
  return Math.sqrt(s / Math.max(1, x.length));
}
