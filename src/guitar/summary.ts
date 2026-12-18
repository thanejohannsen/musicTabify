// Chord-progression summary: the repeating loop and Roman numerals relative to the key.

import type { ChordSegment } from '../pipeline/chords';
import type { Key } from '../pipeline/music';

const NUMERALS = ['I', 'bII', 'II', 'bIII', 'III', 'IV', '#IV', 'V', 'bVI', 'VI', 'bVII', 'VII'];

export function romanNumeral(seg: Pick<ChordSegment, 'root' | 'quality'>, key: Key | null): string {
  if (!key || seg.root < 0 || !seg.quality) return '';
  const n = NUMERALS[(seg.root - key.tonic + 12) % 12];
  const minor = seg.quality === 'min' || seg.quality === 'm7' || seg.quality === 'dim';
  const base = minor ? n.replace(/[IV]+/, (m) => m.toLowerCase()) : n;
  const suffix = seg.quality === 'dim' ? '°' : seg.quality === '7' || seg.quality === 'm7' ? '7' : seg.quality === 'maj7' ? 'maj7' : '';
  return base + suffix;
}

export interface ProgressionChord {
  root: number;
  quality: NonNullable<ChordSegment['quality']>;
  name: string;
  seconds: number;
}

/**
 * Clean the timeline into a list of chord changes: drop "no chord", fold very short blips into the previous
 * chord, and treat sus/7 colourings of the same root as part of the chord they decorate.
 */
export function chordChanges(segments: ChordSegment[], minSeconds = 0.6): ProgressionChord[] {
  const out: ProgressionChord[] = [];
  for (const s of segments) {
    if (s.root < 0 || !s.quality) continue;
    const seconds = s.end - s.start;
    const prev = out[out.length - 1];
    const colouring = s.quality.startsWith('sus') || s.quality === '7' || s.quality === 'maj7' || s.quality === 'm7';
    if (prev && (prev.root === s.root && (colouring || prev.quality === s.quality))) {
      prev.seconds += seconds;
      continue;
    }
    if (prev && seconds < minSeconds) {
      prev.seconds += seconds;
      continue;
    }
    out.push({ root: s.root, quality: s.quality, name: s.name, seconds });
  }
  return out;
}

export interface Loop {
  chords: ProgressionChord[];
  /** How many times the loop plays in the clip (can be fractional, e.g. 1.5). */
  repeats: number;
}

/** Find the shortest repeating cycle in the chord changes. Falls back to the whole list. */
export function findLoop(changes: ProgressionChord[]): Loop {
  const names = changes.map((c) => c.name);
  const n = names.length;
  for (let p = 2; p <= Math.floor(n / 2) + 1 && p < n; p++) {
    let match = 0;
    let total = 0;
    for (let i = p; i < n; i++) {
      total++;
      if (names[i] === names[i - p]) match++;
    }
    if (total >= Math.max(2, p - 1) && match / total >= 0.75) return { chords: changes.slice(0, p), repeats: Math.round((n / p) * 10) / 10 };
  }
  return { chords: changes, repeats: 1 };
}
