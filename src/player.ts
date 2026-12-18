// Plays the detected notes and chords with simple Web Audio synths, optionally over the original clip,
// so you can hear whether the transcription matches the song.

import type { ChordQuality, ChordSegment } from './pipeline/chords';
import type { MelodyNote } from './pipeline/melody';

export type Mix = 'notes' | 'both' | 'original';

export interface PlayParts {
  vocal: boolean;
  top: boolean;
  chords: boolean;
}

const INTERVALS: Record<ChordQuality, number[]> = {
  maj: [0, 4, 7],
  min: [0, 3, 7],
  '7': [0, 4, 7, 10],
  maj7: [0, 4, 7, 11],
  m7: [0, 3, 7, 10],
  sus2: [0, 2, 7],
  sus4: [0, 5, 7],
  dim: [0, 3, 6],
};

/** Volume of the original under the notes in "both" mode, so wrong notes stick out. */
const ORIGINAL_UNDER = 0.35;

const hz = (midi: number) => 440 * 2 ** ((midi - 69) / 12);

export class NotePlayer {
  private ctx: AudioContext;
  private audio: HTMLAudioElement;
  private master: GainNode;
  private notesBus: GainNode;
  private origBus: GainNode;
  private voices: AudioScheduledSourceNode[] = [];
  private t0 = 0;
  private from = 0;
  private speed = 1;
  private mix: Mix = 'both';
  playing = false;
  /** True while play() waits for the original to start, so the position doesn't read as stopped. */
  private starting = false;
  private token = 0;

  private vocal: MelodyNote[];
  private top: MelodyNote[];
  private chords: ChordSegment[];

  constructor(originalUrl: string, vocal: MelodyNote[], top: MelodyNote[], chords: ChordSegment[]) {
    this.vocal = vocal;
    this.top = top;
    this.chords = chords;
    this.ctx = new AudioContext();
    this.master = new GainNode(this.ctx, { gain: 0.8 });
    this.master.connect(this.ctx.destination);
    this.notesBus = new GainNode(this.ctx);
    this.notesBus.connect(this.master);
    this.origBus = new GainNode(this.ctx);
    this.origBus.connect(this.master);
    this.audio = new Audio(originalUrl);
    this.audio.preload = 'auto';
    this.audio.preservesPitch = true; // slowed-down playback keeps the original pitch
    this.ctx.createMediaElementSource(this.audio).connect(this.origBus);
    this.applyMix();
  }

  /** Current position in clip seconds, or null when stopped. */
  position(): number | null {
    if (this.starting) return this.from;
    return this.playing ? this.from + (this.ctx.currentTime - this.t0) * this.speed : null;
  }

  setVolume(v: number) {
    this.master.gain.setTargetAtTime(v, this.ctx.currentTime, 0.02);
  }

  setMix(mix: Mix) {
    this.mix = mix;
    this.applyMix();
  }

  private applyMix() {
    const now = this.ctx.currentTime;
    this.notesBus.gain.setTargetAtTime(this.mix === 'original' ? 0 : 1, now, 0.02);
    this.origBus.gain.setTargetAtTime(this.mix === 'notes' ? 0 : this.mix === 'both' ? ORIGINAL_UNDER : 1, now, 0.02);
  }

  /** Start playing from `from` seconds into the clip. Call from a click so browsers allow sound. */
  async play(from: number, speed: number, parts: PlayParts) {
    this.stop();
    const token = this.token;
    this.starting = true;
    const resumed = this.ctx.resume();
    this.from = from;
    this.speed = speed;
    this.audio.playbackRate = speed;
    this.audio.currentTime = from;
    try {
      await Promise.all([resumed, this.audio.play()]);
    } catch {
      await resumed; // the notes still play if the original can't
    }
    if (token !== this.token) return; // stopped or restarted while waiting
    // Line the notes up with wherever the original actually is now.
    this.from = this.audio.paused ? from : this.audio.currentTime;
    this.t0 = this.ctx.currentTime + 0.05;
    this.starting = false;
    this.playing = true;
    if (parts.vocal) for (const n of this.vocal) this.scheduleNote(n, 'vocal');
    if (parts.top) for (const n of this.top) this.scheduleNote(n, 'top');
    if (parts.chords) for (const c of this.chords) this.scheduleChord(c);
  }

  stop() {
    this.playing = false;
    this.starting = false;
    this.token++;
    this.audio.pause();
    for (const v of this.voices) {
      try {
        v.stop();
      } catch {
        /* not started yet */
      }
      v.disconnect();
    }
    this.voices = [];
  }

  dispose() {
    this.stop();
    this.audio.removeAttribute('src');
    this.ctx.close().catch(() => {});
  }

  /** Map clip time to context time; returns null if it's before the start point. */
  private when(t: number) {
    return this.t0 + (t - this.from) / this.speed;
  }

  private scheduleNote(n: MelodyNote, kind: 'vocal' | 'top') {
    if (n.end <= this.from) return;
    const start = this.when(Math.max(n.start, this.from));
    const end = this.when(n.end);
    const peak = kind === 'vocal' ? 0.22 : 0.09;
    this.tone(hz(n.midi), start, end, {
      type: kind === 'vocal' ? 'triangle' : 'square',
      peak: peak * (0.6 + 0.4 * Math.min(1, n.amplitude * 2)),
      attack: 0.01,
      release: 0.08,
      cutoff: kind === 'vocal' ? 6000 : 1800,
    });
  }

  private scheduleChord(c: ChordSegment) {
    if (c.root < 0 || !c.quality || c.end <= this.from) return;
    const start = this.when(Math.max(c.start, this.from));
    const end = this.when(c.end);
    // Voice the chord between E3 and E4, with the root an octave below.
    const notes = INTERVALS[c.quality].map((i) => 52 + ((c.root + i - 4 + 12) % 12));
    const bass = 40 + ((c.root - 4 + 12) % 12);
    for (const m of notes) this.tone(hz(m), start, end, { type: 'sawtooth', peak: 0.035, attack: 0.06, release: 0.2, cutoff: 900 });
    this.tone(hz(bass), start, end, { type: 'triangle', peak: 0.12, attack: 0.02, release: 0.15, cutoff: 600 });
  }

  private tone(
    freq: number,
    start: number,
    end: number,
    o: { type: OscillatorType; peak: number; attack: number; release: number; cutoff: number },
  ) {
    const ctx = this.ctx;
    if (end - start < 0.01) return;
    const osc = new OscillatorNode(ctx, { type: o.type, frequency: freq });
    const filter = new BiquadFilterNode(ctx, { type: 'lowpass', frequency: o.cutoff, Q: 0.5 });
    const env = new GainNode(ctx, { gain: 0 });
    osc.connect(filter).connect(env).connect(this.notesBus);
    const attackEnd = Math.min(start + o.attack, end);
    env.gain.setValueAtTime(0, start);
    env.gain.linearRampToValueAtTime(o.peak, attackEnd);
    env.gain.setTargetAtTime(o.peak * 0.7, attackEnd, 0.15);
    env.gain.setValueAtTime(o.peak * 0.7, end);
    env.gain.linearRampToValueAtTime(0, end + o.release);
    osc.start(start);
    osc.stop(end + o.release + 0.02);
    osc.onended = () => {
      osc.disconnect();
      env.disconnect();
      filter.disconnect();
    };
    this.voices.push(osc);
  }
}
