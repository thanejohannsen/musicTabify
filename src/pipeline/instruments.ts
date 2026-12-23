// Which instrument plays each part, so note playback can use a matching sound (piano for piano, harmonica for
// harmonica...). Uses Google's YAMNet sound classifier (AudioSet labels) through MediaPipe, run on each stem.

import type { AudioClassifier } from '@mediapipe/tasks-audio';

export const INSTRUMENT_IDS = [
  'acoustic_grand_piano',
  'electric_piano_1',
  'drawbar_organ',
  'acoustic_guitar_steel',
  'electric_guitar_clean',
  'overdriven_guitar',
  'string_ensemble_1',
  'trumpet',
  'alto_sax',
  'flute',
  'harmonica',
  'voice_oohs',
  'lead_2_sawtooth',
  'pad_2_warm',
] as const;
export type InstrumentId = (typeof INSTRUMENT_IDS)[number];

export const INSTRUMENT_NAMES: Record<InstrumentId, string> = {
  acoustic_grand_piano: 'Piano',
  electric_piano_1: 'Electric piano',
  drawbar_organ: 'Organ',
  acoustic_guitar_steel: 'Acoustic guitar',
  electric_guitar_clean: 'Electric guitar',
  overdriven_guitar: 'Distorted guitar',
  string_ensemble_1: 'Strings',
  trumpet: 'Brass',
  alto_sax: 'Saxophone',
  flute: 'Flute',
  harmonica: 'Harmonica',
  voice_oohs: 'Voice',
  lead_2_sawtooth: 'Synth lead',
  pad_2_warm: 'Synth pad',
};

/** Instruments whose notes keep sounding while held (the rest fade on their own like a piano or guitar). */
export const SUSTAINED: ReadonlySet<InstrumentId> = new Set([
  'drawbar_organ',
  'string_ensemble_1',
  'trumpet',
  'alto_sax',
  'flute',
  'harmonica',
  'voice_oohs',
  'lead_2_sawtooth',
  'pad_2_warm',
]);

// YAMNet / AudioSet label -> our instrument.
const LABELS: Record<string, InstrumentId> = {
  Piano: 'acoustic_grand_piano',
  'Keyboard (musical)': 'acoustic_grand_piano',
  Harpsichord: 'acoustic_grand_piano',
  'Electric piano': 'electric_piano_1',
  Vibraphone: 'electric_piano_1',
  'Marimba, xylophone': 'electric_piano_1',
  Organ: 'drawbar_organ',
  'Electronic organ': 'drawbar_organ',
  'Hammond organ': 'drawbar_organ',
  Synthesizer: 'lead_2_sawtooth',
  Sampler: 'lead_2_sawtooth',
  Guitar: 'electric_guitar_clean',
  'Electric guitar': 'electric_guitar_clean',
  'Plucked string instrument': 'acoustic_guitar_steel',
  'Acoustic guitar': 'acoustic_guitar_steel',
  'Steel guitar, slide guitar': 'acoustic_guitar_steel',
  Strum: 'acoustic_guitar_steel',
  Banjo: 'acoustic_guitar_steel',
  Mandolin: 'acoustic_guitar_steel',
  Ukulele: 'acoustic_guitar_steel',
  Distortion: 'overdriven_guitar',
  Harmonica: 'harmonica',
  Accordion: 'harmonica',
  Orchestra: 'string_ensemble_1',
  'Bowed string instrument': 'string_ensemble_1',
  'String section': 'string_ensemble_1',
  'Violin, fiddle': 'string_ensemble_1',
  Cello: 'string_ensemble_1',
  'Brass instrument': 'trumpet',
  'French horn': 'trumpet',
  Trumpet: 'trumpet',
  Trombone: 'trumpet',
  Saxophone: 'alto_sax',
  'Wind instrument, woodwind instrument': 'flute',
  Flute: 'flute',
  Clarinet: 'flute',
  Whistling: 'flute',
  Singing: 'voice_oohs',
  'Male singing': 'voice_oohs',
  'Female singing': 'voice_oohs',
  'Child singing': 'voice_oohs',
  'Synthetic singing': 'voice_oohs',
  Choir: 'voice_oohs',
  Rapping: 'voice_oohs',
  Humming: 'voice_oohs',
  Speech: 'voice_oohs',
};

export interface InstrumentSpan {
  start: number;
  end: number;
  id: InstrumentId;
}

export interface Instruments {
  /** Instrument over time for the vocal part (the vocal stem can also hold harmonica, sax, a synth lead...). */
  vocal: InstrumentSpan[];
  /** Instrument over time for the instrumental top line. */
  other: InstrumentSpan[];
  /** Instrument to play the chords with. */
  chords: InstrumentId;
}

let classifier: Promise<AudioClassifier> | null = null;

function getClassifier(): Promise<AudioClassifier> {
  classifier ??= (async () => {
    const { AudioClassifier, FilesetResolver } = await import('@mediapipe/tasks-audio');
    const base = import.meta.env.BASE_URL;
    const fileset = await FilesetResolver.forAudioTasks(`${base}mediapipe`);
    return AudioClassifier.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: `${base}models/yamnet/yamnet.tflite` },
      maxResults: -1,
    });
  })();
  classifier.catch(() => (classifier = null));
  return classifier;
}

/** Per-window instrument scores for one signal. */
async function windows(x: Float32Array, sr: number): Promise<{ t: number; scores: Map<InstrumentId, number> }[]> {
  const c = await getClassifier();
  const results = c.classify(x, sr);
  return results.map((r, i) => {
    const scores = new Map<InstrumentId, number>();
    for (const cat of r.classifications[0]?.categories ?? []) {
      const id = LABELS[cat.categoryName];
      if (id) scores.set(id, Math.max(scores.get(id) ?? 0, cat.score));
    }
    return { t: (r.timestampMs ?? i * 975) / 1000, scores };
  });
}

function best(scores: Map<InstrumentId, number>, exclude?: InstrumentId): InstrumentId | null {
  let id: InstrumentId | null = null;
  let top = 0.04; // below this, nothing recognisable is playing
  for (const [k, v] of scores) if (k !== exclude && v > top) [id, top] = [k, v];
  return id;
}

/** Turn per-window guesses into spans, filling gaps and ignoring one-window flickers. */
function toSpans(ws: { t: number; scores: Map<InstrumentId, number> }[], duration: number, fallback: InstrumentId): InstrumentSpan[] {
  let ids = ws.map((w) => best(w.scores));
  // Majority of each window and its neighbours.
  ids = ids.map((id, i) => {
    const near = [ids[i - 1], id, ids[i + 1]].filter(Boolean) as InstrumentId[];
    const count = (x: InstrumentId) => near.filter((n) => n === x).length;
    return near.sort((a, b) => count(b) - count(a))[0] ?? null;
  });
  const first = ids.find(Boolean) ?? fallback;
  const spans: InstrumentSpan[] = [];
  let cur: InstrumentId = first;
  ws.forEach((w, i) => {
    const id = ids[i] ?? cur;
    const last = spans[spans.length - 1];
    if (last && last.id === id) return;
    if (last) last.end = w.t;
    spans.push({ start: spans.length ? w.t : 0, end: duration, id });
    cur = id;
  });
  if (spans.length === 0) spans.push({ start: 0, end: duration, id: fallback });
  spans[spans.length - 1].end = duration;
  return spans;
}

/** Recognise the instruments in the vocal and "other" stems (mono, any sample rate). */
export async function detectInstruments(
  vocals: Float32Array,
  other: Float32Array,
  sr: number,
  split: boolean,
  /** The full instrumental, when `other` is only the lead part (guitar and piano split off). */
  accompaniment?: Float32Array,
): Promise<Instruments> {
  const duration = other.length / sr;
  const v = await windows(vocals, sr);
  const o = split ? await windows(other, sr) : v;
  const acc = accompaniment ? await windows(accompaniment, sr) : o;
  // Whole-clip winner for the chords, leaving out the voice (it's never the chord instrument).
  const total = new Map<InstrumentId, number>();
  for (const w of acc) for (const [k, s] of w.scores) total.set(k, (total.get(k) ?? 0) + s);
  let chords = best(total, 'voice_oohs') ?? 'acoustic_grand_piano';
  if (chords === 'lead_2_sawtooth') chords = 'pad_2_warm';
  // Without a split, the "other" part is the whole mix: don't let the singer's voice play the instrumental line.
  const otherSpans = toSpans(o, duration, chords).map((s) => (s.id === 'voice_oohs' ? { ...s, id: chords } : s));
  return { vocal: toSpans(v, duration, 'voice_oohs'), other: otherSpans, chords };
}

export function instrumentAt(spans: InstrumentSpan[], t: number): InstrumentId {
  return (spans.find((s) => t >= s.start && t < s.end) ?? spans[spans.length - 1]).id;
}
