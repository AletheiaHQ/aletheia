// Stage 3 Part D1 / D1.1 / D1.2 / D1.3: Lowest-priority background operator discovery engine.
// Never blocks /v1/scan, yields completely to active visitor scans (per-step + quiet window),
// persists first-funder results forever, refreshes all-time launch counts at most once a day,
// runs at most ONE resumable deep chain trace (up to 200 hops) at a time in oldest-first FIFO order
// capped at ~60 RPC calls/min, stores stop reasons, and keeps neutral Operator #XXXX IDs valid via aliases.
import type {
  CreatorOperatorResponse,
  FirstFunderRecord,
  OperatorGroup,
  OperatorTraceJob,
  ScanReport,
} from '../../src/lib/types';
import {
  classifyOperatorGroupStructure,
  evaluateOperators,
  EXCLUDED_INFRA_ADDRESSES,
  excludedFunderReason,
  findFirstFunder,
  formatCreatorOperatorLine,
  isTraceStopTruncated,
  OPERATOR_RULES,
  readFunderAllTimeLaunches,
  type AllTimeLaunchEntry,
  type CreatorLaunchInfo,
  type FindFirstFunderOpts,
} from '../../src/scan/operators';
import {
  evaluateOperatorNetworkForCreator,
  operatorImpactRank,
  wouldOperatorRaiseReport,
} from '../../src/scan/operatorScore';
import { CURRENT_SCORE_VERSION } from '../../src/scan/config';
import { isReportComplete } from './cache';
import { blockNumber, blockTimestamp, rpcPacingFactor } from '../../src/chain/rpc';
import { multicall3 } from '../../src/chain/multicall';
import { readCreatorTokenFates } from '../../src/chain/poolState';
import { decodeString } from '../../src/scan/scanToken';
import { isAddress, short } from '../../src/lib/address';
import type { AppStore } from '../types';
import { runWithRpcPriority } from './rpcPriority';
import type { Watch24Status } from './watch24';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, Math.max(0, ms)));
const MAX_ENRICH_TOKENS_PER_WALLET = 50;

/** Stage 3 D2.1: Operator rescores and deep traces pause whenever watch24 is behind or lags beyond this block threshold. */
export const WATCH24_LAG_BLOCK_THRESHOLD = 300;
/** Stage 3 D2.1: Maximum deferred operator rescore entries kept in FIFO order (oldest dropped on overflow). */
export const DEFAULT_MAX_DEFERRED_RESCORES = 500;
/** Stage 3 D2.1: Deep trace hops run before yielding to the back of the FIFO when another deep-trace job is queued. */
export const DEEP_TRACE_YIELD_HOPS = 25;
/** Stage 3 D3: Maximum RPC calls per minute budget for the new-launch creator funding-read lane. */
export const LAUNCH_READ_MAX_RPC_PER_MIN = 30;
/** Stage 3 D3: Maximum rescores per rolling hour for newly-launched tokens (separate from 30/hour backfill budget). */
export const LAUNCH_RESCORE_MAX_PER_HOUR = 60;
/** Stage 3 D3: Maximum rescores per rolling hour for older/backfill tokens. */
export const BACKFILL_RESCORE_MAX_PER_HOUR = 30;
/** Stage 3 D3: Maximum creators buffered in the launch-reads queue. */
export const DEFAULT_MAX_LAUNCH_READ_QUEUE = 500;

export function isWatch24StatusBehind(
  st: Pick<Watch24Status, 'behind' | 'lagBlocks'> | null | undefined,
): boolean {
  if (!st) return false;
  return Boolean(st.behind) || st.lagBlocks > WATCH24_LAG_BLOCK_THRESHOLD;
}

export interface OperatorHealthStats {
  runningDeepTraces: number;
  queuedDeepTraces: number;
  deepTraceCallsLastMin: number;
  completedDeepTraces: number;
  stopReasons: Record<string, number>;
  oldestQueuedAgeSec: number | null;
  operatorRescores: number;
  operatorRescoresDeferred: number;
  operatorRescoresDropped: number;
  launchReadsQueued: number;
  launchReadsDoneLastHour: number;
  launchReadsSkipped: number;
  launchReadCallsLastMin: number;
  launchReadMedianDelaySec: number | null;
}

export interface EnqueueLaunchCreatorInput {
  creator: string;
  token: string;
  block: number;
  timestamp: number;
  launchFarm?: boolean;
}

export interface RadarOperatorChipInfo {
  operatorId: string;
  level: 'caution' | 'high';
}

export interface OperatorRescoreMeta {
  creator: string;
  operatorId: string;
  minCreatorLevel: 'caution' | 'high' | null;
  applyFloor: boolean;
}

export interface OperatorRescoreDeferredCheckResult {
  ok: boolean;
  reason?: string;
  rank?: number;
  meta?: OperatorRescoreMeta;
}

export interface OperatorRescoreSchedulerOpts {
  requestAuto: (token: string) => Promise<ScanReport> | null;
  /** Optional lane label for structured logs (`backfill` or `launch`). */
  lane?: 'backfill' | 'launch';
  /** Maximum rescores admitted per rolling 60-minute window (default 30). */
  maxPerHour?: number;
  /** Maximum deferred tokens kept in FIFO order (default 500; oldest dropped on overflow). */
  maxDeferred?: number;
  retryDelaysMs?: number[];
  /** Poll interval (ms) when deferred/pending rescores wait for watch24 catch-up (default 5_000 ms). */
  watch24PollMs?: number;
  /** Maximum timer delay (ms) between hourly-budget drain checks (default 60_000 ms). */
  drainMaxDelayMs?: number;
  /** Optional guard: when true (watch24 behind or lagBlocks > 300), defer new rescores and pause draining. */
  isWatch24Behind?: () => boolean;
  /**
   * Re-check callback run right before promoting a deferred token into the active queue:
   * verifies the token was still first scanned within 24 h AND wouldOperatorRaiseReport is still true.
   */
  canStillRescore?: (
    token: string,
    entry: { rank: number; meta: OperatorRescoreMeta },
  ) => Promise<OperatorRescoreDeferredCheckResult> | OperatorRescoreDeferredCheckResult;
  now?: () => number;
  /** Stage 3 D4 Part C: Adaptive pacing multiplier provider for launch reads & deep traces (defaults to rpcPacingFactor). */
  getPacingFactor?: () => number;
  log?: (event: string, extra?: Record<string, unknown>) => void;
}

interface DeferredRescoreEntry {
  token: string;
  rank: number;
  meta: OperatorRescoreMeta;
  deferredAtMs: number;
}

/**
 * Stage 3 D2 / D2.1: Bounded auto-lane rescore scheduler triggered when an operator record finishes or grows
 * enough to raise a recently-scanned token's Creator level or apply the operator network score floor.
 * Keeps the 30/hour cap, defers capped or watch24-paused tokens in a bounded deduped FIFO (highest rank wins),
 * re-checks 24h freshness + wouldOperatorRaiseReport before draining, and pauses while watch24 is behind.
 */
export function createOperatorRescoreScheduler(opts: OperatorRescoreSchedulerOpts) {
  const maxPerHour = opts.maxPerHour ?? 30;
  const maxDeferred = Math.max(1, opts.maxDeferred ?? DEFAULT_MAX_DEFERRED_RESCORES);
  const laneTag = opts.lane ? { lane: opts.lane } : {};
  const delays = opts.retryDelaysMs ?? [10_000, 30_000, 60_000];
  const watch24PollMs = Math.max(10, opts.watch24PollMs ?? 5_000);
  const drainMaxDelayMs = Math.max(10, opts.drainMaxDelayMs ?? 60_000);
  const now = opts.now ?? Date.now;
  const pending = new Map<
    string,
    { rank: number; attempts: number; timer: ReturnType<typeof setTimeout> | null; active: boolean; meta: OperatorRescoreMeta }
  >();
  const deferred = new Map<string, DeferredRescoreEntry>();
  const doneRankByToken = new Map<string, number>();
  const queuedTimesMs: number[] = [];
  let drainTimer: ReturnType<typeof setTimeout> | null = null;
  let drainScheduledAt = 0;
  let draining = false;
  let queued = 0;
  let completed = 0;
  let capped = 0;
  let dropped = 0;
  let retried = 0;
  let failed = 0;
  let stopped = false;

  const pruneHourly = (nowMs: number) => {
    const cutoff = nowMs - 3_600_000;
    while (queuedTimesMs.length > 0 && queuedTimesMs[0] < cutoff) {
      queuedTimesMs.shift();
    }
  };

  const reinsertFront = (entry: DeferredRescoreEntry) => {
    const existing = deferred.get(entry.token);
    const merged: DeferredRescoreEntry =
      existing && existing.rank > entry.rank
        ? { ...entry, rank: existing.rank, meta: existing.meta }
        : entry;
    if (existing) deferred.delete(entry.token);
    const rest = [...deferred.entries()];
    deferred.clear();
    deferred.set(merged.token, merged);
    for (const [k, v] of rest) deferred.set(k, v);
  };

  const scheduleAttempt = (k: string, delayMs: number) => {
    if (stopped) return;
    const entry = pending.get(k);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      const cur = pending.get(k);
      if (!cur || cur.active || stopped) return;
      cur.timer = null;
      cur.active = true;
      void runOne(k);
    }, delayMs);
    if (typeof entry.timer.unref === 'function') entry.timer.unref();
  };

  const admitNow = (k: string, rank: number, meta: OperatorRescoreMeta, nowMs: number, fromDeferred: boolean) => {
    queuedTimesMs.push(nowMs);
    queued++;
    pending.set(k, { rank, attempts: 0, timer: null, active: false, meta });
    opts.log?.('operator_rescore_queued', { token: k, rank, ...laneTag, ...(fromDeferred ? { fromDeferred: true } : {}), ...meta });
    scheduleAttempt(k, 0);
  };

  const scheduleDrain = () => {
    if (stopped) return;
    if (deferred.size === 0) {
      if (drainTimer) {
        clearTimeout(drainTimer);
        drainTimer = null;
        drainScheduledAt = 0;
      }
      return;
    }
    const nowMs = now();
    pruneHourly(nowMs);
    let delayMs: number;
    if (opts.isWatch24Behind?.()) {
      delayMs = watch24PollMs;
    } else if (queuedTimesMs.length >= maxPerHour) {
      const untilSlotMs = Math.max(10, queuedTimesMs[0] + 3_600_000 - nowMs);
      delayMs = Math.min(untilSlotMs, drainMaxDelayMs);
    } else {
      delayMs = 0;
    }
    const targetAt = nowMs + delayMs;
    if (drainTimer && drainScheduledAt <= targetAt) return;
    if (drainTimer) clearTimeout(drainTimer);
    drainScheduledAt = targetAt;
    drainTimer = setTimeout(() => {
      drainTimer = null;
      drainScheduledAt = 0;
      void drainDeferred();
    }, delayMs);
    if (typeof drainTimer.unref === 'function') drainTimer.unref();
  };

  const deferToken = (
    k: string,
    rank: number,
    meta: OperatorRescoreMeta,
    nowMs: number,
    reason: 'hourly_cap' | 'watch24_behind' | 'fifo_pending',
  ) => {
    const existingDef = deferred.get(k);
    if (existingDef) {
      if (rank > existingDef.rank) {
        existingDef.rank = rank;
        existingDef.meta = meta;
      }
      scheduleDrain();
      return;
    }
    while (deferred.size >= maxDeferred) {
      const oldestKey = deferred.keys().next().value as string | undefined;
      if (!oldestKey) break;
      const oldest = deferred.get(oldestKey)!;
      deferred.delete(oldestKey);
      dropped++;
      opts.log?.('operator_rescore_dropped', {
        token: oldestKey,
        reason: 'deferred_queue_full',
        maxDeferred,
        deferredAtMs: oldest.deferredAtMs,
        ...laneTag,
        ...oldest.meta,
      });
    }
    deferred.set(k, { token: k, rank, meta, deferredAtMs: nowMs });
    opts.log?.('operator_rescore_deferred', {
      token: k,
      rank,
      reason,
      deferredCount: deferred.size,
      ...laneTag,
      ...meta,
    });
    scheduleDrain();
  };

  const drainDeferred = async (): Promise<number> => {
    if (stopped || draining || deferred.size === 0) return 0;
    draining = true;
    let admitted = 0;
    try {
      while (!stopped && deferred.size > 0) {
        if (opts.isWatch24Behind?.()) break;
        const nowMs = now();
        pruneHourly(nowMs);
        if (queuedTimesMs.length >= maxPerHour) break;

        const firstKey = deferred.keys().next().value as string | undefined;
        if (!firstKey) break;
        const entry = deferred.get(firstKey)!;
        deferred.delete(firstKey);

        if ((doneRankByToken.get(firstKey) ?? 0) >= entry.rank) {
          dropped++;
          opts.log?.('operator_rescore_dropped', {
            token: firstKey,
            reason: 'already_done',
            rank: entry.rank,
            ...entry.meta,
          });
          continue;
        }
        const existingPending = pending.get(firstKey);
        if (existingPending) {
          if (entry.rank > existingPending.rank) {
            existingPending.rank = entry.rank;
            existingPending.meta = entry.meta;
          }
          continue;
        }

        let check: OperatorRescoreDeferredCheckResult = { ok: true };
        if (opts.canStillRescore) {
          try {
            check = await opts.canStillRescore(firstKey, { rank: entry.rank, meta: entry.meta });
          } catch {
            check = { ok: false, reason: 'recheck_error' };
          }
        }
        if (stopped) break;

        if (!check.ok) {
          dropped++;
          opts.log?.('operator_rescore_dropped', {
            token: firstKey,
            reason: check.reason ?? 'recheck_failed',
            rank: entry.rank,
            ...entry.meta,
          });
          continue;
        }

        const afterMs = now();
        pruneHourly(afterMs);
        if (opts.isWatch24Behind?.() || queuedTimesMs.length >= maxPerHour) {
          reinsertFront({
            token: firstKey,
            rank: Math.max(entry.rank, check.rank ?? entry.rank),
            meta: check.meta ?? entry.meta,
            deferredAtMs: entry.deferredAtMs,
          });
          break;
        }

        const finalRank = Math.max(entry.rank, check.rank ?? entry.rank);
        const finalMeta = check.meta ?? entry.meta;
        admitNow(firstKey, finalRank, finalMeta, afterMs, true);
        admitted++;
      }
    } finally {
      draining = false;
      if (!stopped && deferred.size > 0) {
        scheduleDrain();
      }
    }
    return admitted;
  };

  const retryOrGiveUp = (k: string, reason: string) => {
    const entry = pending.get(k);
    if (!entry) return;
    entry.active = false;
    const idx = entry.attempts;
    entry.attempts++;
    if (idx < delays.length) {
      retried++;
      opts.log?.('operator_rescore_retry', { token: k, attempt: entry.attempts, delayMs: delays[idx], reason });
      scheduleAttempt(k, delays[idx]);
    } else {
      failed++;
      pending.delete(k);
      opts.log?.('operator_rescore_failed', { token: k, attempts: entry.attempts, reason });
    }
  };

  const runOne = async (k: string) => {
    if (opts.isWatch24Behind?.()) {
      const cur = pending.get(k);
      if (cur) {
        cur.active = false;
        scheduleAttempt(k, watch24PollMs);
      }
      return;
    }
    const p = opts.requestAuto(k);
    if (!p) {
      retryOrGiveUp(k, 'auto_lane_full');
      return;
    }
    try {
      const rep = await p;
      const entry = pending.get(k);
      if (!entry) return;
      if (rep?.token && isReportComplete(rep)) {
        if (doneRankByToken.size > 10_000) doneRankByToken.clear();
        doneRankByToken.set(k, Math.max(doneRankByToken.get(k) ?? 0, entry.rank));
        completed++;
        pending.delete(k);
        opts.log?.('operator_rescore_done', {
          token: k,
          operatorId: entry.meta.operatorId,
          score: rep.score,
          band: rep.band,
        });
      } else {
        retryOrGiveUp(k, !rep?.token ? 'no_token' : 'partial');
      }
    } catch {
      if (!pending.has(k)) return;
      retryOrGiveUp(k, 'scan_error');
    }
  };

  return {
    enqueue(token: string, rank: number, meta: OperatorRescoreMeta): boolean {
      if (stopped || rank <= 0) return false;
      const k = token.toLowerCase();
      if ((doneRankByToken.get(k) ?? 0) >= rank) return false;
      const existing = pending.get(k);
      if (existing) {
        if (existing.rank >= rank) return false;
        existing.rank = rank;
        existing.meta = meta;
        return false;
      }
      const nowMs = now();
      if (opts.isWatch24Behind?.()) {
        deferToken(k, rank, meta, nowMs, 'watch24_behind');
        return false;
      }
      pruneHourly(nowMs);
      if (queuedTimesMs.length >= maxPerHour) {
        capped++;
        opts.log?.('operator_rescore_capped', { token: k, maxPerHour, deferred: true, ...laneTag, ...meta });
        deferToken(k, rank, meta, nowMs, 'hourly_cap');
        return false;
      }
      if (deferred.size > 0 || draining) {
        deferToken(k, rank, meta, nowMs, 'fifo_pending');
        if (!draining) void drainDeferred();
        return false;
      }
      admitNow(k, rank, meta, nowMs, false);
      return true;
    },
    drain(): Promise<number> {
      return drainDeferred();
    },
    has(token: string): boolean {
      const k = token.toLowerCase();
      return pending.has(k) || deferred.has(k);
    },
    isDeferred(token: string): boolean {
      return deferred.has(token.toLowerCase());
    },
    deferredTokens(): Array<{ token: string; rank: number; meta: OperatorRescoreMeta }> {
      return [...deferred.values()].map((d) => ({ token: d.token, rank: d.rank, meta: { ...d.meta } }));
    },
    stop() {
      stopped = true;
      if (drainTimer) {
        clearTimeout(drainTimer);
        drainTimer = null;
        drainScheduledAt = 0;
      }
      for (const e of pending.values()) if (e.timer) clearTimeout(e.timer);
      pending.clear();
      deferred.clear();
    },
    stats() {
      pruneHourly(now());
      return {
        queued,
        completed,
        capped,
        deferred: deferred.size,
        dropped,
        retried,
        failed,
        pending: pending.size,
        lastHour: queuedTimesMs.length,
      };
    },
  };
}

export type OperatorRescoreScheduler = ReturnType<typeof createOperatorRescoreScheduler>;

export interface OperatorEngineOpts {
  store: AppStore;
  shouldYield?: () => boolean;
  /** Stage 3 D2.1: When true (watch24 behind or lagBlocks > 300), deep-trace hops and RPC calls wait until caught up. */
  isWatch24Behind?: () => boolean;
  isIdle?: () => boolean;
  maxQueue?: number;
  /** Stage 3 D3: Maximum creators buffered in the launch-reads queue (default 500). */
  maxLaunchQueue?: number;
  /** Stage 3 D3: Maximum RPC calls per minute budget for launch reads (default 30; 0 disables pacing for fast unit tests). */
  maxLaunchReadRpcPerMin?: number;
  /** Fast initial hop limit before handing off to persistent background deep tracing (default 12). */
  maxAutoHops?: number;
  /** Maximum total hops for persistent resumable background deep tracing (default 200). */
  maxDeepHops?: number;
  /** Maximum RPC calls per minute budget for background deep tracing (default 60; 0 disables cap for fast unit tests). */
  maxDeepRpcPerMin?: number;
  /** Stage 3 D2.1: Deep-trace hops before yielding to the back of the FIFO when another job is queued (default 25). */
  deepTraceYieldHops?: number;
  /** Optional pause (ms) between consecutive deep-trace hops (default 150 ms). */
  deepTraceHopPauseMs?: number;
  /** Optional poll interval (ms) while yielding to visitor scans or watch24 catch-up (default 250 ms). */
  yieldPollMs?: number;
  /** Quiet window (ms) to keep yielding after a visitor scan ends so consecutive visitor scans are never interrupted. */
  quietAfterUserMs?: number;
  findFunderFn?: (wallet: string, opts?: FindFirstFunderOpts) => Promise<FirstFunderRecord>;
  /** Optional custom all-time launch-count reader for tests (defaults to on-chain Montra/Eleos/Ascend reader). */
  getLaunchCountFn?: (funder: string) => Promise<number | null>;
  /** Optional custom creator launch enricher for tests (defaults to on-chain Montra/Eleos + PoolManager.extsload). */
  enrichLaunchesFn?: (wallet: string) => Promise<CreatorLaunchInfo[]>;
  /** Stage 3 D2: Callback to queue an auto-lane rescore when a creator's operator record would now raise a recently-scanned token. */
  onRescoreToken?: (token: string, rank: number, meta: OperatorRescoreMeta) => boolean;
  /** Stage 3 D3: Separate callback for newly-launched token rescores (60/hour budget, independent of 30/hour backfill budget). */
  onNewLaunchRescoreToken?: (token: string, rank: number, meta: OperatorRescoreMeta) => boolean;
  /** Stage 3 D2: Read latest saved report for a token before deciding whether an operator update would raise it. */
  getLatestReport?: (token: string) => Promise<Pick<ScanReport, 'score' | 'band' | 'checks'> | null>;
  /** Stage 3 D2: Read total operator rescores queued since start for /health. */
  getOperatorRescoreCount?: () => number;
  /** Stage 3 D2.1: Read operator rescore scheduler counters (queued, deferred, dropped) for /health. */
  getOperatorRescoreStats?: () => { queued: number; deferred: number; dropped: number };
  /** Stage 3 D4 Part C: Adaptive pacing multiplier provider for launch reads & deep traces (defaults to rpcPacingFactor). */
  getPacingFactor?: () => number;
  log?: (event: string, extra?: Record<string, unknown>) => void;
  now?: () => number;
}

export function createOperatorEngine(opts: OperatorEngineOpts) {
  const shouldYield = opts.shouldYield ?? (() => false);
  const isWatch24Behind = opts.isWatch24Behind ?? (() => false);
  const maxQueue = opts.maxQueue ?? 300;
  const maxLaunchQueue = opts.maxLaunchQueue ?? DEFAULT_MAX_LAUNCH_READ_QUEUE;
  const maxLaunchReadRpcPerMin = opts.maxLaunchReadRpcPerMin ?? LAUNCH_READ_MAX_RPC_PER_MIN;
  const maxAutoHops = opts.maxAutoHops ?? OPERATOR_RULES.initialAutoHops;
  const maxDeepHops = opts.maxDeepHops ?? OPERATOR_RULES.maxDeepTraceHops;
  const maxDeepRpcPerMin = opts.maxDeepRpcPerMin ?? OPERATOR_RULES.deepTraceMaxRpcPerMin;
  const deepTraceYieldHops = opts.deepTraceYieldHops ?? DEEP_TRACE_YIELD_HOPS;
  const deepTraceHopPauseMs = opts.deepTraceHopPauseMs ?? 150;
  const yieldPollMs = Math.max(10, opts.yieldPollMs ?? 250);
  const quietAfterUserMs = opts.quietAfterUserMs ?? 2_000;
  const findFunder = opts.findFunderFn ?? findFirstFunder;
  const isMockMode = Boolean(opts.findFunderFn) && !opts.enrichLaunchesFn;
  const now = opts.now ?? Date.now;
  const getPacingFactor = opts.getPacingFactor ?? (() => rpcPacingFactor(now()));
  const OP_RPC_PRIO = { priority: 'watch24' as const, paced: true };

  let started = false;
  let stopped = false;
  let working = false;
  let launchWorking = false;
  let deepWorking = false;
  let lastBusyAt = 0;
  let nextDeepRpcAt = 0;
  let nextLaunchRpcAt = 0;
  let activeDeepTraceRoot: string | null = null;
  let completedDeepTraces = 0;
  let localOperatorRescores = 0;
  let launchReadsSkipped = 0;
  let nextDeepSeq = 1;
  const stopReasonCounts: Record<string, number> = {};
  const lastCheckedImpactRank = new Map<string, number>();
  const deepQueueSeq = new Map<string, number>();
  const deepRpcLogMs: number[] = [];
  const launchReadRpcLogMs: number[] = [];
  const launchReadDoneEvents: Array<{ doneAtMs: number; delaySec: number }> = [];
  const launchQueue: Array<{
    wallet: string;
    hintBlock: number | null;
    launchTsSec: number;
    launchFarm: boolean;
  }> = [];
  const launchQueuedSet = new Set<string>();
  const launchInFlightSet = new Set<string>();
  const launchCheckingSet = new Set<string>();
  const newLaunchTokens = new Map<string, { creator: string; timestamp: number }>();
  const newLaunchTokensByCreator = new Map<string, Set<string>>();
  const pendingQueue: Array<{
    wallet: string;
    hintBlock: number | null;
    hopsLeft: number;
    rootWallet: string;
    hopsDone: number;
    isChainTrace: boolean;
  }> = [];
  const queuedSet = new Set<string>();
  const inFlightSet = new Set<string>();
  const inFlightTraceJobs = new Set<{ wallet: string; rootWallet: string }>();
  const retryAfterByWallet = new Map<string, number>();
  // D1.1: Daily per-funder cache of all-time on-chain launch count (refreshed at most once a day).
  const funderLaunchCache = new Map<string, { count: number; launches?: AllTimeLaunchEntry[]; readAt: number }>();
  const enrichedWallets = new Set<string>();
  const pendingTraceJobs = new Map<string, OperatorTraceJob>();
  const finishedTraceJobs = new Map<string, OperatorTraceJob>();

  let cachedGroups: OperatorGroup[] = [];
  let walletToGroup = new Map<string, OperatorGroup>();
  let aliasMap = new Map<string, string>();
  let groupsLoaded = false;
  let cachedHead: { block: number; ts: number; atMs: number } | null = null;

  function pruneDeepRpcLog(nowMs: number): void {
    const cutoff = nowMs - 60_000;
    while (deepRpcLogMs.length > 0 && deepRpcLogMs[0] < cutoff) {
      deepRpcLogMs.shift();
    }
  }

  function pruneLaunchRpcLog(nowMs: number): void {
    const cutoff = nowMs - 60_000;
    while (launchReadRpcLogMs.length > 0 && launchReadRpcLogMs[0] <= cutoff) {
      launchReadRpcLogMs.shift();
    }
  }

  function pruneLaunchReadDone(nowMs: number): void {
    const cutoff = nowMs - 3_600_000;
    while (launchReadDoneEvents.length > 0 && launchReadDoneEvents[0].doneAtMs < cutoff) {
      launchReadDoneEvents.shift();
    }
  }

  function computeMedianDelaySec(events: Array<{ delaySec: number }>): number | null {
    if (events.length === 0) return null;
    const sorted = events.map((e) => e.delaySec).sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    if (sorted.length % 2 === 1) return sorted[mid];
    return Math.round((sorted[mid - 1] + sorted[mid]) / 2);
  }

  function trackNewLaunchToken(token: string, creator: string, timestamp: number): void {
    const tok = token.toLowerCase();
    const cr = creator.toLowerCase();
    const nowSec = Math.floor(now() / 1000);
    const ts = timestamp > 0 ? Math.floor(timestamp) : nowSec;
    if (newLaunchTokens.size >= 10_000) {
      const cutoff = nowSec - 86_400;
      for (const [k, v] of newLaunchTokens) {
        if (v.timestamp < cutoff || newLaunchTokens.size > 9_000) {
          newLaunchTokens.delete(k);
          const s = newLaunchTokensByCreator.get(v.creator);
          if (s) {
            s.delete(k);
            if (s.size === 0) newLaunchTokensByCreator.delete(v.creator);
          }
        }
      }
    }
    const prev = newLaunchTokens.get(tok);
    if (prev && prev.creator !== cr) {
      const oldSet = newLaunchTokensByCreator.get(prev.creator);
      if (oldSet) {
        oldSet.delete(tok);
        if (oldSet.size === 0) newLaunchTokensByCreator.delete(prev.creator);
      }
    }
    newLaunchTokens.set(tok, { creator: cr, timestamp: ts });
    let set = newLaunchTokensByCreator.get(cr);
    if (!set) {
      set = new Set();
      newLaunchTokensByCreator.set(cr, set);
    }
    set.add(tok);
  }

  function isTrackedNewLaunch(token: string, nowSec: number): boolean {
    const rec = newLaunchTokens.get(token.toLowerCase());
    if (!rec) return false;
    return rec.timestamp >= nowSec - 86_400;
  }

  function hasActiveLaunchReadWork(): boolean {
    return (launchQueue.length > 0 || launchInFlightSet.size > 0) && !isWatch24Behind();
  }

  function sortDeepJobsFifo(jobs: Iterable<OperatorTraceJob>): OperatorTraceJob[] {
    return [...jobs].sort((a, b) => {
      const sa = a.status === 'running' ? 0 : 1;
      const sb = b.status === 'running' ? 0 : 1;
      if (sa !== sb) return sa - sb;
      const qa = deepQueueSeq.get(a.rootWallet.toLowerCase());
      const qb = deepQueueSeq.get(b.rootWallet.toLowerCase());
      if (qa !== undefined && qb !== undefined && qa !== qb) return qa - qb;
      if (a.updatedAt !== b.updatedAt) return a.updatedAt - b.updatedAt;
      const ca = a.createdAt ?? a.updatedAt;
      const cb = b.createdAt ?? b.updatedAt;
      if (ca !== cb) return ca - cb;
      return a.rootWallet.localeCompare(b.rootWallet);
    });
  }

  async function ensureLoaded(): Promise<void> {
    if (groupsLoaded) return;
    groupsLoaded = true;
    const [gs, als, existingFunders, allJobs] = await Promise.all([
      opts.store.listOperatorGroups ? opts.store.listOperatorGroups().catch(() => []) : Promise.resolve([]),
      opts.store.listOperatorAliases ? opts.store.listOperatorAliases().catch(() => new Map<string, string>()) : Promise.resolve(new Map<string, string>()),
      opts.store.listFirstFunders ? opts.store.listFirstFunders().catch(() => []) : Promise.resolve([]),
      opts.store.listAllOperatorTraceJobs
        ? opts.store.listAllOperatorTraceJobs().catch(() => [])
        : opts.store.listRunningOperatorTraceJobs
          ? opts.store.listRunningOperatorTraceJobs().catch(() => [])
          : Promise.resolve([]),
    ]);
    cachedGroups = gs;
    aliasMap = als;
    walletToGroup = new Map();
    for (const g of gs) {
      for (const w of g.wallets) {
        const wl = w.toLowerCase();
        walletToGroup.set(wl, g);
        const r = operatorImpactRank(evaluateOperatorNetworkForCreator(wl, null, g));
        if (r > 0) lastCheckedImpactRank.set(wl, r);
      }
    }
    for (const f of existingFunders) {
      if (f.funder && f.funderLaunchCount !== null && f.funderLaunchCount !== undefined && f.funderLaunchCountAt) {
        const key = f.funder.toLowerCase();
        const prev = funderLaunchCache.get(key);
        if (!prev || f.funderLaunchCountAt > prev.readAt) {
          funderLaunchCache.set(key, { count: f.funderLaunchCount, readAt: f.funderLaunchCountAt });
        }
      }
    }
    let sawRunning = false;
    const loadedPending: OperatorTraceJob[] = [];
    for (const j of sortDeepJobsFifo(allJobs)) {
      const k = j.rootWallet.toLowerCase();
      if (j.status === 'done') {
        finishedTraceJobs.set(k, { ...j, rootWallet: k, nextWallet: j.nextWallet.toLowerCase() });
      } else {
        // Guarantee at most ONE 'running' job even when upgrading from pre-D1.3 DB rows
        const normalizedStatus: 'running' | 'queued' = j.status === 'running' && !sawRunning ? 'running' : 'queued';
        if (normalizedStatus === 'running') sawRunning = true;
        const norm: OperatorTraceJob = {
          ...j,
          rootWallet: k,
          nextWallet: j.nextWallet.toLowerCase(),
          status: normalizedStatus,
          createdAt: j.createdAt ?? j.updatedAt,
        };
        pendingTraceJobs.set(k, norm);
        loadedPending.push(norm);
      }
    }
    for (const j of loadedPending) {
      if (!deepQueueSeq.has(j.rootWallet)) {
        deepQueueSeq.set(j.rootWallet, nextDeepSeq++);
      }
    }
  }

  async function yieldIfBusy(): Promise<void> {
    while (!stopped) {
      if (shouldYield()) {
        lastBusyAt = now();
        await sleep(yieldPollMs);
        continue;
      }
      if (lastBusyAt > 0 && now() - lastBusyAt < quietAfterUserMs) {
        await sleep(Math.min(yieldPollMs, quietAfterUserMs - (now() - lastBusyAt)));
        continue;
      }
      break;
    }
  }

  /**
   * D3: Launch reads sit below watch24 and user scans, and above deep traces and enrichment.
   * Yields to active visitor scans (plus quiet window) and pauses while watch24 is behind.
   */
  async function yieldForLaunchRead(): Promise<void> {
    while (!stopped) {
      if (shouldYield()) {
        lastBusyAt = now();
        await sleep(yieldPollMs);
        continue;
      }
      if (lastBusyAt > 0 && now() - lastBusyAt < quietAfterUserMs) {
        await sleep(Math.min(yieldPollMs, quietAfterUserMs - (now() - lastBusyAt)));
        continue;
      }
      if (isWatch24Behind()) {
        await sleep(yieldPollMs);
        continue;
      }
      break;
    }
  }

  /**
   * D3: Enrichment yields to visitor scans AND active launch reads so new-launch reads run first.
   */
  async function yieldForEnrichment(): Promise<void> {
    while (!stopped) {
      if (shouldYield()) {
        lastBusyAt = now();
        await sleep(yieldPollMs);
        continue;
      }
      if (lastBusyAt > 0 && now() - lastBusyAt < quietAfterUserMs) {
        await sleep(Math.min(yieldPollMs, quietAfterUserMs - (now() - lastBusyAt)));
        continue;
      }
      if (hasActiveLaunchReadWork()) {
        await sleep(yieldPollMs);
        continue;
      }
      break;
    }
  }

  /**
   * D2.1 / D3: Deep traces yield to active visitor scans, whenever watch24 is behind
   * (watch24.behind === true or lagBlocks > 300), and whenever launch reads have work.
   */
  async function yieldForDeepTrace(): Promise<void> {
    while (!stopped) {
      if (shouldYield()) {
        lastBusyAt = now();
        await sleep(yieldPollMs);
        continue;
      }
      if (lastBusyAt > 0 && now() - lastBusyAt < quietAfterUserMs) {
        await sleep(Math.min(yieldPollMs, quietAfterUserMs - (now() - lastBusyAt)));
        continue;
      }
      if (isWatch24Behind()) {
        await sleep(yieldPollMs);
        continue;
      }
      if (hasActiveLaunchReadWork()) {
        await sleep(yieldPollMs);
        continue;
      }
      break;
    }
  }

  /** Waits until at least 1 RPC call fits inside the launch-reads 30/min budget and pacing gap (without consuming it). */
  async function waitLaunchBudgetAvailable(weight = 1): Promise<void> {
    await yieldForLaunchRead();
    if (stopped || maxLaunchReadRpcPerMin <= 0) return;
    const sleepCap = Math.min(250, yieldPollMs);
    while (!stopped) {
      await yieldForLaunchRead();
      if (stopped) return;
      const ts = now();
      pruneLaunchRpcLog(ts);
      const overWindow = launchReadRpcLogMs.length + weight > maxLaunchReadRpcPerMin && launchReadRpcLogMs.length > 0;
      const windowWaitMs = overWindow ? Math.max(10, launchReadRpcLogMs[0] + 60_000 - ts) : 0;
      const paceWaitMs = Math.max(0, nextLaunchRpcAt - ts);
      const waitMs = Math.max(windowWaitMs, paceWaitMs);
      if (waitMs <= 0) break;
      await sleep(Math.min(sleepCap, waitMs));
    }
  }

  /**
   * D3: Cooperative yield + strict <= 30 calls/min paced leaky-bucket budget for the launch-reads lane.
   * Never exceeds `maxLaunchReadRpcPerMin` in any rolling 60-second window and pauses whenever watch24 is behind.
   */
  async function paceLaunchRpc(calls = 1): Promise<void> {
    await yieldForLaunchRead();
    if (stopped) return;
    const weight = Math.max(1, Math.trunc(calls));
    if (maxLaunchReadRpcPerMin <= 0) {
      const ts = now();
      for (let i = 0; i < weight; i++) launchReadRpcLogMs.push(ts);
      pruneLaunchRpcLog(ts);
      return;
    }
    const factor = Math.max(1, getPacingFactor());
    const gapMs = Math.ceil((60_000 / maxLaunchReadRpcPerMin) * factor);
    await waitLaunchBudgetAvailable(weight);
    if (!stopped) {
      const ts = now();
      nextLaunchRpcAt = Math.max(ts, nextLaunchRpcAt) + gapMs * weight;
      for (let i = 0; i < weight; i++) launchReadRpcLogMs.push(ts);
      pruneLaunchRpcLog(ts);
    }
  }

  /**
   * D1.3 / D2.1 / D4: Cooperative yield + ~60 calls/min leaky-bucket pacer for background deep tracing,
   * scaled by adaptive `rpcPacingFactor` when 5-min 429 share rises above 15%.
   */
  async function paceDeepRpc(calls = 1): Promise<void> {
    await yieldForDeepTrace();
    if (stopped) return;
    const weight = Math.max(1, Math.trunc(calls));
    if (maxDeepRpcPerMin <= 0) {
      const ts = now();
      for (let i = 0; i < weight; i++) deepRpcLogMs.push(ts);
      pruneDeepRpcLog(ts);
      return;
    }
    const factor = Math.max(1, getPacingFactor());
    const gapMs = Math.ceil((60_000 / maxDeepRpcPerMin) * factor);
    while (!stopped) {
      await yieldForDeepTrace();
      if (stopped) return;
      const waitMs = nextDeepRpcAt - now();
      if (waitMs <= 0) break;
      await sleep(Math.min(250, waitMs));
    }
    if (!stopped) {
      const ts = now();
      nextDeepRpcAt = Math.max(ts, nextDeepRpcAt) + gapMs * weight;
      for (let i = 0; i < weight; i++) deepRpcLogMs.push(ts);
      pruneDeepRpcLog(ts);
    }
  }

  async function resolveFunderLaunchCount(
    funder: string,
    stepFn: (calls?: number) => Promise<void> = yieldIfBusy,
  ): Promise<number | null> {
    const f = funder.toLowerCase();
    const nowS = Math.floor(now() / 1000);
    const cached = funderLaunchCache.get(f);
    if (cached && nowS - cached.readAt < OPERATOR_RULES.launchCountRefreshSec) {
      return cached.count;
    }
    if (opts.getLaunchCountFn) {
      const count = await opts.getLaunchCountFn(f).catch(() => null);
      if (count !== null) {
        if (funderLaunchCache.size > 10_000) funderLaunchCache.clear();
        funderLaunchCache.set(f, { count, readAt: nowS });
      }
      return count;
    }
    const { block: headBlk } = await getHeadFresh(stepFn).catch(() => ({ block: 0 }));
    const res = await readFunderAllTimeLaunches(f, {
      beforeStep: stepFn,
      nowSec: () => Math.floor(now() / 1000),
      forceRefresh: Boolean(cached),
      headBlock: headBlk || undefined,
    }).catch(() => null);
    if (res !== null) {
      if (funderLaunchCache.size > 10_000) funderLaunchCache.clear();
      funderLaunchCache.set(f, { count: res.count, launches: res.launches, readAt: nowS });
      return res.count;
    }
    return null;
  }

  async function getHeadFresh(stepFn: (calls?: number) => Promise<void> = yieldIfBusy): Promise<{ block: number; ts: number }> {
    if (cachedHead && now() - cachedHead.atMs < 30_000) {
      return { block: cachedHead.block, ts: cachedHead.ts };
    }
    await stepFn(1);
    const blk = await blockNumber();
    await stepFn(1);
    const ts = await blockTimestamp(blk).catch(() => Math.floor(now() / 1000));
    cachedHead = { block: blk, ts, atMs: now() };
    return { block: blk, ts };
  }

  /**
   * D1.2 / D1.3: Discovers & stores a creator wallet's Montra/Eleos launches (with batched symbols & on-chain pool state)
   * into `operator_creator_launches` so deep chains (> 48 h old or cold DB) report full token & death counts.
   * Strictly runs at watch24 priority and yields/paces via `stepFn` before every RPC call.
   */
  async function enrichCreatorLaunches(
    wallet: string,
    stepFn: (calls?: number) => Promise<void> = yieldIfBusy,
  ): Promise<void> {
    const w = wallet.toLowerCase();
    if (stopped || enrichedWallets.has(w)) return;
    if (!opts.store.upsertOperatorCreatorLaunches) return;
    if (isMockMode) {
      enrichedWallets.add(w);
      return;
    }

    if (opts.enrichLaunchesFn) {
      const waitTurn = stepFn === paceDeepRpc ? yieldForDeepTrace : yieldForEnrichment;
      await waitTurn();
      if (stopped) return;
      const custom = await opts.enrichLaunchesFn(w).catch(() => []);
      if (custom.length) {
        await opts.store.upsertOperatorCreatorLaunches(custom).catch(() => {});
      }
      enrichedWallets.add(w);
      return;
    }

    try {
      const waitTurn = stepFn === paceDeepRpc ? yieldForDeepTrace : yieldForEnrichment;
      const enrichStep =
        stepFn === paceDeepRpc
          ? stepFn
          : async (calls = 1) => {
              await yieldForEnrichment();
              await stepFn(calls);
            };
      await waitTurn();
      if (stopped) return;
      const nowS = Math.floor(now() / 1000);
      let entries = funderLaunchCache.get(w)?.launches;
      if (!entries) {
        const { block: headBlk } = await runWithRpcPriority(OP_RPC_PRIO, () => getHeadFresh(enrichStep)).catch(() => ({ block: 0 }));
        const res = await runWithRpcPriority(OP_RPC_PRIO, () =>
          readFunderAllTimeLaunches(w, {
            beforeStep: enrichStep,
            nowSec: () => Math.floor(now() / 1000),
            headBlock: headBlk || undefined,
          }),
        );
        if (!res) return;
        funderLaunchCache.set(w, { count: res.count, launches: res.launches, readAt: nowS });
        entries = res.launches;
      }
      if (!entries.length) {
        enrichedWallets.add(w);
        return;
      }

      // Skip tokens that already have measured liquidity/outcome stored in radar_launches or operator_creator_launches
      const existing = opts.store.listCreatorLaunchesForOperators
        ? await opts.store.listCreatorLaunchesForOperators([w]).catch(() => [])
        : [];
      const existingByTok = new Map(existing.map((x) => [x.token.toLowerCase(), x]));
      const sorted = [...entries].sort((a, b) => b.block - a.block);
      const missing = sorted
        .filter((e) => {
          const hit = existingByTok.get(e.token.toLowerCase());
          return !hit || (hit.liquidityUsd === null && hit.quoteLiquidityUsd === null && !hit.hasDiedEvent && !hit.hasEmptiedEvent);
        })
        .slice(0, MAX_ENRICH_TOKENS_PER_WALLET);

      if (!missing.length) {
        enrichedWallets.add(w);
        return;
      }

      await enrichStep(1);
      if (stopped) return;
      const symRes = await runWithRpcPriority(OP_RPC_PRIO, () =>
        multicall3(missing.map((m) => ({ target: m.token, callData: '0x95d89b41' }))),
      ).catch(() => []);

      const { block: headBlk, ts: headTs } = await runWithRpcPriority(OP_RPC_PRIO, () => getHeadFresh(enrichStep));
      await enrichStep(2);
      if (stopped) return;
      const fates = await runWithRpcPriority(OP_RPC_PRIO, () =>
        readCreatorTokenFates(
          missing.map((m) => ({ token: m.token, launchpad: m.launchpad, block: m.block, timestamp: m.timestamp || undefined })),
          headBlk,
          headTs,
          { budgetMs: 10_000, maxSwapChecks: 0 },
        ),
      ).catch(() => []);
      const fateByTok = new Map(fates.map((f) => [f.token.toLowerCase(), f]));

      const toStore: CreatorLaunchInfo[] = missing.map((m, idx) => {
        const sym = symRes[idx]?.success ? decodeString(symRes[idx].returnData) : '';
        const f = fateByTok.get(m.token.toLowerCase());
        const twoSided = f?.twoSidedUsd ?? null;
        const quoteUsd = f?.quoteUsd ?? null;
        const isEmptied = (quoteUsd !== null && quoteUsd < 1) || (twoSided !== null && twoSided < 1);
        const isDied = f?.outcome === 'died';
        return {
          token: m.token.toLowerCase(),
          symbol: sym || existingByTok.get(m.token.toLowerCase())?.symbol || short(m.token),
          launchpad: m.launchpad,
          creator: w,
          block: m.block,
          timestamp: m.timestamp,
          liquidityUsd: twoSided,
          quoteLiquidityUsd: quoteUsd,
          hasDiedEvent: isDied && !isEmptied,
          hasEmptiedEvent: isEmptied,
        };
      });

      if (toStore.length) {
        await opts.store.upsertOperatorCreatorLaunches(toStore).catch(() => {});
      }
      enrichedWallets.add(w);
    } catch {
      // Non-fatal: will retry if wallet is revisited
    }
  }

  function findFinishedTraceForGroup(group: OperatorGroup | null): OperatorTraceJob | null {
    if (!group) return null;
    const set = new Set(group.wallets.map((x) => x.toLowerCase()));
    let best: OperatorTraceJob | null = null;
    for (const job of finishedTraceJobs.values()) {
      if (set.has(job.rootWallet) || set.has(job.nextWallet)) {
        if (!best || job.updatedAt > best.updatedAt || job.hopsDone > best.hopsDone) {
          best = job;
        }
      }
    }
    return best;
  }

  async function rebuildGroups(extraLaunches?: CreatorLaunchInfo[]): Promise<OperatorGroup[]> {
    await ensureLoaded();
    const [funders, dbLaunches] = await Promise.all([
      opts.store.listFirstFunders ? opts.store.listFirstFunders().catch(() => []) : Promise.resolve([]),
      opts.store.listCreatorLaunchesForOperators ? opts.store.listCreatorLaunchesForOperators().catch(() => []) : Promise.resolve([]),
    ]);

    const launches = extraLaunches?.length ? [...dbLaunches, ...extraLaunches] : dbLaunches;
    const evalRes = evaluateOperators({
      funders,
      launches,
      existingGroups: cachedGroups.map((g) => ({
        id: g.id,
        aliases: g.aliases,
        anchorWallet: g.anchorWallet,
        wallets: g.wallets,
      })),
      existingAliases: aliasMap,
      nowSec: Math.floor(now() / 1000),
    });

    // Attach stored trace stop reason / truncation status to settled groups so OperatorCard & API expose it cleanly
    for (const g of evalRes.groups) {
      if (!isTraceActiveFor(g.anchorWallet, g)) {
        const doneJob = findFinishedTraceForGroup(g);
        if (doneJob?.stopReason) {
          g.traceStopReason = doneJob.stopReason;
          g.traceTruncated = isTraceStopTruncated(doneJob.stopReason);
        }
      }
    }

    cachedGroups = evalRes.groups;
    walletToGroup = evalRes.walletToGroup;
    aliasMap = evalRes.aliases;

    if (evalRes.links.length && opts.store.putOperatorLinks) {
      await opts.store.putOperatorLinks(evalRes.links).catch(() => {});
    }
    if (opts.store.saveOperatorGroups) {
      await opts.store.saveOperatorGroups(evalRes.groups, evalRes.aliases).catch(() => {});
    }
    await checkAndQueueOperatorRescores(evalRes.groups).catch(() => {});
    return evalRes.groups;
  }

  async function readExistingReport(token: string): Promise<Pick<ScanReport, 'score' | 'band' | 'checks'> | null> {
    if (opts.getLatestReport) {
      const rep = await opts.getLatestReport(token).catch(() => null);
      if (rep) return rep;
    }
    if (opts.store.getReportSnapshot) {
      const snap = await opts.store.getReportSnapshot(token, CURRENT_SCORE_VERSION).catch(() => null);
      if (snap) return snap;
    }
    if (opts.store.getFirstScore) {
      const fsRec = await opts.store.getFirstScore(token).catch(() => null);
      if (fsRec) {
        return {
          score: fsRec.score,
          band: fsRec.band,
          checks: fsRec.checks.map((c) => ({ id: c.id, level: c.level, value: c.value, evidence: [] })),
        };
      }
    }
    return null;
  }

  /**
   * Stage 3 D2.1: Re-checks a deferred operator rescore candidate right before draining:
   * must still be first scanned within 24 h AND wouldOperatorRaiseReport must still be true.
   */
  async function canRescoreDeferredToken(
    token: string,
    meta: OperatorRescoreMeta,
  ): Promise<OperatorRescoreDeferredCheckResult> {
    await ensureLoaded();
    const tok = token.toLowerCase();
    const creator = meta.creator.toLowerCase();
    const nowSec = Math.floor(now() / 1000);
    const sinceSec = nowSec - 86_400;

    let within24h = false;
    const fsRec = opts.store.getFirstScore ? await opts.store.getFirstScore(tok).catch(() => null) : null;
    if (fsRec) {
      within24h = fsRec.scoredAt >= sinceSec;
    } else if (isTrackedNewLaunch(tok, nowSec)) {
      within24h = true;
    } else if (opts.store.listCreatorTokensFirstScannedSince) {
      const rows = await opts.store.listCreatorTokensFirstScannedSince([creator], sinceSec).catch(() => []);
      within24h = rows.some((r) => r.token.toLowerCase() === tok);
    }
    if (!within24h) {
      return { ok: false, reason: 'older_than_24h' };
    }

    const existing = await readExistingReport(tok);
    if (!existing) {
      return { ok: false, reason: 'no_existing_report' };
    }
    const group = walletToGroup.get(creator) ?? null;
    if (!group) {
      return { ok: false, reason: 'no_operator_group' };
    }
    const tokImpact = evaluateOperatorNetworkForCreator(creator, tok, group);
    if (!tokImpact || !wouldOperatorRaiseReport(existing, tokImpact)) {
      return { ok: false, reason: 'no_longer_raises' };
    }
    const tokRank = operatorImpactRank(tokImpact);
    if (tokRank <= 0) {
      return { ok: false, reason: 'no_impact' };
    }
    return {
      ok: true,
      rank: tokRank,
      meta: {
        creator,
        operatorId: group.id,
        minCreatorLevel: tokImpact.minCreatorLevel,
        applyFloor: tokImpact.applyFloor,
      },
    };
  }

  /**
   * Stage 3 D2 / D3: Whenever newly discovered links or group growth raise a creator's operator impact rank,
   * inspect that creator's tokens first scanned in the last 24h and queue an auto-lane rescore ONLY when
   * Rule 4 or Rule 5 would raise the token's Creator level or apply the operator network score floor.
   * Newly-launched tokens route to the separate 60/hour new-launch budget (`onNewLaunchRescoreToken`),
   * while older tokens route to the 30/hour backfill budget (`onRescoreToken`).
   * Unscanned tokens (no existing report yet) are skipped — their first scan picks up the record automatically.
   */
  async function checkAndQueueOperatorRescores(groups: OperatorGroup[]): Promise<void> {
    if ((!opts.onRescoreToken && !opts.onNewLaunchRescoreToken) || stopped) return;
    const upgraded: Array<{ creator: string; group: OperatorGroup; rank: number }> = [];
    for (const g of groups) {
      for (const w of g.wallets) {
        const creator = w.toLowerCase();
        const impact = evaluateOperatorNetworkForCreator(creator, null, g);
        const rank = operatorImpactRank(impact);
        if (rank <= 0) continue;
        if (rank <= (lastCheckedImpactRank.get(creator) ?? 0)) continue;
        upgraded.push({ creator, group: g, rank });
      }
    }
    if (!upgraded.length) return;

    const nowSec = Math.floor(now() / 1000);
    const sinceSec = nowSec - 86_400;
    const byCreator = new Map(upgraded.map((u) => [u.creator, u]));
    const candidatePairs = new Map<string, { creator: string; token: string }>();

    if (opts.store.listCreatorTokensFirstScannedSince) {
      const rows = await opts.store
        .listCreatorTokensFirstScannedSince([...byCreator.keys()], sinceSec)
        .catch(() => []);
      for (const row of rows) {
        const k = `${row.creator.toLowerCase()}:${row.token.toLowerCase()}`;
        candidatePairs.set(k, { creator: row.creator.toLowerCase(), token: row.token.toLowerCase() });
      }
    }

    // Also include newly-launched tokens tracked for upgraded creators (still requires an existing first scan below)
    for (const u of upgraded) {
      const tracked = newLaunchTokensByCreator.get(u.creator);
      if (!tracked) continue;
      for (const tok of tracked) {
        if (!isTrackedNewLaunch(tok, nowSec)) continue;
        const k = `${u.creator}:${tok}`;
        if (!candidatePairs.has(k)) {
          candidatePairs.set(k, { creator: u.creator, token: tok });
        }
      }
    }

    // Also inspect any token inside the upgraded creator's group whose first_scores record is within 24h
    if (opts.store.getFirstScore) {
      for (const u of upgraded) {
        for (const t of u.group.tokens) {
          if (t.creator.toLowerCase() !== u.creator) continue;
          const tok = t.token.toLowerCase();
          const k = `${u.creator}:${tok}`;
          if (candidatePairs.has(k)) continue;
          const fsRec = await opts.store.getFirstScore(tok).catch(() => null);
          if (fsRec && fsRec.scoredAt >= sinceSec) {
            candidatePairs.set(k, { creator: u.creator, token: tok });
          }
        }
      }
    }

    for (const { creator, token } of candidatePairs.values()) {
      const u = byCreator.get(creator);
      if (!u) continue;
      const existing = await readExistingReport(token);
      if (!existing) continue;
      const tokImpact = evaluateOperatorNetworkForCreator(creator, token, u.group);
      if (!tokImpact || !wouldOperatorRaiseReport(existing, tokImpact)) continue;
      const tokRank = operatorImpactRank(tokImpact);
      if (tokRank <= 0) continue;
      const meta: OperatorRescoreMeta = {
        creator,
        operatorId: u.group.id,
        minCreatorLevel: tokImpact.minCreatorLevel,
        applyFloor: tokImpact.applyFloor,
      };
      const isNewLaunch = isTrackedNewLaunch(token, nowSec);
      const rescoreFn =
        isNewLaunch && opts.onNewLaunchRescoreToken ? opts.onNewLaunchRescoreToken : opts.onRescoreToken;
      if (!rescoreFn) continue;
      const queued = rescoreFn(token, tokRank, meta);
      if (queued) localOperatorRescores++;
    }

    for (const u of upgraded) {
      lastCheckedImpactRank.set(u.creator, u.rank);
    }
  }

  async function readAndStoreFunder(
    wallet: string,
    hintBlock: number | null,
    stepFn: (calls?: number) => Promise<void> = yieldIfBusy,
    waitTurnOverride?: () => Promise<void>,
  ): Promise<FirstFunderRecord> {
    const waitTurn = waitTurnOverride ?? (stepFn === paceDeepRpc ? yieldForDeepTrace : yieldIfBusy);
    const w = wallet.toLowerCase();
    const nowS = Math.floor(now() / 1000);
    const existing = opts.store.getFirstFunder ? await opts.store.getFirstFunder(w).catch(() => null) : null;
    if (existing && (existing.status === 'found' || existing.status === 'not_direct')) {
      // D1.1: Refresh candidate funder's all-time launch count at most once a day if missing or stale
      if (
        existing.status === 'found' &&
        existing.funder &&
        !EXCLUDED_INFRA_ADDRESSES.has(existing.funder.toLowerCase()) &&
        existing.funderIsContract !== true
      ) {
        const age = existing.funderLaunchCountAt ? nowS - existing.funderLaunchCountAt : Number.MAX_SAFE_INTEGER;
        if (existing.funderLaunchCount === null || existing.funderLaunchCount === undefined || age >= OPERATOR_RULES.launchCountRefreshSec) {
          await waitTurn();
          const count = await runWithRpcPriority(OP_RPC_PRIO, () => resolveFunderLaunchCount(existing.funder!, stepFn));
          if (count !== null) {
            const updated: FirstFunderRecord = {
              ...existing,
              funderLaunchCount: count,
              funderLaunchCountAt: nowS,
            };
            if (opts.store.putFirstFunder) {
              await opts.store.putFirstFunder(updated).catch(() => {});
            }
            return updated;
          }
        }
      }
      return existing;
    }
    await waitTurn();
    const rec = await runWithRpcPriority(OP_RPC_PRIO, () =>
      findFunder(w, {
        hintBlock,
        nowSec: () => Math.floor(now() / 1000),
        beforeStep: stepFn,
        getLaunchCountFn: (f) => resolveFunderLaunchCount(f, stepFn),
      }),
    );
    if (rec.funder && rec.funderLaunchCount !== null && rec.funderLaunchCount !== undefined) {
      const prev = funderLaunchCache.get(rec.funder.toLowerCase());
      funderLaunchCache.set(rec.funder.toLowerCase(), {
        count: rec.funderLaunchCount,
        launches: prev?.launches,
        readAt: rec.funderLaunchCountAt ?? nowS,
      });
    }
    if (opts.store.putFirstFunder) {
      await opts.store.putFirstFunder(rec).catch(() => {});
    }
    if (rec.status === 'not_read') {
      retryAfterByWallet.set(w, now() + 5 * 60_000);
    } else {
      retryAfterByWallet.delete(w);
    }
    return rec;
  }

  async function saveTraceJob(job: OperatorTraceJob): Promise<void> {
    const k = job.rootWallet.toLowerCase();
    const prev = pendingTraceJobs.get(k) ?? finishedTraceJobs.get(k);
    const normalized: OperatorTraceJob = {
      ...job,
      rootWallet: k,
      nextWallet: job.nextWallet.toLowerCase(),
      createdAt: prev?.createdAt ?? job.createdAt ?? job.updatedAt,
    };
    if (normalized.status === 'done') {
      pendingTraceJobs.delete(k);
      deepQueueSeq.delete(k);
      finishedTraceJobs.set(k, normalized);
    } else {
      finishedTraceJobs.delete(k);
      pendingTraceJobs.set(k, normalized);
      if (!deepQueueSeq.has(k)) {
        deepQueueSeq.set(k, nextDeepSeq++);
      }
    }
    if (opts.store.upsertOperatorTraceJob) {
      await opts.store.upsertOperatorTraceJob(normalized).catch(() => {});
    }
  }

  async function startOrContinueDeepTrace(rootWallet: string, nextWallet: string, hintBlock: number | null, hopsDone: number): Promise<void> {
    if (stopped || maxDeepHops <= hopsDone) return;
    const root = rootWallet.toLowerCase();
    const next = nextWallet.toLowerCase();
    if (finishedTraceJobs.has(root) || pendingTraceJobs.has(root)) return;
    const existing = opts.store.getOperatorTraceJob ? await opts.store.getOperatorTraceJob(root).catch(() => null) : null;
    if (existing && existing.status === 'done') {
      finishedTraceJobs.set(root, existing);
      return;
    }
    // Deduplicate against another active/queued job already tracing the same chain/group
    const grp = walletToGroup.get(root) ?? walletToGroup.get(next) ?? null;
    const grpSet = grp ? new Set(grp.wallets.map((x) => x.toLowerCase())) : null;
    for (const pj of pendingTraceJobs.values()) {
      if (pj.nextWallet === next || (grpSet && (grpSet.has(pj.rootWallet) || grpSet.has(pj.nextWallet)))) {
        return;
      }
    }
    const nowS = Math.floor(now() / 1000);
    const job: OperatorTraceJob = {
      rootWallet: root,
      nextWallet: next,
      hintBlock,
      hopsDone,
      maxHops: maxDeepHops,
      status: 'queued',
      stopReason: null,
      createdAt: existing?.createdAt ?? nowS,
      updatedAt: nowS,
    };
    await saveTraceJob(job);
    void pumpDeepTraces();
  }

  async function buildVisitedForRoot(rootWallet: string, stopAtWallet?: string): Promise<Set<string>> {
    const root = rootWallet.toLowerCase();
    const stopAt = stopAtWallet?.toLowerCase();
    const visited = new Set<string>([root]);
    if (stopAt && root === stopAt) return visited;
    if (!opts.store.listFirstFunders) return visited;
    const all = await opts.store.listFirstFunders().catch(() => []);
    const byW = new Map(all.map((f) => [f.wallet.toLowerCase(), f]));
    let cur = root;
    for (let i = 0; i < maxDeepHops + 5; i++) {
      if (stopAt && cur === stopAt) break;
      const rec = byW.get(cur);
      if (!rec?.funder) break;
      const nxt = rec.funder.toLowerCase();
      if (visited.has(nxt)) break;
      visited.add(nxt);
      cur = nxt;
    }
    return visited;
  }

  /**
   * D1.2 / D1.3 / D2.1: Single-worker background deep-trace continuation loop (hops 13..200).
   * - At most ONE deep trace runs at a time; others stay `queued` in FIFO order.
   * - Rate-capped to `maxDeepRpcPerMin` (~60 calls/min), yields to visitor scans and while watch24 is behind.
   * - When another job is queued, yields after `deepTraceYieldHops` (25) hops to the back of the FIFO for fairness;
   *   when no other job is queued, runs straight through.
   * - Persists progress + stop reason after every hop so restarts resume cleanly without re-reading earlier hops.
   */
  async function pumpDeepTraces(): Promise<void> {
    if (deepWorking || stopped) return;
    deepWorking = true;
    try {
      await ensureLoaded();
      while (!stopped && pendingTraceJobs.size > 0) {
        await yieldForDeepTrace();
        if (stopped) break;
        const job = sortDeepJobsFifo(pendingTraceJobs.values())[0];
        if (!job) break;
        activeDeepTraceRoot = job.rootWallet;
        if (job.status !== 'running') {
          await saveTraceJob({ ...job, status: 'running', updatedAt: Math.floor(now() / 1000) });
        }
        const visited = await buildVisitedForRoot(job.rootWallet, job.nextWallet);
        let cur = job.nextWallet.toLowerCase();
        let hi = job.hintBlock;
        let hopsDone = job.hopsDone;
        let hopsSinceRebuild = 0;
        let hopsInSlice = 0;
        let finishedJob = false;
        let yieldedJob = false;

        try {
          while (!stopped && hopsDone < job.maxHops) {
            await yieldForDeepTrace();
            if (stopped) break;
            // Meter every deep-trace hop (even in mock tests where findFunderFn may not invoke beforeStep)
            if (isMockMode) {
              await paceDeepRpc(1);
              if (stopped) break;
            }

            // Ensure current wallet's own launches are captured too
            await enrichCreatorLaunches(cur, paceDeepRpc);
            if (stopped) break;

            const rec = await readAndStoreFunder(cur, hi, paceDeepRpc);
            if (stopped) break;

            visited.add(cur);
            hopsDone++;
            hopsSinceRebuild++;
            hopsInSlice++;

            let stopReason: string | null = null;
            if (rec.status === 'not_read') {
              // Transient RPC error: keep job running for retry after brief pause instead of permanently truncating
              await sleep(2_000);
              hopsDone--;
              hopsInSlice--;
              break;
            }
            if (rec.status !== 'found' || !rec.funder) {
              stopReason = `chain_end:${rec.status}`;
            } else {
              const nxt = rec.funder.toLowerCase();
              const knownCreators = opts.store.listCreatorLaunchesForOperators
                ? await opts.store.listCreatorLaunchesForOperators([nxt]).catch(() => [])
                : [];
              const nextIsCreator = (rec.funderLaunchCount ?? 0) > 0 || knownCreators.length > 0;
              const excl = excludedFunderReason(nxt, {
                nonceNow: rec.funderNonceNow,
                isCreator: nextIsCreator,
                isContract: rec.funderIsContract,
              });
              if (excl) {
                stopReason = excl;
              } else if (visited.has(nxt)) {
                stopReason = 'cycle';
              } else if (!nextIsCreator) {
                stopReason = 'non_creator_funder';
              } else if (rec.funderPctMoved === null || rec.funderPctMoved < OPERATOR_RULES.moneyChainMinPct) {
                stopReason = `pct_below_${OPERATOR_RULES.moneyChainMinPct}`;
              } else {
                // Also enrich the funder wallet's launches so even the final root wallet's tokens are counted
                await enrichCreatorLaunches(nxt, paceDeepRpc);
                cur = nxt;
                hi = rec.block;
              }
            }

            if (!stopReason && hopsDone >= job.maxHops) {
              stopReason = `max_hops_${job.maxHops}`;
            }

            const updatedJob: OperatorTraceJob = {
              rootWallet: job.rootWallet,
              nextWallet: cur,
              hintBlock: hi,
              hopsDone,
              maxHops: job.maxHops,
              status: stopReason ? 'done' : 'running',
              stopReason,
              createdAt: job.createdAt,
              updatedAt: Math.floor(now() / 1000),
            };

            const shouldYieldSlice =
              !stopReason &&
              deepTraceYieldHops > 0 &&
              pendingTraceJobs.size > 1 &&
              hopsInSlice >= deepTraceYieldHops;

            if (shouldYieldSlice) {
              await saveTraceJob({ ...updatedJob, status: 'queued' });
              deepQueueSeq.set(job.rootWallet, nextDeepSeq++);
              if (hopsSinceRebuild > 0) {
                hopsSinceRebuild = 0;
                await rebuildGroups();
              }
              yieldedJob = true;
              opts.log?.('operator_deep_trace_yield', {
                rootWallet: job.rootWallet,
                hopsDone,
                sliceHops: hopsInSlice,
                queuedOthers: pendingTraceJobs.size - 1,
              });
              break;
            }

            await saveTraceJob(updatedJob);

            if (stopReason || hopsSinceRebuild >= 3) {
              hopsSinceRebuild = 0;
              await rebuildGroups();
            }

            if (stopReason) {
              finishedJob = true;
              completedDeepTraces++;
              stopReasonCounts[stopReason] = (stopReasonCounts[stopReason] ?? 0) + 1;
              opts.log?.('operator_deep_trace_done', {
                rootWallet: job.rootWallet,
                hopsDone,
                stopReason,
                truncated: isTraceStopTruncated(stopReason),
              });
              break;
            }
            if (!stopped && deepTraceHopPauseMs > 0) {
              await sleep(Math.round(deepTraceHopPauseMs * Math.max(1, getPacingFactor())));
            }
          }
        } finally {
          if (finishedJob || yieldedJob || stopped) {
            activeDeepTraceRoot = null;
          }
        }

        if (stopped) break;
      }
    } finally {
      activeDeepTraceRoot = null;
      deepWorking = false;
    }
  }

  async function pump(): Promise<void> {
    if (working || stopped) return;
    working = true;
    try {
      await ensureLoaded();
      while (!stopped && pendingQueue.length > 0) {
        await yieldIfBusy();
        if (stopped) break;
        const job = pendingQueue.shift()!;
        queuedSet.delete(job.wallet);
        inFlightSet.add(job.wallet);
        const traceEntry = job.isChainTrace ? { wallet: job.wallet, rootWallet: job.rootWallet } : null;
        if (traceEntry) inFlightTraceJobs.add(traceEntry);
        try {
          await enrichCreatorLaunches(job.wallet);
          const rec = await readAndStoreFunder(job.wallet, job.hintBlock);
          // Follow strong money-chain hops backwards through creator funders automatically
          if (
            job.isChainTrace &&
            rec.status === 'found' &&
            rec.funder &&
            rec.funderPctMoved !== null &&
            rec.funderPctMoved >= OPERATOR_RULES.moneyChainMinPct
          ) {
            const nextWallet = rec.funder.toLowerCase();
            const knownCreators = opts.store.listCreatorLaunchesForOperators
              ? await opts.store.listCreatorLaunchesForOperators([nextWallet]).catch(() => [])
              : [];
            const nextIsCreator = (rec.funderLaunchCount ?? 0) > 0 || knownCreators.length > 0;
            if (
              nextIsCreator &&
              !excludedFunderReason(nextWallet, {
                nonceNow: rec.funderNonceNow,
                isCreator: nextIsCreator,
                isContract: rec.funderIsContract,
              })
            ) {
              await enrichCreatorLaunches(nextWallet);
              if (job.hopsLeft > 0) {
                const existingNext = opts.store.getFirstFunder ? await opts.store.getFirstFunder(nextWallet).catch(() => null) : null;
                if (!existingNext && !queuedSet.has(nextWallet) && !inFlightSet.has(nextWallet) && pendingQueue.length < maxQueue) {
                  queuedSet.add(nextWallet);
                  pendingQueue.unshift({
                    wallet: nextWallet,
                    hintBlock: rec.block,
                    hopsLeft: job.hopsLeft - 1,
                    rootWallet: job.rootWallet,
                    hopsDone: job.hopsDone + 1,
                    isChainTrace: true,
                  });
                }
              } else if (job.hopsDone + 1 < maxDeepHops) {
                // Hand off cleanly from the 12-hop fast answer to persistent resumable background deep tracing (up to 200 hops)
                await startOrContinueDeepTrace(job.rootWallet, nextWallet, rec.block, job.hopsDone + 1);
              }
            }
          }
          if (rec.status === 'found') {
            await rebuildGroups();
          }
        } catch (e) {
          opts.log?.('operator_lookup_error', { wallet: job.wallet, error: String((e as Error)?.message ?? e).slice(0, 140) });
        } finally {
          inFlightSet.delete(job.wallet);
          if (traceEntry) inFlightTraceJobs.delete(traceEntry);
        }
        if (pendingQueue.length > 0 && !stopped) await sleep(200);
      }
    } finally {
      working = false;
    }
  }

  function needsLaunchRead(
    existing: FirstFunderRecord | null | undefined,
    launchFarm: boolean,
    nowS: number,
  ): boolean {
    if (!existing) return true;
    if (existing.status === 'not_read') return true;
    if (existing.status === 'not_direct') return false;
    // Skip launch-farm creators already read, infra addresses and contract wallets exactly as today
    if (launchFarm) return false;
    if (!existing.funder) return false;
    if (EXCLUDED_INFRA_ADDRESSES.has(existing.funder.toLowerCase())) return false;
    if (existing.funderIsContract === true) return false;
    const age = existing.funderLaunchCountAt ? nowS - existing.funderLaunchCountAt : Number.MAX_SAFE_INTEGER;
    return (
      existing.funderLaunchCount === null ||
      existing.funderLaunchCount === undefined ||
      age >= OPERATOR_RULES.launchCountRefreshSec
    );
  }

  /**
   * Stage 3 D3: Launch-reads lane.
   * Priority: below watch24 and user scans, above deep traces and enrichment.
   * Budget: <= 30 RPC calls/min paced, paused while watch24 is behind.
   * Strictly one first-funder read per creator (no enrichment or deep-trace hops on this lane).
   */
  async function pumpLaunchReads(): Promise<void> {
    if (launchWorking || stopped) return;
    launchWorking = true;
    try {
      await ensureLoaded();
      while (!stopped && launchQueue.length > 0) {
        await yieldForLaunchRead();
        if (stopped) break;
        const job = launchQueue.shift()!;
        launchQueuedSet.delete(job.wallet);

        // Skip if a visitor lookup or earlier read already stored a fresh record while queued
        const nowCheckSec = Math.floor(now() / 1000);
        const existingNow = opts.store.getFirstFunder
          ? await opts.store.getFirstFunder(job.wallet).catch(() => null)
          : null;
        if (!needsLaunchRead(existingNow, job.launchFarm, nowCheckSec)) {
          continue;
        }
        if ((retryAfterByWallet.get(job.wallet) ?? 0) > now()) {
          continue;
        }

        launchInFlightSet.add(job.wallet);
        try {
          await waitLaunchBudgetAvailable(1);
          if (stopped) break;
          let stepCalls = 0;
          const launchStep = async (calls = 1) => {
            const w = Math.max(1, Math.trunc(calls));
            stepCalls += w;
            await paceLaunchRpc(w);
          };
          const rec = await readAndStoreFunder(job.wallet, job.hintBlock, launchStep, yieldForLaunchRead);
          if (!stopped && stepCalls === 0) {
            stepCalls = 1;
            await paceLaunchRpc(1);
          }
          if (stopped) break;
          if (rec.status === 'found') {
            await rebuildGroups();
          }
          if (rec.status === 'found' || rec.status === 'not_direct') {
            const doneAtMs = now();
            const delaySec = Math.max(0, Math.round(doneAtMs / 1000 - job.launchTsSec));
            pruneLaunchReadDone(doneAtMs);
            if (launchReadDoneEvents.length >= 20_000) {
              launchReadDoneEvents.shift();
            }
            launchReadDoneEvents.push({ doneAtMs, delaySec });
            opts.log?.('operator_launch_read_done', {
              wallet: job.wallet,
              status: rec.status,
              funder: rec.funder,
              operatorId: walletToGroup.get(job.wallet)?.id ?? null,
              delaySec,
              rpcCalls: stepCalls,
            });
          }
        } catch (e) {
          opts.log?.('operator_launch_read_error', {
            wallet: job.wallet,
            error: String((e as Error)?.message ?? e).slice(0, 140),
          });
        } finally {
          launchInFlightSet.delete(job.wallet);
        }
      }
    } finally {
      launchWorking = false;
    }
  }

  /**
   * Stage 3 D3: Queues a first-funder read on the launch-reads lane for a new launch's creator
   * if we have no stored record (or the record is older than the daily refresh rule).
   * Deduplicated strictly per creator — never per token.
   */
  async function enqueueLaunchCreator(input: EnqueueLaunchCreatorInput): Promise<boolean> {
    if (stopped || !input.creator || !isAddress(input.creator)) return false;
    const w = input.creator.toLowerCase();
    const tok = input.token ? input.token.toLowerCase() : '';
    const launchTsSec = input.timestamp > 0 ? Math.floor(input.timestamp) : Math.floor(now() / 1000);
    if (tok && isAddress(tok)) {
      trackNewLaunchToken(tok, w, launchTsSec);
    }
    if (EXCLUDED_INFRA_ADDRESSES.has(w)) return false;
    if ((retryAfterByWallet.get(w) ?? 0) > now()) return false;
    if (
      launchQueuedSet.has(w) ||
      launchInFlightSet.has(w) ||
      launchCheckingSet.has(w) ||
      queuedSet.has(w) ||
      inFlightSet.has(w)
    ) {
      return false;
    }

    launchCheckingSet.add(w);
    try {
      await ensureLoaded();
      if (stopped) return false;
      const nowS = Math.floor(now() / 1000);
      const existing = opts.store.getFirstFunder ? await opts.store.getFirstFunder(w).catch(() => null) : null;
      if (!needsLaunchRead(existing, Boolean(input.launchFarm), nowS)) {
        return false;
      }
      if (
        stopped ||
        launchQueuedSet.has(w) ||
        launchInFlightSet.has(w) ||
        queuedSet.has(w) ||
        inFlightSet.has(w)
      ) {
        return false;
      }
      if (launchQueue.length >= maxLaunchQueue) {
        launchReadsSkipped++;
        opts.log?.('operator_launch_read_skipped', {
          wallet: w,
          token: tok || null,
          reason: 'queue_full',
          maxLaunchQueue,
        });
        return false;
      }
      launchQueuedSet.add(w);
      launchQueue.push({
        wallet: w,
        hintBlock: input.block > 0 ? Math.trunc(input.block) : null,
        launchTsSec,
        launchFarm: Boolean(input.launchFarm),
      });
      void pumpLaunchReads();
      return true;
    } finally {
      launchCheckingSet.delete(w);
    }
  }

  /**
   * Stage 3 D3: Synchronous O(1) Radar lookup returning `{ operatorId, level }` ONLY when the creator
   * belongs to an operator group whose D2 impact raises the score (`operatorImpactRank > 0`).
   */
  function getCreatorRadarOperator(creator: string | null | undefined, token?: string | null): RadarOperatorChipInfo | null {
    if (!creator) return null;
    const w = creator.toLowerCase();
    const group = walletToGroup.get(w);
    if (!group) return null;
    const impact = evaluateOperatorNetworkForCreator(w, token ?? null, group);
    if (!impact || operatorImpactRank(impact) <= 0) return null;
    return {
      operatorId: group.id,
      level: impact.applyFloor || impact.minCreatorLevel === 'high' ? 'high' : 'caution',
    };
  }

  /**
   * Stage 3 D3: Closes the in-flight scan race — if a token's scan started before its creator's launch read
   * finished and saved without the newly-linked operator impact, queue its rescore immediately on the right budget.
   */
  function checkScannedReport(token: string, report: Pick<ScanReport, 'token' | 'score' | 'band' | 'checks'>): boolean {
    if (stopped || !report.token?.creator) return false;
    if (!opts.onRescoreToken && !opts.onNewLaunchRescoreToken) return false;
    const tok = token.toLowerCase();
    const creator = report.token.creator.toLowerCase();
    const group = walletToGroup.get(creator);
    if (!group) return false;
    const impact = evaluateOperatorNetworkForCreator(creator, tok, group);
    if (!impact || !wouldOperatorRaiseReport(report, impact)) return false;
    const rank = operatorImpactRank(impact);
    if (rank <= 0) return false;
    const nowSec = Math.floor(now() / 1000);
    const meta: OperatorRescoreMeta = {
      creator,
      operatorId: group.id,
      minCreatorLevel: impact.minCreatorLevel,
      applyFloor: impact.applyFloor,
    };
    const isNewLaunch = isTrackedNewLaunch(tok, nowSec);
    const rescoreFn =
      isNewLaunch && opts.onNewLaunchRescoreToken ? opts.onNewLaunchRescoreToken : opts.onRescoreToken;
    if (!rescoreFn) return false;
    const queued = rescoreFn(tok, rank, meta);
    if (queued) localOperatorRescores++;
    return queued;
  }

  function enqueue(
    wallet: string,
    hintBlock: number | null = null,
    hopsLeft = maxAutoHops,
    rootWallet?: string,
    hopsDone = 0,
    isChainTrace = true,
  ): boolean {
    if (stopped) return false;
    const w = wallet.toLowerCase();
    const retryAt = retryAfterByWallet.get(w) ?? 0;
    if (retryAt > now()) return false;
    if (queuedSet.has(w) || inFlightSet.has(w) || launchInFlightSet.has(w)) return false;
    if (launchQueuedSet.has(w)) {
      launchQueuedSet.delete(w);
      const idx = launchQueue.findIndex((q) => q.wallet === w);
      if (idx >= 0) launchQueue.splice(idx, 1);
    }
    if (pendingQueue.length >= maxQueue) return false;
    queuedSet.add(w);
    pendingQueue.push({
      wallet: w,
      hintBlock,
      hopsLeft,
      rootWallet: (rootWallet ?? w).toLowerCase(),
      hopsDone,
      isChainTrace,
    });
    void pump();
    return true;
  }

  function isTraceActiveFor(wallet: string, group: OperatorGroup | null): boolean {
    const w = wallet.toLowerCase();
    const groupSet = new Set<string>(group ? group.wallets.map((x) => x.toLowerCase()) : [w]);
    groupSet.add(w);
    for (const q of pendingQueue) {
      if (q.isChainTrace && (groupSet.has(q.wallet) || groupSet.has(q.rootWallet))) return true;
    }
    for (const inf of inFlightTraceJobs) {
      if (groupSet.has(inf.wallet) || groupSet.has(inf.rootWallet)) return true;
    }
    for (const job of pendingTraceJobs.values()) {
      if ((job.status === 'running' || job.status === 'queued') && (groupSet.has(job.rootWallet) || groupSet.has(job.nextWallet))) {
        return true;
      }
    }
    return false;
  }

  function buildCreatorResponse(wallet: string, rec: FirstFunderRecord | null, pending: boolean): CreatorOperatorResponse {
    const w = wallet.toLowerCase();
    const nowSec = Math.floor(now() / 1000);
    const group = walletToGroup.get(w) ?? null;
    const walletAgeMinutes =
      rec?.blockTs !== null && rec?.blockTs !== undefined && rec.blockTs > 0
        ? Math.max(0, Math.round((nowSec - rec.blockTs) / 60))
        : null;
    const fundingStatus: CreatorOperatorResponse['fundingStatus'] = rec
      ? rec.status
      : pending
        ? 'pending'
        : 'not_read';

    const struct = group ? classifyOperatorGroupStructure(group) : null;
    const traceInProgress = group ? isTraceActiveFor(w, group) : false;
    const doneJob = !traceInProgress ? findFinishedTraceForGroup(group) : null;
    const traceStopReason = !traceInProgress ? (group?.traceStopReason ?? doneJob?.stopReason ?? null) : null;
    const traceTruncated = !traceInProgress && Boolean(group?.traceTruncated ?? isTraceStopTruncated(traceStopReason));
    const chainCreatorCount = group ? group.wallets.length : 0;
    const funderIsCreator = Boolean(
      (rec?.funderLaunchCount ?? 0) > 0 ||
      (rec?.funder && group?.wallets.includes(rec.funder.toLowerCase())),
    );
    const exclReason =
      rec?.status === 'found' && rec.funder && !group
        ? excludedFunderReason(rec.funder, {
            nonceNow: rec.funderNonceNow,
            isCreator: funderIsCreator,
            isContract: rec.funderIsContract,
          })
        : null;

    const resp: CreatorOperatorResponse = {
      wallet: w,
      walletAgeMinutes,
      fundingStatus,
      firstFunder: rec,
      operator: group,
      chainCreatorCount,
      summaryLine: null,
      excludedFunderReason: exclReason,
      traceInProgress,
      traceTruncated,
      traceStopReason,
      groupKind: struct?.groupKind ?? null,
      moneyChainCreatorCount: struct?.moneyChainCreatorCount ?? 0,
      sharedFunderOtherCount: struct?.sharedFunderOtherCount ?? 0,
    };
    resp.summaryLine = formatCreatorOperatorLine(resp);
    return resp;
  }

  function computeHealthStats(): OperatorHealthStats {
    const nowMs = now();
    pruneDeepRpcLog(nowMs);
    pruneLaunchRpcLog(nowMs);
    pruneLaunchReadDone(nowMs);
    let runningCount = 0;
    let queuedCount = 0;
    let oldestQueuedCreatedSec: number | null = null;
    for (const j of pendingTraceJobs.values()) {
      if (j.status === 'running') runningCount++;
      else if (j.status === 'queued') {
        queuedCount++;
        const createdSec = j.createdAt ?? j.updatedAt;
        if (oldestQueuedCreatedSec === null || createdSec < oldestQueuedCreatedSec) {
          oldestQueuedCreatedSec = createdSec;
        }
      }
    }
    const nowSec = Math.floor(nowMs / 1000);
    const oldestQueuedAgeSec =
      oldestQueuedCreatedSec !== null ? Math.max(0, nowSec - oldestQueuedCreatedSec) : null;
    const rescoreStats = opts.getOperatorRescoreStats ? opts.getOperatorRescoreStats() : null;
    return {
      runningDeepTraces: runningCount,
      queuedDeepTraces: queuedCount,
      deepTraceCallsLastMin: deepRpcLogMs.length,
      completedDeepTraces,
      stopReasons: { ...stopReasonCounts },
      oldestQueuedAgeSec,
      operatorRescores: rescoreStats
        ? rescoreStats.queued
        : opts.getOperatorRescoreCount
          ? opts.getOperatorRescoreCount()
          : localOperatorRescores,
      operatorRescoresDeferred: rescoreStats ? rescoreStats.deferred : 0,
      operatorRescoresDropped: rescoreStats ? rescoreStats.dropped : 0,
      launchReadsQueued: launchQueue.length,
      launchReadsDoneLastHour: launchReadDoneEvents.length,
      launchReadsSkipped,
      launchReadCallsLastMin: launchReadRpcLogMs.length,
      launchReadMedianDelaySec: computeMedianDelaySec(launchReadDoneEvents),
    };
  }

  return {
    /** Resumes any in-progress or queued deep chain traces persisted in DB before a restart. */
    start() {
      started = true;
      void ensureLoaded().then(() => {
        if (!stopped && pendingTraceJobs.size > 0) {
          void pumpDeepTraces();
        }
      });
    },

    /** Non-blocking read: returns stored facts immediately, or queues lowest-priority background lookup and returns `pending`. */
    async getCreatorOperator(wallet: string, optsIn: { hintBlock?: number | null; enqueueIfMissing?: boolean } = {}): Promise<CreatorOperatorResponse> {
      await ensureLoaded();
      const w = wallet.toLowerCase();
      const stored = opts.store.getFirstFunder ? await opts.store.getFirstFunder(w).catch(() => null) : null;
      if (stored && (stored.status === 'found' || stored.status === 'not_direct')) {
        // D1.1: Non-blocking daily refresh if stored candidate funder's all-time launch count is missing or >= 24h old
        if (
          optsIn.enqueueIfMissing !== false &&
          stored.status === 'found' &&
          stored.funder &&
          !EXCLUDED_INFRA_ADDRESSES.has(stored.funder.toLowerCase()) &&
          stored.funderIsContract !== true
        ) {
          const nowS = Math.floor(now() / 1000);
          const age = stored.funderLaunchCountAt ? nowS - stored.funderLaunchCountAt : Number.MAX_SAFE_INTEGER;
          if (stored.funderLaunchCount === null || stored.funderLaunchCount === undefined || age >= OPERATOR_RULES.launchCountRefreshSec) {
            enqueue(w, stored.block, 0, w, 0, false);
          }
        }
        // D1.2 / D1.3: If an existing money-chain group stopped at the old 12-hop limit (anchor wallet has no stored funder yet
        // and no completed deep trace exists for this group), seamlessly continue it in the background up to 200 hops.
        if (optsIn.enqueueIfMissing !== false) {
          const group = walletToGroup.get(w);
          if (group && !isTraceActiveFor(w, group) && !findFinishedTraceForGroup(group)) {
            const struct = classifyOperatorGroupStructure(group);
            if (struct.groupKind !== 'shared_funder' && group.links.length >= maxAutoHops && group.links.length < maxDeepHops) {
              const anchor = group.anchorWallet.toLowerCase();
              const anchorRec = opts.store.getFirstFunder ? await opts.store.getFirstFunder(anchor).catch(() => null) : null;
              if (!anchorRec) {
                const earliestBlk = group.links.length ? Math.min(...group.links.map((l) => l.block)) : null;
                await startOrContinueDeepTrace(w, anchor, earliestBlk, group.links.length);
              }
            }
          }
        }
        return buildCreatorResponse(w, stored, false);
      }
      if (optsIn.enqueueIfMissing !== false) {
        enqueue(w, optsIn.hintBlock ?? null, maxAutoHops, w, 0, true);
      }
      const isPending = queuedSet.has(w) || inFlightSet.has(w) || launchQueuedSet.has(w) || launchInFlightSet.has(w);
      return buildCreatorResponse(w, stored, isPending);
    },

    async getOperatorById(idOrAlias: string): Promise<OperatorGroup | null> {
      await ensureLoaded();
      if (opts.store.getOperatorGroup) {
        const hit = await opts.store.getOperatorGroup(idOrAlias).catch(() => null);
        if (hit) return hit;
      }
      return null;
    },

    async getTraceJob(rootWallet: string): Promise<OperatorTraceJob | null> {
      await ensureLoaded();
      const k = rootWallet.toLowerCase();
      const live = pendingTraceJobs.get(k) ?? finishedTraceJobs.get(k);
      if (live) return { ...live };
      return opts.store.getOperatorTraceJob ? await opts.store.getOperatorTraceJob(k).catch(() => null) : null;
    },

    async listTraceJobs(): Promise<OperatorTraceJob[]> {
      await ensureLoaded();
      return [
        ...sortDeepJobsFifo(pendingTraceJobs.values()),
        ...[...finishedTraceJobs.values()].sort((a, b) => (a.createdAt ?? a.updatedAt) - (b.createdAt ?? b.updatedAt)),
      ].map((j) => ({ ...j }));
    },

    /** Explicit backwards funding-chain trace (used for verification & operator deep-dives, strictly at watch24 priority). */
    async traceChain(
      startWallet: string,
      traceOpts: { maxHops?: number; hintBlock?: number | null; extraLaunches?: CreatorLaunchInfo[] } = {},
    ): Promise<{ funders: FirstFunderRecord[]; group: OperatorGroup | null }> {
      await ensureLoaded();
      const maxHops = traceOpts.maxHops ?? 45;
      const visited = new Set<string>();
      const funders: FirstFunderRecord[] = [];
      let cur = startWallet.toLowerCase();
      let hi = traceOpts.hintBlock ?? null;

      for (let hop = 0; hop < maxHops && !stopped; hop++) {
        if (visited.has(cur)) break;
        visited.add(cur);
        const rec = await readAndStoreFunder(cur, hi);
        funders.push(rec);
        if (rec.status !== 'found' || !rec.funder) break;
        const next = rec.funder.toLowerCase();
        // Stop cleanly at excluded infra or busy non-creator wallets (> 300 tx)
        const nextIsCreator =
          (rec.funderLaunchCount ?? 0) > 0 ||
          Boolean(traceOpts.extraLaunches?.some((l) => l.creator.toLowerCase() === next));
        if (excludedFunderReason(next, { nonceNow: rec.funderNonceNow, isCreator: nextIsCreator, isContract: rec.funderIsContract })) {
          break;
        }
        hi = rec.block;
        cur = next;
      }

      await rebuildGroups(traceOpts.extraLaunches);
      return {
        funders,
        group: walletToGroup.get(startWallet.toLowerCase()) ?? null,
      };
    },

    enqueueCreator: enqueue,
    enqueueLaunchCreator,
    getCreatorRadarOperator,
    checkScannedReport,
    rebuildGroups,
    canRescoreDeferredToken,
    /** Read-only snapshot for /health; returns null when the engine is not started or has stopped. */
    healthStats(): OperatorHealthStats | null {
      if (!started || stopped) return null;
      return computeHealthStats();
    },
    stats() {
      const hs = computeHealthStats();
      return {
        queued: pendingQueue.length,
        inFlight: inFlightSet.size,
        groups: cachedGroups.length,
        runningDeepTraces: hs.runningDeepTraces,
        queuedDeepTraces: hs.queuedDeepTraces,
        activeDeepTraceRoot,
        deepTraceCallsLastMin: hs.deepTraceCallsLastMin,
        completedDeepTraces: hs.completedDeepTraces,
        stopReasons: hs.stopReasons,
        oldestQueuedAgeSec: hs.oldestQueuedAgeSec,
        operatorRescores: hs.operatorRescores,
        operatorRescoresDeferred: hs.operatorRescoresDeferred,
        operatorRescoresDropped: hs.operatorRescoresDropped,
        launchReadsQueued: hs.launchReadsQueued,
        launchReadsDoneLastHour: hs.launchReadsDoneLastHour,
        launchReadsSkipped: hs.launchReadsSkipped,
        launchReadCallsLastMin: hs.launchReadCallsLastMin,
        launchReadMedianDelaySec: hs.launchReadMedianDelaySec,
      };
    },
    stop() {
      stopped = true;
      pendingQueue.length = 0;
      queuedSet.clear();
      launchQueue.length = 0;
      launchQueuedSet.clear();
      launchCheckingSet.clear();
    },
  };
}

export type OperatorEngine = ReturnType<typeof createOperatorEngine>;
