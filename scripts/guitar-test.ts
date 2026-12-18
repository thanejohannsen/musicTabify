// Offline check of step 2 (tab, chord shapes, capo, loop) on a results JSON exported from the site.
// Run: npx tsx scripts/guitar-test.ts path/to/musictabify-analysis.json
import { readFileSync } from 'node:fs';
import { fretMelody, renderTab } from '../src/guitar/fretboard';
import { rankCapos, voicingsFor } from '../src/guitar/voicings';
import { chordChanges, findLoop, romanNumeral } from '../src/guitar/summary';
import type { ChordQuality, ChordSegment } from '../src/pipeline/chords';

const NAMES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];
const SHARPS = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const SUFFIX: [string, ChordQuality][] = [['maj7', 'maj7'], ['m7', 'm7'], ['sus2', 'sus2'], ['sus4', 'sus4'], ['dim', 'dim'], ['7', '7'], ['m', 'min'], ['', 'maj']];
function parse(name: string): { root: number; quality: ChordQuality | null } {
  if (name === 'N.C.') return { root: -1, quality: null };
  const m = name.match(/^([A-G][b#]?)(.*)$/)!;
  const root = Math.max(NAMES.indexOf(m[1]), SHARPS.indexOf(m[1]));
  return { root, quality: SUFFIX.find(([s]) => s === m[2])![1] };
}

const d = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const segs: ChordSegment[] = d.chords.map((c: { start: number; end: number; name: string; confidence: number }) => ({ ...c, ...parse(c.name), bass: -1 }));
const keyTonic = NAMES.indexOf(d.key.split(' ')[0]);
const key = { tonic: keyTonic, mode: d.key.split(' ')[1], confidence: 1 } as const;

const changes = chordChanges(segs);
const loop = findLoop(changes);
console.log('changes:', changes.map((c) => `${c.name}(${c.seconds.toFixed(1)}s)`).join(' → '));
console.log('loop:', loop.chords.map((c) => `${c.name} [${romanNumeral(c, key)}]`).join(' → '), '×', loop.repeats);

const capos = rankCapos(changes.map((c) => ({ root: c.root, quality: c.quality, seconds: c.seconds })));
console.log('capo ranking:', capos.slice(0, 4).map((c) => `capo ${c.capo}: ${c.score.toFixed(2)}`).join(', '));
for (const capo of [0, capos[0].capo]) {
  console.log(`-- chord shapes, capo ${capo}`);
  for (const c of [...new Map(changes.map((c) => [c.name, c])).values()]) {
    const v = voicingsFor(c.root, c.quality, capo)[0];
    console.log(`  ${c.name.padEnd(5)} ${v.frets.map((f) => (f < 0 ? 'x' : f)).join(' ')}  (${v.shape})`);
  }
}
console.log('-- vocal melody tab, no capo');
const tab = fretMelody(d.vocalMelody);
console.log(renderTab(tab).join('\n\n'));
