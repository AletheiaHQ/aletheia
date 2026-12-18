import { launchesInRange, headInfo as chainHead } from '../../src/chain/launches';
import type { Launch } from '../../src/lib/types';
import type { LaunchRow } from '../types';
import type { ReportCache } from './cache';
import { runWithRpcPriority } from './rpcPriority';

export interface WarmOpts {
  cache: ReportCache;
  lookback?: number;
  head?: () => Promise<{ head: number; ts: number }>;
  range?: (from: number, to: number, head: number, ts: number) => Promise<Launch[]>;
  symbolOf: (token: string) => Promise<string>;
  resolveSymbols?: (tokens: string[]) => Promise<Map<string, string>>;
}

/** Populates RAM launch cache on restart without writing Pulse counters (prevents blank ticker/radar and double-counting). */
export async function warmLaunchCache(o: WarmOpts): Promise<LaunchRow[]> {
  return runWithRpcPriority('watcher', async () => {
    const h = await (o.head ?? chainHead)();
    const from = Math.max(0, h.head - (o.lookback ?? 6000));
    const rows = await (o.range ?? ((a, b, hd, ts) => launchesInRange(a, b, hd, ts, { strict: false })))(from, h.head, h.head, h.ts);
    const recent = rows.slice(0, 30);
    let withSym: LaunchRow[];
    if (o.resolveSymbols && recent.length) {
      const symMap = await o.resolveSymbols(recent.map((l) => l.token)).catch(() => new Map<string, string>());
      withSym = recent.map((l) => ({ ...l, symbol: symMap.get(l.token.toLowerCase()) ?? l.token.slice(0, 6) + '…' + l.token.slice(-4) }));
    } else {
      withSym = await Promise.all(recent.map(async (l) => ({ ...l, symbol: await o.symbolOf(l.token) })));
    }
    return o.cache.addLaunches(withSym);
  });
}

export interface WatcherMeta {
  from: number;
  to: number;
  head: number;
  ts: number;
}

export interface WatcherOpts {
  intervalMs?: number;
  tickTimeoutMs?: number;
  watchdogMs?: number;
  maxWatchdogRestarts?: number;
  startBack?: number;
  maxSpan?: number;
  initialLastBlock?: number | null;
  onLaunches: (rows: Launch[], meta: WatcherMeta) => Promise<{ lastBlock?: number } | void> | { lastBlock?: number } | void;
  onHead?: (h: { head: number; ts: number; indexed: number }) => void;
  onError?: (e: unknown) => void;
  onWatchdog?: (restarts: number, ageMs: number) => void;
  onFatal?: (reason: string) => void;
  head?: () => Promise<{ head: number; ts: number }>;
  range?: (from: number, to: number, head: number, ts: number) => Promise<Launch[]>;
  autostart?: boolean;
  now?: () => number;
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    p.then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e); },
    );
  });
}

export function startWatcher(o: WatcherOpts): { stop: () => void; tick: () => Promise<boolean>; lastTickAgeSec: () => number } {
  const interval = o.intervalMs ?? 2000;
  const tickTimeoutMs = o.tickTimeoutMs ?? 30_000;
  const watchdogMs = o.watchdogMs ?? 60_000;
  const maxWatchdogRestarts = o.maxWatchdogRestarts ?? 3;
  const back = o.startBack ?? 6000;
  const maxSpan = o.maxSpan ?? 20_000;
  const head = o.head ?? chainHead;
  const range = o.range ?? ((a, b, h, t) => launchesInRange(a, b, h, t, { strict: true }));
  const now = o.now ?? Date.now;

  let last: number | null = o.initialLastBlock ?? null;
  let pendingRange: { from: number; to: number } | null = null;
  let running = true;
  let gen = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let watchdogTimer: ReturnType<typeof setInterval> | undefined;
  // M1: two separate clocks — lastSettledAt tracks liveness (success OR error) for watchdog/exit;
  // lastSucceededAt tracks fresh chain data for /health and the paused banner.
  let lastSettledAt = now();
  let lastSucceededAt = lastSettledAt;
  let lastRestartAt = lastSettledAt;
  let consecutiveRestarts = 0;

  async function tickInner(myGen: number, isTimedOut: () => boolean): Promise<boolean> {
    const stale = () => !running || myGen !== gen || isTimedOut();
    const h = await withTimeout(head(), tickTimeoutMs, 'watcher head');
    if (stale()) return false;
    // R2: after a timed-out or failed tick, retry the exact same from-to range until it settles
    let from: number;
    let to: number;
    if (pendingRange) {
      from = pendingRange.from;
      to = pendingRange.to;
    } else {
      from = last === null ? Math.max(0, h.head - back) : last + 1;
      if (from > h.head) {
        if (!stale()) o.onHead?.({ head: h.head, ts: h.ts, indexed: last ?? h.head });
        return false;
      }
      to = Math.min(h.head, from + maxSpan - 1);
      pendingRange = { from, to };
    }
    const rows = await withTimeout(range(from, to, h.head, h.ts), tickTimeoutMs, 'watcher range');
    if (stale()) return false;
    const res = await withTimeout(Promise.resolve(o.onLaunches(rows, { from, to, head: h.head, ts: h.ts })), tickTimeoutMs, 'watcher onLaunches');
    // M2: a tick from an old generation or one that already timed out must NEVER rewind `last`, clear `pendingRange`, or emit `onHead`
    if (stale()) return false;
    pendingRange = null;
    const settledLast = res && typeof res.lastBlock === 'number' ? res.lastBlock : to;
    last = last === null ? settledLast : Math.max(last, settledLast);
    o.onHead?.({ head: h.head, ts: h.ts, indexed: last });
    return last < h.head;
  }

  async function tick(myGen = gen): Promise<boolean> {
    let timedOut = false;
    try {
      const more = await new Promise<boolean>((resolve, reject) => {
        const t = setTimeout(() => {
          timedOut = true;
          reject(new Error(`watcher tick timed out after ${tickTimeoutMs}ms`));
        }, tickTimeoutMs);
        runWithRpcPriority('watcher', () => tickInner(myGen, () => timedOut)).then(
          (v) => { clearTimeout(t); resolve(v); },
          (e) => { clearTimeout(t); reject(e); },
        );
      });
      lastSettledAt = now();
      lastSucceededAt = lastSettledAt;
      consecutiveRestarts = 0;
      return more;
    } catch (e) {
      // M1: RPC errors still mean the loop is alive and retrying (settled), whereas a true hang does not settle.
      if (!timedOut) {
        lastSettledAt = now();
        consecutiveRestarts = 0;
      }
      throw e;
    }
  }

  async function loop(myGen: number) {
    let more = false;
    try {
      more = await tick(myGen);
    } catch (e) {
      o.onError?.(e);
    }
    if (running && myGen === gen) {
      timer = setTimeout(() => void loop(myGen), more ? 200 : interval);
    }
  }

  function startWatchdog() {
    if (watchdogMs <= 0) return;
    const checkEvery = Math.min(10_000, Math.max(20, Math.floor(watchdogMs / 3)));
    watchdogTimer = setInterval(() => {
      if (!running) return;
      const age = now() - lastSettledAt;
      const sinceRestart = now() - lastRestartAt;
      if (age >= watchdogMs && sinceRestart >= watchdogMs) {
        consecutiveRestarts++;
        lastRestartAt = now();
        o.onWatchdog?.(consecutiveRestarts, age);
        if (consecutiveRestarts >= maxWatchdogRestarts) {
          running = false;
          clearTimeout(timer);
          if (watchdogTimer) clearInterval(watchdogTimer);
          o.onFatal?.(`watcher stalled for ${Math.round(age / 1000)}s after ${consecutiveRestarts} restarts`);
          return;
        }
        clearTimeout(timer);
        gen++;
        void loop(gen);
      }
    }, checkEvery);
    if (typeof watchdogTimer.unref === 'function') watchdogTimer.unref();
  }

  if (o.autostart !== false) {
    void loop(gen);
    startWatchdog();
  }

  return {
    stop: () => {
      running = false;
      clearTimeout(timer);
      if (watchdogTimer) clearInterval(watchdogTimer);
    },
    tick: () => tick(gen),
    lastTickAgeSec: () => Math.max(0, Math.floor((now() - lastSucceededAt) / 1000)),
  };
}
