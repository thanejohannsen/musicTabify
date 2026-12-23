// One-off: build the instrument samples in public/instruments/ from the FluidR3_GM soundfont
// (Frank Wen, CC BY 3.0, via github.com/gleitz/midi-js-soundfonts). Keeps every 3rd semitone from C2 to C7;
// playback pitch-shifts the nearest sample. Run: node scripts/fetch-instruments.mjs [dir with *-mp3.js files]
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';

export const INSTRUMENTS = [
  'acoustic_grand_piano', 'electric_piano_1', 'drawbar_organ', 'acoustic_guitar_steel', 'electric_guitar_clean',
  'overdriven_guitar', 'string_ensemble_1', 'trumpet', 'alto_sax', 'flute', 'harmonica', 'voice_oohs',
  'lead_2_sawtooth', 'pad_2_warm',
];
const NAMES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];
const BASE = 'https://raw.githubusercontent.com/gleitz/midi-js-soundfonts/gh-pages/FluidR3_GM/';
const local = process.argv[2];

mkdirSync('public/instruments', { recursive: true });
for (const name of INSTRUMENTS) {
  const path = local && `${local}/${name}-mp3.js`;
  const js = path && existsSync(path) ? readFileSync(path, 'utf8') : await (await fetch(`${BASE}${name}-mp3.js`)).text();
  const out = {};
  for (let midi = 36; midi <= 96; midi += 3) {
    const note = `${NAMES[midi % 12]}${Math.floor(midi / 12) - 1}`;
    const m = js.match(new RegExp(`"${note}": "data:audio/mp3;base64,([^"]+)"`));
    if (m) out[midi] = m[1];
  }
  writeFileSync(`public/instruments/${name}.json`, JSON.stringify(out));
  console.log(name, Object.keys(out).length, 'notes', (JSON.stringify(out).length / 1e6).toFixed(2), 'MB');
}
