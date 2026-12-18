// Plucked-string guitar sound (Karplus-Strong), rendered once per note and cached, for note playback.

const DURATION = 3; // seconds of ring before the sample ends

const cache = new WeakMap<BaseAudioContext, Map<number, { buffer: AudioBuffer; rate: number }>>();

/**
 * A plucked string at `midi`, as an AudioBuffer plus the playbackRate that puts it exactly in tune
 * (the delay line can only be a whole number of samples long).
 */
export function pluck(ctx: BaseAudioContext, midi: number): { buffer: AudioBuffer; rate: number } {
  let notes = cache.get(ctx);
  if (!notes) cache.set(ctx, (notes = new Map()));
  const hit = notes.get(midi);
  if (hit) return hit;

  const sr = ctx.sampleRate;
  const f = 440 * 2 ** ((midi - 69) / 12);
  // Each pass averages a sample with the one after it, which shortens the loop by half a sample.
  const N = Math.max(3, Math.round(sr / f + 0.5));
  const actual = sr / (N - 0.5);
  const ring = new Float32Array(N);
  // Pick noise, softened a little so it sounds like a pick on a wound/plain string rather than a click.
  let lp = 0;
  for (let i = 0; i < N; i++) {
    lp = 0.6 * lp + 0.4 * (Math.random() * 2 - 1);
    ring[i] = lp;
  }
  // Higher strings die away faster, as on a real guitar.
  const t60 = Math.max(1.2, Math.min(5, 5 - (midi - 40) * 0.08));
  const loss = Math.pow(10, -3 / (t60 * actual)); // per pass round the loop
  const len = Math.floor(sr * DURATION);
  const buffer = ctx.createBuffer(1, len, sr);
  const out = buffer.getChannelData(0);
  let idx = 0;
  let peak = 1e-9;
  let body = 0;
  for (let i = 0; i < len; i++) {
    const a = ring[idx];
    const next = (idx + 1) % N;
    ring[idx] = loss * 0.5 * (a + ring[next]);
    idx = next;
    body = 0.85 * body + 0.15 * a; // a touch of body resonance / warmth
    out[i] = 0.6 * a + 0.4 * body;
    peak = Math.max(peak, Math.abs(out[i]));
  }
  for (let i = 0; i < len; i++) out[i] /= peak;
  // Fade the tail so the sample never ends with a click.
  const fade = Math.floor(sr * 0.2);
  for (let i = 0; i < fade; i++) out[len - fade + i] *= 1 - i / fade;

  const res = { buffer, rate: f / actual };
  notes.set(midi, res);
  return res;
}
