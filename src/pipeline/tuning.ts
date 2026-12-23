// Recordings aren't always tuned to A = 440 Hz (old tape running fast or slow, bands tuning by ear). A song
// that sits a quarter tone off spreads every note over two semitones, which wrecks chord and note detection.
// Measure the offset from the spectral peaks and shift the audio back to standard pitch before analysing it.

import { RealFFT, hann, resample } from './dsp';

/**
 * How far the music sits from A = 440 Hz tuning, in cents (-50..50; +30 means 30 cents sharp).
 * Uses the strongest spectral peaks between ~100 Hz and 2 kHz, averaged on a circle so -50 and +50 agree.
 */
export function estimateTuning(signals: Float32Array[], sr: number): { cents: number; strength: number } {
  const N = 8192;
  const fft = new RealFFT(N);
  const win = hann(N);
  const frame = new Float32Array(N);
  const mag = new Float32Array(N / 2 + 1);
  const kLo = Math.ceil((100 / sr) * N);
  const kHi = Math.floor((2000 / sr) * N);
  let sx = 0;
  let sy = 0;
  let total = 0;
  for (const x of signals) {
    for (let start = 0; start + N <= x.length; start += N / 2) {
      for (let i = 0; i < N; i++) frame[i] = x[start + i] * win[i];
      fft.magnitudes(frame, mag);
      let max = 0;
      for (let k = kLo; k <= kHi; k++) max = Math.max(max, mag[k]);
      if (max < 1e-4) continue;
      for (let k = kLo; k <= kHi; k++) {
        const m = mag[k];
        // Local peaks within 30 dB of the loudest one in the frame.
        if (m < max * 0.03 || m <= mag[k - 1] || m < mag[k + 1]) continue;
        const a = Math.log(mag[k - 1] + 1e-12);
        const b = Math.log(m + 1e-12);
        const c = Math.log(mag[k + 1] + 1e-12);
        const delta = (0.5 * (a - c)) / (a - 2 * b + c || 1e-12);
        const f = ((k + delta) * sr) / N;
        const semis = 12 * Math.log2(f / 440);
        const angle = 2 * Math.PI * (semis - Math.round(semis));
        sx += m * Math.cos(angle);
        sy += m * Math.sin(angle);
        total += m;
      }
    }
  }
  if (total === 0) return { cents: 0, strength: 0 };
  const cents = (Math.atan2(sy, sx) / (2 * Math.PI)) * 100;
  return { cents, strength: Math.hypot(sx, sy) / total };
}

/**
 * Shift a signal by -cents (so music `cents` sharp comes out at standard pitch). It also stretches time by the
 * same tiny ratio; multiply times measured on the result by `timeScale` to get back to the original clip's times.
 */
export function retune(x: Float32Array, sr: number, cents: number): Float32Array {
  const r = 2 ** (-cents / 1200);
  // Keep the length unchanged: Basic Pitch's WebGL backend fails on some input lengths, and the clip's own length
  // is known to work. Sharp music loses its last ~2% (a fraction of a second); flat music gets a little silence.
  const y = resample(x, sr, sr / r);
  if (y.length === x.length) return y;
  const out = new Float32Array(x.length);
  out.set(y.subarray(0, x.length));
  return out;
}

export const timeScale = (cents: number) => 2 ** (-cents / 1200);
