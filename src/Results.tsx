import { useEffect, useMemo, useRef, useState } from 'react';
import { instrumentsFor, rhythmFor, type AnalysisResult } from './pipeline/analyze';
import { INSTRUMENT_NAMES, type InstrumentId, type Instruments } from './pipeline/instruments';
import { suggestStrum } from './guitar/chart';
import { chordVocabulary } from './pipeline/chords';
import { keyName, midiToName, usesFlats } from './pipeline/music';
import { STEM_NAMES } from './pipeline/protocol';
import { encodeWav } from './pipeline/wav';
import type { MelodyNote } from './pipeline/melody';
import { PianoRoll } from './PianoRoll';
import { Guitar } from './Guitar';

/** Stable per-result key so the guitar view resets (capo, line) when a different result is shown. */
const resultIds = new WeakMap<AnalysisResult, number>();
let nextResultId = 1;
/** "Voice and Harmonica" style list of the distinct instruments in order. */
function describe(ids: InstrumentId[]): string {
  const names = [...new Set(ids)].map((id) => INSTRUMENT_NAMES[id]);
  return names.length > 1 ? names.join(' and ') : (names[0] ?? 'nothing');
}

function resultKey(r: AnalysisResult): number {
  if (!resultIds.has(r)) resultIds.set(r, nextResultId++);
  return resultIds.get(r)!;
}
import { NotePlayer, type Mix, type PlayParts, type Sound } from './player';

const BACKEND_LABELS: Record<string, string> = {
  webgpu: 'GPU (fast mode)',
  'webgpu-lowmem': 'GPU (low-memory mode)',
  wasm: 'CPU (WebAssembly)',
  server: 'Splitting server',
  'none (not split)': 'Not split (full mix)',
};

export function Results({ result }: { result: AnalysisResult }) {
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

  // Beat grid (worked out from the stems for results saved before beat detection existed) and the strum to suggest.
  const rhythm = useMemo(() => rhythmFor(result), [result]);
  const strum = useMemo(() => suggestStrum(rhythm?.feel), [rhythm]);

  const jsonUrl = useMemo(() => {
    const data = {
      clip: { offset: clip.offset, duration: clip.duration },
      key: chords.key ? keyName(chords.key) : null,
      tuningCents: result.tuningCents != null ? Math.round(result.tuningCents) : null,
      bpm: rhythm?.bpm ?? null,
      instruments: result.instruments
        ? {
            vocal: result.instruments.vocal.map((x) => ({ start: +x.start.toFixed(1), end: +x.end.toFixed(1), name: INSTRUMENT_NAMES[x.id] })),
            other: result.instruments.other.map((x) => ({ start: +x.start.toFixed(1), end: +x.end.toFixed(1), name: INSTRUMENT_NAMES[x.id] })),
            chords: INSTRUMENT_NAMES[result.instruments.chords],
          }
        : null,
      instrumentsError: result.instrumentsError ?? null,
      chords: chords.segments.map((s) => ({ start: +s.start.toFixed(2), end: +s.end.toFixed(2), name: s.name, confidence: +s.confidence.toFixed(2) })),
      vocalMelody: result.vocalMelody.map((n) => ({ start: +n.start.toFixed(2), end: +n.end.toFixed(2), note: midiToName(n.midi, flats), midi: n.midi })),
      instrumentalTopLine: result.instrumentalTopLine.map((n) => ({ start: +n.start.toFixed(2), end: +n.end.toFixed(2), note: midiToName(n.midi, flats), midi: n.midi })),
      stemLevels: result.stemLevels,
      backend: result.backend,
      timings: result.timings,
    };
    return URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  }, [result, clip, chords, flats, rhythm]);

  // ---- Note playback ----
  const playerRef = useRef<NotePlayer | null>(null);
  const [playhead, setPlayhead] = useState<number | null>(null);
  const [mix, setMix] = useState<Mix>('both');
  const [parts, setParts] = useState<PlayParts>({ vocal: true, top: !vocalsHaveNotes(result), chords: true });
  const [speed, setSpeed] = useState(1);
  const [volume, setVolume] = useState(0.8);
  const [sound, setSound] = useState<Sound>('original');
  const [instruments, setInstruments] = useState<Instruments | null | undefined>(result.instruments);
  const [loadingSounds, setLoadingSounds] = useState(false);


  useEffect(() => {
    // Built lazily on first Play (browsers only allow sound after a click); thrown away when the result changes.
    return () => {
      playerRef.current?.dispose();
      playerRef.current = null;
      setPlayhead(null);
    };
  }, [result, stemUrls]);

  useEffect(() => {
    if (playhead == null) return;
    let raf = 0;
    const tick = () => {
      const p = playerRef.current?.position();
      if (p == null || p >= clip.duration) {
        playerRef.current?.stop();
        setPlayhead(null);
        return;
      }
      setPlayhead(p);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
    // Only (re)start the loop when playback starts or stops.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playhead == null]);

  function player(): NotePlayer {
    if (!playerRef.current) {
      playerRef.current = new NotePlayer(stemUrls.mix, result.vocalMelody, result.instrumentalTopLine, chords.segments);
      playerRef.current.setMix(mix);
      playerRef.current.setVolume(volume);
      playerRef.current.setSound(sound, { rhythm, pattern: strum.pattern });
      playerRef.current.setInstruments(instruments ?? null);
    }
    return playerRef.current;
  }

  async function playFrom(t: number, opts: { speed?: number; parts?: PlayParts } = {}) {
    const from = Math.max(0, Math.min(t, clip.duration - 0.1));
    if (sound === 'original' && result.instruments === undefined) {
      // Saved before instrument recognition existed: work it out now (first play only).
      setLoadingSounds(true);
      const found = await instrumentsFor(result);
      setInstruments(found);
      player().setInstruments(found);
    }
    setLoadingSounds(sound === 'original');
    try {
      await player().play(from, opts.speed ?? speed, opts.parts ?? parts);
    } finally {
      setLoadingSounds(false);
    }
    setPlayhead(from);
  }

  function stop() {
    playerRef.current?.stop();
    setPlayhead(null);
  }

  /** Settings that change what's scheduled restart playback from the current spot. */
  function restartIfPlaying(opts: { speed?: number; parts?: PlayParts } = {}) {
    const p = playerRef.current?.position();
    if (p != null) playFrom(p, opts);
  }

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

      <section className="card player">
        <button className={playhead != null ? 'stop' : ''} onClick={() => (playhead != null ? stop() : playFrom(0))}>
          {loadingSounds ? 'Loading sounds…' : playhead != null ? '■ Stop' : '▶ Play the notes'}
        </button>
        <div className="seg-ctl" role="group" aria-label="What to hear">
          {(
            [
              ['notes', 'Notes only'],
              ['both', 'Notes + original'],
              ['original', 'Original only'],
            ] as const
          ).map(([m, label]) => (
            <button
              key={m}
              className={mix === m ? 'on' : ''}
              onClick={() => {
                setMix(m);
                playerRef.current?.setMix(m);
              }}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="parts">
          {(
            [
              ['vocal', 'Melody'],
              ['top', 'Top line'],
              ['chords', 'Chords'],
            ] as const
          ).map(([k, label]) => (
            <label key={k} className="check">
              <input
                type="checkbox"
                checked={parts[k]}
                onChange={(e) => {
                  const next = { ...parts, [k]: e.target.checked };
                  setParts(next);
                  restartIfPlaying({ parts: next });
                }}
              />
              {label}
            </label>
          ))}
        </div>
        <div className="seg-ctl" role="group" aria-label="Sound">
          {(
            [
              ['original', 'Original instrument'],
              ['guitar', 'Guitar'],
            ] as const
          ).map(([k, label]) => (
            <button
              key={k}
              className={sound === k ? 'on' : ''}
              onClick={() => {
                setSound(k);
                playerRef.current?.setSound(k, { rhythm, pattern: strum.pattern });
                restartIfPlaying();
              }}
            >
              {label}
            </button>
          ))}
        </div>
        <label className="inline">
          Speed
          <select
            value={speed}
            onChange={(e) => {
              const s = Number(e.target.value);
              setSpeed(s);
              restartIfPlaying({ speed: s });
            }}
          >
            <option value={1}>100%</option>
            <option value={0.75}>75%</option>
            <option value={0.5}>50%</option>
          </select>
        </label>
        <label className="inline">
          Volume
          <input
            type="range"
            min={0}
            max={1}
            step={0.05}
            value={volume}
            onChange={(e) => {
              const v = Number(e.target.value);
              setVolume(v);
              playerRef.current?.setVolume(v);
            }}
          />
        </label>
        <span className="muted small time">
          {fmtTime(clip.offset + (playhead ?? 0))} / {fmtTime(clip.offset + clip.duration)}
        </span>
        {sound === 'original' && instruments && (
          <p className="small full instruments">
            Heard in the clip: melody on {describe(instruments.vocal.map((x) => x.id))}, top line on{' '}
            {describe(instruments.other.map((x) => x.id))}, chords on {INSTRUMENT_NAMES[instruments.chords]}.
          </p>
        )}
        <p className="muted small full">
          Switch between "Notes + original" and "Original only" while it plays to compare. Click the piano roll or chord timeline to play
          from that spot.
        </p>
      </section>

      <Guitar
        key={resultKey(result)}
        result={result}
        flats={flats}
        preferVocal={vocalsHaveNotes(result)}
        rhythm={rhythm}
        strum={strum}
        playhead={playhead}
      />

      <section className="card">
        <h2>Chord timeline</h2>
        <div
          className="timeline"
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            playFrom(((e.clientX - r.left) / r.width) * clip.duration);
          }}
        >
          {playhead != null && <div className="playhead" style={{ left: `${(playhead / clip.duration) * 100}%` }} />}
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
          playhead={playhead}
          onSeek={(t) => playFrom(t)}
        />
        <div className="legend">
          <span className="sw vocal" /> Vocal melody <span className="sw top" /> Instrumental top line (synth lead / chord tops)
        </div>
        {vocalsQuiet && (
          <p className="muted small">The vocal stem is very quiet in this clip, so the instrumental top line is probably the hook to follow.</p>
        )}
        <h3>Vocal melody</h3>
        <NoteText notes={result.vocalMelody} flats={flats} offset={clip.offset} playhead={playhead} />
        <h3>Instrumental top line</h3>
        <NoteText notes={result.instrumentalTopLine} flats={flats} offset={clip.offset} playhead={playhead} />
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
function NoteText({ notes, flats, offset, playhead }: { notes: MelodyNote[]; flats: boolean; offset: number; playhead: number | null }) {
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
            <span
              key={j}
              className={`note ${playhead != null && n.start <= playhead && playhead < n.end ? 'playing' : ''}`}
              title={`${fmtTime(offset + n.start)} · ${(n.end - n.start).toFixed(2)} s`}>
              {midiToName(n.midi, flats)}
            </span>
          ))}
        </div>
      ))}
    </div>
  );
}

/** If the vocal stem gave a real melody, play that alone by default; otherwise include the instrumental top line. */
function vocalsHaveNotes(r: AnalysisResult): boolean {
  const split = !r.backend.startsWith('none');
  return r.vocalMelody.length >= 8 && (!split || r.stemLevels.vocals >= 0.15);
}

export function fmtTime(s: number): string {
  const m = Math.floor(s / 60);
  const sec = s - m * 60;
  return `${m}:${sec.toFixed(1).padStart(4, '0')}`;
}
