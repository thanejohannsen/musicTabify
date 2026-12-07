// Offline check of the chord + melody stages on a synthetic clip with known answers.
// Run: npx tsx scripts/synth-test.ts
import * as tf from '@tensorflow/tfjs';
import { readFileSync } from 'node:fs';
import { BasicPitch } from '@spotify/basic-pitch';
import { detectChords, chordVocabulary } from '../src/pipeline/chords';
import { transcribePolyphonic, toMonophonic, melodyPitchClasses, BASIC_PITCH_SAMPLE_RATE } from '../src/pipeline/melody';
import { keyName, midiToName } from '../src/pipeline/music';
import { resample } from '../src/pipeline/dsp';

const SR = 44100;
const DUR = 16;
const n = SR * DUR;
const hz = (m: number) => 440 * 2 ** ((m - 69) / 12);

// Am F C G twice, 2 s each.
const prog: [string, number[], number][] = [
  ['Am', [57, 60, 64, 69], 45], ['F', [57, 60, 65, 69], 41], ['C', [55, 60, 64, 67], 48], ['G', [55, 59, 62, 67], 43],
];
const other = new Float32Array(n), bass = new Float32Array(n), vocals = new Float32Array(n);
for (let c = 0; c < 8; c++) {
  const [, notes, root] = prog[c % 4];
  const s0 = c * 2 * SR;
  for (let i = 0; i < 2 * SR; i++) {
    const t = i / SR;
    const env = Math.min(1, t / 0.02) * Math.min(1, (2 - t) / 0.05);
    let v = 0;
    for (const m of notes) for (let h = 1; h <= 6; h++) v += Math.sin(2 * Math.PI * hz(m) * h * t * 1.001) / h;
    other[s0 + i] += 0.03 * env * v;
    const pump = 0.6 + 0.4 * Math.min(1, ((t % 0.5) / 0.15)); // sidechain-style pumping
    bass[s0 + i] += 0.25 * env * pump * (Math.sin(2 * Math.PI * hz(root) * t) + 0.3 * Math.sin(4 * Math.PI * hz(root) * t));
  }
}
// Melody: A minor phrase, 0.5 s notes with vibrato.
const mel = [69, 72, 71, 69, 67, 69, 72, 76, 74, 72, 71, 72, 69, 67, 64, 67, 69, 72, 71, 69, 67, 69, 72, 76, 74, 72, 71, 72, 69, 69, 67, 69];
mel.forEach((m, k) => {
  const s0 = Math.round(k * 0.5 * SR);
  let phase = 0;
  for (let i = 0; i < 0.45 * SR; i++) {
    const t = i / SR;
    const f = hz(m) * 2 ** ((20 * Math.sin(2 * Math.PI * 5 * t)) / 1200);
    phase += (2 * Math.PI * f) / SR;
    const env = Math.min(1, t / 0.02) * Math.min(1, (0.45 - t) / 0.03);
    vocals[s0 + i] += 0.2 * env * (Math.sin(phase) + 0.5 * Math.sin(2 * phase) + 0.25 * Math.sin(3 * phase));
  }
});

async function main() {
  const t0 = Date.now();
  const other22 = resample(other, SR, BASIC_PITCH_SAMPLE_RATE);
  const bass22 = resample(bass, SR, BASIC_PITCH_SAMPLE_RATE);
  const vocals22 = resample(vocals, SR, BASIC_PITCH_SAMPLE_RATE);
  console.log(`resample: ${Date.now() - t0} ms`);

  const dir = 'node_modules/@spotify/basic-pitch/model/';
  const json = JSON.parse(readFileSync(dir + 'model.json', 'utf8'));
  const bin = readFileSync(dir + json.weightsManifest[0].paths[0]);
  const model = tf.loadGraphModel({
    load: async () => ({
      modelTopology: json.modelTopology,
      weightSpecs: json.weightsManifest[0].weights,
      weightData: bin.buffer.slice(bin.byteOffset, bin.byteOffset + bin.byteLength),
      format: json.format, generatedBy: json.generatedBy, convertedBy: json.convertedBy,
      signature: json.signature, userDefinedMetadata: json.userDefinedMetadata,
    }),
  });
  const bp = new BasicPitch(model);
  const t1 = Date.now();
  const poly = await transcribePolyphonic(bp, vocals22, { minFreq: 70, maxFreq: 1500 });
  const melody = toMonophonic(poly, 'loudest');
  console.log(`melody: ${Date.now() - t1} ms, ${poly.length} raw notes -> ${melody.length} melody notes (expected ${mel.length})`);
  const got = melody.map((m) => m.midi);
  let hits = 0;
  mel.forEach((m, k) => { if (melody.some((x) => x.midi === m && Math.abs(x.start - k * 0.5) < 0.12)) hits++; });
  console.log(`melody note accuracy: ${hits}/${mel.length}`);
  console.log('  got :', got.map((m) => midiToName(m)).join(' '));
  console.log('  want:', mel.map((m) => midiToName(m)).join(' '));

  const t2 = Date.now();
  const chords = detectChords(other22, bass22, { sampleRate: BASIC_PITCH_SAMPLE_RATE, keyHint: melodyPitchClasses(melody) });
  console.log(`chords: ${Date.now() - t2} ms, key = ${chords.key ? keyName(chords.key) : '?'}`);
  for (const s of chords.segments) console.log(`  ${s.start.toFixed(2)}-${s.end.toFixed(2)}  ${s.name}  (conf ${s.confidence.toFixed(2)})`);
  console.log('vocabulary:', chordVocabulary(chords.segments).join(' '));
}
main();
