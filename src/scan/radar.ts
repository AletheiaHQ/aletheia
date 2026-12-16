// Live Risk Radar queue: at most 2 scans at a time, results cached 10 minutes in memory and localStorage.
import type { ScanReport } from '../lib/types';
import { scanToken } from './scanToken';
import { isReportComplete } from './score';

type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem' | 'removeItem'>;
const KEY = (t: string) => 'aletheia:radar:' + t.toLowerCase();

export interface Radar {
  request(token: string): Promise<ScanReport>;
  get(token: string): ScanReport | undefined;
  /** store a report scanned elsewhere (hero, report page) so the next visit opens instantly */
  put(token: string, r: ScanReport): void;
  subscribe(fn: (token: string, r: ScanReport) => void): () => void;
}

export function createRadar(opts: { concurrency?: number; ttlMs?: number; scan?: (t: string) => Promise<ScanReport>; storage?: Storage | null; now?: () => number } = {}): Radar {
  const concurrency = opts.concurrency ?? 2, ttl = opts.ttlMs ?? 600_000, now = opts.now ?? Date.now;
  const scan = opts.scan ?? ((t: string) => scanToken(t));
  let storage: Storage | null = null;
  try { storage = opts.storage === undefined ? globalThis.localStorage ?? null : opts.storage; } catch { storage = null; }
  const mem = new Map<string, { at: number; r: ScanReport }>();
  const inflight = new Map<string, Promise<ScanReport>>();
  const subs = new Set<(t: string, r: ScanReport) => void>();
  const queue: (() => void)[] = [];
  let running = 0;

  const fresh = (token: string) => {
    const k = token.toLowerCase();
    let e = mem.get(k);
    if (!e) { try { const s = storage?.getItem(KEY(k)); if (s) { e = JSON.parse(s); if (e) mem.set(k, e); } } catch { /* unreadable storage */ } }
    if (!e || now() - e.at >= ttl) return undefined;
    return isReportComplete(e.r) ? e.r : undefined;
  };
  const slot = () => new Promise<void>((res) => { if (running < concurrency) { running++; res(); } else queue.push(() => { running++; res(); }); });
  const release = () => { running--; queue.shift()?.(); };

  return {
    get: fresh,
    put(token, r) {
      if (r.error || !r.token || !isReportComplete(r)) return;
      const e = { at: now(), r }; mem.set(token.toLowerCase(), e);
      try { storage?.setItem(KEY(token), JSON.stringify(e)); } catch { /* full or blocked */ }
    },
    subscribe(fn) { subs.add(fn); return () => { subs.delete(fn); }; },
    request(token) {
      const k = token.toLowerCase();
      const hit = fresh(k); if (hit) return Promise.resolve(hit);
      const busy = inflight.get(k); if (busy) return busy;
      const p = (async () => {
        await slot();
        try {
          const r = await scan(k);
          if (!r.error && isReportComplete(r)) {
            const e = { at: now(), r };
            mem.set(k, e);
            try { storage?.setItem(KEY(k), JSON.stringify(e)); } catch { /* full or blocked */ }
          }
          subs.forEach((f) => f(k, r));
          return r;
        } finally { release(); inflight.delete(k); }
      })();
      inflight.set(k, p);
      return p;
    },
  };
}

/** One radar shared by the whole page (Live list, wallet check). */
let shared: Radar | null = null;
export const radar = (): Radar => (shared ??= createRadar());
/** tests: forget the shared radar */
export const resetRadar = () => { shared = null; };
