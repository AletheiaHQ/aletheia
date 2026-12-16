import { useCallback, useEffect, useState } from 'react';
import type { Band } from '../lib/types';

export interface WatchPoint { at: number; score: number | null; band: Band | null; scoreVersion?: number | null }
export interface WatchItem { address: string; symbol: string; added: number; history: WatchPoint[] }
export const HISTORY = 12; // points kept per token for the sparkline
const KEY = 'aletheia.watch.v1';

type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem'>;

const VALID_BANDS = new Set<Band>(['low', 'caution', 'high']);

/** A7: Validates saved watchlist data, dropping only malformed entries so corrupt/old data never crashes the card. */
export function sanitizeWatchItems(raw: unknown): WatchItem[] {
  if (!Array.isArray(raw)) return [];
  const out: WatchItem[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const x = item as Record<string, unknown>;
    if (typeof x.address !== 'string' || !x.address.trim()) continue;
    if (typeof x.symbol !== 'string') continue;
    if (typeof x.added !== 'number' || !Number.isFinite(x.added)) continue;
    if (!Array.isArray(x.history)) continue;
    const addr = x.address.toLowerCase();
    if (seen.has(addr)) continue;
    seen.add(addr);
    const history: WatchPoint[] = [];
    for (const pt of x.history) {
      if (!pt || typeof pt !== 'object') continue;
      const p = pt as Record<string, unknown>;
      if (typeof p.at !== 'number' || !Number.isFinite(p.at)) continue;
      const score = p.score === null ? null : typeof p.score === 'number' && Number.isFinite(p.score) ? p.score : undefined;
      if (score === undefined) continue;
      const band = p.band === null ? null : typeof p.band === 'string' && VALID_BANDS.has(p.band as Band) ? (p.band as Band) : undefined;
      if (band === undefined) continue;
      const sv = typeof p.scoreVersion === 'number' && Number.isFinite(p.scoreVersion) ? p.scoreVersion : null;
      history.push({ at: p.at, score, band, scoreVersion: sv });
    }
    out.push({ address: addr, symbol: x.symbol, added: x.added, history: history.slice(-HISTORY) });
  }
  return out;
}

function sanitizeCreatorItems(raw: unknown): WatchedCreator[] {
  if (!Array.isArray(raw)) return [];
  const out: WatchedCreator[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const x = item as Record<string, unknown>;
    if (typeof x.address !== 'string' || !x.address.trim()) continue;
    if (typeof x.added !== 'number' || !Number.isFinite(x.added)) continue;
    const addr = x.address.toLowerCase();
    if (seen.has(addr)) continue;
    seen.add(addr);
    out.push({ address: addr, added: x.added, ...(typeof x.label === 'string' ? { label: x.label } : {}) });
  }
  return out;
}

/** The watchlist store: localStorage when it works, memory when it throws (private windows), never an error. */
export function createWatchStore(storage: Storage | null) {
  let mem: WatchItem[] = [], saved = true;
  try { const raw = storage?.getItem(KEY); mem = raw ? sanitizeWatchItems(JSON.parse(raw)) : []; } catch { saved = false; }
  const subs = new Set<() => void>();
  const write = () => {
    try { if (!storage) throw new Error('no storage'); storage.setItem(KEY, JSON.stringify(mem)); saved = true; } catch { saved = false; }
    subs.forEach((f) => f());
  };
  return {
    get items() { return mem; },
    get saved() { return saved; },
    has: (a: string) => mem.some((x) => x.address === a.toLowerCase()),
    add(address: string, symbol: string, slots: number, point?: WatchPoint): 'ok' | 'full' | 'exists' {
      const a = address.toLowerCase();
      if (mem.some((x) => x.address === a)) return 'exists';
      if (mem.length >= slots) return 'full';
      const initPt = point ? { ...point, scoreVersion: point.scoreVersion ?? null } : undefined;
      mem = [...mem, { address: a, symbol, added: Date.now(), history: initPt ? [initPt] : [] }]; write(); return 'ok';
    },
    remove(address: string) { mem = mem.filter((x) => x.address !== address.toLowerCase()); write(); },
    /** adds a point unless it repeats the last one within a minute */
    record(address: string, p: WatchPoint) {
      const a = address.toLowerCase();
      const norm: WatchPoint = { ...p, scoreVersion: p.scoreVersion ?? null };
      mem = mem.map((x) => {
        if (x.address !== a) return x;
        const last = x.history[x.history.length - 1];
        if (last && last.score === norm.score && last.band === norm.band && (last.scoreVersion ?? null) === (norm.scoreVersion ?? null) && norm.at - last.at < 60_000) return x;
        return { ...x, history: [...x.history, norm].slice(-HISTORY) };
      });
      write();
    },
    /** picks up changes made in another tab */
    reload() { try { const raw = storage?.getItem(KEY); if (raw) { mem = sanitizeWatchItems(JSON.parse(raw)); subs.forEach((f) => f()); } } catch { /* keep memory */ } },
    subscribe(f: () => void) { subs.add(f); return () => { subs.delete(f); }; },
  };
}

let shared: ReturnType<typeof createWatchStore> | null = null;
export function watchStore() {
  if (!shared) { let s: Storage | null = null; try { s = window.localStorage; } catch { s = null; } shared = createWatchStore(s); }
  return shared;
}
export function resetWatchStore() { shared = null; }

/** React view of the shared watchlist. `slots` comes from the visitor's tier. */
export function useWatchlist(slots: number) {
  const store = watchStore();
  const [, bump] = useState(0);
  useEffect(() => {
    const off = store.subscribe(() => bump((n) => n + 1));
    const onStorage = (e: StorageEvent) => { if (e.key === KEY) store.reload(); };
    window.addEventListener('storage', onStorage);
    return () => { off(); window.removeEventListener('storage', onStorage); };
  }, [store]);
  const add = useCallback((a: string, sym: string, p?: WatchPoint) => store.add(a, sym, slots, p), [store, slots]);
  return { items: store.items, saved: store.saved, slots, add, remove: store.remove, has: store.has, record: store.record };
}

/** Watched creators store (7.7.4): free for every visitor, persisted in localStorage. */
export interface WatchedCreator { address: string; label?: string; added: number }
const CREATOR_KEY = 'aletheia.watch.creators.v1';
const MAX_CREATORS = 20;

export function createCreatorWatchStore(storage: Storage | null) {
  let mem: WatchedCreator[] = [];
  try {
    const raw = storage?.getItem(CREATOR_KEY);
    mem = raw ? sanitizeCreatorItems(JSON.parse(raw)) : [];
  } catch { mem = []; }
  const subs = new Set<() => void>();
  const write = () => {
    try { storage?.setItem(CREATOR_KEY, JSON.stringify(mem)); } catch { /* ignore private mode */ }
    subs.forEach((f) => f());
  };
  return {
    get items() { return mem; },
    has: (a: string) => mem.some((x) => x.address === a.toLowerCase()),
    add(address: string, label?: string): 'ok' | 'full' | 'exists' {
      const a = address.toLowerCase();
      if (mem.some((x) => x.address === a)) return 'exists';
      if (mem.length >= MAX_CREATORS) return 'full';
      mem = [...mem, { address: a, label, added: Date.now() }];
      write();
      return 'ok';
    },
    remove(address: string) {
      mem = mem.filter((x) => x.address !== address.toLowerCase());
      write();
    },
    reload() {
      try {
        const raw = storage?.getItem(CREATOR_KEY);
        if (raw) { mem = sanitizeCreatorItems(JSON.parse(raw)); subs.forEach((f) => f()); }
      } catch { /* ignore */ }
    },
    subscribe(f: () => void) { subs.add(f); return () => { subs.delete(f); }; },
  };
}

let sharedCreators: ReturnType<typeof createCreatorWatchStore> | null = null;
export function creatorWatchStore() {
  if (!sharedCreators) {
    let s: Storage | null = null;
    try { s = window.localStorage; } catch { s = null; }
    sharedCreators = createCreatorWatchStore(s);
  }
  return sharedCreators;
}
export function resetCreatorWatchStore() { sharedCreators = null; }

export function useCreatorWatchlist() {
  const store = creatorWatchStore();
  const [, bump] = useState(0);
  useEffect(() => {
    const off = store.subscribe(() => bump((n) => n + 1));
    const onStorage = (e: StorageEvent) => { if (e.key === CREATOR_KEY) store.reload(); };
    window.addEventListener('storage', onStorage);
    return () => { off(); window.removeEventListener('storage', onStorage); };
  }, [store]);
  return { items: store.items, has: store.has, add: store.add, remove: store.remove, max: MAX_CREATORS };
}
