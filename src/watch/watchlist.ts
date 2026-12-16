import { useCallback, useEffect, useState } from 'react';
import type { Band } from '../lib/types';

export interface WatchPoint { at: number; score: number | null; band: Band | null }
export interface WatchItem { address: string; symbol: string; added: number; history: WatchPoint[] }
export const HISTORY = 12; // points kept per token for the sparkline
const KEY = 'aletheia.watch.v1';

type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem'>;

/** The watchlist store: localStorage when it works, memory when it throws (private windows), never an error. */
export function createWatchStore(storage: Storage | null) {
  let mem: WatchItem[] = [], saved = true;
  try { const raw = storage?.getItem(KEY); mem = raw ? (JSON.parse(raw) as WatchItem[]).filter((x) => x && typeof x.address === 'string') : []; } catch { saved = false; }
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
      mem = [...mem, { address: a, symbol, added: Date.now(), history: point ? [point] : [] }]; write(); return 'ok';
    },
    remove(address: string) { mem = mem.filter((x) => x.address !== address.toLowerCase()); write(); },
    /** adds a point unless it repeats the last one within a minute */
    record(address: string, p: WatchPoint) {
      const a = address.toLowerCase();
      mem = mem.map((x) => {
        if (x.address !== a) return x;
        const last = x.history[x.history.length - 1];
        if (last && last.score === p.score && last.band === p.band && p.at - last.at < 60_000) return x;
        return { ...x, history: [...x.history, p].slice(-HISTORY) };
      });
      write();
    },
    /** picks up changes made in another tab */
    reload() { try { const raw = storage?.getItem(KEY); if (raw) { mem = JSON.parse(raw); subs.forEach((f) => f()); } } catch { /* keep memory */ } },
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
    mem = raw ? (JSON.parse(raw) as WatchedCreator[]).filter((x) => x && typeof x.address === 'string') : [];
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
        if (raw) { mem = JSON.parse(raw); subs.forEach((f) => f()); }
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
