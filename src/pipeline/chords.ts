// Chord recognition: chroma features + chord templates + Viterbi smoothing.
// Input is the separated instrumental (the "other" stem) and the bass stem, both mono.

import { RealFFT, hann } from './dsp';
import { estimateKey, pitchClassName, usesFlats, type Key } from './music';

export type ChordQuality = 'maj' | 'min' | '7' | 'maj7' | 'm7' | 'sus2' | 'sus4' | 'dim';

interface QualityDef {
  quality: ChordQuality;
  suffix: string;
  intervals: number[];
  weights: number[];
  /** Small penalty so plain triads win unless the extra note is really there. */
  prior: number;
}

const QUALITIES: QualityDef[] = [
  { quality: 'maj', suffix: '', intervals: [0, 4, 7], weights: [1, 1, 0.8], prior: 0 },
  { quality: 'min', suffix: 'm', intervals: [0, 3, 7], weights: [1, 1, 0.8], prior: 0 },
  { quality: '7', suffix: '7', intervals: [0, 4, 7, 10], weights: [1, 1, 0.8, 0.8], prior: 0.08 },
  { quality: 'maj7', suffix: 'maj7', intervals: [0, 4, 7, 11], weights: [1, 1, 0.8, 0.8], prior: 0.08 },
  { quality: 'm7', suffix: 'm7', intervals: [0, 3, 7, 10], weights: [1, 1, 0.8, 0.8], prior: 0.08 },
  { quality: 'sus2', suffix: 'sus2', intervals: [0, 2, 7], weights: [1, 0.9, 0.8], prior: 0.06 },
  { quality: 'sus4', suffix: 'sus4', intervals: [0, 5, 7], weights: [1, 0.9, 0.8], prior: 0.06 },
  { quality: 'dim', suffix: 'dim', intervals: [0, 3, 6], weights: [1, 1, 1], prior: 0.08 },
];

interface Template {
  root: number;
  def: QualityDef;
  vector: Float32Array; // unit length
}

function buildTemplates(): Template[] {
  const out: Template[] = [];
  for (const def of QUALITIES) {
    for (let root = 0; root < 12; root++) {
      const v = new Float32Array(12);
      def.intervals.forEach((iv, i) => (v[(root + iv) % 12] = def.weights[i]));
      const norm = Math.hypot(...v);
      for (let i = 0; i < 12; i++) v[i] /= norm;
      out.push({ root, def, vector: v });
    }
  }
  return out;
}

const TEMPLATES = buildTemplates();
const NO_CHORD = -1;

export interface ChordSegment {
  start: number;
  end: number;
  /** -1 means no chord (silence / drums only). */
  root: number;
  quality: ChordQuality | null;
  /** Most prominent bass pitch class during the segment, or -1. */
  bass: number;
  name: string;
  /** Mean template match, 0..1. */
  confidence: number;
}

export interface ChordAnalysis {
  segments: ChordSegment[];
  key: Key | null;
  /** Time-averaged 12-bin chroma of the instrumental, for debugging / key finding. */
  chroma: number[];
  frameTimes: number[];
}

export interface ChordOptions {
  sampleRate: number;
  frameSize?: number;
  hopSize?: number;
  /** How strongly to resist changing chords. Higher = fewer, longer chords. */
  switchPenalty?: number;
  /** Extra pitch-class weight (e.g. from the melody) added to the key estimate. */
  keyHint?: number[];
}

/** Map an FFT magnitude spectrum to 12 pitch classes, emphasising bins close to equal-tempered pitches. */
function chromaFromSpectrum(mags: Float32Array, sampleRate: number, fftSize: number, fMin: number, fMax: number, out: Float32Array) {
  out.fill(0);
  const binHz = sampleRate / fftSize;
  const kMin = Math.max(1, Math.floor(fMin / binHz));
  const kMax = Math.min(mags.length - 1, Math.ceil(fMax / binHz));
  for (let k = kMin; k <= kMax; k++) {
    const f = k * binHz;
    const midi = 69 + 12 * Math.log2(f / 440);
    const nearest = Math.round(midi);
    const dev = midi - nearest; // -0.5..0.5 semitones
    const w = Math.cos(Math.PI * dev) ** 2;
    const pc = ((nearest % 12) + 12) % 12;
    out[pc] += mags[k] * mags[k] * w;
  }
}

interface FrameFeatures {
  treble: Float32Array[]; // per-frame unit-normalised chroma
  bass: Float32Array[]; // per-frame bass chroma normalised to max = 1
  energy: number[];
  times: number[];
  meanChroma: number[];
}

function extractFeatures(other: Float32Array, bass: Float32Array, sr: number, frameSize: number, hop: number): FrameFeatures {
  const fft = new RealFFT(frameSize);
  const win = hann(frameSize);
  const frame = new Float32Array(frameSize);
  const mags = new Float32Array(frameSize / 2 + 1);
  const tmp = new Float32Array(12);
  const treble: Float32Array[] = [];
  const bassOut: Float32Array[] = [];
  const energy: number[] = [];
  const times: number[] = [];
  const meanChroma = new Array(12).fill(0);
  const n = Math.max(other.length, bass.length);
  const nFrames = Math.max(1, Math.floor((n - frameSize) / hop) + 1);

  for (let f = 0; f < nFrames; f++) {
    const start = f * hop;
    times.push((start + frameSize / 2) / sr);

    // Treble chroma from the instrumental stem (bass stem mixed in lightly helps root detection).
    let e = 0;
    for (let i = 0; i < frameSize; i++) {
      const o = other[start + i] ?? 0;
      const b = bass[start + i] ?? 0;
      const x = o + 0.5 * b;
      frame[i] = x * win[i];
      e += x * x;
    }
    energy.push(e / frameSize);
    fft.magnitudes(frame, mags);
    chromaFromSpectrum(mags, sr, frameSize, 100, 2000, tmp);
    // Log compression keeps one loud note from drowning the rest of the chord.
    const t = new Float32Array(12);
    let maxT = 0;
    for (let i = 0; i < 12; i++) maxT = Math.max(maxT, tmp[i]);
    for (let i = 0; i < 12; i++) t[i] = maxT > 0 ? Math.log1p(1000 * (tmp[i] / maxT)) : 0;
    const norm = Math.hypot(...t) || 1;
    for (let i = 0; i < 12; i++) {
      t[i] /= norm;
      meanChroma[i] += t[i] * Math.sqrt(e);
    }
    treble.push(t);

    // Bass chroma from the bass stem only.
    for (let i = 0; i < frameSize; i++) frame[i] = (bass[start + i] ?? 0) * win[i];
    fft.magnitudes(frame, mags);
    chromaFromSpectrum(mags, sr, frameSize, 28, 260, tmp);
    const bv = new Float32Array(12);
    let maxB = 0;
    for (let i = 0; i < 12; i++) maxB = Math.max(maxB, tmp[i]);
    for (let i = 0; i < 12; i++) bv[i] = maxB > 0 ? tmp[i] / maxB : 0;
    bassOut.push(bv);
  }
  return { treble, bass: bassOut, energy, times, meanChroma };
}

export function detectChords(other: Float32Array, bass: Float32Array, opts: ChordOptions): ChordAnalysis {
  const sr = opts.sampleRate;
  const frameSize = opts.frameSize ?? 8192;
  const hop = opts.hopSize ?? 2048;
  const switchPenalty = opts.switchPenalty ?? 0.6;

  const feats = extractFeatures(other, bass, sr, frameSize, hop);
  const nFrames = feats.times.length;
  const nStates = TEMPLATES.length + 1; // last state = no chord
  const ncIndex = TEMPLATES.length;

  // Frames much quieter than the loudest frame are treated as "no chord".
  const maxEnergy = Math.max(...feats.energy, 1e-12);
  const silent = feats.energy.map((e) => e < maxEnergy * 10 ** (-40 / 10));

  // Emission scores.
  const scores: Float32Array[] = [];
  for (let f = 0; f < nFrames; f++) {
    const s = new Float32Array(nStates);
    const t = feats.treble[f];
    const b = feats.bass[f];
    for (let j = 0; j < TEMPLATES.length; j++) {
      const tpl = TEMPLATES[j];
      let dot = 0;
      for (let i = 0; i < 12; i++) dot += t[i] * tpl.vector[i];
      // Reward chords whose root is in the bass; smaller reward for any chord tone in the bass (inversions).
      const bassRoot = b[tpl.root];
      let bassTone = 0;
      for (const iv of tpl.def.intervals) bassTone = Math.max(bassTone, b[(tpl.root + iv) % 12]);
      s[j] = dot + 0.15 * bassRoot + 0.05 * bassTone - tpl.def.prior;
    }
    s[ncIndex] = silent[f] ? 10 : -10;
    scores.push(s);
  }

  // Viterbi: maximise sum(score) - switchPenalty * (#changes).
  const back: Int32Array[] = [];
  let prev = scores[0].slice();
  for (let f = 1; f < nFrames; f++) {
    let bestPrev = 0;
    for (let j = 1; j < nStates; j++) if (prev[j] > prev[bestPrev]) bestPrev = j;
    const cur = new Float32Array(nStates);
    const bp = new Int32Array(nStates);
    for (let j = 0; j < nStates; j++) {
      const stay = prev[j];
      const move = prev[bestPrev] - switchPenalty;
      if (stay >= move) {
        cur[j] = stay + scores[f][j];
        bp[j] = j;
      } else {
        cur[j] = move + scores[f][j];
        bp[j] = bestPrev;
      }
    }
    back.push(bp);
    prev = cur;
  }
  const path = new Int32Array(nFrames);
  let last = 0;
  for (let j = 1; j < nStates; j++) if (prev[j] > prev[last]) last = j;
  path[nFrames - 1] = last;
  for (let f = nFrames - 1; f > 0; f--) path[f - 1] = back[f - 1][path[f]];

  // Key from the overall chroma (plus an optional hint, e.g. melody notes).
  const keyChroma = feats.meanChroma.slice();
  if (opts.keyHint) {
    const hintMax = Math.max(...opts.keyHint, 1e-9);
    const chromaMax = Math.max(...keyChroma, 1e-9);
    for (let i = 0; i < 12; i++) keyChroma[i] += 0.5 * (opts.keyHint[i] / hintMax) * chromaMax;
  }
  // Chords held longest usually include the home chord, so add each chord's tones (root counted double),
  // weighted by how long it's held. This settles cases like Db / Ab / Gb, which fit both Db and Ab major.
  const chordTones = new Array(12).fill(0);
  for (let f = 0; f < nFrames; f++) {
    if (path[f] === ncIndex) continue;
    const tpl = TEMPLATES[path[f]];
    tpl.def.intervals.forEach((iv, i) => (chordTones[(tpl.root + iv) % 12] += i === 0 ? 2 : 1));
  }
  const toneMax = Math.max(...chordTones, 1e-9);
  const keyMax = Math.max(...keyChroma, 1e-9);
  for (let i = 0; i < 12; i++) keyChroma[i] += 0.7 * (chordTones[i] / toneMax) * keyMax;
  const key = estimateKey(keyChroma);
  const flats = usesFlats(key);

  // Collapse the frame path into segments.
  const hopSec = hop / sr;
  const segments: ChordSegment[] = [];
  let segStart = 0;
  for (let f = 1; f <= nFrames; f++) {
    if (f < nFrames && path[f] === path[segStart]) continue;
    const state = path[segStart];
    const bassSum = new Array(12).fill(0);
    let conf = 0;
    for (let g = segStart; g < f; g++) {
      for (let i = 0; i < 12; i++) bassSum[i] += feats.bass[g][i];
      conf += state === ncIndex ? 0 : scores[g][state];
    }
    const bassPc = bassSum.some((v) => v > 0) ? bassSum.indexOf(Math.max(...bassSum)) : -1;
    const start = segStart === 0 ? 0 : feats.times[segStart] - hopSec / 2;
    const end = f === nFrames ? other.length / sr : feats.times[f] - hopSec / 2;
    if (state === ncIndex) {
      segments.push({ start, end, root: NO_CHORD, quality: null, bass: bassPc, name: 'N.C.', confidence: 0 });
    } else {
      const tpl = TEMPLATES[state];
      segments.push({
        start,
        end,
        root: tpl.root,
        quality: tpl.def.quality,
        bass: bassPc,
        name: pitchClassName(tpl.root, flats) + tpl.def.suffix,
        confidence: Math.max(0, Math.min(1, conf / (f - segStart))),
      });
    }
    segStart = f;
  }

  return { segments, key, chroma: feats.meanChroma, frameTimes: feats.times };
}

/** The distinct chords in order of first appearance, e.g. ["Am", "F", "C", "G"]. */
export function chordVocabulary(segments: ChordSegment[]): string[] {
  const seen: string[] = [];
  for (const s of segments) if (s.root >= 0 && !seen.includes(s.name)) seen.push(s.name);
  return seen;
}
