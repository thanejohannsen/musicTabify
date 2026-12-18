// Tempo and beat grid from the drums (EDM / house is steady 4/4, which keeps this simple and reliable).

import { RealFFT, hann } from './dsp';

export interface Rhythm {
  bpm: number;
  /** Seconds per beat. */
  beat: number;
  /** Time of a beat near the start of the clip (seconds, can be slightly negative). */
  firstBeat: number;
  /** Which beat (0-3, counted from firstBeat) is the "1" of the bar. Set by alignBars(). */
  downbeat: number;
  /** 0..1, how clearly the tempo stood out. */
  confidence: number;
  /** Onset strength on each 8th-note position of the instrumental, for strumming suggestions. */
  feel?: { onBeat: number; offBeat: number; density: number };
}

const HOP = 256;
const FRAME = 1024;

/** Spectral-flux onset envelope (one value per HOP samples), normalised to max 1. */
export function onsetEnvelope(x: Float32Array, sr: number, maxHz = sr / 2): { env: Float32Array; fps: number } {
  const fft = new RealFFT(FRAME);
  const win = hann(FRAME);
  const frame = new Float32Array(FRAME);
  const n = Math.max(1, Math.floor((x.length - FRAME) / HOP) + 1);
  let prev = new Float32Array(FRAME / 2 + 1);
  let cur = new Float32Array(FRAME / 2 + 1);
  const env = new Float32Array(n);
  for (let f = 0; f < n; f++) {
    for (let i = 0; i < FRAME; i++) frame[i] = (x[f * HOP + i] ?? 0) * win[i];
    fft.magnitudes(frame, cur);
    let flux = 0;
    const kMax = Math.min(cur.length - 1, Math.ceil((maxHz / sr) * FRAME));
    for (let k = 1; k <= kMax; k++) {
      const d = Math.log1p(100 * cur[k]) - Math.log1p(100 * prev[k]);
      if (d > 0) flux += d;
    }
    env[f] = f === 0 ? 0 : flux;
    [prev, cur] = [cur, prev];
  }
  // Remove the slowly varying part so only sharp attacks remain.
  const w = 16;
  const out = new Float32Array(n);
  let max = 1e-9;
  for (let f = 0; f < n; f++) {
    let s = 0;
    let c = 0;
    for (let j = Math.max(0, f - w); j <= Math.min(n - 1, f + w); j++) {
      s += env[j];
      c++;
    }
    out[f] = Math.max(0, env[f] - s / c);
    max = Math.max(max, out[f]);
  }
  for (let f = 0; f < n; f++) out[f] /= max;
  return { env: out, fps: sr / HOP };
}

function sampleAt(env: Float32Array, pos: number): number {
  const i = Math.round(pos);
  if (i < 0 || i >= env.length) return 0;
  // Allow a frame of slack either side.
  return Math.max(env[i], env[i - 1] ?? 0, env[i + 1] ?? 0);
}

/** Estimate tempo (BPM) and beat phase from a percussive signal. */
export function detectRhythm(drums: Float32Array, sr: number): Rhythm | null {
  const { env, fps } = onsetEnvelope(drums, sr);
  if (env.length < fps * 4) return null;

  // Score each candidate tempo by how strongly the envelope lines up with a comb at that period.
  let best = { bpm: 0, score: -1 };
  const scores: { bpm: number; score: number }[] = [];
  for (let bpm = 70; bpm <= 180; bpm += 0.25) {
    const period = (60 / bpm) * fps;
    let s = 0;
    let c = 0;
    for (let lag = 1; lag <= 4; lag++) {
      const L = period * lag;
      for (let i = 0; i + L < env.length; i++) {
        s += env[i] * sampleAt(env, i + L);
        c++;
      }
    }
    // Mild preference for the usual dance-music range so we don't lock onto half or double time.
    const prior = Math.exp(-0.5 * (Math.log2(bpm / 124) / 0.4) ** 2);
    const score = (s / Math.max(1, c)) * (0.6 + 0.4 * prior);
    scores.push({ bpm, score });
    if (score > best.score) best = { bpm, score };
  }
  const sorted = scores.map((s) => s.score).sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)] || 1e-9;
  const confidence = Math.max(0, Math.min(1, (best.score / median - 1) / 3));

  // Phase (and a finer tempo) from the low end only: the kick sits on the beat, hi-hats often sit between.
  const low = onsetEnvelope(drums, sr, 180).env;
  let fine = { bpm: best.bpm, phase: 0, score: -1 };
  for (let bpm = best.bpm - 0.75; bpm <= best.bpm + 0.75; bpm += 0.05) {
    const period = (60 / bpm) * fps;
    for (let p = 0; p < period; p += 0.5) {
      let s = 0;
      for (let t = p; t < low.length; t += period) s += sampleAt(low, t);
      if (s > fine.score) fine = { bpm, phase: p, score: s };
    }
  }
  best = { bpm: fine.bpm, score: best.score };
  const bestPhase = fine.phase;
  // Frame index -> time at the centre of the analysis frame.
  // Spectral flux fires about one frame after the attack enters the window (measured on synthetic kicks).
  const firstBeat = (bestPhase * HOP + FRAME) / sr;
  const beat = 60 / best.bpm;
  return { bpm: Math.round(best.bpm * 10) / 10, beat, firstBeat: firstBeat - Math.floor(firstBeat / beat) * beat, downbeat: 0, confidence };
}

/** Beat times covering [0, duration). */
export function beatTimes(r: Rhythm, duration: number): number[] {
  const out: number[] = [];
  for (let t = r.firstBeat; t < duration; t += r.beat) out.push(t);
  return out;
}

/**
 * Pick which beat is the "1": chord changes in pop/dance music land on bar lines, and the kick is usually
 * strongest there too.
 */
export function alignBars(r: Rhythm, changeTimes: number[]): Rhythm {
  let best = 0;
  let bestScore = -1;
  for (let o = 0; o < 4; o++) {
    let s = 0;
    for (const t of changeTimes) {
      const k = Math.round((t - r.firstBeat) / r.beat);
      const off = Math.abs(t - (r.firstBeat + k * r.beat));
      if (off < r.beat * 0.35 && (((k - o) % 4) + 4) % 4 === 0) s++;
    }
    if (s > bestScore) {
      bestScore = s;
      best = o;
    }
  }
  return { ...r, downbeat: best };
}

/** How the instrumental is played: on-beat vs off-beat attacks, and how busy it is. Feeds the strumming suggestion. */
export function measureFeel(r: Rhythm, other: Float32Array, sr: number): Rhythm['feel'] {
  const { env } = onsetEnvelope(other, sr);
  const frameAt = (t: number) => (t * sr - FRAME) / HOP; // inverse of the firstBeat conversion above
  let on = 0;
  let off = 0;
  let n = 0;
  for (let t = r.firstBeat; frameAt(t) < env.length; t += r.beat) {
    on += sampleAt(env, frameAt(t));
    off += sampleAt(env, frameAt(t + r.beat / 2));
    n++;
  }
  const mean = env.reduce((s, v) => s + v, 0) / Math.max(1, env.length);
  return { onBeat: on / Math.max(1, n), offBeat: off / Math.max(1, n), density: mean };
}

/**
 * Full rhythm analysis for a clip: tempo and beats from the drums (or the whole mix when there are no drums),
 * bar lines lined up with the chord changes, and the strumming feel of the instrumental. Times are clip seconds.
 */
export function analyzeRhythm(
  drums: Float32Array,
  other: Float32Array,
  sr: number,
  changeTimes: number[],
  fallback?: Float32Array,
): Rhythm | null {
  let src = drums;
  let peak = 0;
  for (let i = 0; i < drums.length; i++) peak = Math.max(peak, Math.abs(drums[i]));
  if (peak < 1e-3) src = fallback ?? other;
  const r = detectRhythm(src, sr);
  if (!r) return null;
  const aligned = alignBars(r, changeTimes);
  return { ...aligned, feel: measureFeel(aligned, other, sr) };
}
