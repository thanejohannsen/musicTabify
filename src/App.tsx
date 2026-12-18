import { useEffect, useMemo, useRef, useState } from 'react';
import './App.css';
import { Analyzer, clipFrom, decodeFile, isSilent, type AnalysisResult, type Clip, type ProgressEvent, type Stage } from './pipeline/analyze';
import { chordVocabulary } from './pipeline/chords';
import { keyName, midiToName, usesFlats } from './pipeline/music';
import { STEM_NAMES } from './pipeline/protocol';
import { encodeWav } from './pipeline/wav';
import type { MelodyNote } from './pipeline/melody';
import { PianoRoll } from './PianoRoll';
import { Recorder } from './Recorder';

const STAGES: { id: Stage; label: string }[] = [
  { id: 'download', label: 'Download separation model (first time only, ~130 MB)' },
  { id: 'load', label: 'Load model' },
  { id: 'separate', label: 'Split into vocals / bass / other / drums' },
  { id: 'resample', label: 'Prepare stems for analysis' },
  { id: 'melody', label: 'Transcribe melody notes' },
  { id: 'chords', label: 'Detect chords and key' },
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

type MemoryMode = 'auto' | 'low' | 'fast';
const BACKEND_LABELS: Record<string, string> = {
  webgpu: 'GPU (fast mode)',
  'webgpu-lowmem': 'GPU (low-memory mode)',
  wasm: 'CPU (WebAssembly)',
  'none (not split)': 'Not split (full mix)',
};
/** Chrome reports approximate RAM in GB (capped at 8); Safari and Firefox report nothing. */
const DEVICE_MEMORY_GB = (navigator as unknown as { deviceMemory?: number }).deviceMemory;

/** Decide low-memory mode automatically: phones/tablets, small-RAM devices, or anything that crashed before. */
function autoLowMemory(): { low: boolean; reason: string } {
  if (localStorage.getItem(LOWMEM_FLAG) === '1') return { low: true, reason: 'a previous run ran out of memory on this device' };
  if (IS_MOBILE) return { low: true, reason: 'this is a phone or tablet' };
  if (DEVICE_MEMORY_GB !== undefined && DEVICE_MEMORY_GB <= 4) return { low: true, reason: `this device reports ${DEVICE_MEMORY_GB} GB of memory` };
  return { low: false, reason: 'this looks like a computer with enough memory' };
}

export default function App() {
  const analyzer = useMemo(() => new Analyzer(), []);
  const [file, setFile] = useState<File | null>(null);
  const [decoded, setDecoded] = useState<AudioBuffer | null>(null);
  const [fileDuration, setFileDuration] = useState<number | null>(null);
  const [offset, setOffset] = useState(0);
  const [length, setLength] = useState(30);
  const [memoryMode, setMemoryMode] = useState<MemoryMode>('auto');
  const auto = autoLowMemory();
  const lowMemory = memoryMode === 'auto' ? auto.low : memoryMode === 'low';
  const [status, setStatus] = useState<Status>('idle');
  const [progress, setProgress] = useState<Partial<Record<Stage, ProgressEvent>>>({});
  const [error, setError] = useState<string | null>(
    CRASHED_LAST_TIME
      ? 'The last analysis ran out of memory and the page reloaded. This device will use low-memory mode from now on (slower, but much lighter). Press Analyze to try again.'
      : null,
  );
  const [result, setResult] = useState<AnalysisResult | null>(null);
  const [log, setLog] = useState<string[]>([]);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [now, setNow] = useState(Date.now());
  const [dragging, setDragging] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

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
      if (!skipSeparation) sessionStorage.setItem(RUNNING_FLAG, '1');
      addLog(`Memory mode: ${lowMemory ? 'low' : 'fast'}${memoryMode === 'auto' ? ` (auto: ${auto.reason})` : ' (manual)'}`);
      const r = await analyzer.analyze(clip, { lowMemory, skipSeparation }, (p) => setProgress((prev) => ({ ...prev, [p.stage]: p })), addLog);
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
    } catch (e) {
      setStatus('error');
      setError((e as Error).message);
      addLog(`Error: ${(e as Error).message}`);
    } finally {
      sessionStorage.removeItem(RUNNING_FLAG);
    }
  }

  const elapsed = startedAt ? Math.round(((status === 'running' ? now : Date.now()) - startedAt) / 1000) : 0;

  return (
    <div className="app">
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

      <Recorder
        disabled={status === 'running' || status === 'decoding'}
        onRecorded={(f) => {
          addLog(`Recorded ${(f.size / 1024).toFixed(0)} KB (${f.type})`);
          pickFile(f);
        }}
        onError={(m) => setError(m)}
      />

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
            {lowMemory
              ? 'Low-memory mode: the splitting model loads in small pieces. Slower (a few minutes on a phone), but it shouldn’t crash.'
              : 'Fast mode: the whole splitting model loads at once.'}
            {memoryMode === 'auto' && ` Chosen automatically because ${auto.reason}.`}
          </p>
          <details className="advanced full">
            <summary>Advanced</summary>
            <label>
              Memory mode
              <select value={memoryMode} onChange={(e) => setMemoryMode(e.target.value as MemoryMode)}>
                <option value="auto">Automatic ({auto.low ? 'low-memory' : 'fast'})</option>
                <option value="low">Low-memory (slower, for phones)</option>
                <option value="fast">Fast (needs plenty of memory)</option>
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

      {result && <Results result={result} />}

      <details className="card log">
        <summary>Log</summary>
        <pre>{log.join('\n')}</pre>
      </details>
    </div>
  );
}

function Results({ result }: { result: AnalysisResult }) {
  const { chords, clip } = result;
  const flats = usesFlats(chords.key);
  const vocab = chordVocabulary(chords.segments);
  const split = !result.backend.startsWith('none');
  const vocalsQuiet = split && result.stemLevels.vocals < 0.15;

  const stemUrls = useMemo(() => {
    const urls: Record<string, string> = {};
    for (const name of STEM_NAMES) {
      const s = result.stems[name];
      urls[name] = URL.createObjectURL(encodeWav(s.left, s.right, clip.sampleRate));
    }
    urls.mix = URL.createObjectURL(encodeWav(clip.left, clip.right, clip.sampleRate));
    return urls;
  }, [result, clip]);
  useEffect(() => () => Object.values(stemUrls).forEach((u) => URL.revokeObjectURL(u)), [stemUrls]);

  const jsonUrl = useMemo(() => {
    const data = {
      clip: { offset: clip.offset, duration: clip.duration },
      key: chords.key ? keyName(chords.key) : null,
      chords: chords.segments.map((s) => ({ start: +s.start.toFixed(2), end: +s.end.toFixed(2), name: s.name, confidence: +s.confidence.toFixed(2) })),
      vocalMelody: result.vocalMelody.map((n) => ({ start: +n.start.toFixed(2), end: +n.end.toFixed(2), note: midiToName(n.midi, flats), midi: n.midi })),
      instrumentalTopLine: result.instrumentalTopLine.map((n) => ({ start: +n.start.toFixed(2), end: +n.end.toFixed(2), note: midiToName(n.midi, flats), midi: n.midi })),
      stemLevels: result.stemLevels,
      backend: result.backend,
      timings: result.timings,
    };
    return URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  }, [result, clip, chords, flats]);

  return (
    <>
      <section className="card summary">
        <div>
          <div className="muted small">Key</div>
          <div className="big">{chords.key ? keyName(chords.key) : '?'}</div>
        </div>
        <div className="grow">
          <div className="muted small">Chords, in order of appearance</div>
          <div className="chips">
            {vocab.length ? vocab.map((c) => <span key={c} className="chip">{c}</span>) : <span className="muted">none found</span>}
          </div>
        </div>
        <div>
          <div className="muted small">Ran on</div>
          <div>{BACKEND_LABELS[result.backend] ?? result.backend}</div>
          <div className="muted small">
            split {result.timings.separation.toFixed(0)} s · notes {result.timings.melody.toFixed(0)} s
          </div>
        </div>
      </section>

      <section className="card">
        <h2>Chord timeline</h2>
        <div className="timeline">
          {chords.segments.map((s, i) => (
            <div
              key={i}
              className={`seg ${s.root < 0 ? 'nc' : ''}`}
              style={{ flexGrow: s.end - s.start, opacity: s.root < 0 ? 1 : 0.55 + 0.45 * s.confidence }}
              title={`${fmtTime(clip.offset + s.start)}–${fmtTime(clip.offset + s.end)} · ${s.name}`}
            >
              {s.end - s.start > 0.6 ? s.name : ''}
            </div>
          ))}
        </div>
        <div className="axis">
          <span>{fmtTime(clip.offset)}</span>
          <span>{fmtTime(clip.offset + clip.duration)}</span>
        </div>
      </section>

      <section className="card">
        <h2>Notes</h2>
        <PianoRoll
          duration={clip.duration}
          offset={clip.offset}
          vocal={result.vocalMelody}
          topLine={result.instrumentalTopLine}
          chords={chords.segments}
          flats={flats}
        />
        <div className="legend">
          <span className="sw vocal" /> Vocal melody <span className="sw top" /> Instrumental top line (synth lead / chord tops)
        </div>
        {vocalsQuiet && (
          <p className="muted small">The vocal stem is very quiet in this clip, so the instrumental top line is probably the hook to follow.</p>
        )}
        <h3>Vocal melody</h3>
        <NoteText notes={result.vocalMelody} flats={flats} offset={clip.offset} />
        <h3>Instrumental top line</h3>
        <NoteText notes={result.instrumentalTopLine} flats={flats} offset={clip.offset} />
      </section>

      <section className="card">
        <h2>{split ? 'Stems' : 'Audio'}</h2>
        {split ? (
          <p className="muted small">Listen to these to judge how clean the split was. Bad separation means bad notes downstream.</p>
        ) : (
          <p className="muted small">This run skipped splitting, so there are no separate stems, only the original clip.</p>
        )}
        <div className="stems">
          <StemRow name="original clip" url={stemUrls.mix} level={1} />
          {split && STEM_NAMES.map((n) => <StemRow key={n} name={n} url={stemUrls[n]} level={result.stemLevels[n]} />)}
        </div>
        <p>
          <a href={jsonUrl} download="musictabify-analysis.json">
            Download results as JSON
          </a>
        </p>
      </section>
    </>
  );
}

function StemRow({ name, url, level }: { name: string; url: string; level: number }) {
  return (
    <div className="stem">
      <span className="name">{name}</span>
      <span className="level" title="relative loudness">
        <span style={{ width: `${Math.round(level * 100)}%` }} />
      </span>
      <audio controls preload="none" src={url} />
      <a href={url} download={`${name.replace(/\s+/g, '-')}.wav`}>
        wav
      </a>
    </div>
  );
}

/** Notes as text, one line per phrase (a gap of more than 0.6 s starts a new phrase). */
function NoteText({ notes, flats, offset }: { notes: MelodyNote[]; flats: boolean; offset: number }) {
  if (notes.length === 0) return <p className="muted">No notes found.</p>;
  const phrases: MelodyNote[][] = [];
  for (const n of notes) {
    const last = phrases[phrases.length - 1];
    if (last && n.start - last[last.length - 1].end < 0.6) last.push(n);
    else phrases.push([n]);
  }
  return (
    <div className="phrases">
      {phrases.map((p, i) => (
        <div key={i} className="phrase">
          <span className="muted time">{fmtTime(offset + p[0].start)}</span>
          {p.map((n, j) => (
            <span key={j} className="note" title={`${fmtTime(offset + n.start)} · ${(n.end - n.start).toFixed(2)} s`}>
              {midiToName(n.midi, flats)}
            </span>
          ))}
        </div>
      ))}
    </div>
  );
}

function fmtTime(s: number): string {
  const m = Math.floor(s / 60);
  const sec = s - m * 60;
  return `${m}:${sec.toFixed(1).padStart(4, '0')}`;
}
