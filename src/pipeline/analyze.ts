// Orchestrates the whole pipeline in the browser: decode -> separate (worker) -> melody -> chords.

import { BasicPitch } from '@spotify/basic-pitch';
import { detectChords, type ChordAnalysis } from './chords';
import { melodyPitchClasses, toMonophonic, transcribePolyphonic, BASIC_PITCH_SAMPLE_RATE, type MelodyNote } from './melody';
import { resample, rms, toMono } from './dsp';
import { serverSeparate } from './server';
import { analyzeRhythm, type Rhythm } from './rhythm';
import { estimateTuning, retune, timeScale } from './tuning';
import { detectInstruments, type Instruments } from './instruments';
import { timedChords } from '../guitar/chart';
import { STEM_NAMES, type Stem, type StemName, type WorkerRequest, type WorkerResponse } from './protocol';

export const ANALYSIS_SAMPLE_RATE = 44100;

export interface Clip {
  left: Float32Array;
  right: Float32Array;
  sampleRate: number;
  /** Where the clip starts in the original file, seconds. */
  offset: number;
  duration: number;
  fileDuration: number;
}

export type Stage = 'decode' | 'download' | 'load' | 'separate' | 'resample' | 'melody' | 'chords' | 'rhythm' | 'instruments';

export interface ProgressEvent {
  stage: Stage;
  value: number;
  detail?: string;
}

export interface AnalysisResult {
  clip: Clip;
  stems: Record<StemName, Stem>;
  /** Loudness of each stem relative to the loudest one, 0..1. */
  stemLevels: Record<StemName, number>;
  vocalMelody: MelodyNote[];
  /** Highest notes of the instrumental: useful when the hook is a synth lead, not a voice. */
  instrumentalTopLine: MelodyNote[];
  chords: ChordAnalysis;
  /** Tempo, beats and bar lines. Missing on results saved before beat detection existed (see rhythmFor). */
  rhythm?: Rhythm | null;
  /** How far the recording sits from A = 440 tuning, in cents (notes and chords are already corrected for it). */
  tuningCents?: number;
  /** Which instrument plays each part, for note playback. Missing on older saves (see instrumentsFor). */
  instruments?: Instruments | null;
  /** Why instrument recognition failed, if it did (shown in the export to help debugging). */
  instrumentsError?: string;
  backend: string;
  timings: Record<string, number>;
}

/**
 * Decode any audio or video file the browser understands (MP3, WAV, M4A, AAC, FLAC, OGG, and the audio track
 * of MP4 / MOV videos such as iPhone screen recordings) into a 44.1 kHz buffer.
 */
export async function decodeFile(file: Blob): Promise<AudioBuffer> {
  const bytes = await file.arrayBuffer();
  const ctx = new OfflineAudioContext(2, 1, ANALYSIS_SAMPLE_RATE);
  try {
    return await ctx.decodeAudioData(bytes);
  } catch {
    throw new Error(
      "Couldn't find any audio in that file. Audio files (MP3, M4A, WAV…) and videos with sound (MP4, MOV) both work; " +
        'if this is a video, check that it actually has sound.',
    );
  }
}

/** Cut the part to analyse out of a decoded file. */
export function clipFrom(buf: AudioBuffer, offset: number, maxDuration: number): Clip {
  const fileDuration = buf.duration;
  const start = Math.max(0, Math.min(offset, Math.max(0, fileDuration - 1)));
  const s0 = Math.floor(start * buf.sampleRate);
  const s1 = Math.min(buf.length, s0 + Math.floor(maxDuration * buf.sampleRate));
  const left = buf.getChannelData(0).slice(s0, s1);
  const right = (buf.numberOfChannels > 1 ? buf.getChannelData(1) : buf.getChannelData(0)).slice(s0, s1);
  return { left, right, sampleRate: buf.sampleRate, offset: start, duration: (s1 - s0) / buf.sampleRate, fileDuration };
}

/** True if a clip is effectively silent (e.g. a screen recording of an app that blocks audio capture). */
export function isSilent(clip: Clip): boolean {
  let peak = 0;
  for (let i = 0; i < clip.left.length; i++) peak = Math.max(peak, Math.abs(clip.left[i]), Math.abs(clip.right[i]));
  return peak < 1e-3;
}

export class Analyzer {
  private worker: Worker | null = null;
  private basicPitch: BasicPitch | null = null;

  private getWorker(): Worker {
    this.worker ??= new Worker(new URL('./separate.worker.ts', import.meta.url), { type: 'module' });
    return this.worker;
  }

  private getBasicPitch(): BasicPitch {
    this.basicPitch ??= new BasicPitch(`${import.meta.env.BASE_URL}models/basic-pitch/model.json`);
    return this.basicPitch;
  }

  private separate(clip: Clip, lowMemory: boolean, onProgress: (e: ProgressEvent) => void, onLog: (m: string) => void) {
    const worker = this.getWorker();
    return new Promise<Extract<WorkerResponse, { type: 'result' }>>((resolve, reject) => {
      worker.onmessage = (e: MessageEvent<WorkerResponse>) => {
        const msg = e.data;
        if (msg.type === 'progress') onProgress({ stage: msg.stage, value: msg.value, detail: msg.detail });
        else if (msg.type === 'log') onLog(msg.message);
        else if (msg.type === 'result') resolve(msg);
        else if (msg.type === 'error') reject(new Error(msg.message));
      };
      worker.onerror = (e) => reject(new Error(e.message || 'Separation worker crashed'));
      // Send copies so the clip stays playable on the main thread.
      const left = clip.left.slice();
      const right = clip.right.slice();
      const req: WorkerRequest = { type: 'separate', left, right, lowMemory };
      worker.postMessage(req, [left.buffer, right.buffer]);
    });
  }

  /** Fallback when the separation model can't run: analyse the full mix as if it were every stem. */
  private fakeSeparation(clip: Clip): Extract<WorkerResponse, { type: 'result' }> {
    const mono = resample(toMono(clip.left, clip.right), clip.sampleRate, BASIC_PITCH_SAMPLE_RATE);
    const silent = { left: new Float32Array(clip.left.length), right: new Float32Array(clip.left.length) };
    const full = { left: clip.left, right: clip.right };
    return {
      type: 'result',
      backend: 'none (not split)',
      seconds: 0,
      stems: { vocals: full, other: full, bass: full, drums: silent },
      mono22k: { vocals: mono, other: mono, bass: mono, drums: new Float32Array(mono.length) },
    };
  }

  async analyze(
    clip: Clip,
    opts: { lowMemory?: boolean; skipSeparation?: boolean; useServer?: boolean },
    onProgress: (e: ProgressEvent) => void,
    onLog: (m: string) => void = () => {},
  ): Promise<AnalysisResult> {
    const timings: Record<string, number> = {};
    let t = performance.now();
    const sep = opts.skipSeparation
      ? this.fakeSeparation(clip)
      : opts.useServer
        ? await serverSeparate(clip, onProgress, onLog)
        : await this.separate(clip, opts.lowMemory ?? false, onProgress, onLog);
    timings.separation = sep.seconds;
    timings.separationTotal = (performance.now() - t) / 1000;

    const levels = {} as Record<StemName, number>;
    for (const name of STEM_NAMES) levels[name] = rms(sep.mono22k[name]);
    const maxLevel = Math.max(...Object.values(levels), 1e-9);
    for (const name of STEM_NAMES) levels[name] /= maxLevel;

    // Old recordings are often a little sharp or flat; pull them back to standard pitch for note and chord
    // detection, then map the times back (the shift stretches time by the same tiny ratio).
    const tuning = estimateTuning([sep.mono22k.other, sep.mono22k.vocals], BASIC_PITCH_SAMPLE_RATE);
    const tuningCents = Math.abs(tuning.cents) >= 10 && tuning.strength >= 0.2 ? tuning.cents : 0;
    const pitched = { ...sep.mono22k };
    // Use the lead part only when something is actually playing in it; otherwise the top line is the guitar/piano.
    let leadPitched = sep.lead && rms(sep.lead) >= 0.2 * rms(sep.mono22k.other) ? sep.lead : undefined;
    if (sep.lead && !leadPitched) onLog('No separate lead instrument found; using the whole instrumental for the top line.');
    if (tuningCents) {
      onLog(`Recording is ${tuningCents.toFixed(0)} cents off A440; correcting before note and chord detection.`);
      for (const name of ['vocals', 'other', 'bass'] as const) pitched[name] = retune(sep.mono22k[name], BASIC_PITCH_SAMPLE_RATE, tuningCents);
      if (leadPitched) leadPitched = retune(leadPitched, BASIC_PITCH_SAMPLE_RATE, tuningCents);
    }
    const scale = timeScale(tuningCents);
    const rescale = <T extends { start: number; end: number }>(xs: T[]) => xs.map((x) => ({ ...x, start: x.start * scale, end: x.end * scale }));

    t = performance.now();
    const bp = this.getBasicPitch();
    onProgress({ stage: 'melody', value: 0, detail: 'vocals' });
    // Without separation the bass is still in the mix, so stay above it (roughly C3 and up).
    const vocalMinFreq = opts.skipSeparation ? 130 : 70;
    const vocalNotes = await transcribePolyphonic(bp, pitched.vocals, { minFreq: vocalMinFreq, maxFreq: 1400, minNoteSeconds: 0.1 }, (p) =>
      onProgress({ stage: 'melody', value: p * 0.5, detail: 'vocals' }),
    );
    const vocalMelody = rescale(toMonophonic(vocalNotes, 'loudest'));
    // The top line comes from the lead part when the split kept guitar and piano apart (6-stem server split).
    const otherNotes = await transcribePolyphonic(bp, leadPitched ?? pitched.other, { minFreq: 100, maxFreq: 2000, minNoteSeconds: 0.1 }, (p) =>
      onProgress({ stage: 'melody', value: 0.5 + p * 0.5, detail: 'instrumental' }),
    );
    const instrumentalTopLine = rescale(toMonophonic(otherNotes, 'highest'));
    timings.melody = (performance.now() - t) / 1000;

    t = performance.now();
    onProgress({ stage: 'chords', value: 0 });
    await new Promise((r) => setTimeout(r, 0));
    const rawChords = detectChords(pitched.other, pitched.bass, {
      sampleRate: BASIC_PITCH_SAMPLE_RATE,
      keyHint: levels.vocals > 0.15 ? melodyPitchClasses(vocalMelody) : undefined,
    });
    const chords = { ...rawChords, segments: rescale(rawChords.segments), frameTimes: rawChords.frameTimes.map((x) => x * scale) };
    onProgress({ stage: 'chords', value: 1 });
    timings.chords = (performance.now() - t) / 1000;

    t = performance.now();
    onProgress({ stage: 'rhythm', value: 0 });
    await new Promise((r) => setTimeout(r, 0));
    const rhythm = rhythmFromMono(sep.mono22k.drums, sep.mono22k.other, chords, opts.skipSeparation ? sep.mono22k.other : undefined);
    onProgress({ stage: 'rhythm', value: 1 });
    timings.rhythm = (performance.now() - t) / 1000;

    t = performance.now();
    onProgress({ stage: 'instruments', value: 0 });
    let instruments: Instruments | null = null;
    let instrumentsError: string | undefined;
    try {
      instruments = await detectInstruments(sep.mono22k.vocals, sep.lead ?? sep.mono22k.other, BASIC_PITCH_SAMPLE_RATE, !opts.skipSeparation, sep.lead ? sep.mono22k.other : undefined);
    } catch (e) {
      instrumentsError = describeError(e);
      onLog(`Couldn't recognise the instruments (${instrumentsError}); playback will use default sounds.`);
    }
    onProgress({ stage: 'instruments', value: 1 });
    timings.instruments = (performance.now() - t) / 1000;

    return {
      clip,
      stems: sep.stems,
      stemLevels: levels,
      vocalMelody,
      instrumentalTopLine,
      chords,
      rhythm,
      tuningCents,
      instruments,
      instrumentsError,
      backend: sep.backend,
      timings,
    };
  }
}

function rhythmFromMono(drums: Float32Array, other: Float32Array, chords: ChordAnalysis, mix?: Float32Array): Rhythm | null {
  const changes = timedChords(chords.segments).map((c) => c.start);
  return analyzeRhythm(drums, other, BASIC_PITCH_SAMPLE_RATE, changes, mix);
}

/** Rhythm for a result, working it out from the stems for results saved before beat detection was added. */
export function rhythmFor(result: AnalysisResult): Rhythm | null {
  if (result.rhythm !== undefined) return result.rhythm;
  const sr = result.clip.sampleRate;
  const mono = (s: Stem) => resample(toMono(s.left, s.right), sr, BASIC_PITCH_SAMPLE_RATE);
  const split = !result.backend.startsWith('none');
  const other = mono(result.stems.other);
  const drums = split ? mono(result.stems.drums) : new Float32Array(other.length);
  return rhythmFromMono(drums, other, result.chords, split ? undefined : other);
}

/** Instruments for a result, recognising them from the stems for results saved before this existed. */
export async function instrumentsFor(result: AnalysisResult): Promise<Instruments | null> {
  if (result.instruments !== undefined) return result.instruments;
  const sr = result.clip.sampleRate;
  const mono = (s: Stem) => toMono(s.left, s.right);
  const split = !result.backend.startsWith('none');
  try {
    result.instruments = await detectInstruments(mono(result.stems.vocals), mono(result.stems.other), sr, split);
  } catch (e) {
    result.instruments = null;
    result.instrumentsError = describeError(e);
  }
  return result.instruments;
}

/** A readable message for anything thrown, including DOM Events (a failed script load throws one). */
function describeError(e: unknown): string {
  if (e instanceof Error) return `${e.name}: ${e.message}`;
  if (typeof Event !== 'undefined' && e instanceof Event) {
    const src = (e.target as HTMLScriptElement | null)?.src;
    return `${e.type} event${src ? ` loading ${src}` : ''}`;
  }
  return String(e);
}
