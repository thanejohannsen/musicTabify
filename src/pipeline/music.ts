// Music theory helpers: note names, keys, chord spelling.

const SHARP_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const FLAT_NAMES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];

export type KeyMode = 'major' | 'minor';
export interface Key {
  tonic: number; // pitch class 0..11
  mode: KeyMode;
  /** Correlation with the key profile, -1..1. Higher is more confident. */
  confidence: number;
}

/** Keys whose signature uses flats (major tonics; minor keys use their relative major). */
const FLAT_MAJOR_TONICS = new Set([5, 10, 3, 8, 1, 6]); // F Bb Eb Ab Db Gb

export function usesFlats(key: Key | null): boolean {
  if (!key) return false;
  const relMajor = key.mode === 'major' ? key.tonic : (key.tonic + 3) % 12;
  return FLAT_MAJOR_TONICS.has(relMajor);
}

export function pitchClassName(pc: number, flats = false): string {
  return (flats ? FLAT_NAMES : SHARP_NAMES)[((pc % 12) + 12) % 12];
}

export function midiToName(midi: number, flats = false): string {
  const pc = ((midi % 12) + 12) % 12;
  const octave = Math.floor(midi / 12) - 1;
  return `${pitchClassName(pc, flats)}${octave}`;
}

export function keyName(key: Key): string {
  return `${pitchClassName(key.tonic, usesFlats(key))} ${key.mode}`;
}

// Krumhansl-Kessler key profiles.
const MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

function pearson(a: number[], b: number[]): number {
  const n = a.length;
  const ma = a.reduce((s, x) => s + x, 0) / n;
  const mb = b.reduce((s, x) => s + x, 0) / n;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < n; i++) {
    num += (a[i] - ma) * (b[i] - mb);
    da += (a[i] - ma) ** 2;
    db += (b[i] - mb) ** 2;
  }
  return da === 0 || db === 0 ? 0 : num / Math.sqrt(da * db);
}

/** Estimate the key from a 12-bin pitch-class histogram. */
export function estimateKey(chroma: number[]): Key | null {
  if (chroma.every((v) => v === 0)) return null;
  let best: Key | null = null;
  for (let tonic = 0; tonic < 12; tonic++) {
    for (const mode of ['major', 'minor'] as const) {
      const profile = mode === 'major' ? MAJOR_PROFILE : MINOR_PROFILE;
      const rotated = chroma.map((_, i) => chroma[(i + tonic) % 12]);
      const r = pearson(rotated, profile);
      if (!best || r > best.confidence) best = { tonic, mode, confidence: r };
    }
  }
  return best;
}
