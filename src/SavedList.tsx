import { useEffect, useRef, useState } from 'react';
import { canShareFile, downloadFile, fmtBytes } from './media';
import { clearSaves, deleteSave, exportSave, importSave, listSaves, renameSave, SAVES_WARN_BYTES, type SaveMeta } from './saves';
import { fmtTime } from './Results';

const IS_IOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.userAgent.includes('Macintosh') && navigator.maxTouchPoints > 1);

interface Props {
  /** Bumped by the parent whenever a new save is written, to refresh the list. */
  version: number;
  openId: string | null;
  disabled?: boolean;
  onOpen: (meta: SaveMeta) => void;
  onError: (message: string) => void;
}

/** The list of saved results: open, rename, export, delete, clear all, import. */
export function SavedList({ version, openId, disabled, onOpen, onError }: Props) {
  const [saves, setSaves] = useState<SaveMeta[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const importRef = useRef<HTMLInputElement>(null);

  async function refresh() {
    try {
      setSaves(await listSaves());
    } catch (e) {
      setSaves([]);
      onError((e as Error).message);
    }
  }
  useEffect(() => {
    refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [version]);

  if (saves == null) return null;
  const total = saves.reduce((n, s) => n + s.bytes, 0);

  async function act(id: string, fn: () => Promise<unknown>) {
    setBusy(id);
    try {
      await fn();
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setBusy(null);
      refresh();
    }
  }

  return (
    <details className="card saved">
      <summary>
        <h2>Saved results</h2>
        <span className="muted small">
          {saves.length === 0 ? 'none yet' : `${saves.length} saved · ${fmtBytes(total)}`}
        </span>
      </summary>
      {saves.length === 0 ? (
        <p className="muted small">Every analysis you run is saved here automatically, so you can open it again after a refresh.</p>
      ) : (
        <ul className="save-list">
          {saves.map((s) => (
            <li key={s.id} className={s.id === openId ? 'open' : ''}>
              <button className="link name" disabled={disabled || busy != null} onClick={() => onOpen(s)} title="Open this result">
                {s.name}
              </button>
              <span className="muted small meta">
                {new Date(s.createdAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}
                {' · '}
                {s.key ?? '?'}
                {s.chords.length > 0 && ` · ${s.chords.slice(0, 5).join(' ')}${s.chords.length > 5 ? '…' : ''}`}
                {' · '}
                {fmtTime(s.duration)} · {fmtBytes(s.bytes)}
                {!s.split && ' · not split'}
              </span>
              <span className="actions">
                <button
                  className="link"
                  disabled={busy != null}
                  onClick={() => {
                    const name = prompt('Rename this save', s.name)?.trim();
                    if (name) act(s.id, () => renameSave(s.id, name));
                  }}
                >
                  Rename
                </button>
                <button
                  className="link"
                  disabled={busy != null}
                  onClick={() =>
                    act(s.id, async () => {
                      const f = await exportSave(s.id);
                      if (IS_IOS && canShareFile(f)) await navigator.share({ files: [f] }).catch(() => {});
                      else downloadFile(f, f.name);
                    })
                  }
                >
                  Export
                </button>
                <button
                  className="link danger"
                  disabled={busy != null}
                  onClick={() => confirm(`Delete "${s.name}"?`) && act(s.id, () => deleteSave(s.id))}
                >
                  Delete
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}
      {total > SAVES_WARN_BYTES && (
        <p className="warn small">Saves are using {fmtBytes(total)}. Consider deleting old ones or clearing them all.</p>
      )}
      <div className="saved-foot">
        <input
          ref={importRef}
          type="file"
          accept=".json,application/json"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = '';
            if (f) act('import', () => importSave(f));
          }}
        />
        <button className="secondary" disabled={busy != null} onClick={() => importRef.current?.click()}>
          {busy === 'import' ? 'Importing…' : 'Import a save'}
        </button>
        {saves.length > 0 && (
          <button
            className="secondary danger"
            disabled={busy != null || disabled}
            onClick={() => confirm(`Delete all ${saves.length} saved results (${fmtBytes(total)})? This can't be undone.`) && act('all', clearSaves)}
          >
            Clear all saves
          </button>
        )}
      </div>
      {IS_IOS && (
        <p className="muted small">
          Tip: Safari may clear a website's saved data if you don't visit for 7 days. Add this page to your Home Screen (Share → Add to Home
          Screen) to keep saves, or Export the ones you want to keep.
        </p>
      )}
    </details>
  );
}
