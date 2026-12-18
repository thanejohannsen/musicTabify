import { useEffect, useRef, useState } from 'react';

export const MAX_RECORD_SECONDS = 30;

interface Props {
  disabled?: boolean;
  onRecorded: (file: File) => void;
  onError: (message: string) => void;
}

/** Pick a recording format the browser supports (Chrome/Firefox: WebM/Opus, Safari: MP4/AAC). */
function pickMimeType(): string | undefined {
  const candidates = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm', 'audio/ogg;codecs=opus'];
  return candidates.find((t) => typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(t));
}

/** Records from the microphone for up to 30 s, with a live level meter and countdown. */
export function Recorder({ disabled, onRecorded, onError }: Props) {
  const [recording, setRecording] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [level, setLevel] = useState(0);
  const stopRef = useRef<() => void>(() => {});

  useEffect(() => () => stopRef.current(), []);

  async function start() {
    if (!navigator.mediaDevices?.getUserMedia) {
      onError('This browser can’t record audio. Try Chrome or Safari.');
      return;
    }
    let stream: MediaStream;
    try {
      // Phone/laptop voice processing (echo cancel, noise suppression, auto gain) mangles music, so turn it off.
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 2 },
      });
    } catch (e) {
      const name = (e as DOMException).name;
      onError(
        name === 'NotAllowedError'
          ? 'Microphone access was blocked. Allow the microphone for this site in your browser settings, then try again.'
          : `Couldn’t start the microphone: ${(e as Error).message}`,
      );
      return;
    }

    const mimeType = pickMimeType();
    const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
    const chunks: Blob[] = [];
    recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);

    const audioCtx = new AudioContext();
    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = 1024;
    audioCtx.createMediaStreamSource(stream).connect(analyser);
    const buf = new Float32Array(analyser.fftSize);

    const t0 = performance.now();
    let raf = 0;
    const tick = () => {
      analyser.getFloatTimeDomainData(buf);
      let peak = 0;
      for (const v of buf) peak = Math.max(peak, Math.abs(v));
      setLevel(peak);
      const secs = (performance.now() - t0) / 1000;
      setElapsed(secs);
      if (secs >= MAX_RECORD_SECONDS) stop();
      else raf = requestAnimationFrame(tick);
    };

    let stopped = false;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      cancelAnimationFrame(raf);
      if (recorder.state !== 'inactive') recorder.stop();
      stream.getTracks().forEach((t) => t.stop());
      audioCtx.close();
      setRecording(false);
      setLevel(0);
    };
    stopRef.current = stop;

    recorder.onstop = () => {
      const type = recorder.mimeType || mimeType || 'audio/webm';
      const ext = type.includes('mp4') ? 'm4a' : type.includes('ogg') ? 'ogg' : 'webm';
      const stamp = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' });
      const blob = new Blob(chunks, { type });
      if (blob.size === 0) onError('The recording came out empty. Try again.');
      else onRecorded(new File([blob], `Recording ${stamp}.${ext}`, { type }));
    };

    recorder.start(250);
    setElapsed(0);
    setRecording(true);
    raf = requestAnimationFrame(tick);
  }

  const remaining = Math.max(0, Math.ceil(MAX_RECORD_SECONDS - elapsed));
  return (
    <section className={`card recorder ${recording ? 'on' : ''}`}>
      <div className="grow">
        <strong>{recording ? 'Recording…' : 'Or record what’s playing around you'}</strong>
        <div className="muted small">
          {recording
            ? `${remaining}s left · stops on its own at ${MAX_RECORD_SECONDS}s. Hold the mic close to the speaker.`
            : `Uses your microphone, up to ${MAX_RECORD_SECONDS} seconds. Good for a song in a store, car or club.`}
        </div>
        {recording && (
          <div className="meter">
            <span style={{ width: `${Math.min(100, Math.round(level * 140))}%` }} />
            <span className="progress" style={{ width: `${(elapsed / MAX_RECORD_SECONDS) * 100}%` }} />
          </div>
        )}
      </div>
      {recording ? (
        <button className="stop" onClick={() => stopRef.current()}>
          Stop
        </button>
      ) : (
        <button className="record" disabled={disabled} onClick={start}>
          ● Record
        </button>
      )}
    </section>
  );
}
