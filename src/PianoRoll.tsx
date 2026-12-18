import { useEffect, useRef } from 'react';
import type { ChordSegment } from './pipeline/chords';
import type { MelodyNote } from './pipeline/melody';
import { midiToName } from './pipeline/music';

interface Props {
  duration: number;
  offset: number;
  vocal: MelodyNote[];
  topLine: MelodyNote[];
  chords: ChordSegment[];
  flats: boolean;
  /** Current playback position in clip seconds, or null when stopped. */
  playhead?: number | null;
  /** Called with clip seconds when the roll is clicked. */
  onSeek?: (t: number) => void;
}

const ROW = 9;
const LEFT = 40;
const TOP = 22;
const PX_PER_SEC = 40;

export function PianoRoll({ duration, offset, vocal, topLine, chords, flats, playhead, onSeek }: Props) {
  const scroller = useRef<HTMLDivElement>(null);
  // Keep the playhead in view while playing.
  useEffect(() => {
    const el = scroller.current;
    if (!el || playhead == null) return;
    const px = LEFT + playhead * PX_PER_SEC;
    if (px < el.scrollLeft + LEFT || px > el.scrollLeft + el.clientWidth - 40) el.scrollLeft = Math.max(0, px - LEFT - 20);
  }, [playhead]);
  const all = [...vocal, ...topLine];
  if (all.length === 0) return <p className="muted">No notes to draw.</p>;
  const lo = Math.min(...all.map((n) => n.midi)) - 2;
  const hi = Math.max(...all.map((n) => n.midi)) + 2;
  const rows = hi - lo + 1;
  const width = LEFT + duration * PX_PER_SEC + 10;
  const height = TOP + rows * ROW + 18;
  const y = (m: number) => TOP + (hi - m) * ROW;
  const x = (t: number) => LEFT + t * PX_PER_SEC;

  const rowsEls = [];
  for (let m = lo; m <= hi; m++) {
    const black = [1, 3, 6, 8, 10].includes(m % 12);
    rowsEls.push(<rect key={`r${m}`} x={LEFT} y={y(m)} width={width - LEFT} height={ROW} className={black ? 'pr-black' : 'pr-white'} />);
    if (m % 12 === 0 || m === lo || m === hi)
      rowsEls.push(
        <text key={`t${m}`} x={LEFT - 4} y={y(m) + ROW - 1} className="pr-label" textAnchor="end">
          {midiToName(m, flats)}
        </text>,
      );
  }
  const ticks = [];
  for (let t = 0; t <= duration; t += 5)
    ticks.push(
      <text key={`s${t}`} x={x(t)} y={height - 4} className="pr-label" textAnchor="middle">
        {(offset + t).toFixed(0)}s
      </text>,
    );

  return (
    <div className="pianoroll" ref={scroller}>
      <svg
        width={width}
        height={height}
        style={onSeek ? { cursor: 'pointer' } : undefined}
        onClick={(e) => {
          if (!onSeek) return;
          const t = (e.clientX - e.currentTarget.getBoundingClientRect().left - LEFT) / PX_PER_SEC;
          onSeek(Math.max(0, Math.min(duration, t)));
        }}
      >
        {rowsEls}
        {chords.map((c, i) => (
          <g key={`c${i}`}>
            <line x1={x(c.start)} x2={x(c.start)} y1={TOP - 16} y2={height - 16} className="pr-chordline" />
            {c.root >= 0 && c.end - c.start > 0.5 && (
              <text x={x(c.start) + 3} y={TOP - 6} className="pr-chord">
                {c.name}
              </text>
            )}
          </g>
        ))}
        {topLine.map((n, i) => (
          <rect key={`o${i}`} x={x(n.start)} y={y(n.midi) + 1} width={Math.max(2, (n.end - n.start) * PX_PER_SEC)} height={ROW - 2} rx={2} className="pr-top">
            <title>{`${midiToName(n.midi, flats)} · ${(offset + n.start).toFixed(2)}s`}</title>
          </rect>
        ))}
        {vocal.map((n, i) => (
          <rect key={`v${i}`} x={x(n.start)} y={y(n.midi) + 1} width={Math.max(2, (n.end - n.start) * PX_PER_SEC)} height={ROW - 2} rx={2} className="pr-vocal">
            <title>{`${midiToName(n.midi, flats)} · ${(offset + n.start).toFixed(2)}s`}</title>
          </rect>
        ))}
        {ticks}
        {playhead != null && <line x1={x(playhead)} x2={x(playhead)} y1={TOP - 16} y2={height - 16} className="pr-playhead" />}
      </svg>
    </div>
  );
}
