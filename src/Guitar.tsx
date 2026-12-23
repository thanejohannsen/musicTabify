import { useEffect, useMemo, useRef, useState } from 'react';
import type { AnalysisResult } from './pipeline/analyze';
import type { Rhythm } from './pipeline/rhythm';
import { chartBars, renderBarTab, type Strum, timedChords, type TimedChord } from './guitar/chart';
import { pitchClassName } from './pipeline/music';
import { INSTRUMENT_NAMES } from './pipeline/instruments';
import { fretMelody, renderTabBlocks, type TabBlock } from './guitar/fretboard';
import { rankCapos, voicingsFor, type Voicing } from './guitar/voicings';
import { chordChanges, findLoop, romanNumeral, type ProgressionChord } from './guitar/summary';

const QUALITY_SUFFIX: Record<string, string> = { maj: '', min: 'm', '7': '7', maj7: 'maj7', m7: 'm7', sus2: 'sus2', sus4: 'sus4', dim: 'dim' };

/** "Play it on guitar": chord loop, chord shapes (with a capo suggestion) and melody tab. */
export function Guitar({
  result,
  flats,
  preferVocal,
  rhythm,
  strum,
  playhead,
}: {
  result: AnalysisResult;
  flats: boolean;
  preferVocal: boolean;
  rhythm: Rhythm | null;
  strum: Strum;
  /** Current playback position in clip seconds, or null when stopped. */
  playhead: number | null;
}) {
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
  const narrow = useNarrow();

  const timed = useMemo(() => timedChords(chords.segments), [chords]);
  const bars = useMemo(() => (rhythm ? chartBars(timed, rhythm, result.clip.duration) : []), [timed, rhythm, result.clip.duration]);

  const unique = useMemo(() => [...new Map(changes.map((c) => [c.name, c])).values()], [changes]);
  const melody = line === 'vocal' ? result.vocalMelody : result.instrumentalTopLine;
  const [octave, setOctave] = useState(0);
  const tab = useMemo(
    () => fretMelody(octave ? melody.map((n) => ({ ...n, midi: n.midi + 12 * octave })) : melody, { capo }),
    [melody, capo, octave],
  );
  // Name the top line after the instrument heard in it (e.g. "Harmonica"), not just "synth".
  const topName = useMemo(() => {
    const ids = [...new Set((result.instruments?.other ?? []).map((x) => x.id))].filter((id) => id !== 'voice_oohs');
    return ids.length ? ids.map((id) => INSTRUMENT_NAMES[id]).join(' / ') : 'Synth';
  }, [result.instruments]);
  const shapeOf = (c: { root: number; quality: string }) => `${pitchClassName((c.root - capo + 12) % 12, flats)}${QUALITY_SUFFIX[c.quality]}`;
  const chordLabel = (c: TimedChord) => (capo ? `${c.name} (${shapeOf(c)})` : c.name);
  const barTab = useMemo(
    () => (rhythm && bars.length ? renderBarTab(tab, bars, rhythm, { barsPerLine: narrow ? 1 : 2, chordLabel }) : null),
    // chordLabel only depends on capo and flats
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tab, bars, rhythm, narrow, capo, flats],
  );
  const phraseBlocks = useMemo(() => renderTabBlocks(tab), [tab]);
  const showBars = view === 'bars' && barTab != null;
  const blocks: TabBlock[] = showBars ? barTab.blocks : phraseBlocks;
  const tabText = blocks.map((b) => b.text);
  const active = playhead == null ? -1 : blocks.findIndex((b) => playhead >= b.start - 0.05 && playhead < b.end);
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

      {result.tuningCents != null && Math.abs(result.tuningCents) >= 15 && (
        <p className="tuning-note small">
          This recording is about {Math.round(Math.abs(result.tuningCents))} cents {result.tuningCents > 0 ? 'sharp' : 'flat'} of standard tuning
          (between two notes), so it will sound out of tune if you play along with it as is. To match it, set your tuner to A ={' '}
          {(440 * 2 ** (result.tuningCents / 1200)).toFixed(0)} Hz and tune every string to that. The chords and tab below are shown at
          normal pitch.
        </p>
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

      {changes.length > 0 && (
        <div className="strum">
          <div className="small">
            <strong>Suggested strum:</strong> {strum.name}
            {rhythm && <span className="muted"> (about {Math.round(rhythm.bpm)} BPM)</span>}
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
          <div className="muted small">{strum.tip} ↓ is a down strum, ↑ is an up strum. Repeat it every bar.</div>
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
                {topName} / top line
              </button>
            </div>
            <div className="seg-toggle" title="Play the line an octave lower or higher, which often fits the guitar better">
              <button className={octave === -1 ? 'on' : ''} onClick={() => setOctave(octave === -1 ? 0 : -1)}>
                Octave down
              </button>
              <button className={octave === 1 ? 'on' : ''} onClick={() => setOctave(octave === 1 ? 0 : 1)}>
                Octave up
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
            {blocks.map((block, i) => (
              <TabPre key={i} block={block} bars={showBars} time={i === active ? playhead : null} />
            ))}
          </div>
        </>
      )}
    </section>
  );
}

/** One block of tab, with a moving line over the strings while that part plays. */
function TabPre({ block, bars, time }: { block: TabBlock; bars: boolean; time: number | null }) {
  const ref = useRef<HTMLPreElement>(null);
  const playing = time != null;
  useEffect(() => {
    // Bring the block being played into view (only scrolls if it's off screen).
    // Only while the tab is on screen, so it doesn't pull you away from another part of the page.
    const box = ref.current?.parentElement?.getBoundingClientRect();
    if (playing && box && box.bottom > 0 && box.top < window.innerHeight) ref.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [playing]);
  const lines = block.text.split('\n');
  return (
    <pre ref={ref} className={playing ? 'playing' : undefined}>
      {bars
        ? lines.map((l, j) => (
            <span key={j} className={['tab-bar', 'tab-chords', 'tab-count'][j] ?? undefined}>
              {l}
              {'\n'}
            </span>
          ))
        : block.text}
      {playing && (
        <span
          className="tab-playhead"
          style={{ left: `${block.column(time) + 0.5}ch`, top: `${block.firstStringLine * 1.35}em`, height: `${6 * 1.35}em` }}
        />
      )}
    </pre>
  );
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
