// Stem separation on the musicTabify splitter (a free Hugging Face Space, see server/), for devices
// that can't run the model themselves. Only the clip goes up; melody and chords still run in the browser.

import { BASIC_PITCH_SAMPLE_RATE } from './melody';
import { resample, toMono } from './dsp';
import { STEM_NAMES, type Stem, type StemName, type WorkerResponse } from './protocol';
import { encodeWav } from './wav';
import type { Clip, ProgressEvent } from './analyze';

/** Base URL of the splitter Space. Empty means "not set up yet". */
export const SPLITTER_URL: string = (import.meta.env.VITE_SPLITTER_URL as string | undefined) ?? '';

const WAKE_TIMEOUT_MS = 4 * 60_000;
const SPLIT_TIMEOUT_MS = 6 * 60_000;

/**
 * Free Spaces go to sleep when unused. Poll the health check until it answers (or give up),
 * reporting how long we've been waiting.
 */
async function wake(onProgress: (e: ProgressEvent) => void, onLog: (m: string) => void) {
  const t0 = Date.now();
  let first = true;
  for (;;) {
    try {
      const res = await fetch(`${SPLITTER_URL}/`, { cache: 'no-store' });
      if (res.ok) {
        const info = await res.json();
        onLog(`Splitter ready (${info.model ?? 'unknown model'})`);
        onProgress({ stage: 'download', value: 1, detail: first ? 'ready' : 'awake' });
        return;
      }
      onLog(`Splitter not ready yet (HTTP ${res.status})`);
    } catch {
      onLog('Splitter not reachable yet');
    }
    first = false;
    const waited = Date.now() - t0;
    if (waited > WAKE_TIMEOUT_MS) {
      throw new Error('The splitting server didn’t wake up in time. Try again in a minute, or use "Analyze without splitting".');
    }
    onProgress({ stage: 'download', value: Math.min(0.95, waited / 90_000), detail: `waking up the server (${Math.round(waited / 1000)}s)…` });
    await new Promise((r) => setTimeout(r, 5000));
  }
}

/** POST the clip with upload progress (fetch can't report upload progress, XHR can). */
function upload(wav: Blob, onProgress: (e: ProgressEvent) => void): Promise<{ sampleRate: number; seconds: number; stems: Record<string, string> }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${SPLITTER_URL}/separate?stems=6`);
    xhr.responseType = 'json';
    xhr.timeout = SPLIT_TIMEOUT_MS;
    let ticker = 0;
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress({ stage: 'load', value: e.loaded / e.total, detail: `${(e.loaded / 1e6).toFixed(1)} of ${(e.total / 1e6).toFixed(1)} MB` });
    };
    xhr.upload.onload = () => {
      onProgress({ stage: 'load', value: 1 });
      // The server doesn't stream progress, so show elapsed time while it works.
      const t0 = Date.now();
      ticker = window.setInterval(() => {
        const s = Math.round((Date.now() - t0) / 1000);
        onProgress({ stage: 'separate', value: Math.min(0.95, s / 60), detail: `splitting on the server (${s}s)…` });
      }, 1000);
    };
    xhr.onload = () => {
      clearInterval(ticker);
      if (xhr.status === 200 && xhr.response?.stems) resolve(xhr.response);
      else reject(new Error(`The splitting server returned an error: ${xhr.response?.detail ?? `HTTP ${xhr.status}`}`));
    };
    xhr.onerror = () => {
      clearInterval(ticker);
      reject(new Error('Lost the connection to the splitting server. Check your signal and try again.'));
    };
    xhr.ontimeout = () => {
      clearInterval(ticker);
      reject(new Error('The splitting server took too long. Try a shorter clip or try again.'));
    };
    const form = new FormData();
    form.append('audio', wav, 'clip.wav');
    xhr.send(form);
  });
}

function base64ToBytes(b64: string): ArrayBuffer {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
}

/** Decode an MP3 stem and line it up with the clip (same length, 44.1 kHz stereo). */
async function decodeStem(bytes: ArrayBuffer, length: number, sampleRate: number): Promise<Stem> {
  const ctx = new OfflineAudioContext(2, 1, sampleRate);
  const buf = await ctx.decodeAudioData(bytes);
  const fit = (src: Float32Array) => {
    const out = new Float32Array(length);
    out.set(src.subarray(0, Math.min(length, src.length)));
    return out;
  };
  return { left: fit(buf.getChannelData(0)), right: fit(buf.getChannelData(buf.numberOfChannels > 1 ? 1 : 0)) };
}

export async function serverSeparate(
  clip: Clip,
  onProgress: (e: ProgressEvent) => void,
  onLog: (m: string) => void,
): Promise<Extract<WorkerResponse, { type: 'result' }>> {
  if (!SPLITTER_URL) throw new Error('The splitting server isn’t set up yet.');
  await wake(onProgress, onLog);

  const wav = encodeWav(clip.left, clip.right, clip.sampleRate);
  onLog(`Uploading ${(wav.size / 1e6).toFixed(1)} MB to the splitter`);
  const res = await upload(wav, onProgress);
  onLog(`Server split took ${res.seconds}s`);
  onProgress({ stage: 'separate', value: 1 });

  onProgress({ stage: 'resample', value: 0, detail: 'decoding stems' });
  const stems = {} as Record<StemName, Stem>;
  const mono22k = {} as Record<StemName, Float32Array>;
  const names = Object.keys(res.stems);
  const decoded: Record<string, Stem> = {};
  for (const [i, name] of names.entries()) {
    decoded[name] = await decodeStem(base64ToBytes(res.stems[name]), clip.left.length, clip.sampleRate);
    onProgress({ stage: 'resample', value: ((i + 1) / names.length) * 0.8 });
    await new Promise((r) => setTimeout(r, 0));
  }
  const toMono22k = (s: Stem) => resample(toMono(s.left, s.right), clip.sampleRate, BASIC_PITCH_SAMPLE_RATE);
  let lead: Float32Array | undefined;
  if (decoded.guitar && decoded.piano) {
    // 6-stem split: keep the guitar-and-piano-free "other" for the lead line, and add them back for everything
    // else (chords, playback, saves), so "other" means the same as with the 4-stem split.
    lead = toMono22k(decoded.other);
    const sum = (k: 'left' | 'right') => {
      const out = new Float32Array(clip.left.length);
      for (const n of ['other', 'guitar', 'piano']) {
        const x = decoded[n][k];
        for (let i = 0; i < out.length; i++) out[i] += x[i];
      }
      return out;
    };
    decoded.other = { left: sum('left'), right: sum('right') };
    onLog('Server split into 6 parts: guitar and piano kept apart from the lead line.');
  }
  for (const name of STEM_NAMES) {
    stems[name] = decoded[name];
    mono22k[name] = toMono22k(stems[name]);
  }
  onProgress({ stage: 'resample', value: 1 });
  return { type: 'result', backend: 'server', seconds: res.seconds, stems, mono22k, lead };
}
