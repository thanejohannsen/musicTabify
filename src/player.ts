// Plays the detected notes and chords with simple Web Audio synths, optionally over the original clip,
// so you can hear whether the transcription matches the song.

import type { ChordQuality, ChordSegment } from './pipeline/chords';
import type { MelodyNote } from './pipeline/melody';
import type { Rhythm } from './pipeline/rhythm';
import { timedChords } from './guitar/chart';
import { STANDARD_TUNING } from './guitar/fretboard';
import { voicingsFor } from './guitar/voicings';
import { pluck } from './guitarSound';
import { instrumentAt, SUSTAINED, type InstrumentId, type Instruments } from './pipeline/instruments';
import { loadInstrument, sampleFor, type SampleSet } from './sampler';

export type Mix = 'notes' | 'both' | 'original';

export type Sound = 'original' | 'guitar';

/** How to strum chords in guitar mode: the beat grid and an 8th-note pattern ('D', 'U' or ''). */
export interface StrumPlan {
  rhythm: Rhythm | null;
  pattern: string[];
}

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
  private sound: Sound = 'original';
  private instruments: Instruments | null = null;
  private samples = new Map<InstrumentId, SampleSet>();
  private strum: StrumPlan = { rhythm: null, pattern: ['D', '', '', '', 'D', '', '', ''] };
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

  /** Takes effect on the next play(). */
  setSound(sound: Sound, strum?: StrumPlan) {
    this.sound = sound;
    if (strum) this.strum = strum;
  }

  /** Which instrument plays each part in 'original' mode. Takes effect on the next play(). */
  setInstruments(instruments: Instruments | null) {
    this.instruments = instruments;
  }

  private plan(): Instruments {
    return this.instruments ?? { vocal: [{ start: 0, end: 1e9, id: 'voice_oohs' }], other: [{ start: 0, end: 1e9, id: 'acoustic_grand_piano' }], chords: 'acoustic_grand_piano' };
  }

  /** Fetch and decode the samples the current plan needs (cached per instrument). */
  private async loadSamples() {
    const p = this.plan();
    const ids = new Set<InstrumentId>([p.chords, ...p.vocal.map((s) => s.id), ...p.other.map((s) => s.id)]);
    await Promise.all(
      [...ids].map(async (id) => {
        if (this.samples.has(id)) return;
        try {
          this.samples.set(id, await loadInstrument(this.ctx, id));
        } catch {
          /* that part falls back to the built-in synth */
        }
      }),
    );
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
    if (this.sound === 'original') await this.loadSamples();
    if (token !== this.token) return;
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
    const note = this.sound === 'guitar' ? this.schedulePluckedNote : this.scheduleSampledNote;
    if (parts.vocal) for (const n of this.vocal) note.call(this, n, 'vocal');
    if (parts.top) for (const n of this.top) note.call(this, n, 'top');
    if (parts.chords) {
      if (this.sound === 'guitar') this.scheduleStrums('guitar');
      else this.scheduleStrums(this.plan().chords);
    }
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

  /** A melody note on the instrument heard at that moment in the clip (synth if its samples aren't loaded). */
  private scheduleSampledNote(n: MelodyNote, kind: 'vocal' | 'top') {
    const p = this.plan();
    const id = instrumentAt(kind === 'vocal' ? p.vocal : p.other, n.start);
    const set = this.samples.get(id);
    if (!set) return this.scheduleNote(n, kind);
    if (n.start < this.from && !SUSTAINED.has(id)) return;
    const peak = (kind === 'vocal' ? 0.8 : 0.55) * (0.6 + 0.4 * Math.min(1, n.amplitude * 2));
    this.sampleAt(set, id, n.midi, this.when(Math.max(n.start, this.from)), this.when(n.end), peak);
  }

  private sampleAt(set: SampleSet, id: InstrumentId, midi: number, start: number, end: number, peak: number) {
    const s = sampleFor(set, midi);
    if (!s) return;
    const release = SUSTAINED.has(id) ? 0.12 : 0.3;
    if (end - start < 0.05) end = start + 0.05;
    const src = new AudioBufferSourceNode(this.ctx, { buffer: s.buffer, playbackRate: s.rate });
    const env = new GainNode(this.ctx, { gain: 0 });
    src.connect(env).connect(this.notesBus);
    env.gain.setValueAtTime(0, start);
    env.gain.linearRampToValueAtTime(peak, start + 0.005);
    env.gain.setValueAtTime(peak, end);
    env.gain.linearRampToValueAtTime(0, end + release);
    src.start(start);
    src.stop(end + release + 0.02);
    src.onended = () => {
      src.disconnect();
      env.disconnect();
    };
    this.voices.push(src);
  }

  private schedulePluckedNote(n: MelodyNote, kind: 'vocal' | 'top') {
    if (n.start < this.from) return; // a pluck only makes sense from its attack
    const peak = (kind === 'vocal' ? 0.5 : 0.35) * (0.6 + 0.4 * Math.min(1, n.amplitude * 2));
    this.pluckAt(n.midi, this.when(n.start), this.when(n.end), peak);
  }

  /**
   * Chords on the given instrument: guitars strum along with the suggested pattern, keyboards play the chord on
   * the same hits, and held instruments (organ, strings, pads) play it once a bar.
   */
  private scheduleStrums(inst: 'guitar' | InstrumentId) {
    const set = inst === 'guitar' ? null : this.samples.get(inst);
    if (inst !== 'guitar' && !set) {
      for (const c of this.chords) this.scheduleChord(c);
      return;
    }
    const isGuitar = inst === 'guitar' || inst === 'acoustic_guitar_steel' || inst === 'electric_guitar_clean' || inst === 'overdriven_guitar';
    const held = inst !== 'guitar' && SUSTAINED.has(inst);
    const chords = timedChords(this.chords);
    const events: { t: number; dir: string }[] = [];
    const r = this.strum.rhythm;
    const end = Math.max(0, ...chords.map((c) => c.end));
    if (r) {
      const eighth = r.beat / 2;
      // Pattern position 0 is the "1" of a bar.
      const barStart = r.firstBeat + r.downbeat * r.beat;
      const k0 = Math.ceil((Math.max(this.from, 0) - barStart) / eighth);
      for (let k = k0; barStart + k * eighth < end; k++) {
        const dir = held ? (((k % 8) + 8) % 8 === 0 ? 'D' : '') : this.strum.pattern[((k % 8) + 8) % 8];
        if (dir) events.push({ t: barStart + k * eighth, dir });
      }
    } else {
      for (let t = 0; t < end; t += 2) if (t >= this.from) events.push({ t, dir: 'D' });
    }
    // Also strike each chord where it starts, in case it lands between pattern hits.
    for (const c of chords) if (c.start >= this.from && !events.some((e) => Math.abs(e.t - c.start) < 0.25)) events.push({ t: c.start, dir: 'D' });
    events.sort((a, b) => a.t - b.t);

    events.forEach((e, i) => {
      const chord = chords.find((c) => e.t >= c.start - 0.05 && e.t < c.end);
      if (!chord || e.t < this.from) return;
      const until = Math.min(events[i + 1]?.t ?? chord.end, chord.end, e.t + (held ? 8 : 2.5));
      let notes: number[];
      if (isGuitar) {
        const v = voicingsFor(chord.root, chord.quality, 0)[0];
        if (!v) return;
        notes = v.frets.map((f, s) => (f < 0 ? -1 : STANDARD_TUNING[s] + f)).filter((m) => m > 0);
        if (e.dir === 'U') notes = notes.slice(-4).reverse(); // up strums catch the top strings first
      } else {
        // Keyboard-style: chord between E3 and E4 with the root an octave below.
        notes = [40 + ((chord.root - 4 + 12) % 12), ...INTERVALS[chord.quality].map((iv) => 52 + ((chord.root + iv - 4 + 12) % 12))];
      }
      const stagger = isGuitar ? 0.012 : 0;
      notes.forEach((m, j) => {
        const start = this.when(e.t + j * stagger);
        if (set) this.sampleAt(set, inst as InstrumentId, m, start, this.when(until), (e.dir === 'U' ? 0.16 : 0.2) * (held ? 0.7 : 1));
        else this.pluckAt(m, start, this.when(until), e.dir === 'U' ? 0.07 : 0.09);
      });
    });
  }

  private pluckAt(midi: number, start: number, end: number, peak: number) {
    if (end - start < 0.02) end = start + 0.02;
    const { buffer, rate } = pluck(this.ctx, midi);
    const src = new AudioBufferSourceNode(this.ctx, { buffer, playbackRate: rate });
    const env = new GainNode(this.ctx, { gain: peak });
    src.connect(env).connect(this.notesBus);
    // Damp the string when the note ends, like lifting a finger.
    env.gain.setValueAtTime(peak, end);
    env.gain.linearRampToValueAtTime(0, end + 0.06);
    src.start(start);
    src.stop(end + 0.08);
    src.onended = () => {
      src.disconnect();
      env.disconnect();
    };
    this.voices.push(src);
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
