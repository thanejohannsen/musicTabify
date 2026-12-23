// Real instrument samples (FluidR3_GM soundfont by Frank Wen, CC BY 3.0) for note playback. Each instrument
// has a sample every 3 semitones; other notes are the nearest sample, pitch-shifted.

import type { InstrumentId } from './pipeline/instruments';

export type SampleSet = Map<number, AudioBuffer>;

const cache = new WeakMap<BaseAudioContext, Map<InstrumentId, Promise<SampleSet>>>();

export function loadInstrument(ctx: BaseAudioContext, id: InstrumentId): Promise<SampleSet> {
  let byId = cache.get(ctx);
  if (!byId) cache.set(ctx, (byId = new Map()));
  let p = byId.get(id);
  if (!p) {
    p = (async () => {
      const res = await fetch(`${import.meta.env.BASE_URL}instruments/${id}.json`);
      if (!res.ok) throw new Error(`instrument ${id}: HTTP ${res.status}`);
      const data = (await res.json()) as Record<string, string>;
      const set: SampleSet = new Map();
      await Promise.all(
        Object.entries(data).map(async ([midi, b64]) => {
          const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
          set.set(Number(midi), await ctx.decodeAudioData(bytes.buffer));
        }),
      );
      return set;
    })();
    p.catch(() => byId.delete(id));
    byId.set(id, p);
  }
  return p;
}

/** The sample closest to `midi` and the playback rate that puts it on pitch. */
export function sampleFor(set: SampleSet, midi: number): { buffer: AudioBuffer; rate: number } | null {
  let bestMidi = -1;
  for (const m of set.keys()) if (bestMidi < 0 || Math.abs(m - midi) < Math.abs(bestMidi - midi)) bestMidi = m;
  if (bestMidi < 0) return null;
  return { buffer: set.get(bestMidi)!, rate: 2 ** ((midi - bestMidi) / 12) };
}
