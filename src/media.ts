// Audio file helpers built on Mediabunny: pull the sound out of a video, and compress audio for saving.

import {
  ALL_FORMATS,
  AudioBufferSource,
  BlobSource,
  BufferTarget,
  Conversion,
  Input,
  Mp4OutputFormat,
  Output,
  WebMOutputFormat,
  getFirstEncodableAudioCodec,
} from 'mediabunny';
import { encodeWav } from './pipeline/wav';

const VIDEO_EXT = /\.(mp4|mov|m4v|3gp|webm|mkv)$/i;

/** True for video files (an iPhone screen recording is a .mp4 or .mov with type video/mp4 or video/quicktime). */
export function isVideoFile(f: File): boolean {
  return f.type.startsWith('video/') || (!f.type.startsWith('audio/') && VIDEO_EXT.test(f.name));
}

export interface ExtractedAudio {
  file: File;
  /** True if the audio was copied as-is (no quality loss); false if it had to be re-encoded. */
  copied: boolean;
}

/**
 * Copy the audio track out of a video into an .m4a file. iPhone recordings already hold AAC audio, so it's copied
 * without re-encoding: fast and lossless. Other codecs are re-encoded by the browser if needed.
 */
export async function extractAudio(video: File, onProgress?: (p: number) => void): Promise<ExtractedAudio> {
  const input = new Input({ source: new BlobSource(video), formats: ALL_FORMATS });
  try {
    const track = await input.getPrimaryAudioTrack();
    if (!track) throw new Error('This video has no sound track, so there is no audio to extract.');
    const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target: new BufferTarget() });
    const conversion = await Conversion.init({ input, output, video: { discard: true }, tracks: 'primary' });
    if (!conversion.isValid) {
      const reason = conversion.discardedTracks.find((d) => d.track.type === 'audio')?.reason ?? 'unknown';
      throw new Error(`This browser can't convert this video's audio (${reason}). Try Chrome or Safari.`);
    }
    if (onProgress) conversion.onProgress = (p) => onProgress(p);
    await conversion.execute();
    const buf = output.target.buffer;
    if (!buf) throw new Error('Extraction produced no data.');
    const name = video.name.replace(/\.[^.]+$/, '') + '.m4a';
    const copied = track.codec === 'aac';
    return { file: new File([buf], name, { type: 'audio/mp4' }), copied };
  } finally {
    input.dispose();
  }
}

/**
 * Compress stereo audio for storage: AAC in .m4a or Opus in .webm, whichever the browser can encode, at 128 kbps.
 * Falls back to 16-bit WAV when the browser can't encode either (e.g. older browsers without WebCodecs).
 */
export async function compressAudio(left: Float32Array, right: Float32Array, sampleRate: number): Promise<Blob> {
  let codec: 'aac' | 'opus' | null = null;
  try {
    codec = (await getFirstEncodableAudioCodec(['aac', 'opus'], { numberOfChannels: 2, sampleRate, bitrate: 128_000 })) as
      | 'aac'
      | 'opus'
      | null;
  } catch {
    codec = null;
  }
  if (!codec) return encodeWav(left, right, sampleRate);
  try {
    const target = new BufferTarget();
    const output = new Output({
      format: codec === 'aac' ? new Mp4OutputFormat({ fastStart: 'in-memory' }) : new WebMOutputFormat(),
      target,
    });
    const source = new AudioBufferSource({ codec, bitrate: 128_000 });
    output.addAudioTrack(source);
    await output.start();
    const ab = new AudioBuffer({ numberOfChannels: 2, length: left.length, sampleRate });
    ab.copyToChannel(left as Float32Array<ArrayBuffer>, 0);
    ab.copyToChannel(right as Float32Array<ArrayBuffer>, 1);
    await source.add(ab);
    await output.finalize();
    return new Blob([target.buffer!], { type: codec === 'aac' ? 'audio/mp4' : 'audio/webm' });
  } catch {
    return encodeWav(left, right, sampleRate);
  }
}

/** Decode a compressed blob back to stereo samples of exactly `length` frames at `sampleRate`. */
export async function decompressAudio(blob: Blob, sampleRate: number, length: number): Promise<{ left: Float32Array; right: Float32Array }> {
  const ctx = new OfflineAudioContext(2, 1, sampleRate);
  const buf = await ctx.decodeAudioData(await blob.arrayBuffer());
  const left = new Float32Array(length);
  const right = new Float32Array(length);
  const l = buf.getChannelData(0);
  const r = buf.numberOfChannels > 1 ? buf.getChannelData(1) : l;
  left.set(l.subarray(0, length));
  right.set(r.subarray(0, length));
  return { left, right };
}

export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

/** Trigger a normal browser download of a file. */
export function downloadFile(file: File | Blob, name: string) {
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export function canShareFile(file: File): boolean {
  return typeof navigator.canShare === 'function' && navigator.canShare({ files: [file] });
}
