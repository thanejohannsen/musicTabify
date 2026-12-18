// Offline check of the looper chart on an exported results JSON, with an assumed tempo.
// Run: npx tsx scripts/chart-test.ts path/to/musictabify-analysis.json [bpm] [firstBeat]
import { readFileSync } from 'node:fs';
import { fretMelody } from '../src/guitar/fretboard';
import { chartBars, findBarLoop, renderBarTab, timedChords, beatsLabel, suggestStrum } from '../src/guitar/chart';
import { alignBars, type Rhythm } from '../src/pipeline/rhythm';
import type { ChordQuality, ChordSegment } from '../src/pipeline/chords';

const NAMES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];
const SUFFIX: [string, ChordQuality][] = [['maj7', 'maj7'], ['m7', 'm7'], ['sus2', 'sus2'], ['sus4', 'sus4'], ['dim', 'dim'], ['7', '7'], ['m', 'min'], ['', 'maj']];
function parse(name: string) {
  if (name === 'N.C.') return { root: -1, quality: null };
  const m = name.match(/^([A-G][b#]?)(.*)$/)!;
  return { root: NAMES.indexOf(m[1]), quality: SUFFIX.find(([s]) => s === m[2])![1] };
}
const d = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const bpm = Number(process.argv[3] ?? 124);
const segs: ChordSegment[] = d.chords.map((c: { start: number; end: number; name: string }) => ({ ...c, ...parse(c.name), bass: -1, confidence: 1 }));
const chords = timedChords(segs);
let r: Rhythm = { bpm, beat: 60 / bpm, firstBeat: Number(process.argv[4] ?? 0), downbeat: 0, confidence: 1 };
r = alignBars(r, chords.map((c) => c.start));
const bars = chartBars(chords, r, d.clip.duration);
console.log('bars:', bars.map((b) => b.halves.map((h) => h?.name ?? '-').join('/')).join(' | '));
const loop = findBarLoop(bars)!;
console.log(`loop: ${loop.length} bars from bar ${loop.start + 1}, x${loop.repeats}:`, loop.runs.map((x) => `${x.chord?.name ?? 'N.C.'} ${beatsLabel(x.beats)}`).join(', '));
console.log('strum:', suggestStrum({ onBeat: 0.1, offBeat: 0.5, density: 0.1 }).name);
const tab = fretMelody(d.vocalMelody, { capo: 4 });
const { blocks, dropped } = renderBarTab(tab, bars, r);
console.log(blocks.slice(0, 3).join('\n\n'), '\n…dropped', dropped, 'of', tab.length);
console.log(r, bars.slice(0, 3).map((b) => [b.start.toFixed(2), b.end.toFixed(2)]));
