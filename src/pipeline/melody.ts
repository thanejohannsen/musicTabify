// Melody transcription with Spotify's Basic Pitch, reduced to a single melodic line.

import {
  BasicPitch,
  addPitchBendsToNoteEvents,
  noteFramesToTime,
  outputToNotesPoly,
  type NoteEventTime,
} from '@spotify/basic-pitch';

export const BASIC_PITCH_SAMPLE_RATE = 22050;

export interface MelodyNote {
  start: number;
  end: number;
  midi: number;
  /** 0..1 loudness estimate from the model. */
  amplitude: number;
}

export interface TranscribeOptions {
  /** 'loudest' suits vocals; 'highest' picks the top line out of chords. */
  pick?: 'loudest' | 'highest';
  minFreq?: number;
  maxFreq?: number;
  onsetThreshold?: number;
  frameThreshold?: number;
  /** Shortest note to keep, seconds. */
  minNoteSeconds?: number;
}

/** Run Basic Pitch on mono 22.05 kHz audio and return its raw polyphonic notes. */
export async function transcribePolyphonic(
  model: BasicPitch,
  audio22k: Float32Array,
  opts: TranscribeOptions,
  onProgress?: (p: number) => void,
): Promise<NoteEventTime[]> {
  const frames: number[][] = [];
  const onsets: number[][] = [];
  const contours: number[][] = [];
  await model.evaluateModel(
    audio22k,
    (f, o, c) => {
      frames.push(...f);
      onsets.push(...o);
      contours.push(...c);
    },
    (p) => onProgress?.(p),
  );
  onProgress?.(1);
  const minNoteFrames = Math.max(3, Math.round((opts.minNoteSeconds ?? 0.1) * (BASIC_PITCH_SAMPLE_RATE / 256)));
  return noteFramesToTime(
    addPitchBendsToNoteEvents(
      contours,
      outputToNotesPoly(
        frames,
        onsets,
        opts.onsetThreshold ?? 0.5,
        opts.frameThreshold ?? 0.3,
        minNoteFrames,
        true,
        opts.maxFreq ?? null,
        opts.minFreq ?? null,
      ),
    ),
  );
}

/**
 * Reduce overlapping notes to one line: at each 10 ms step keep the loudest (or highest) sounding note,
 * then merge runs of the same pitch and drop blips.
 */
export function toMonophonic(notes: NoteEventTime[], pick: 'loudest' | 'highest' = 'loudest', minNoteSeconds = 0.08): MelodyNote[] {
  if (notes.length === 0) return [];
  const step = 0.01;
  const endTime = Math.max(...notes.map((n) => n.startTimeSeconds + n.durationSeconds));
  const nSteps = Math.ceil(endTime / step) + 1;
  const chosen = new Int32Array(nSteps).fill(-1);
  const chosenAmp = new Float32Array(nSteps);

  notes.forEach((n, idx) => {
    const a = Math.floor(n.startTimeSeconds / step);
    const b = Math.ceil((n.startTimeSeconds + n.durationSeconds) / step);
    for (let t = a; t < b && t < nSteps; t++) {
      const cur = chosen[t];
      let better: boolean;
      if (cur < 0) better = true;
      else if (pick === 'highest') better = n.pitchMidi > notes[cur].pitchMidi;
      else better = n.amplitude > chosenAmp[t];
      if (better) {
        chosen[t] = idx;
        chosenAmp[t] = n.amplitude;
      }
    }
  });

  const out: MelodyNote[] = [];
  const pitchAt = (i: number) => (chosen[i] < 0 ? -1 : notes[chosen[i]].pitchMidi);
  let runStart = 0;
  for (let t = 1; t <= nSteps; t++) {
    // A note ends when the pitch changes, or when the same pitch is sung again (a new onset).
    const reattack =
      t < nSteps && chosen[t] >= 0 && chosen[t] !== chosen[t - 1] && Math.floor(notes[chosen[t]].startTimeSeconds / step) === t;
    if (t < nSteps && pitchAt(t) === pitchAt(runStart) && !reattack) continue;
    const midi = pitchAt(runStart);
    if (midi >= 0) {
      let amp = 0;
      for (let i = runStart; i < t; i++) amp = Math.max(amp, chosenAmp[i]);
      out.push({ start: runStart * step, end: t * step, midi, amplitude: amp });
    }
    runStart = t;
  }

  // Drop very short notes, then merge same-pitch notes separated by tiny gaps.
  const kept = out.filter((n) => n.end - n.start >= minNoteSeconds);
  const merged: MelodyNote[] = [];
  for (const n of kept) {
    const prev = merged[merged.length - 1];
    const gap = prev ? n.start - prev.end : 0;
    // A gap of exactly zero is a deliberate re-attack, so keep those notes separate.
    if (prev && prev.midi === n.midi && gap > 0.005 && gap < 0.03) {
      prev.end = n.end;
      prev.amplitude = Math.max(prev.amplitude, n.amplitude);
    } else merged.push({ ...n });
  }
  return merged;
}

/** Pitch-class histogram weighted by note duration, used as a key hint. */
export function melodyPitchClasses(notes: MelodyNote[]): number[] {
  const h = new Array(12).fill(0);
  for (const n of notes) h[n.midi % 12] += n.end - n.start;
  return h;
}
