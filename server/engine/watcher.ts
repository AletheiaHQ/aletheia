import { launchesInRange, headInfo as chainHead } from '../../src/chain/launches';
import type { Launch } from '../../src/lib/types';
import type { LaunchRow } from '../types';
import type { ReportCache } from './cache';

export interface WarmOpts {
  cache: ReportCache;
  lookback?: number;
  head?: () => Promise<{ head: number; ts: number }>;
  range?: (from: number, to: number, head: number, ts: number) => Promise<Launch[]>;
  symbolOf: (token: string) => Promise<string>;
}

/** Populates RAM launch cache on restart without writing Pulse counters (prevents blank ticker/radar and double-counting). */
export async function warmLaunchCache(o: WarmOpts): Promise<LaunchRow[]> {
  const h = await (o.head ?? chainHead)();
  const from = Math.max(0, h.head - (o.lookback ?? 6000));
  const rows = await (o.range ?? ((a, b, hd, ts) => launchesInRange(a, b, hd, ts, { strict: false })))(from, h.head, h.head, h.ts);
  const recent = rows.slice(0, 30);
  const withSym: LaunchRow[] = await Promise.all(recent.map(async (l) => ({ ...l, symbol: await o.symbolOf(l.token) })));
  return o.cache.addLaunches(withSym);
}

export interface WatcherMeta {
  from: number;
  to: number;
  head: number;
  ts: number;
}

export interface WatcherOpts {
  intervalMs?: number;
  startBack?: number;
  maxSpan?: number;
  initialLastBlock?: number | null;
  onLaunches: (rows: Launch[], meta: WatcherMeta) => Promise<void> | void;
  onHead?: (h: { head: number; ts: number; indexed: number }) => void;
  onError?: (e: unknown) => void;
  head?: () => Promise<{ head: number; ts: number }>;
  range?: (from: number, to: number, head: number, ts: number) => Promise<Launch[]>;
  autostart?: boolean;
}

export function startWatcher(o: WatcherOpts): { stop: () => void; tick: () => Promise<boolean> } {
  const interval = o.intervalMs ?? 2000;
  const back = o.startBack ?? 6000;
  const maxSpan = o.maxSpan ?? 20_000;
  const head = o.head ?? chainHead;
  const range = o.range ?? ((a, b, h, t) => launchesInRange(a, b, h, t, { strict: true }));
  let last: number | null = o.initialLastBlock ?? null;
  let running = true;
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function tick(): Promise<boolean> {
    const h = await head();
    const from = last === null ? Math.max(0, h.head - back) : last + 1;
    if (from > h.head) {
      o.onHead?.({ head: h.head, ts: h.ts, indexed: last ?? h.head });
      return false;
    }
    const to = Math.min(h.head, from + maxSpan - 1);
    const rows = await range(from, to, h.head, h.ts);
    await o.onLaunches(rows, { from, to, head: h.head, ts: h.ts });
    last = to;
    o.onHead?.({ head: h.head, ts: h.ts, indexed: to });
    return to < h.head;
  }

  async function loop() {
    let more = false;
    try { more = await tick(); } catch (e) { o.onError?.(e); }
    if (running) timer = setTimeout(loop, more ? 200 : interval);
  }

  if (o.autostart !== false) void loop();
  return { stop: () => { running = false; clearTimeout(timer); }, tick };
}
