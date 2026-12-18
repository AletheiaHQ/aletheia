import type { Launchpad, PulseData } from '../src/lib/types';
import { BLOCK_TIME_S } from '../src/chain/launchpads';
import { CREATOR } from '../src/scan/config';
import type { AppStore, ChainLaunch, CountRow, CreatorHourRow, CreatorRow, PulseBatch, PulseBatchResult, PulseScan } from './types';

export const MIN_SCANNED = 20;
const PADS: Launchpad[] = ['montra', 'ascend', 'eleos'];
const HOUR = 3600;

/** Known launchpad/ecosystem names used to filter obvious copycats from "Cleanest scanned today" (B12). */
const COPYCAT_RE = /^(MONTRA|ELEOS|ASCEND|KINETIQ|ELYSIUM|ALETHEIA|HYPE|WHYPE|USDC|USDT)\d+$/i;

const tsOf = (l: ChainLaunch, head: number, headTs: number) =>
  Math.floor(typeof l.timestamp === 'number' && Number.isFinite(l.timestamp) ? l.timestamp : headTs - (head - l.block) * BLOCK_TIME_S);

export function bucketLaunches(launches: ChainLaunch[], head: number, headTs: number): { counts: CountRow[]; creators: CreatorRow[] } {
  const counts = new Map<string, CountRow>();
  const creators = new Map<string, CreatorRow>();
  for (const l of [...launches].sort((a, b) => a.block - b.block)) {
    const hour = Math.floor(tsOf(l, head, headTs) / HOUR) * HOUR;
    const ck = `${hour}:${l.launchpad}`;
    const c = counts.get(ck) ?? { hour, launchpad: l.launchpad, n: 0 };
    c.n++;
    counts.set(ck, c);
    if (l.creator && l.token) {
      const crk = `${l.creator}:${l.launchpad}`;
      const r = creators.get(crk) ?? { creator: l.creator, launchpad: l.launchpad, last_token: l.token, n: 0 };
      r.n++;
      r.last_token = l.token;
      creators.set(crk, r);
    }
  }
  return { counts: [...counts.values()], creators: [...creators.values()] };
}

export function groupCreatorsByDay(launches: ChainLaunch[], head: number, headTs: number): { day: string; rows: CreatorRow[] }[] {
  const byDay = new Map<string, ChainLaunch[]>();
  for (const l of launches) {
    if (!l.creator || !l.token) continue;
    const sec = tsOf(l, head, headTs);
    const d = new Date(sec * 1000).toISOString().slice(0, 10);
    const list = byDay.get(d);
    if (list) list.push(l); else byDay.set(d, [l]);
  }
  return [...byDay.entries()].map(([day, ls]) => ({ day, rows: bucketLaunches(ls, head, headTs).creators }));
}

export function bucketCreatorHours(launches: ChainLaunch[], head: number, headTs: number): CreatorHourRow[] {
  const byKey = new Map<string, CreatorHourRow>();
  for (const l of launches) {
    if (!l.creator) continue;
    const hour = Math.floor(tsOf(l, head, headTs) / HOUR) * HOUR;
    const creator = l.creator.toLowerCase();
    const k = `${hour}:${creator}`;
    const prev = byKey.get(k) ?? { hour, creator, n: 0 };
    prev.n++;
    byKey.set(k, prev);
  }
  return [...byKey.values()];
}

export interface BuildPulseOpts {
  exactLastHour?: number;
  /** Epoch seconds when creator_hour_counts tracking began (`null` if not yet started; `undefined` preserves legacy callers). */
  creatorHoursSince?: number | null;
  /** When set (B1.4), include only scans matching this scoreVersion in split, cleanest, and band breakdowns. */
  scoreVersion?: number;
}

export function buildPulse(
  counts: CountRow[],
  scans: PulseScan[],
  busiest: CreatorRow | null,
  since: number | null,
  nowSec: number,
  farmLaunches24h = 0,
  exactOrOpts?: number | BuildPulseOpts,
): PulseData {
  const exactLastHour = typeof exactOrOpts === 'number' ? exactOrOpts : exactOrOpts?.exactLastHour;
  const creatorHoursSince = typeof exactOrOpts === 'object' ? exactOrOpts?.creatorHoursSince : undefined;
  const filterVersion = typeof exactOrOpts === 'object' ? exactOrOpts?.scoreVersion : undefined;
  const thisHour = Math.floor(nowSec / HOUR) * HOUR;
  const first = thisHour - 23 * HOUR;
  const hours = Array.from({ length: 24 }, (_, i) => ({ hour: first + i * HOUR, launches: 0, low: 0, caution: 0, high: 0 }));
  const byLp = new Map(PADS.map((p) => [p, { launchpad: p, launches: 0, low: 0, caution: 0, high: 0 }]));

  for (const c of counts) {
    const i = (c.hour - first) / HOUR;
    if (i < 0 || i > 23) continue;
    hours[i].launches += c.n;
    byLp.get(c.launchpad)!.launches += c.n;
  }

  const seen = new Set<string>();
  const latest: PulseScan[] = [];
  for (const s of [...scans].sort((a, b) => b.at - a.at)) {
    if (filterVersion !== undefined && s.scoreVersion !== filterVersion) continue;
    if (!seen.has(s.address) && s.at / 1000 >= first) {
      seen.add(s.address);
      latest.push(s);
    }
  }
  const scored = latest.filter((s) => s.band === 'low' || s.band === 'caution' || s.band === 'high');
  for (const s of scored) {
    const b = s.band as 'low' | 'caution' | 'high';
    const i = Math.floor((s.at / 1000 - first) / HOUR);
    if (i >= 0 && i < 24) hours[i][b]++;
    const lp = byLp.get(s.launchpad as Launchpad);
    if (lp) lp[b]++;
  }

  const split = { low: 0, caution: 0, high: 0 };
  for (const s of scored) split[s.band as 'low' | 'caution' | 'high']++;

  // B12: only list genuine LOW-band tokens and exclude obvious copycat symbols (e.g. $MONTRA1)
  const cleanest = scored
    .filter((s) => s.score !== null && s.band === 'low' && !COPYCAT_RE.test(s.symbol))
    .sort((a, b) => a.score! - b.score! || b.at - a.at)
    .slice(0, 5)
    .map((s) => ({
      address: s.address,
      symbol: s.symbol,
      launchpad: (PADS as string[]).includes(s.launchpad ?? '') ? (s.launchpad as Launchpad) : null,
      score: s.score!,
    }));

  const launches24h = hours.reduce((a, h) => a + h.launches, 0);
  // M7 #1: real rolling 60-minute count (exact count when supplied, otherwise prorated across current + previous UTC hour)
  const curHourCount = hours[hours.length - 1]?.launches ?? 0;
  const prevHourCount = hours[hours.length - 2]?.launches ?? 0;
  const secInHour = Math.max(0, Math.min(HOUR, nowSec - thisHour));
  const rollingLastHour = exactLastHour !== undefined
    ? exactLastHour
    : curHourCount + Math.round(prevHourCount * ((HOUR - secInHour) / HOUR));
  // R4: hide farmSharePct (return null) until creator_hour_counts covers a full 24h window
  const farmWindowCovered = creatorHoursSince === undefined
    ? true
    : creatorHoursSince !== null && nowSec - creatorHoursSince >= 86_400;
  const effectiveFarmLaunches = farmWindowCovered ? farmLaunches24h : 0;
  const farmSharePct = farmWindowCovered && launches24h > 0
    ? Math.min(100, Math.round((effectiveFarmLaunches / launches24h) * 100))
    : null;

  return {
    hours,
    launches24h,
    launchesLastHour: rollingLastHour,
    scanned: scored.length,
    split: scored.length >= MIN_SCANNED ? split : null,
    byLaunchpad: [...byLp.values()],
    cleanest,
    busiestCreator: busiest && busiest.n > 1 ? { address: busiest.creator, launches: busiest.n, launchpad: busiest.launchpad, lastToken: busiest.last_token } : null,
    farmLaunches24h: effectiveFarmLaunches,
    farmSharePct,
    countingSince: since !== null && since > first ? since : null,
  };
}

export const FARM_THRESHOLD_24H = CREATOR.launchFarm24h;

export interface PulseWriter {
  /** Enqueues and drains failed Pulse batches in FIFO order; never throws during DB outage. */
  write(batch: PulseBatch): Promise<PulseBatchResult | null>;
  flush(): Promise<number>;
  readonly pending: number;
}

/** R2: Bounded FIFO writer so temporary DB outages keep the live feed running without permanently losing Pulse counts. */
export function createPulseWriter(
  store: Pick<AppStore, 'recordPulseBatch'>,
  opts: { maxPending?: number; onError?: (err: unknown, pending: number) => void } = {},
): PulseWriter {
  const maxPending = Math.max(1, opts.maxPending ?? 200);
  const queue: PulseBatch[] = [];
  let chain: Promise<void> = Promise.resolve();

  async function drain(): Promise<PulseBatchResult | null> {
    let lastRes: PulseBatchResult | null = null;
    while (queue.length > 0) {
      const head = queue[0];
      try {
        lastRes = await store.recordPulseBatch(head);
        queue.shift();
      } catch (e) {
        opts.onError?.(e, queue.length);
        return null;
      }
    }
    return lastRes;
  }

  return {
    async write(batch: PulseBatch): Promise<PulseBatchResult | null> {
      if (queue.length >= maxPending) queue.shift();
      queue.push(batch);
      let out: PulseBatchResult | null = null;
      const run = chain.then(async () => { out = await drain(); });
      chain = run.catch(() => {});
      await run;
      return out;
    },
    async flush(): Promise<number> {
      const run = chain.then(async () => { await drain(); });
      chain = run.catch(() => {});
      await run;
      return queue.length;
    },
    get pending() { return queue.length; },
  };
}

export interface CreatorFarmTracker {
  count24h(creator: string, nowSec?: number): number;
  isFarm(creator: string, nowSec?: number): boolean;
  record(creator: string, tsSec: number, nowSec?: number): number;
  mergeHourCounts?(rows: CreatorHourRow[]): void;
}

/** R3: Rolling 24h creator farm tracker that hydrates hourly rows and drops each pre-restart hour as it leaves the 24h window. */
export function createCreatorFarmTracker(
  initialRows: CreatorHourRow[] = [],
  opts: { now?: () => number; threshold?: number } = {},
): CreatorFarmTracker {
  const nowSecFn = () => Math.floor((opts.now ?? Date.now)() / 1000);
  const threshold = opts.threshold ?? FARM_THRESHOLD_24H;
  const hydrated = new Map<string, Map<number, number>>();
  for (const row of initialRows) {
    if (row.n <= 0) continue;
    const c = row.creator.toLowerCase();
    let m = hydrated.get(c);
    if (!m) { m = new Map(); hydrated.set(c, m); }
    m.set(row.hour, (m.get(row.hour) ?? 0) + row.n);
  }
  const live = new Map<string, number[]>();

  function hydratedCount(c: string, nowSec: number): number {
    const m = hydrated.get(c);
    if (!m) return 0;
    const minHour = Math.floor(nowSec / HOUR) * HOUR - 23 * HOUR;
    let sum = 0;
    for (const [h, n] of m) {
      if (h < minHour) m.delete(h);
      else sum += n;
    }
    if (m.size === 0) hydrated.delete(c);
    return sum;
  }

  function pruneLive(c: string, nowSec: number): number[] {
    const arr = live.get(c);
    if (!arr) return [];
    const cutoff = nowSec - 86_400;
    const kept = arr.filter((t) => t > cutoff);
    if (kept.length === 0) live.delete(c);
    else if (kept.length !== arr.length) live.set(c, kept);
    return kept;
  }

  return {
    count24h(creator: string, nowSec = nowSecFn()): number {
      const c = creator.toLowerCase();
      return hydratedCount(c, nowSec) + pruneLive(c, nowSec).length;
    },
    isFarm(creator: string, nowSec = nowSecFn()): boolean {
      return this.count24h(creator, nowSec) >= threshold;
    },
    record(creator: string, tsSec: number, nowSec = nowSecFn()): number {
      const c = creator.toLowerCase();
      const kept = pruneLive(c, nowSec);
      if (tsSec > nowSec - 86_400) kept.push(tsSec);
      if (live.size > 50_000) live.clear();
      if (kept.length) live.set(c, kept);
      return hydratedCount(c, nowSec) + kept.length;
    },
    mergeHourCounts(rows: CreatorHourRow[]) {
      for (const row of rows) {
        if (row.n <= 0) continue;
        const c = row.creator.toLowerCase();
        let m = hydrated.get(c);
        if (!m) { m = new Map(); hydrated.set(c, m); }
        m.set(row.hour, Math.max(m.get(row.hour) ?? 0, row.n));
      }
    },
  };
}
