// Stage 2 C3.8: Startup 24 h backfill for `radar_launches` + idle unscored non-farm launch catcher.
// Walks the full last 24 h in 8,000-block ranges at the lowest RPC priority ('watch24'),
// yields cooperatively behind user scans and watcher work, enriches ONLY from stored complete reports
// (never invents missing values), retries on HTTP 429 / transient RPC errors, splits on -32005,
// and recomputes exact 24 h launch-farm counts across the full table on completion.
import type { Launch, ScanReport } from '../../src/lib/types';
import { headInfo as chainHeadInfo, launchesInRange as chainLaunchesInRange } from '../../src/chain/launches';
import { blockTimestamp as chainBlockTs, rpc429Count, rpcPacingFactor, RpcError } from '../../src/chain/rpc';
import { short } from '../../src/lib/address';
import { CURRENT_SCORE_VERSION } from '../../src/scan/config';
import { DEFAULT_RADAR_FILTERS, extractReportRadarMetrics, type RadarBackfillStatus, type RadarLaunchItem } from '../../src/live/radarFilter';
import { FARM_THRESHOLD_24H } from '../pulse';
import type { AppStore, CreatorHourRow } from '../types';
import { isReportComplete, type ReportCache } from './cache';
import { runWithRpcPriority } from './rpcPriority';

export const RADAR_BACKFILL_CHUNK_BLOCKS = 8_000;
const WINDOW_24H_SEC = 86_400;
const EDGE_SAFETY_SEC = 180; // read 24 h + 3 min so rolling 24 h queries never lose edge launches while backfill runs
const RESTART_OVERLAP_BLOCKS = 100;
const DEFAULT_PAUSE_MS = 350;
const DEFAULT_RETRY_BASE_MS = 1_500;
const MAX_CHUNK_RETRIES = 4;
const STATE_KEY_FROM = 'radar_backfill_from';
const STATE_KEY_TO = 'radar_backfill_to';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, Math.max(0, ms)));

const isLogLimitErr = (e: unknown): boolean =>
  e instanceof RpcError &&
  (e.code === -32005 || /block range|more than \d+ results|logs count limit|too many|limit exceeded/i.test(e.message));

export interface RadarBackfillProgress extends RadarBackfillStatus {
  inserted: number;
  lastError: string | null;
}

export interface RadarBackfillOpts {
  store: AppStore;
  cache: ReportCache;
  chunkBlocks?: number;
  pauseMs?: number;
  retryBaseMs?: number;
  farmThreshold?: number;
  isOwnToken?: (address: string) => boolean;
  shouldYield?: () => boolean;
  shouldSlow?: () => boolean;
  head?: () => Promise<{ head: number; ts: number }>;
  blockTs?: (block: number) => Promise<number>;
  launchesInRange?: (from: number, to: number, head: number, headTs: number, opts?: { strict?: boolean }) => Promise<Launch[]>;
  resolveSymbols?: (tokens: string[]) => Promise<Map<string, string>>;
  onProgress?: (p: RadarBackfillProgress) => void;
  onComplete?: (info: { chunks: number; inserted: number; ms: number; creatorHours: CreatorHourRow[] }) => void;
  log?: (event: string, extra?: Record<string, unknown>) => void;
  get429Count?: () => number;
  getPacingFactor?: () => number;
  now?: () => number;
}

async function findCutoffStartBlock(
  head: number,
  headTs: number,
  targetTs: number,
  blockTsFn: (b: number) => Promise<number>,
): Promise<number> {
  // Estimate ~0.115 s/block, step outward until blockTs(lo) <= targetTs, then binary search to exact block
  let span = Math.ceil((headTs - targetTs) / 0.115);
  let lo = Math.max(0, head - span);
  let hi = head;

  for (let step = 0; step < 8 && lo > 0; step++) {
    const tsLo = await blockTsFn(lo);
    if (tsLo <= targetTs) break;
    hi = lo;
    span = Math.max(10_000, Math.round(span * 1.5));
    lo = Math.max(0, lo - span);
  }

  // Binary search down to ~100 blocks precision (<= 14 calls), returning a block strictly <= targetTs
  while (hi - lo > 100) {
    const mid = Math.floor((lo + hi) / 2);
    const tsMid = await blockTsFn(mid);
    if (tsMid <= targetTs) lo = mid;
    else hi = mid;
  }
  return lo;
}

export function createRadarBackfill(opts: RadarBackfillOpts) {
  const chunkBlocks = Math.max(500, opts.chunkBlocks ?? RADAR_BACKFILL_CHUNK_BLOCKS);
  const pauseMs = opts.pauseMs ?? DEFAULT_PAUSE_MS;
  const retryBaseMs = opts.retryBaseMs ?? DEFAULT_RETRY_BASE_MS;
  const farmThreshold = opts.farmThreshold ?? FARM_THRESHOLD_24H;
  const isOwn = opts.isOwnToken ?? (() => false);
  const shouldYield = opts.shouldYield ?? (() => false);
  const shouldSlow = opts.shouldSlow ?? (() => false);
  const headFn = opts.head ?? chainHeadInfo;
  const blockTsFn = opts.blockTs ?? chainBlockTs;
  const launchesFn = opts.launchesInRange ?? chainLaunchesInRange;
  const resolveSymbolsFn = opts.resolveSymbols ?? (async (toks: string[]) => new Map(toks.map((t) => [t.toLowerCase(), short(t)])));
  const get429s = opts.get429Count ?? rpc429Count;
  const now = opts.now ?? Date.now;
  const getPacingFactor = opts.getPacingFactor ?? (() => rpcPacingFactor(now()));

  let stopped = false;
  let running = false;
  const state: RadarBackfillProgress = {
    active: false,
    done: 0,
    total: 0,
    inserted: 0,
    lastError: null,
  };

  const emitProgress = () => {
    opts.onProgress?.({ ...state });
  };

  async function yieldIfBusy(): Promise<void> {
    if (!shouldYield()) return;
    while (!stopped && shouldYield()) {
      await sleep(250);
    }
    // Settle pause after visitor scan completes so back-to-back visitor scans do not collide with backfill
    if (!stopped && pauseMs > 0) {
      await sleep(2_500);
      while (!stopped && shouldYield()) {
        await sleep(250);
      }
    }
  }

  async function fetchChunkWithRetry(from: number, to: number, head: number, headTs: number): Promise<Launch[]> {
    for (let attempt = 0; attempt <= MAX_CHUNK_RETRIES; attempt++) {
      if (stopped) return [];
      try {
        return await launchesFn(from, to, head, headTs, { strict: true });
      } catch (e) {
        if (isLogLimitErr(e) && to > from) {
          const mid = Math.floor((from + to) / 2);
          const left = await fetchChunkWithRetry(from, mid, head, headTs);
          const right = await fetchChunkWithRetry(mid + 1, to, head, headTs);
          return [...right, ...left];
        }
        if (attempt >= MAX_CHUNK_RETRIES) throw e;
        const msg = String((e as Error)?.message ?? e);
        const backoff = /429|rate|limit/i.test(msg)
          ? retryBaseMs * Math.pow(2, attempt + 1)
          : retryBaseMs * (attempt + 1);
        await sleep(backoff);
      }
    }
    return [];
  }

  async function buildRadarItems(launches: Launch[], creatorTotals: Map<string, number>): Promise<RadarLaunchItem[]> {
    const clean = launches.filter((l) => l.token && !isOwn(l.token));
    if (!clean.length) return [];
    const tokens = [...new Set(clean.map((l) => l.token.toLowerCase()))];

    // 1) Batch-read symbols (1 Multicall3 call per chunk) & stored complete reports (1 SQL query per chunk)
    const [symMap, storedReports] = await Promise.all([
      resolveSymbolsFn(tokens).catch(() => new Map<string, string>()),
      opts.store.getReportSnapshotsByTokens
        ? opts.store.getReportSnapshotsByTokens(tokens, CURRENT_SCORE_VERSION).catch(() => new Map<string, ScanReport>())
        : Promise.resolve(new Map<string, ScanReport>()),
    ]);

    const seen = new Set<string>();
    const rows: RadarLaunchItem[] = [];
    for (const l of clean) {
      const tok = l.token.toLowerCase();
      if (seen.has(tok)) continue;
      seen.add(tok);
      const cr = (l.creator || '').toLowerCase();
      const cnt = cr ? (creatorTotals.get(cr) ?? 0) + 1 : 1;
      if (cr) creatorTotals.set(cr, cnt);

      // Hydrate metrics ONLY from stored complete current-version report (cache or DB snapshot); NEVER invent values!
      const cached = opts.cache.last(tok);
      const validCached =
        cached && isReportComplete(cached) && (cached.scoreVersion ?? CURRENT_SCORE_VERSION) === CURRENT_SCORE_VERSION
          ? cached
          : null;
      const rep = validCached ?? storedReports.get(tok) ?? undefined;
      const metrics = extractReportRadarMetrics(rep);
      const sym = rep?.token?.symbol || symMap.get(tok) || short(tok);

      rows.push({
        token: tok,
        symbol: sym,
        launchpad: l.launchpad,
        creator: cr,
        block: Math.trunc(l.block),
        timestamp: Math.floor(l.timestamp),
        creatorLaunches24h: cnt,
        launchFarm: cnt >= farmThreshold,
        ...metrics,
      });
    }
    return rows;
  }

  async function run(): Promise<void> {
    if (running || stopped || !opts.store.upsertRadarLaunches) return;
    running = true;
    const t0 = now();
    state.active = true;
    state.done = 0;
    state.total = 0;
    state.inserted = 0;
    state.lastError = null;
    emitProgress();

    let creatorHoursList: CreatorHourRow[] = [];
    try {
      await runWithRpcPriority({ priority: 'watch24', paced: true }, async () => {
        const { head, ts: rawTs } = await headFn();
        const headTs = Math.floor(rawTs);
        const targetStartTs = headTs - WINDOW_24H_SEC - EDGE_SAFETY_SEC;
        const startBlock = await findCutoffStartBlock(head, headTs, targetStartTs, blockTsFn);
        if (stopped) return;

        // Check if a prior clean backfill already persisted part/all of this 24 h block window in PG
        const [prevFrom, prevTo, existing24h] = await Promise.all([
          opts.store.getState(STATE_KEY_FROM).catch(() => null),
          opts.store.getState(STATE_KEY_TO).catch(() => null),
          opts.store.queryRadarLaunches
            ? opts.store.queryRadarLaunches({ filters: DEFAULT_RADAR_FILTERS, limit: 1, nowSec: headTs }).then((r) => r.total24h).catch(() => 0)
            : Promise.resolve(0),
        ]);

        const ranges: [number, number][] = [];
        const canReuse =
          prevFrom !== null &&
          prevTo !== null &&
          existing24h > 0 &&
          prevTo >= startBlock &&
          prevFrom <= head;
        if (canReuse) {
          // Newer gap since prior backfill head (with small overlap for reorg/boundary safety)
          const headFrom = Math.max(startBlock, prevTo - RESTART_OVERLAP_BLOCKS);
          if (headFrom <= head) ranges.push([headFrom, head]);
          // Older tail if prior backfill did not extend all the way to startBlock
          if (startBlock < prevFrom) ranges.push([startBlock, Math.min(head, prevFrom - 1)]);
        } else {
          ranges.push([startBlock, head]);
        }

        // Build chunks newest -> oldest so recent hours fill in immediately
        const chunks: [number, number][] = [];
        for (const [rFrom, rTo] of ranges) {
          for (let to = rTo; to >= rFrom; to -= chunkBlocks) {
            const from = Math.max(rFrom, to - chunkBlocks + 1);
            chunks.push([from, to]);
          }
        }
        state.total = chunks.length;
        state.done = 0;
        emitProgress();
        opts.log?.('radar_backfill_start', { head, startBlock, chunks: chunks.length, chunkBlocks, incremental: canReuse });

        const creatorTotals = new Map<string, number>();
        const hourMap = new Map<string, CreatorHourRow>();

        for (const [from, to] of chunks) {
          if (stopped) return;
          await yieldIfBusy();
          if (stopped) return;
          const r429Before = get429s();
          try {
            const launches = await fetchChunkWithRetry(from, to, head, headTs);
            await yieldIfBusy();
            if (stopped) return;
            const items = await buildRadarItems(launches, creatorTotals);
            for (const it of items) {
              if (!it.creator) continue;
              const hr = Math.floor(it.timestamp / 3600) * 3600;
              const hk = `${hr}:${it.creator}`;
              const prev = hourMap.get(hk) ?? { hour: hr, creator: it.creator, n: 0 };
              prev.n++;
              hourMap.set(hk, prev);
            }
            if (items.length) {
              await opts.store.upsertRadarLaunches!(items);
              state.inserted += items.length;
            }
          } catch (e) {
            const msg = String((e as Error)?.message ?? e).slice(0, 160);
            state.lastError = msg;
            opts.log?.('radar_backfill_chunk_error', { from, to, error: msg });
          }
          state.done++;
          emitProgress();
          const hit429 = get429s() > r429Before;
          const factor = Math.max(1, getPacingFactor());
          const basePause = Math.round((shouldSlow() && pauseMs > 0 ? Math.max(pauseMs * 6, 2_500) : pauseMs) * factor);
          if ((basePause > 0 || hit429) && state.done < state.total && !stopped) {
            await sleep(hit429 ? Math.max(basePause * 2, Math.round(3_000 * factor)) : basePause);
          }
        }

        creatorHoursList = [...hourMap.values()];

        // Recompute exact 24 h creator counts & launch_farm flags across the entire 24 h window
        if (!stopped && opts.store.recomputeRadarFarms) {
          await opts.store.recomputeRadarFarms(farmThreshold, Math.floor(now() / 1000)).catch(() => {});
        }
        // Record covered range only when every chunk succeeded cleanly so a crashed/partial backfill always retries in full
        if (!stopped && state.lastError === null) {
          const coveredFrom = canReuse && prevFrom !== null ? Math.min(prevFrom, startBlock) : startBlock;
          const coveredTo = canReuse && prevTo !== null ? Math.max(prevTo, head) : head;
          await Promise.all([
            opts.store.setState(STATE_KEY_FROM, coveredFrom).catch(() => {}),
            opts.store.setState(STATE_KEY_TO, coveredTo).catch(() => {}),
          ]);
        }
      });

      const ms = Math.max(0, now() - t0);
      opts.log?.('radar_backfill_done', { chunks: state.total, done: state.done, inserted: state.inserted, ms, lastError: state.lastError });
      opts.onComplete?.({ chunks: state.total, inserted: state.inserted, ms, creatorHours: creatorHoursList });
    } catch (e) {
      state.lastError = String((e as Error)?.message ?? e).slice(0, 160);
      opts.log?.('radar_backfill_error', { error: state.lastError });
    } finally {
      state.active = false;
      running = false;
      emitProgress();
    }
  }

  return {
    run,
    start() {
      void run();
    },
    stop() {
      stopped = true;
    },
    status(): RadarBackfillStatus {
      return { active: state.active, done: state.done, total: state.total };
    },
    details(): RadarBackfillProgress {
      return { ...state };
    },
  };
}

export interface UnscoredNonFarmSweeperOpts {
  store: AppStore;
  isIdle: () => boolean;
  isOwnToken: (address: string) => boolean;
  requestAuto: (address: string) => Promise<unknown> | null;
  intervalMs?: number;
  batchSize?: number;
  minAgeSec?: number;
  maxAgeSec?: number;
  maxAttemptsPerToken?: number;
  get429Count?: () => number;
  cooldown429Ms?: number;
  log?: (event: string, extra?: Record<string, unknown>) => void;
  now?: () => number;
}

/**
 * C3.8 #4: Gently catches unscored non-farm launches older than 1 min ONLY when the scan queue is completely idle,
 * ensuring >= 95% of non-farm launches older than 5 min have a score without raising RPC 429s or delaying visitors.
 */
export function createUnscoredNonFarmSweeper(opts: UnscoredNonFarmSweeperOpts) {
  const intervalMs = opts.intervalMs ?? 6_000;
  const batchSize = opts.batchSize ?? 1;
  const minAgeSec = opts.minAgeSec ?? 60;
  const maxAgeSec = opts.maxAgeSec ?? WINDOW_24H_SEC;
  const maxAttempts = opts.maxAttemptsPerToken ?? 2;
  const get429s = opts.get429Count ?? rpc429Count;
  const cooldown429Ms = opts.cooldown429Ms ?? 30_000;
  const now = opts.now ?? Date.now;

  const attempts = new Map<string, number>();
  let timer: ReturnType<typeof setInterval> | null = null;
  let inFlight = false;
  let queuedTotal = 0;
  let last429Count = get429s();
  let pauseUntilMs = 0;

  async function tick(): Promise<number> {
    if (inFlight || !opts.isIdle() || !opts.store.listUnscoredNonFarmLaunches) return 0;
    const curMs = now();
    const cur429 = get429s();
    if (cur429 > last429Count) {
      last429Count = cur429;
      pauseUntilMs = curMs + cooldown429Ms;
      return 0;
    }
    if (curMs < pauseUntilMs) return 0;
    inFlight = true;
    let queued = 0;
    try {
      const nowSec = Math.floor(curMs / 1000);
      const candidates = await opts.store.listUnscoredNonFarmLaunches({
        minAgeSec,
        maxAgeSec,
        limit: Math.max(50, batchSize * 20),
        nowSec,
      });
      if (attempts.size > 10_000) attempts.clear();
      for (const raw of candidates) {
        if (queued >= batchSize) break;
        const tok = raw.toLowerCase();
        if (opts.isOwnToken(tok)) continue;
        const prev = attempts.get(tok) ?? 0;
        if (prev >= maxAttempts) continue;
        const p = opts.requestAuto(tok);
        if (!p) break;
        attempts.set(tok, prev + 1);
        queued++;
        queuedTotal++;
        p.catch(() => {});
      }
      if (queued > 0) opts.log?.('radar_unscored_sweep_queued', { queued, queuedTotal });
    } catch { /* ignore transient DB errors */ }
    finally {
      inFlight = false;
    }
    return queued;
  }

  return {
    tick,
    start() {
      if (timer) return;
      timer = setInterval(() => {
        void tick();
      }, intervalMs);
      if (typeof timer.unref === 'function') timer.unref();
    },
    stop() {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
    stats() {
      return { queuedTotal, trackedTokens: attempts.size };
    },
  };
}
