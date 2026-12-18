// Melody -> guitar tab: pick a string and fret for every note so the hand moves as little as possible.

/** Open-string MIDI pitches, low E (index 0) to high E (index 5). */
export const STANDARD_TUNING = [40, 45, 50, 55, 59, 64];
export const STRING_NAMES = ['E', 'A', 'D', 'G', 'B', 'e'];

export interface TabNote {
  start: number;
  end: number;
  /** Pitch actually played (after any octave shift). */
  midi: number;
  /** 0 = low E ... 5 = high e. */
  string: number;
  /** Fret counted from the capo (0 = open / capo). */
  fret: number;
  /** True if the note was moved by an octave to fit on the neck. */
  octaveShifted: boolean;
}

export interface FretOptions {
  capo?: number;
  /** Highest fret (above the capo) we're willing to use. */
  maxFret?: number;
}

interface Pos {
  string: number;
  fret: number;
}

function positions(midi: number, capo: number, maxFret: number): Pos[] {
  const out: Pos[] = [];
  STANDARD_TUNING.forEach((open, s) => {
    const fret = midi - open - capo;
    if (fret >= 0 && fret <= maxFret) out.push({ string: s, fret });
  });
  return out;
}

/** Cost of a position on its own: low frets are easier to read and reach. */
function staticCost(p: Pos): number {
  return p.fret === 0 ? 0.3 : 0.15 * p.fret;
}

/** Cost of moving from one position to the next. Open strings don't need the fretting hand. */
function moveCost(a: Pos, b: Pos, gap: number): number {
  // With time to spare (a rest between phrases), shifting position is cheap.
  const ease = gap > 0.6 ? 0.3 : 1;
  let cost = 0.35 * Math.abs(a.string - b.string);
  if (a.fret > 0 && b.fret > 0) {
    const d = Math.abs(a.fret - b.fret);
    cost += d + (d > 4 ? 3 : 0); // beyond a four-fret span you have to shift your hand
  }
  return cost * ease;
}

/**
 * Choose strings and frets for a monophonic melody with dynamic programming (Viterbi over positions).
 * Notes outside the guitar's range are moved by octaves until they fit.
 */
export function fretMelody(notes: { start: number; end: number; midi: number }[], opts: FretOptions = {}): TabNote[] {
  const capo = opts.capo ?? 0;
  const maxFret = opts.maxFret ?? 17;
  if (notes.length === 0) return [];

  const fitted = notes.map((n) => {
    let midi = n.midi;
    let shifted = false;
    while (positions(midi, capo, maxFret).length === 0 && midi < STANDARD_TUNING[0] + capo) {
      midi += 12;
      shifted = true;
    }
    while (positions(midi, capo, maxFret).length === 0 && midi > STANDARD_TUNING[5] + capo + maxFret) {
      midi -= 12;
      shifted = true;
    }
    return { ...n, midi, shifted, cands: positions(midi, capo, maxFret) };
  });

  const cost: number[][] = [fitted[0].cands.map(staticCost)];
  const back: number[][] = [fitted[0].cands.map(() => -1)];
  for (let i = 1; i < fitted.length; i++) {
    const gap = fitted[i].start - fitted[i - 1].end;
    const prev = fitted[i - 1].cands;
    cost.push([]);
    back.push([]);
    fitted[i].cands.forEach((c) => {
      let best = Infinity;
      let arg = 0;
      prev.forEach((p, j) => {
        const v = cost[i - 1][j] + moveCost(p, c, gap);
        if (v < best) {
          best = v;
          arg = j;
        }
      });
      cost[i].push(best + staticCost(c));
      back[i].push(arg);
    });
  }

  const last = fitted.length - 1;
  let k = cost[last].indexOf(Math.min(...cost[last]));
  const out: TabNote[] = new Array(fitted.length);
  for (let i = last; i >= 0; i--) {
    const p = fitted[i].cands[k];
    out[i] = { start: fitted[i].start, end: fitted[i].end, midi: fitted[i].midi, string: p.string, fret: p.fret, octaveShifted: fitted[i].shifted };
    k = back[i][k];
  }
  return out;
}

/** A block of tab text plus where in it each moment of the clip falls, for a moving playhead. */
export interface TabBlock {
  text: string;
  start: number;
  end: number;
  /** Line (from 0) of the high e string, and how many string lines follow. */
  firstStringLine: number;
  /** Character column for a clip time inside [start, end]. */
  column: (t: number) => number;
}

/** Column for time t from (time, column) anchors, by straight-line interpolation. */
export function interpolateColumn(anchors: { t: number; col: number }[], t: number): number {
  if (t <= anchors[0].t) return anchors[0].col;
  for (let i = 1; i < anchors.length; i++) {
    const a = anchors[i - 1];
    const b = anchors[i];
    if (t <= b.t) return a.col + ((t - a.t) / Math.max(1e-6, b.t - a.t)) * (b.col - a.col);
  }
  return anchors[anchors.length - 1].col;
}

/**
 * Render tab as text, one line group per phrase. Spacing follows timing loosely: one dash per ~0.15 s of gap.
 */
export function renderTabBlocks(tab: TabNote[], opts: { phraseGap?: number; maxWidth?: number } = {}): TabBlock[] {
  const phraseGap = opts.phraseGap ?? 0.6;
  const maxWidth = opts.maxWidth ?? 64;
  const blocks: TabBlock[] = [];
  let lines: string[] = [];
  let width = 0;
  let anchors: { t: number; col: number }[] = [];
  let last: TabNote | null = null;

  const flush = () => {
    if (width > 0 && last) {
      const a = [...anchors, { t: last.end, col: width + 2 }];
      blocks.push({
        text: lines.map((l, i) => `${STRING_NAMES[5 - i]}|${l}-|`).join('\n'),
        start: a[0].t,
        end: last.end,
        firstStringLine: 0,
        column: (t) => interpolateColumn(a, t),
      });
    }
    lines = ['', '', '', '', '', ''];
    width = 0;
    anchors = [];
  };
  flush();

  tab.forEach((n, i) => {
    const prev = tab[i - 1];
    const gap = prev ? n.start - prev.start : 0;
    if (prev && (n.start - prev.end > phraseGap || width > maxWidth)) flush();
    const dashes = width === 0 ? 1 : Math.max(1, Math.min(6, Math.round(gap / 0.15)));
    const label = String(n.fret);
    for (let s = 0; s < 6; s++) {
      const stringIndex = 5 - s; // print high e on top
      lines[s] += '-'.repeat(dashes) + (stringIndex === n.string ? label : '-'.repeat(label.length));
    }
    anchors.push({ t: n.start, col: 2 + width + dashes });
    width += dashes + label.length;
    last = n;
  });
  flush();
  return blocks;
}

export function renderTab(tab: TabNote[], opts: { phraseGap?: number; maxWidth?: number } = {}): string[] {
  return renderTabBlocks(tab, opts).map((b) => b.text);
}
