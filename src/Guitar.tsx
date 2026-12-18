import { useEffect, useMemo, useState } from 'react';
import { rhythmFor, type AnalysisResult } from './pipeline/analyze';
import type { Rhythm } from './pipeline/rhythm';
import { beatsLabel, chartBars, findBarLoop, renderBarTab, suggestStrum, timedChords, type TimedChord } from './guitar/chart';
import { pitchClassName } from './pipeline/music';
import { fretMelody, renderTab } from './guitar/fretboard';
import { rankCapos, voicingsFor, type Voicing } from './guitar/voicings';
import { chordChanges, findLoop, romanNumeral, type ProgressionChord } from './guitar/summary';

const QUALITY_SUFFIX: Record<string, string> = { maj: '', min: 'm', '7': '7', maj7: 'maj7', m7: 'm7', sus2: 'sus2', sus4: 'sus4', dim: 'dim' };

/** "Play it on guitar": chord loop, chord shapes (with a capo suggestion) and melody tab. */
export function Guitar({ result, flats, preferVocal }: { result: AnalysisResult; flats: boolean; preferVocal: boolean }) {
  const { chords } = result;
  const changes = useMemo(() => chordChanges(chords.segments), [chords]);
  const loop = useMemo(() => findLoop(changes), [changes]);
  const capos = useMemo(() => rankCapos(changes.map((c) => ({ root: c.root, quality: c.quality, seconds: c.seconds }))), [changes]);
  const suggested = capos[0]?.capo ?? 0;
  const noCapoScore = capos.find((c) => c.capo === 0)?.score ?? 0;
  const [capo, setCapo] = useState<number>(suggested);
  const [line, setLine] = useState<'vocal' | 'top'>(preferVocal ? 'vocal' : 'top');
  const [copied, setCopied] = useState(false);
  const [view, setView] = useState<'bars' | 'phrases'>('bars');
  const [tempo, setTempo] = useState<0.5 | 1 | 2>(1);
  const [shift, setShift] = useState(0);
  const narrow = useNarrow();

  // Beat grid, with the player's corrections (half / double time, moving the bar line).
  const detected = useMemo(() => rhythmFor(result), [result]);
  const rhythm = useMemo<Rhythm | null>(() => {
    if (!detected) return null;
    const beat = detected.beat / tempo;
    return { ...detected, bpm: Math.round(detected.bpm * tempo * 10) / 10, beat, downbeat: (((detected.downbeat + shift) % 4) + 4) % 4 };
  }, [detected, tempo, shift]);
  const timed = useMemo(() => timedChords(chords.segments), [chords]);
  const bars = useMemo(() => (rhythm ? chartBars(timed, rhythm, result.clip.duration) : []), [timed, rhythm, result.clip.duration]);
  const barLoop = useMemo(() => findBarLoop(bars), [bars]);
  const strum = useMemo(() => suggestStrum(detected?.feel), [detected]);

  const unique = useMemo(() => [...new Map(changes.map((c) => [c.name, c])).values()], [changes]);
  const melody = line === 'vocal' ? result.vocalMelody : result.instrumentalTopLine;
  const tab = useMemo(() => fretMelody(melody, { capo }), [melody, capo]);
  const shapeOf = (c: { root: number; quality: string }) => `${pitchClassName((c.root - capo + 12) % 12, flats)}${QUALITY_SUFFIX[c.quality]}`;
  const chordLabel = (c: TimedChord) => (capo ? `${c.name} (${shapeOf(c)})` : c.name);
  const barTab = useMemo(
    () => (rhythm && bars.length ? renderBarTab(tab, bars, rhythm, { barsPerLine: narrow ? 1 : 2, chordLabel }) : null),
    // chordLabel only depends on capo and flats
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tab, bars, rhythm, narrow, capo, flats],
  );
  const phraseText = useMemo(() => renderTab(tab), [tab]);
  const showBars = view === 'bars' && barTab != null;
  const tabText = showBars ? barTab.blocks : phraseText;
  const shifted = tab.filter((n) => n.octaveShifted).length;

  if (changes.length === 0 && melody.length === 0) return null;

  const capoNote =
    suggested === 0
      ? 'These chords are easiest without a capo.'
      : noCapoScore - capos[0].score > 0.4
        ? `Capo ${suggested} turns these into easy open shapes.`
        : `Capo ${suggested} makes these a little easier.`;

  return (
    <section className="card guitar">
      <h2>Play it on guitar</h2>

      {changes.length > 0 && (
        <div className="loop">
          <div className="muted small">{loop.repeats > 1 ? `Chord loop (plays about ${loop.repeats}× in this clip)` : 'Chord progression in this clip'}</div>
          <div className="loop-chords">
            {loop.chords.map((c, i) => (
              <span key={i} className="loop-chord">
                <strong>{c.name}</strong>
                {chords.key && <span className="muted small">{romanNumeral(c, chords.key)}</span>}
              </span>
            ))}
          </div>
        </div>
      )}

      <div className="capo-row">
        <label>
          Capo
          <select value={capo} onChange={(e) => setCapo(Number(e.target.value))}>
            {[0, 1, 2, 3, 4, 5, 6, 7].map((c) => (
              <option key={c} value={c}>
                {c === 0 ? 'No capo' : `Fret ${c}`}
                {c === suggested ? ' (easiest)' : ''}
              </option>
            ))}
          </select>
        </label>
        <span className="muted small">
          {capoNote} Frets below are counted from the capo.
        </span>
      </div>

      {unique.length > 0 && (
        <div className="shapes">
          {unique.map((c) => (
            <ChordCard key={c.name} chord={c} capo={capo} flats={flats} />
          ))}
        </div>
      )}

      {rhythm && barLoop && (
        <div className="looper">
          <h3>Looper chart</h3>
          <div className="looper-meta">
            <span>
              <strong>{rhythm.bpm} BPM</strong>, 4/4
              {detected && detected.confidence < 0.25 && <span className="muted small"> (tempo guess, not certain)</span>}
            </span>
            <span className="looper-fix">
              <button className="secondary small-btn" onClick={() => setTempo(tempo === 1 ? 0.5 : 1)} title="If the count feels twice as fast as the song">
                {tempo === 0.5 ? 'Normal tempo' : 'Half tempo'}
              </button>
              <button className="secondary small-btn" onClick={() => setTempo(tempo === 1 ? 2 : 1)} title="If the count feels twice as slow as the song">
                {tempo === 2 ? 'Normal tempo' : 'Double tempo'}
              </button>
              <button className="secondary small-btn" onClick={() => setShift(shift - 1)} title="Move every bar line one beat earlier">
                ◀ Bar line
              </button>
              <button className="secondary small-btn" onClick={() => setShift(shift + 1)} title="Move every bar line one beat later">
                Bar line ▶
              </button>
            </span>
          </div>
          <div className="loop-strip">
            {barLoop.runs.map((run, i) => (
              <div key={i} className={`loop-block${run.chord ? '' : ' empty'}`} style={{ flexGrow: run.beats }}>
                <strong>{run.chord?.name ?? 'no chord'}</strong>
                {run.chord && capo > 0 && <span className="muted small">shape {shapeOf(run.chord)}</span>}
                <span className="small">{beatsLabel(run.beats)}</span>
              </div>
            ))}
          </div>
          <p className="small">
            {barLoop.repeats >= 1.5 ? (
              <>
                Record <strong>{barLoop.length} bar{barLoop.length > 1 ? 's' : ''}</strong> ({barLoop.length * 4} beats, about{' '}
                {(barLoop.length * 4 * rhythm.beat).toFixed(1)} s) on the looper, then it repeats. Count in "1, 2, 3, 4" and start on the 1.
                In this clip the loop starts at bar {bars[barLoop.start].number} ({formatTime(result.clip.offset + Math.max(0, bars[barLoop.start].start))}).
              </>
            ) : (
              <>
                No repeat found inside this clip, so this is the whole clip: {barLoop.length} bars, about{' '}
                {(barLoop.length * 4 * rhythm.beat).toFixed(1)} s. A longer clip of the same section usually shows the loop.
              </>
            )}
          </p>
          <div className="strum">
            <div className="small">
              <strong>Strum: {strum.name}</strong> <span className="muted">(a suggestion)</span>
            </div>
            <table className="strum-grid">
              <tbody>
                <tr className="muted">
                  {['1', '&', '2', '&', '3', '&', '4', '&'].map((c, i) => (
                    <td key={i}>{c}</td>
                  ))}
                </tr>
                <tr>
                  {strum.pattern.map((p, i) => (
                    <td key={i} className={p ? 'hit' : 'miss'}>
                      {p === 'D' ? '↓' : p === 'U' ? '↑' : '·'}
                    </td>
                  ))}
                </tr>
              </tbody>
            </table>
            <div className="muted small">{strum.tip} Same pattern every bar; when a bar has two chords, change on beat 3.</div>
          </div>
        </div>
      )}

      {melody.length > 0 && (
        <>
          <div className="tab-head">
            <h3>Melody tab</h3>
            <div className="seg-toggle">
              <button className={line === 'vocal' ? 'on' : ''} onClick={() => setLine('vocal')}>
                Vocal
              </button>
              <button className={line === 'top' ? 'on' : ''} onClick={() => setLine('top')}>
                Synth / top line
              </button>
            </div>
            {barTab && (
              <div className="seg-toggle">
                <button className={view === 'bars' ? 'on' : ''} onClick={() => setView('bars')}>
                  Bars + chords
                </button>
                <button className={view === 'phrases' ? 'on' : ''} onClick={() => setView('phrases')}>
                  Phrases
                </button>
              </div>
            )}
            <button
              className="secondary small-btn"
              onClick={async () => {
                const header = [capo ? `Capo ${capo}` : '', showBars && rhythm ? `${rhythm.bpm} BPM, 4/4` : ''].filter(Boolean).join(', ');
                const head = header ? header + '\n\n' : '';
                await navigator.clipboard.writeText(head + tabText.join('\n\n'));
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              }}
            >
              {copied ? 'Copied' : 'Copy tab'}
            </button>
          </div>
          <p className="muted small">
            Top line is the high e string.{' '}
            {showBars
              ? 'Each line is a bar or two: chord names sit where the chord starts, and the count under them is 1 & 2 & 3 & 4 & (each dash pair is a 16th note).'
              : 'Each block is one phrase; dashes roughly follow the timing.'}{' '}
            Frets are picked to keep your hand in one area of the neck.
            {showBars && barTab.dropped > 0 && ` ${barTab.dropped} very fast note${barTab.dropped > 1 ? 's' : ''} didn't fit the 16th grid and ${barTab.dropped > 1 ? 'were' : 'was'} left out.`}
            {shifted > 0 && ` ${shifted} note${shifted > 1 ? 's were' : ' was'} moved an octave to fit on the guitar.`}
          </p>
          <div className="tab">
            {tabText.map((block, i) => (
              <pre key={i}>
                {showBars
                  ? block.split('\n').map((l, j) => (
                      <span key={j} className={['tab-bar', 'tab-chords', 'tab-count'][j] ?? undefined}>
                        {l}
                        {'\n'}
                      </span>
                    ))
                  : block}
              </pre>
            ))}
          </div>
        </>
      )}
    </section>
  );
}

function formatTime(t: number): string {
  const m = Math.floor(t / 60);
  return `${m}:${(t - m * 60).toFixed(1).padStart(4, '0')}`;
}

/** True on phone-width screens, where one bar per tab line fits better. */
function useNarrow(): boolean {
  const [narrow, setNarrow] = useState(() => typeof window !== 'undefined' && window.matchMedia('(max-width: 600px)').matches);
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 600px)');
    const on = () => setNarrow(mq.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  return narrow;
}

function ChordCard({ chord, capo, flats }: { chord: ProgressionChord; capo: number; flats: boolean }) {
  const options = useMemo(() => voicingsFor(chord.root, chord.quality, capo), [chord, capo]);
  const [i, setI] = useState(0);
  const v = options[Math.min(i, options.length - 1)];
  // With a capo, say which familiar shape to play ("play as A").
  const shapeName = capo ? `${pitchClassName((chord.root - capo + 12) % 12, flats)}${QUALITY_SUFFIX[chord.quality]}` : null;
  if (!v) return null;
  return (
    <div className="chord-card">
      <div className="chord-name">{chord.name}</div>
      <ChordDiagram v={v} />
      <div className="muted small">{shapeName && !v.barre ? `play as ${shapeName}` : v.shape}</div>
      {options.length > 1 && (
        <button className="link-btn" onClick={() => setI((i + 1) % options.length)} title="Show another way to play it">
          other shape ({(i % options.length) + 1}/{options.length})
        </button>
      )}
    </div>
  );
}

/** Standard chord box: strings vertical (low E on the left), frets horizontal. */
function ChordDiagram({ v }: { v: Voicing }) {
  const W = 92;
  const H = 108;
  const left = 14;
  const top = 22;
  const sx = (W - left - 8) / 5;
  const fy = 16;
  const fretted = v.frets.filter((f) => f > 0);
  const maxF = Math.max(0, ...fretted);
  const minF = fretted.length ? Math.min(...fretted) : 1;
  const start = maxF <= 5 ? 1 : minF; // first fret shown
  const x = (s: number) => left + s * sx;
  const y = (f: number) => top + (f - start + 0.5) * fy;

  return (
    <svg width={W} height={H} className="diagram" role="img" aria-label={`frets ${v.frets.join(' ')}`}>
      {start === 1 ? (
        <rect x={left} y={top - 3} width={5 * sx} height={3} className="nut" />
      ) : (
        <text x={2} y={top + fy * 0.7} className="fret-label">
          {start}
        </text>
      )}
      {[0, 1, 2, 3, 4, 5].map((f) => (
        <line key={`f${f}`} x1={left} x2={left + 5 * sx} y1={top + f * fy} y2={top + f * fy} className="fret" />
      ))}
      {[0, 1, 2, 3, 4, 5].map((s) => (
        <line key={`s${s}`} x1={x(s)} x2={x(s)} y1={top} y2={top + 5 * fy} className="string" />
      ))}
      {v.barre != null && v.barre >= start && (() => {
        const strings = v.frets.map((f, s) => (f === v.barre ? s : -1)).filter((s) => s >= 0);
        const a = Math.min(...strings);
        const b = Math.max(...strings);
        return <rect x={x(a) - 5} y={y(v.barre) - 5} width={x(b) - x(a) + 10} height={10} rx={5} className="dot" />;
      })()}
      {v.frets.map((f, s) =>
        f < 0 ? (
          <text key={s} x={x(s)} y={top - 7} className="mark" textAnchor="middle">
            ×
          </text>
        ) : f === 0 ? (
          <circle key={s} cx={x(s)} cy={top - 10} r={3.5} className="open" />
        ) : v.barre === f ? null : (
          <circle key={s} cx={x(s)} cy={y(f)} r={5} className="dot" />
        ),
      )}
    </svg>
  );
}
