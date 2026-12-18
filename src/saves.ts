// Saved analysis results, kept in the browser's IndexedDB so they survive refreshes.
// Each save = a small metadata row (for the list) + a data row (notes, chords and compressed audio).

import type { AnalysisResult, Clip } from './pipeline/analyze';
import { chordVocabulary } from './pipeline/chords';
import { keyName } from './pipeline/music';
import { STEM_NAMES, type Stem, type StemName } from './pipeline/protocol';
import { compressAudio, decompressAudio } from './media';

const DB_NAME = 'musictabify';
const DB_VERSION = 1;
const META = 'saves';
const DATA = 'saveData';
/** Warn (never delete) once saves pass this size. */
export const SAVES_WARN_BYTES = 500 * 1024 * 1024;

export interface SaveMeta {
  id: string;
  name: string;
  createdAt: number;
  key: string | null;
  chords: string[];
  /** Clip length in seconds. */
  duration: number;
  /** Where the clip starts in the original file, seconds. */
  offset: number;
  split: boolean;
  bytes: number;
}

/** Everything in an AnalysisResult except the raw audio, which is stored compressed. */
type ResultNoAudio = Omit<AnalysisResult, 'clip' | 'stems'> & { clip: Omit<Clip, 'left' | 'right'> & { length: number } };

interface SaveData {
  id: string;
  result: ResultNoAudio;
  /** 'mix' = the original clip; plus one entry per stem when the run split the song. */
  audio: Partial<Record<'mix' | StemName, Blob>>;
}

let dbPromise: Promise<IDBDatabase> | null = null;
function db(): Promise<IDBDatabase> {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains(META)) d.createObjectStore(META, { keyPath: 'id' });
      if (!d.objectStoreNames.contains(DATA)) d.createObjectStore(DATA, { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      dbPromise = null;
      reject(new Error(`Couldn't open saved results: ${req.error?.message ?? 'storage unavailable'}`));
    };
  });
  return dbPromise;
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('Storage error'));
  });
}

function get<T>(store: string, id: string): Promise<T | undefined> {
  return db().then(
    (d) =>
      new Promise((resolve, reject) => {
        const req = d.transaction(store).objectStore(store).get(id);
        req.onsuccess = () => resolve(req.result as T | undefined);
        req.onerror = () => reject(req.error);
      }),
  );
}

/** All saves, newest first. */
export async function listSaves(): Promise<SaveMeta[]> {
  const d = await db();
  const rows = await new Promise<SaveMeta[]>((resolve, reject) => {
    const req = d.transaction(META).objectStore(META).getAll();
    req.onsuccess = () => resolve(req.result as SaveMeta[]);
    req.onerror = () => reject(req.error);
  });
  return rows.sort((a, b) => b.createdAt - a.createdAt);
}

async function put(meta: SaveMeta, data: SaveData) {
  const d = await db();
  const tx = d.transaction([META, DATA], 'readwrite');
  tx.objectStore(META).put(meta);
  tx.objectStore(DATA).put(data);
  await done(tx);
  // Ask the browser not to clear our data under storage pressure. Harmless if refused.
  navigator.storage?.persist?.().catch(() => {});
}

function newId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function isSplit(r: AnalysisResult): boolean {
  return !r.backend.startsWith('none');
}

/** Save a finished analysis. Audio is compressed first (about 0.5 MB per 30 s track). */
export async function saveResult(result: AnalysisResult, name: string): Promise<SaveMeta> {
  const { clip, stems, ...rest } = result;
  const audio: SaveData['audio'] = { mix: await compressAudio(clip.left, clip.right, clip.sampleRate) };
  if (isSplit(result)) {
    for (const s of STEM_NAMES) audio[s] = await compressAudio(stems[s].left, stems[s].right, clip.sampleRate);
  }
  const { left, right, ...clipInfo } = clip;
  void right;
  const id = newId();
  const data: SaveData = { id, result: { ...rest, clip: { ...clipInfo, length: left.length } }, audio };
  const meta = metaFor(id, name, Date.now(), data);
  await put(meta, data);
  return meta;
}

function metaFor(id: string, name: string, createdAt: number, data: SaveData): SaveMeta {
  const r = data.result;
  return {
    id,
    name,
    createdAt,
    key: r.chords.key ? keyName(r.chords.key) : null,
    chords: chordVocabulary(r.chords.segments),
    duration: r.clip.duration,
    offset: r.clip.offset,
    split: !r.backend.startsWith('none'),
    bytes: Object.values(data.audio).reduce((n, b) => n + (b?.size ?? 0), 0) + JSON.stringify(r).length,
  };
}

/** Load a save back into a full AnalysisResult (decodes the audio). */
export async function loadSave(id: string): Promise<AnalysisResult> {
  const data = await get<SaveData>(DATA, id);
  if (!data) throw new Error('That save no longer exists.');
  return rebuild(data);
}

async function rebuild(data: SaveData): Promise<AnalysisResult> {
  const { clip: c, ...rest } = data.result;
  const { length, ...clipInfo } = c;
  const mix = await decompressAudio(data.audio.mix!, c.sampleRate, length);
  const clip: Clip = { ...clipInfo, left: mix.left, right: mix.right };
  const stems = {} as Record<StemName, Stem>;
  for (const s of STEM_NAMES) {
    const blob = data.audio[s];
    // Runs that skipped splitting have no stems; the results view only shows the original clip for those.
    stems[s] = blob ? await decompressAudio(blob, c.sampleRate, length) : { left: mix.left, right: mix.right };
  }
  return { ...rest, clip, stems };
}

export async function renameSave(id: string, name: string) {
  const meta = await get<SaveMeta>(META, id);
  if (!meta) return;
  const d = await db();
  const tx = d.transaction(META, 'readwrite');
  tx.objectStore(META).put({ ...meta, name });
  await done(tx);
}

export async function deleteSave(id: string) {
  const d = await db();
  const tx = d.transaction([META, DATA], 'readwrite');
  tx.objectStore(META).delete(id);
  tx.objectStore(DATA).delete(id);
  await done(tx);
}

export async function clearSaves() {
  const d = await db();
  const tx = d.transaction([META, DATA], 'readwrite');
  tx.objectStore(META).clear();
  tx.objectStore(DATA).clear();
  await done(tx);
}

// ---- Export / import: one JSON file per save, audio as base64, so it can move between devices. ----

const EXPORT_FORMAT = 'musictabify-save';

async function blobToBase64(b: Blob): Promise<string> {
  const bytes = new Uint8Array(await b.arrayBuffer());
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function base64ToBlob(s: string, type: string): Blob {
  const bin = atob(s);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type });
}

export async function exportSave(id: string): Promise<File> {
  const [meta, data] = await Promise.all([get<SaveMeta>(META, id), get<SaveData>(DATA, id)]);
  if (!meta || !data) throw new Error('That save no longer exists.');
  const audio: Record<string, { type: string; base64: string }> = {};
  for (const [k, b] of Object.entries(data.audio)) if (b) audio[k] = { type: b.type, base64: await blobToBase64(b) };
  const json = JSON.stringify({ format: EXPORT_FORMAT, version: 1, name: meta.name, createdAt: meta.createdAt, result: data.result, audio });
  const safe = meta.name.replace(/[^\w\- ]+/g, '').trim() || 'save';
  return new File([json], `${safe}.musictabify.json`, { type: 'application/json' });
}

export async function importSave(file: File): Promise<SaveMeta> {
  let parsed: { format?: string; name: string; createdAt: number; result: ResultNoAudio; audio: Record<string, { type: string; base64: string }> };
  try {
    parsed = JSON.parse(await file.text());
  } catch {
    throw new Error(`${file.name} isn't a musicTabify save file.`);
  }
  if (parsed.format !== EXPORT_FORMAT || !parsed.audio?.mix) throw new Error(`${file.name} isn't a musicTabify save file.`);
  const audio: SaveData['audio'] = {};
  for (const [k, v] of Object.entries(parsed.audio)) audio[k as 'mix' | StemName] = base64ToBlob(v.base64, v.type);
  const id = newId();
  const data: SaveData = { id, result: parsed.result, audio };
  // Make sure it decodes on this device before keeping it.
  await rebuild(data);
  const meta = metaFor(id, parsed.name, parsed.createdAt || Date.now(), data);
  await put(meta, data);
  return meta;
}
