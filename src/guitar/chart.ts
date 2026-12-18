// Looper chart: chords lined up to bars, the repeating loop in bars, melody tab on a beat grid, and a strum pattern.

import type { ChordSegment } from '../pipeline/chords';
import type { Rhythm } from '../pipeline/rhythm';
import { STRING_NAMES, type TabBlock, type TabNote } from './fretboard';

export interface TimedChord {
  root: number;
  quality: NonNullable<ChordSegment['quality']>;
  name: string;
  start: number;
  end: number;
}

/** Same clean-up as chordChanges() (drop N.C., fold blips and same-root colourings) but keeping the times. */
export function timedChords(segments: ChordSegment[], minSeconds = 0.6): TimedChord[] {
  const out: TimedChord[] = [];
  for (const s of segments) {
    if (s.root < 0 || !s.quality) continue;
    const prev = out[out.length - 1];
    const colouring = s.quality.startsWith('sus') || s.quality === '7' || s.quality === 'maj7' || s.quality === 'm7';
    if (prev && prev.root === s.root && (colouring || prev.quality === s.quality)) {
      prev.end = s.end;
      continue;
    }
    if (prev && s.end - s.start < minSeconds) {
      prev.end = s.end;
      continue;
    }
    out.push({ root: s.root, quality: s.quality, name: s.name, start: s.start, end: s.end });
  }
  return out;
}

export const BEATS_PER_BAR = 4;

export interface Bar {
  /** Bar number in the clip, from 1. */
  number: number;
  start: number;
  end: number;
  /** Chord on each half of the bar (beats 1-2 and 3-4); null where no chord was heard. */
  halves: [TimedChord | null, TimedChord | null];
}

/** Start of the first bar line at or before the start of the clip. */
export function firstBarStart(r: Rhythm): number {
  const barLen = r.beat * BEATS_PER_BAR;
  let t = r.firstBeat + r.downbeat * r.beat;
  // A bar line inside the first beat of the clip starts bar 1; otherwise bar 1 is a pickup bar.
  while (t > r.beat) t -= barLen;
  return t;
}

/** Cut the clip into bars and give each half bar the chord that sounds longest in it. */
export function chartBars(chords: TimedChord[], r: Rhythm, duration: number): Bar[] {
  const barLen = r.beat * BEATS_PER_BAR;
  const bars: Bar[] = [];
  const pick = (t0: number, t1: number) => {
    let best: TimedChord | null = null;
    let bestOverlap = 0.25 * (t1 - t0);
    for (const c of chords) {
      const o = Math.min(t1, c.end) - Math.max(t0, c.start);
      if (o > bestOverlap) {
        bestOverlap = o;
        best = c;
      }
    }
    return best;
  };
  // Skip a last bar that the clip barely reaches.
  for (let t = firstBarStart(r); t < duration - r.beat; t += barLen) {
    const halves: Bar['halves'] = [pick(t, t + barLen / 2), pick(t + barLen / 2, t + barLen)];
    // Leave out silence or an intro with no chords before the first chord.
    if (bars.length === 0 && !halves[0] && !halves[1]) continue;
    bars.push({ number: bars.length + 1, start: t, end: t + barLen, halves });
  }
  return bars;
}

export interface Strum {
  name: string;
  /** One entry per 8th note: 'D', 'U' or '' (miss the strings). */
  pattern: string[];
  tip: string;
}

/** Suggest a strum from how the instrumental is played. It's a starting point; the feel is the player's. */
export function suggestStrum(feel: Rhythm['feel'] | undefined): Strum {
  if (feel && feel.offBeat > 1.6 * feel.onBeat && feel.offBeat > 0.2) {
    return {
      name: 'Off-beat chops',
      pattern: ['', 'D', '', 'D', '', 'D', '', 'D'],
      tip: 'Short chops on the "&" between beats, like a house piano. Ease off the chord right after each one.',
    };
  }
  // Pads swell in rather than attack, so there's little onset energy on any 8th.
  if (feel && Math.max(feel.onBeat, feel.offBeat) < 0.2) {
    return {
      name: 'Let it ring',
      pattern: ['D', '', '', '', 'D', '', '', ''],
      tip: 'The chords are long pads, so strum once on beats 1 and 3 and let it ring.',
    };
  }
  return {
    name: 'Down, down-up, up-down-up',
    pattern: ['D', '', 'D', 'U', '', 'U', 'D', 'U'],
    tip: 'Keep your hand moving down and up the whole time and only hit the strings where there\'s an arrow.',
  };
}

export interface BarTabOptions {
  barsPerLine?: number;
  /** Text to print for a chord (e.g. "Abm (Em)" when using a capo). */
  chordLabel?: (c: TimedChord) => string;
}

/**
 * Melody tab on a 16th-note grid, bars marked with "|", chord names above and beat counts under them, so you
 * can see which notes go over which chord. Each 16th note is two characters wide.
 */
export function renderBarTab(tab: TabNote[], bars: Bar[], r: Rhythm, opts: BarTabOptions = {}): { blocks: TabBlock[]; dropped: number } {
  const perLine = opts.barsPerLine ?? 2;
  const label = opts.chordLabel ?? ((c: TimedChord) => c.name);
  if (bars.length === 0) return { blocks: [], dropped: 0 };
  const slot = r.beat / 4;
  const slots = bars.length * 16;
  const grid: (TabNote | null)[] = new Array(slots).fill(null);
  let dropped = 0;
  for (const n of tab) {
    let g = Math.round((n.start - bars[0].start) / slot);
    if (g < 0) {
      dropped++;
      continue;
    }
    while (g < slots && grid[g] && bars[0].start + (g + 1) * slot < n.end) g++;
    if (g >= slots || grid[g]) {
      if (n.start < bars[bars.length - 1].end) dropped++;
      continue;
    }
    grid[g] = n;
  }

  const CELL = 2;
  const PREFIX = 2; // "e|"
  const blocks: TabBlock[] = [];
  let lastChord = '';
  for (let b0 = 0; b0 < bars.length; b0 += perLine) {
    const lineBars = bars.slice(b0, b0 + perLine);
    const width = PREFIX + lineBars.length * (16 * CELL + 1);
    const chordRow = Array(width).fill(' ');
    const countRow = Array(width).fill(' ');
    const strings = Array.from({ length: 6 }, (_, s) => {
      const row = Array(width).fill('-');
      row[0] = STRING_NAMES[5 - s];
      row[1] = '|';
      return row;
    });
    lineBars.forEach((bar, j) => {
      const base = PREFIX + j * (16 * CELL + 1);
      const barIdx = b0 + j;
      for (let k = 0; k < 16; k++) {
        const col = base + k * CELL;
        if (k % 4 === 0) countRow[col + 1] = String(k / 4 + 1);
        else if (k % 4 === 2) countRow[col + 1] = '&';
        const n = grid[barIdx * 16 + k];
        if (n) {
          const f = String(n.fret);
          const row = strings[5 - n.string];
          if (f.length === 1) row[col + 1] = f;
          else {
            row[col] = f[0];
            row[col + 1] = f[1];
          }
        }
      }
      for (const row of strings) row[base + 16 * CELL] = '|';
      countRow[base + 16 * CELL] = ' ';
      bar.halves.forEach((h, hi) => {
        const name = h ? label(h) : '';
        const lineStart = j === 0 && hi === 0;
        if (name && (name !== lastChord || lineStart)) {
          const col = base + hi * 8 * CELL + 1;
          // Don't run into the next label: stop at the end of this half bar.
          const room = 8 * CELL - 1;
          [...name.slice(0, room)].forEach((ch, i) => (chordRow[col + i] = ch));
        }
        if (h) lastChord = name;
        else lastChord = '';
      });
    });
    const head = `bar ${lineBars[0].number}${lineBars.length > 1 ? `-${lineBars[lineBars.length - 1].number}` : ''}`;
    blocks.push({
      text: [head, chordRow.join('').trimEnd(), countRow.join('').trimEnd(), ...strings.map((r) => r.join(''))].join('\n'),
      start: lineBars[0].start,
      end: lineBars[lineBars.length - 1].end,
      firstStringLine: 3,
      column: (t) => {
        const j = Math.max(0, Math.min(lineBars.length - 1, Math.floor((t - lineBars[0].start) / (16 * slot))));
        const inBar = Math.max(0, Math.min(16, (t - lineBars[j].start) / slot));
        return PREFIX + j * (16 * CELL + 1) + inBar * CELL;
      },
    });
  }
  return { blocks, dropped };
}
