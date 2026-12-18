// Chord -> guitar shape. Open shapes first, then movable barre shapes (E-shape and A-shape), with capo support.

import type { ChordQuality } from '../pipeline/chords';
import { STANDARD_TUNING } from './fretboard';

/** Six frets, low E to high e. -1 = don't play the string. Frets are counted from the capo. */
export type Frets = [number, number, number, number, number, number];

export interface Voicing {
  frets: Frets;
  /** Fret held by a barre (index finger across strings), if any. */
  barre: number | null;
  /** Shape name as a guitarist would say it, e.g. "C shape" or "E-shape barre". */
  shape: string;
  /** Rough difficulty: 1 = easy open chord, 3+ = barre. */
  difficulty: number;
}

const X = -1;

/** Open shapes by [root pitch class][quality]. Root pitch classes: C=0 ... B=11. */
const OPEN: Record<string, { root: number; quality: ChordQuality; frets: Frets; difficulty?: number }[]> = {
  maj: [
    { root: 0, quality: 'maj', frets: [X, 3, 2, 0, 1, 0] },
    { root: 2, quality: 'maj', frets: [X, X, 0, 2, 3, 2] },
    { root: 4, quality: 'maj', frets: [0, 2, 2, 1, 0, 0] },
    { root: 7, quality: 'maj', frets: [3, 2, 0, 0, 0, 3] },
    { root: 9, quality: 'maj', frets: [X, 0, 2, 2, 2, 0] },
    { root: 5, quality: 'maj', frets: [X, X, 3, 2, 1, 1], difficulty: 2 }, // small F
  ],
  min: [
    { root: 9, quality: 'min', frets: [X, 0, 2, 2, 1, 0] },
    { root: 2, quality: 'min', frets: [X, X, 0, 2, 3, 1] },
    { root: 4, quality: 'min', frets: [0, 2, 2, 0, 0, 0] },
  ],
  '7': [
    { root: 0, quality: '7', frets: [X, 3, 2, 3, 1, 0] },
    { root: 2, quality: '7', frets: [X, X, 0, 2, 1, 2] },
    { root: 4, quality: '7', frets: [0, 2, 0, 1, 0, 0] },
    { root: 7, quality: '7', frets: [3, 2, 0, 0, 0, 1] },
    { root: 9, quality: '7', frets: [X, 0, 2, 0, 2, 0] },
    { root: 11, quality: '7', frets: [X, 2, 1, 2, 0, 2] },
  ],
  maj7: [
    { root: 0, quality: 'maj7', frets: [X, 3, 2, 0, 0, 0] },
    { root: 2, quality: 'maj7', frets: [X, X, 0, 2, 2, 2] },
    { root: 4, quality: 'maj7', frets: [0, 2, 1, 1, 0, 0] },
    { root: 5, quality: 'maj7', frets: [X, X, 3, 2, 1, 0] },
    { root: 7, quality: 'maj7', frets: [3, 2, 0, 0, 0, 2] },
    { root: 9, quality: 'maj7', frets: [X, 0, 2, 1, 2, 0] },
  ],
  m7: [
    { root: 9, quality: 'm7', frets: [X, 0, 2, 0, 1, 0] },
    { root: 2, quality: 'm7', frets: [X, X, 0, 2, 1, 1] },
    { root: 4, quality: 'm7', frets: [0, 2, 0, 0, 0, 0] },
    { root: 11, quality: 'm7', frets: [X, 2, 0, 2, 0, 2] },
  ],
  sus2: [
    { root: 2, quality: 'sus2', frets: [X, X, 0, 2, 3, 0] },
    { root: 9, quality: 'sus2', frets: [X, 0, 2, 2, 0, 0] },
    { root: 0, quality: 'sus2', frets: [X, 3, 0, 0, 3, 3] },
  ],
  sus4: [
    { root: 2, quality: 'sus4', frets: [X, X, 0, 2, 3, 3] },
    { root: 9, quality: 'sus4', frets: [X, 0, 2, 2, 3, 0] },
    { root: 4, quality: 'sus4', frets: [0, 2, 2, 2, 0, 0] },
    { root: 7, quality: 'sus4', frets: [3, 3, 0, 0, 1, 3] },
  ],
  dim: [],
};

const OPEN_SHAPE_NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];

/** Movable shapes: fret offsets from the barre fret, null = muted. */
const E_SHAPE: Partial<Record<ChordQuality, (number | null)[]>> = {
  maj: [0, 2, 2, 1, 0, 0],
  min: [0, 2, 2, 0, 0, 0],
  '7': [0, 2, 0, 1, 0, 0],
  m7: [0, 2, 0, 0, 0, 0],
  maj7: [0, null, 1, 1, 0, null],
  sus4: [0, 2, 2, 2, 0, 0],
};
const A_SHAPE: Partial<Record<ChordQuality, (number | null)[]>> = {
  maj: [null, 0, 2, 2, 2, 0],
  min: [null, 0, 2, 2, 1, 0],
  '7': [null, 0, 2, 0, 2, 0],
  maj7: [null, 0, 2, 1, 2, 0],
  m7: [null, 0, 2, 0, 1, 0],
  sus2: [null, 0, 2, 2, 0, 0],
  sus4: [null, 0, 2, 2, 3, 0],
  dim: [null, 0, 1, 2, 1, null],
};

function movable(root: number, quality: ChordQuality, capo: number, rootString: 0 | 1): Voicing[] {
  const shape = (rootString === 0 ? E_SHAPE : A_SHAPE)[quality];
  if (!shape) return [];
  const open = STANDARD_TUNING[rootString] % 12;
  const base = (((root - open - capo) % 12) + 12) % 12;
  const out: Voicing[] = [];
  for (const r of [base, base + 12]) {
    if (r === 0 || r > 12) continue; // r = 0 is the open E/A shape, listed separately
    const frets = shape.map((o) => (o === null ? X : r + o)) as Frets;
    if (Math.max(...frets) > 15) continue;
    out.push({
      frets,
      barre: r,
      shape: `${rootString === 0 ? 'E' : 'A'}-shape barre, fret ${r}`,
      difficulty: 3 + (quality === 'maj7' || quality === 'dim' ? 0.5 : 0) + (r > 9 ? 0.5 : 0),
    });
  }
  return out;
}

/** All reasonable voicings for a chord, easiest first. Capo moves open shapes up the neck. */
export function voicingsFor(root: number, quality: ChordQuality, capo = 0): Voicing[] {
  const out: Voicing[] = [];
  for (const o of OPEN[quality] ?? []) {
    // An open shape with root R sounds as R + capo.
    if ((o.root + capo) % 12 === root % 12) {
      out.push({
        frets: o.frets,
        barre: null,
        shape: capo ? `${OPEN_SHAPE_NAMES[o.root]} shape` : 'open',
        difficulty: o.difficulty ?? 1,
      });
    }
  }
  out.push(...movable(root, quality, capo, 0), ...movable(root, quality, capo, 1));
  // Fall back to the triad if this quality has no shape at all (e.g. dim on the E string).
  if (out.length === 0 && quality !== 'maj' && quality !== 'min') {
    const triad: ChordQuality = quality === 'm7' || quality === 'dim' ? 'min' : 'maj';
    return voicingsFor(root, triad, capo).map((v) => ({ ...v, difficulty: v.difficulty + 0.5, shape: `${v.shape} (simplified)` }));
  }
  return out.sort((a, b) => a.difficulty - b.difficulty);
}

export interface CapoChoice {
  capo: number;
  /** Duration-weighted average difficulty of the easiest voicing of each chord. */
  score: number;
}

/** Try capos 0-7 and rank them by how easy the chords become (with a small penalty for using a capo). */
export function rankCapos(chords: { root: number; quality: ChordQuality; seconds: number }[]): CapoChoice[] {
  const total = chords.reduce((s, c) => s + c.seconds, 0) || 1;
  const out: CapoChoice[] = [];
  for (let capo = 0; capo <= 7; capo++) {
    let sum = 0;
    for (const c of chords) sum += (voicingsFor(c.root, c.quality, capo)[0]?.difficulty ?? 5) * c.seconds;
    out.push({ capo, score: sum / total + (capo ? 0.15 + 0.03 * capo : 0) });
  }
  return out.sort((a, b) => a.score - b.score);
}
