import { useEffect, useMemo, useRef, useState } from 'react';
import './App.css';
import { Analyzer, clipFrom, decodeFile, isSilent, type AnalysisResult, type Clip, type ProgressEvent, type Stage } from './pipeline/analyze';
import { Recorder } from './Recorder';
import { Results, fmtTime } from './Results';
import { SavedList } from './SavedList';
import { canShareFile, downloadFile, extractAudio, fmtBytes, isVideoFile } from './media';
import { loadSave, saveResult, type SaveMeta } from './saves';
import { SPLITTER_URL } from './pipeline/server';

const DEVICE_STAGES: { id: Stage; label: string }[] = [
  { id: 'download', label: 'Download separation model (first time only, ~130 MB)' },
  { id: 'load', label: 'Load model' },
  { id: 'separate', label: 'Split into vocals / bass / other / drums' },
  { id: 'resample', label: 'Prepare stems for analysis' },
  { id: 'melody', label: 'Transcribe melody notes' },
  { id: 'chords', label: 'Detect chords and key' },
  { id: 'rhythm', label: 'Find the beat and bars' },
  { id: 'instruments', label: 'Recognise the instruments' },
];
const SERVER_STAGES: { id: Stage; label: string }[] = [
  { id: 'download', label: 'Connect to the splitting server (can take a minute if it was asleep)' },
  { id: 'load', label: 'Upload clip' },
  { id: 'separate', label: 'Split into vocals / bass / other / drums on the server' },
  { id: 'resample', label: 'Download and prepare stems' },
  { id: 'melody', label: 'Transcribe melody notes' },
  { id: 'chords', label: 'Detect chords and key' },
  { id: 'rhythm', label: 'Find the beat and bars' },
  { id: 'instruments', label: 'Recognise the instruments' },
];

type Status = 'idle' | 'decoding' | 'ready' | 'running' | 'done' | 'error';

/** iPhones and iPads (iPadOS reports itself as a Mac, so also check for touch). */
const IS_IOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.userAgent.includes('Macintosh') && navigator.maxTouchPoints > 1);
const IS_MOBILE = IS_IOS || /Android|Mobile/i.test(navigator.userAgent);
const RUNNING_FLAG = 'musictabify-split-running';
const LOWMEM_FLAG = 'musictabify-needs-low-memory';
// If the flag survived, the tab was killed mid-split (out of memory) and the page reloaded.
const CRASHED_LAST_TIME = sessionStorage.getItem(RUNNING_FLAG) === '1';
sessionStorage.removeItem(RUNNING_FLAG);
if (CRASHED_LAST_TIME) localStorage.setItem(LOWMEM_FLAG, '1');

/** Where the song gets split: on a server, or on this device (fast = whole model, low = piece by piece). */
type SplitMode = 'server' | 'fast' | 'low';
type SplitChoice = 'auto' | SplitMode;
const SPLIT_LABELS: Record<SplitMode, string> = {
  server: 'Splitting on the server: your clip is uploaded, split, and sent back. Works on any phone, about 1–2 minutes.',
  low: 'Splitting on this device in low-memory mode: the model loads in small pieces. Slower, but lighter.',
  fast: 'Splitting on this device in fast mode: the whole model loads at once.',
};
/** Chrome reports approximate RAM in GB (capped at 8); Safari and Firefox report nothing. */
const DEVICE_MEMORY_GB = (navigator as unknown as { deviceMemory?: number }).deviceMemory;

/** Pick where to split automatically. Phones can't hold the model, so they use the server when it's set up. */
function autoSplitMode(): { mode: SplitMode; reason: string } {
  if (IS_MOBILE) return SPLITTER_URL ? { mode: 'server', reason: 'this is a phone or tablet' } : { mode: 'low', reason: 'this is a phone or tablet' };
  if (localStorage.getItem(LOWMEM_FLAG) === '1') return { mode: 'low', reason: 'a previous run ran out of memory on this device' };
  if (DEVICE_MEMORY_GB !== undefined && DEVICE_MEMORY_GB <= 4) return { mode: 'low', reason: `this device reports ${DEVICE_MEMORY_GB} GB of memory` };
  return { mode: 'fast', reason: 'this looks like a computer with enough memory' };
}

export default function App() {
  const analyzer = useMemo(() => new Analyzer(), []);
  const [file, setFile] = useState<File | null>(null);
  const [decoded, setDecoded] = useState<AudioBuffer | null>(null);
  const [fileDuration, setFileDuration] = useState<number | null>(null);
  const [offset, setOffset] = useState(0);
  const [length, setLength] = useState(30);
  const [splitChoice, setSplitChoice] = useState<SplitChoice>('auto');
  const auto = autoSplitMode();
  const splitMode: SplitMode = splitChoice === 'auto' ? auto.mode : splitChoice;
  const [runMode, setRunMode] = useState<SplitMode>(splitMode);
  const STAGES = runMode === 'server' ? SERVER_STAGES : DEVICE_STAGES;
  const [status, setStatus] = useState<Status>('idle');
  const [progress, setProgress] = useState<Partial<Record<Stage, ProgressEvent>>>({});
  const [error, setError] = useState<string | null>(
    CRASHED_LAST_TIME
      ? IS_MOBILE && SPLITTER_URL
        ? 'The last analysis ran out of memory and the page reloaded. On this device, songs are now split on the server instead. Press Analyze to try again.'
        : 'The last analysis ran out of memory and the page reloaded. This device will use low-memory mode from now on (slower, but much lighter). Press Analyze to try again.'
      : null,
  );
  const [result, setResult] = useState<AnalysisResult | null>(null);
  const [log, setLog] = useState<string[]>([]);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [now, setNow] = useState(Date.now());
  const [dragging, setDragging] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const topRef = useRef<HTMLDivElement>(null);
  /** The save the results on screen came from (auto-saved or opened). */
  const [current, setCurrent] = useState<{ id: string; name: string } | null>(null);
  const [savesVersion, setSavesVersion] = useState(0);
  const [extract, setExtract] = useState<{ state: 'idle' | 'working' | 'done'; progress: number; audio?: File; copied?: boolean }>({
    state: 'idle',
    progress: 0,
  });

  const addLog = (m: string) => setLog((l) => [...l.slice(-200), `${new Date().toLocaleTimeString()}  ${m}`]);

  useEffect(() => {
    if (status !== 'running') return;
    const id = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(id);
  }, [status]);

  useEffect(() => {
    addLog(
      `WebGPU: ${'gpu' in navigator ? 'available' : 'not available'} · multithreading: ${
        self.crossOriginIsolated ? 'on' : 'off'
      } · cores: ${navigator.hardwareConcurrency ?? '?'}`,
    );
  }, []);

  async function pickFile(f: File) {
    setFile(f);
    setResult(null);
    setCurrent(null);
    setExtract({ state: 'idle', progress: 0 });
    setError(null);
    setProgress({});
    setStatus('decoding');
    try {
      const buf = await decodeFile(f);
      setDecoded(buf);
      setFileDuration(buf.duration);
      setOffset(0);
      setLength(Math.min(30, Math.floor(buf.duration)) || 30);
      setStatus('ready');
      addLog(`Loaded ${f.name} (${f.type || 'unknown type'}, ${buf.duration.toFixed(1)} s)`);
      if (isSilent(clipFrom(buf, 0, buf.duration))) {
        setError(
          "This file's audio is silent. If it's a screen recording, the app you recorded may block audio capture (Apple Music does this). Try recording from another app, or play the song out loud and record it.",
        );
      }
    } catch (e) {
      setDecoded(null);
      setStatus('error');
      setError((e as Error).message);
    }
  }

  async function run(skipSeparation = false) {
    if (!file || !decoded) return;
    setStatus('running');
    setError(null);
    setResult(null);
    setProgress({});
    setStartedAt(Date.now());
    try {
      const clip: Clip = clipFrom(decoded, offset, length);
      if (isSilent(clip)) throw new Error('That part of the file is silent. Pick a different start point.');
      addLog(`Analysing ${clip.duration.toFixed(1)} s starting at ${clip.offset.toFixed(1)} s`);
      setRunMode(splitMode);
      if (!skipSeparation && splitMode !== 'server') sessionStorage.setItem(RUNNING_FLAG, '1');
      addLog(`Split mode: ${splitMode}${splitChoice === 'auto' ? ` (auto: ${auto.reason})` : ' (manual)'}`);
      const r = await analyzer.analyze(clip, { lowMemory: splitMode === 'low', useServer: splitMode === 'server', skipSeparation }, (p) => setProgress((prev) => ({ ...prev, [p.stage]: p })), addLog);
      // Mark earlier stages complete even if they were skipped (e.g. cached model).
      setProgress((prev) => {
        const next = { ...prev };
        for (const s of STAGES) next[s.id] = { stage: s.id, value: 1, detail: prev[s.id]?.detail };
        return next;
      });
      setResult(r);
      setStatus('done');
      addLog(
        `Done on ${r.backend}. Separation ${r.timings.separation.toFixed(1)} s, melody ${r.timings.melody.toFixed(1)} s, chords ${r.timings.chords.toFixed(2)} s`,
      );
      autoSave(r, file);
    } catch (e) {
      setStatus('error');
      setError((e as Error).message);
      addLog(`Error: ${(e as Error).message}`);
    } finally {
      sessionStorage.removeItem(RUNNING_FLAG);
    }
  }

  async function autoSave(r: AnalysisResult, f: File) {
    const base = f.name.replace(/\.[^.]+$/, '');
    const name = r.clip.offset >= 1 ? `${base} (from ${fmtTime(r.clip.offset)})` : base;
    try {
      const meta = await saveResult(r, name);
      setCurrent({ id: meta.id, name: meta.name });
      setSavesVersion((v) => v + 1);
      addLog(`Saved as "${meta.name}" (${fmtBytes(meta.bytes)})`);
    } catch (e) {
      addLog(`Couldn't save this result: ${(e as Error).message}`);
    }
  }

  async function openSave(meta: SaveMeta) {
    setError(null);
    try {
      const r = await loadSave(meta.id);
      setFile(null);
      setDecoded(null);
      setFileDuration(null);
      setProgress({});
      setExtract({ state: 'idle', progress: 0 });
      setResult(r);
      setCurrent({ id: meta.id, name: meta.name });
      setStatus('done');
      addLog(`Opened saved result "${meta.name}"`);
      requestAnimationFrame(() => document.getElementById('results')?.scrollIntoView({ behavior: 'smooth' }));
    } catch (e) {
      setError(`Couldn't open that save: ${(e as Error).message}`);
    }
  }

  /** Clear everything and go back to the drop zone / Record button. The last result is already saved. */
  function newRecording() {
    setFile(null);
    setDecoded(null);
    setFileDuration(null);
    setResult(null);
    setCurrent(null);
    setProgress({});
    setError(null);
    setExtract({ state: 'idle', progress: 0 });
    setStatus('idle');
    if (inputRef.current) inputRef.current.value = '';
    topRef.current?.scrollIntoView({ behavior: 'smooth' });
  }

  async function runExtract() {
    if (!file) return;
    setExtract({ state: 'working', progress: 0 });
    try {
      const { file: audio, copied } = await extractAudio(file, (p) => setExtract((x) => ({ ...x, progress: p })));
      setExtract({ state: 'done', progress: 1, audio, copied });
      addLog(`Extracted audio: ${fmtBytes(file.size)} → ${fmtBytes(audio.size)} (${copied ? 'copied, no quality loss' : 're-encoded'})`);
      downloadFile(audio, audio.name);
    } catch (e) {
      setExtract({ state: 'idle', progress: 0 });
      setError((e as Error).message);
    }
  }

  const elapsed = startedAt ? Math.round(((status === 'running' ? now : Date.now()) - startedAt) / 1000) : 0;

  return (
    <div className="app" ref={topRef}>
      <header>
        <h1>musicTabify</h1>
        <p className="sub">Step 1 test bench: split a song, then pull out the melody, chords and key.</p>
      </header>

      <section
        className={`card drop ${dragging ? 'dragging' : ''}`}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          const f = e.dataTransfer.files[0];
          if (f) pickFile(f);
        }}
        onClick={() => status !== 'running' && inputRef.current?.click()}
      >
        <input
          ref={inputRef}
          type="file"
          accept="audio/*,video/*,.mp3,.wav,.m4a,.aac,.ogg,.flac,.mp4,.mov"
          hidden
          onChange={(e) => e.target.files?.[0] && pickFile(e.target.files[0])}
        />
        {file ? (
          <div>
            <strong>{file.name}</strong>
            {fileDuration != null && <span className="muted"> · {fmtTime(fileDuration)}</span>}
            <div className="muted small">Click or drop to choose a different file</div>
          </div>
        ) : (
          <div>
            <strong>Drop an audio clip here</strong>
            <div className="muted small">or click to choose. Audio files (MP3, M4A, WAV…) or videos with sound (MP4, MOV, like an iPhone screen recording). Nothing is uploaded; it all runs in this tab.</div>
          </div>
        )}
      </section>

      {file && isVideoFile(file) && (
        <section className="card extract">
          <div className="grow">
            <strong>This is a video.</strong>{' '}
            <span className="muted small">
              {extract.state === 'done' && extract.audio
                ? `Audio file ready: ${fmtBytes(file.size)} → ${fmtBytes(extract.audio.size)}${extract.copied ? ', same quality as the video' : ''}.`
                : `Save just its sound as a small .m4a audio file (${fmtBytes(file.size)} video), to send instead of the whole recording.`}
            </span>
          </div>
          <button disabled={extract.state === 'working'} onClick={runExtract}>
            {extract.state === 'working'
              ? `Extracting… ${Math.round(extract.progress * 100)}%`
              : extract.state === 'done'
                ? 'Download audio file again'
                : 'Extract and download audio file'}
          </button>
          {extract.state === 'done' && extract.audio && canShareFile(extract.audio) && (
            <button className="secondary" onClick={() => navigator.share({ files: [extract.audio!] }).catch(() => {})}>
              Share (AirDrop…)
            </button>
          )}
        </section>
      )}

      {/* Only offered before a file is loaded; "New recording" brings it back. */}
      {!file && !result && (
        <Recorder
          disabled={status === 'running' || status === 'decoding'}
          onRecorded={(f) => {
            addLog(`Recorded ${(f.size / 1024).toFixed(0)} KB (${f.type})`);
            pickFile(f);
          }}
          onError={(m) => setError(m)}
        />
      )}

      {file && fileDuration != null && (
        <section className="card controls">
          <label>
            Start at (s)
            <input
              type="number"
              min={0}
              max={Math.max(0, Math.floor(fileDuration) - 1)}
              value={offset}
              onChange={(e) => setOffset(Number(e.target.value))}
            />
          </label>
          <label>
            Length (s)
            <input type="number" min={5} max={60} value={length} onChange={(e) => setLength(Math.min(60, Number(e.target.value)))} />
          </label>
          <button disabled={status === 'running' || status === 'decoding'} onClick={() => run()}>
            {status === 'running' ? `Working… ${elapsed}s` : 'Analyze'}
          </button>
          <p className="muted small full">
            {SPLIT_LABELS[splitMode]}
            {splitChoice === 'auto' && ` Chosen automatically because ${auto.reason}.`}
          </p>
          <details className="advanced full">
            <summary>Advanced</summary>
            <label>
              Where to split
              <select value={splitChoice} onChange={(e) => setSplitChoice(e.target.value as SplitChoice)}>
                <option value="auto">Automatic ({auto.mode === 'server' ? 'server' : auto.mode === 'low' ? 'this device, low-memory' : 'this device, fast'})</option>
                {SPLITTER_URL && <option value="server">On the server (best for phones)</option>}
                <option value="fast">On this device, fast (needs plenty of memory)</option>
                <option value="low">On this device, low-memory (slower)</option>
              </select>
            </label>
            <button
              className="secondary"
              disabled={status === 'running' || status === 'decoding'}
              onClick={() => run(true)}
              title="Skip stem separation and analyse the full mix. Faster, but much less accurate."
            >
              Analyze without splitting (rough, no download)
            </button>
          </details>
        </section>
      )}

      {(status === 'running' || status === 'done' || (status === 'error' && Object.keys(progress).length > 0)) && (
        <section className="card">
          <h2>Progress</h2>
          <ul className="stages">
            {STAGES.map((s) => {
              const p = progress[s.id];
              const v = p?.value ?? 0;
              return (
                <li key={s.id} className={v >= 1 ? 'done' : p ? 'active' : ''}>
                  <span className="label">
                    {s.label}
                    {p?.detail && <span className="muted"> · {p.detail}</span>}
                  </span>
                  <span className="bar">
                    <span style={{ width: `${Math.round(v * 100)}%` }} />
                  </span>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {error && <section className="card error">{error}</section>}

      {result && (
        <div id="results">
          <section className="card result-bar">
            <div className="grow">
              {current ? (
                <>
                  <span className="muted small">Saved as</span> <strong>{current.name}</strong>
                </>
              ) : (
                <span className="muted small">Not saved</span>
              )}
            </div>
            <button onClick={newRecording}>New recording</button>
          </section>
          <Results result={result} />
          <section className="card result-bar">
            <div className="grow muted small">Done with this one? It's saved, and you can open it again from Saved results.</div>
            <button onClick={newRecording}>New recording</button>
          </section>
        </div>
      )}

      <SavedList
        version={savesVersion}
        openId={current?.id ?? null}
        disabled={status === 'running'}
        onOpen={openSave}
        onError={(m) => setError(m)}
      />

      <details className="card log">
        <summary>Log</summary>
        <pre>{log.join('\n')}</pre>
      </details>
    </div>
  );
}

