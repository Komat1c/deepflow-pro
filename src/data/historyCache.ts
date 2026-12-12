import type { Bar } from '../core/types';
import { deserializeBars, serializeBars } from './bars';
import { minuteKey, MinuteFootprint } from '../engine/footprint';

const DB_NAME = 'DeepFlowProHistory';
const STORE = 'charts';
const FP = 'footprints';
let dbPromise: Promise<IDBDatabase | null> | null = null;

function openDB(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') return resolve(null);
    const req = indexedDB.open(DB_NAME, 2);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE, { keyPath: 'key' });
      if (!req.result.objectStoreNames.contains(FP)) req.result.createObjectStore(FP, { keyPath: 'key' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null);
  });
  return dbPromise;
}

export interface CachedChart { key: string; savedAt: number; cvd: number; lastPrice: number; bars: Bar[]; }

export async function saveChart(key: string, bars: Bar[], cvd: number, lastPrice: number): Promise<number> {
  const db = await openDB();
  if (!db || !bars.length) return 0;
  const savedAt = Date.now();
  await new Promise<void>((resolve) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put({ key, savedAt, cvd, lastPrice, bars: serializeBars(bars.slice(-400)) });
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
  });
  return savedAt;
}

export async function loadChart(key: string): Promise<CachedChart | null> {
  const db = await openDB();
  if (!db) return null;
  const raw = await new Promise<any>((resolve) => {
    const req = db.transaction(STORE, 'readonly').objectStore(STORE).get(key);
    req.onsuccess = () => resolve(req.result ?? null);
    req.onerror = () => resolve(null);
  });
  if (!raw || !Array.isArray(raw.bars) || raw.bars.length < 5) return null;
  return { key, savedAt: raw.savedAt, cvd: raw.cvd ?? 0, lastPrice: raw.lastPrice, bars: deserializeBars(raw.bars) };
}

export async function clearCharts(): Promise<void> {
  const db = await openDB();
  if (!db) return;
  await new Promise<void>((resolve) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
  });
}

// ---------------------------------------------------------------------------
// Recorded 1-minute footprints (real orderflow history)
// ---------------------------------------------------------------------------
export async function saveFootprint(f: MinuteFootprint): Promise<void> {
  const db = await openDB();
  if (!db) return;
  await new Promise<void>((resolve) => {
    const tx = db.transaction(FP, 'readwrite');
    const store = tx.objectStore(FP);
    // never let an incomplete minute overwrite a complete one recorded earlier
    const get = store.get(f.key);
    get.onsuccess = () => {
      const prev = get.result as MinuteFootprint | undefined;
      if (!prev || !prev.complete || f.complete) store.put(f);
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
  });
}

export async function loadFootprints(symbol: string, from: number, to: number): Promise<Map<number, MinuteFootprint>> {
  const out = new Map<number, MinuteFootprint>();
  const db = await openDB();
  if (!db) return out;
  await new Promise<void>((resolve) => {
    const range = IDBKeyRange.bound(minuteKey(symbol, from), minuteKey(symbol, to));
    const req = db.transaction(FP, 'readonly').objectStore(FP).openCursor(range);
    req.onsuccess = () => {
      const cur = req.result;
      if (!cur) return resolve();
      const f = cur.value as MinuteFootprint;
      out.set(f.m, f);
      cur.continue();
    };
    req.onerror = () => resolve();
  });
  return out;
}

export async function pruneFootprints(maxAgeMs = 14 * 86_400_000): Promise<number> {
  const db = await openDB();
  if (!db) return 0;
  const cutoff = Date.now() - maxAgeMs;
  let removed = 0;
  await new Promise<void>((resolve) => {
    const req = db.transaction(FP, 'readwrite').objectStore(FP).openCursor();
    req.onsuccess = () => {
      const cur = req.result;
      if (!cur) return resolve();
      if ((cur.value as MinuteFootprint).m < cutoff) { cur.delete(); removed++; }
      cur.continue();
    };
    req.onerror = () => resolve();
  });
  return removed;
}

export async function footprintStats(): Promise<{ minutes: number; symbols: number }> {
  const db = await openDB();
  if (!db) return { minutes: 0, symbols: 0 };
  const syms = new Set<string>();
  let minutes = 0;
  await new Promise<void>((resolve) => {
    const req = db.transaction(FP, 'readonly').objectStore(FP).openKeyCursor();
    req.onsuccess = () => {
      const cur = req.result;
      if (!cur) return resolve();
      minutes++;
      syms.add(String(cur.key).split('|')[0]);
      cur.continue();
    };
    req.onerror = () => resolve();
  });
  return { minutes, symbols: syms.size };
}
