// Aletheia unified Railway Node.js server:
// Serves static SPA (dist/), dynamic /scan/:address OG tags, /api/*, /v1/*, WS /ws,
// 2s Elysium launchpad watcher, 2-lane scan queue, and atomic Pulse aggregation.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rpcConfig, rpcStats, rpcLatencyMs, rpcCallCount, rpc429Count, ethCall } from '../src/chain/rpc';
import { symbolsOf } from '../src/chain/multicall';
import { scanToken, SERVER_SCAN_TIMEOUT_MS, retryIncompleteChecks, refreshExitOnReport, decodeString, type ResolveLiveFn, type ResolveOperatorFn } from '../src/scan/scanToken';
import { readFirstBuyers, refreshFirstBuyerStatuses } from '../src/scan/firstBuyers';
import { evaluateLiveFromState, evaluateLiveCheck } from '../src/scan/checks/live';
import { invalidateFeedCache, launchView } from './routes/engine';
import { CURRENT_SCORE_VERSION } from '../src/scan/config';
import { short, pad32, isAddress } from '../src/lib/address';
import { tierFromBalance } from '../src/wallet/tier';
import type { Launch, ScanReport, Tier } from '../src/lib/types';
import { loadConfig, type AppStore, type Freshness, type LaunchRow } from './types';
import { createMemoryStore } from './db/memoryStore';
import { createPgStore } from './db/pgStore';
import { createAiClient } from './ai';
import { createReportCache, createScanQueue, createPartialRetryScheduler, createFeedAutoScanRequester, isReportComplete } from './engine/cache';
import { runWithRpcPriority } from './engine/rpcPriority';
import { startWatcher, warmLaunchCache } from './engine/watcher';
import { createRadarBackfill, createUnscoredNonFarmSweeper } from './engine/radarBackfill';
import { startTrackRecordJob } from './engine/trackRecord';
import {
  BACKFILL_RESCORE_MAX_PER_HOUR,
  createOperatorEngine,
  createOperatorRescoreScheduler,
  DEFAULT_MAX_DEFERRED_RESCORES,
  isWatch24StatusBehind,
  LAUNCH_RESCORE_MAX_PER_HOUR,
  type OperatorEngine,
  type OperatorRescoreScheduler,
} from './engine/operators';
import {
  createWatch24,
  createForcedRescoreScheduler,
  firstScoreFromReport,
  hasCreatorFirstHourDump,
  repairMultiWalletSellEvents,
  type Watch24,
} from './engine/watch24';
import { bucketLaunches, bucketCreatorHours, groupCreatorsByDay, createCreatorFarmTracker, createPulseWriter, FARM_THRESHOLD_24H } from './pulse';
import { createUnifiedServer } from './http';
import { isOwnToken } from './routes/context';
import { BLOCK_TIME_S } from '../src/chain/launchpads';

const log = (event: string, extra: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ t: new Date().toISOString(), event, ...extra }));

function trimReport(r: ScanReport): ScanReport {
  return {
    ...r,
    checks: r.checks.map((c) => {
      const h = c as typeof c & { holders?: unknown[]; firstBlockBuyers?: unknown[]; fromCreator?: unknown[] };
      return {
        ...h,
        ...(h.holders ? { holders: h.holders.slice(0, 100) } : {}),
        ...(h.firstBlockBuyers ? { firstBlockBuyers: h.firstBlockBuyers.slice(0, 200) } : {}),
        ...(h.fromCreator ? { fromCreator: h.fromCreator.slice(0, 200) } : {}),
      };
    }),
  };
}

async function main() {
  const config = loadConfig(process.env);
  rpcConfig.url = config.rpcUrl;
  rpcConfig.callUrl = config.rpcCallUrl;
  rpcConfig.maxInFlight = config.rpcCallUrl ? 8 : 5;
  // C3.8.1 + D4: Applied ONLY on public RPC (`!rpcCallUrl`):
  // - `minCallGapMs`/`logsGapMs`: `watch24` base (1x) + adaptive-paced background lanes (scaled by `rpcPacingFactor`).
  // - `publicCuPerSec`/`publicCuBurst`: priority-ordered CU smoother (`watcher > user > watch24 > auto > paced`)
  //   staying just below Conduit's ~7.5 heavy-CU/s burst limit so bursts don't self-inflict 429 retry storms.
  rpcConfig.minCallGapMs = config.rpcCallUrl ? 0 : 280;
  rpcConfig.logsGapMs = config.rpcCallUrl ? 0 : 420;
  rpcConfig.publicCuPerSec = config.rpcCallUrl ? 0 : 7.5;
  rpcConfig.publicCuBurst = config.rpcCallUrl ? 0 : 5.5;
  rpcConfig.slotWaitMs = 20_000;

  const dbConfigured = config.databaseUrl.length > 0;
  let store: AppStore;
  if (dbConfigured) {
    try {
      store = await createPgStore(config.databaseUrl);
      log('db_connected', { mode: 'postgres' });
    } catch (e) {
      log('db_startup_failed', { error: String((e as Error)?.message ?? e) });
      process.exit(1);
    }
  } else {
    store = createMemoryStore();
    log('db_memory_fallback', { warning: 'DATABASE_URL not set; using in-memory store' });
  }

  const ai = createAiClient({
    apiKey: config.aiApiKey,
    baseUrl: config.aiBaseUrl,
    models: config.aiModels,
  });

  const cache = createReportCache();
  let fresh: Freshness | null = null;

  // 5-min cached on-chain tier lookup (prevents 7d stale cookie exploit & avoids repeated eth_calls)
  const tierCache = new Map<string, { tier: Tier; at: number }>();
  let tokenDecimals: number | null = null;
  async function tierOf(wallet: string): Promise<Tier> {
    if (!config.tokenAddress || !isAddress(config.tokenAddress)) return 'scout';
    const k = wallet.toLowerCase();
    const hit = tierCache.get(k);
    if (hit && Date.now() - hit.at < 5 * 60_000) return hit.tier;
    try {
      return await runWithRpcPriority('user', async () => {
        if (tokenDecimals === null) {
          tokenDecimals = Number(BigInt(await ethCall(config.tokenAddress, '0x313ce567')));
        }
        const bal = BigInt(await ethCall(config.tokenAddress, '0x70a08231' + pad32(k).slice(2)));
        const tier = tierFromBalance(bal, tokenDecimals, config.tierThresholds);
        if (tierCache.size > 10_000) tierCache.clear();
        tierCache.set(k, { tier, at: Date.now() });
        return tier;
      });
    } catch {
      return 'scout';
    }
  }

  let srv!: ReturnType<typeof createUnifiedServer>;
  let watcher: ReturnType<typeof startWatcher> | null = null;
  let watch24: Watch24 | null = null;
  let radarBackfill: ReturnType<typeof createRadarBackfill> | null = null;
  let unscoredSweeper: ReturnType<typeof createUnscoredNonFarmSweeper> | null = null;
  let operatorEngine: OperatorEngine | null = null;
  let operatorRescore: OperatorRescoreScheduler | null = null;
  let launchOperatorRescore: OperatorRescoreScheduler | null = null;
  const isWatch24Behind = (): boolean => isWatch24StatusBehind(watch24?.status());

  const resolveLive: ResolveLiveFn = async (address) => {
    const k = address.toLowerCase();
    const nowSec = Math.floor(Date.now() / 1000);
    if (isOwnToken(k, config)) {
      return {
        check: evaluateLiveCheck({ available: true, watchedFromLaunch: false, watchStartAt: null, watchUntilAt: null, events: [], nowSec }),
        forcedHigh: null,
      };
    }
    try {
      const [wRow, evs] = await Promise.all([
        store.getWatchedToken ? store.getWatchedToken(k) : Promise.resolve(null),
        store.getTokenEvents ? store.getTokenEvents(k, 100) : Promise.resolve([]),
      ]);
      return evaluateLiveFromState(wRow, evs, nowSec);
    } catch {
      return {
        check: evaluateLiveCheck({ available: false, watchedFromLaunch: false, watchStartAt: null, watchUntilAt: null, events: [], nowSec }),
        forcedHigh: null,
      };
    }
  };

  const resolveOperator = (lane: 'user' | 'auto'): ResolveOperatorFn => async (creator, hintBlock) => {
    if (!operatorEngine) return null;
    // D3: Only visitor scans enqueue on the unpaced visitor lane; auto scans read stored records
    // without stealing creators out of the 30/min watch24-gated launch-reads lane.
    return operatorEngine
      .getCreatorOperator(creator, { hintBlock: hintBlock ?? null, enqueueIfMissing: lane === 'user' })
      .catch(() => null);
  };

  const recordFirstCompleteScore = (r: ScanReport) => {
    if (!r.token || !isReportComplete(r) || isOwnToken(r.token.address, config)) return;
    const rec = firstScoreFromReport(r);
    if (rec && store.putFirstScore) void Promise.resolve(store.putFirstScore(rec)).catch(() => {});
    if (watch24) void watch24.enrichFromReport(r).catch(() => {});
  };

  let forcedRescore!: ReturnType<typeof createForcedRescoreScheduler>;
  const pendingSnapshotSaves = new Map<string, Promise<boolean>>();

  // Small #3: Send complete report to cache/WS/visitor immediately; DB snapshot save runs asynchronously,
  // and clearing creator1hRescoreNeeded waits for that DB save to succeed.
  const saveCompleteReport = (k: string, r: ScanReport, lane: 'user' | 'auto'): void => {
    if (!r.token || !isReportComplete(r)) return;
    cache.put(k, r);
    recordFirstCompleteScore(r);
    srv.scanned(k, r);
    if (!isOwnToken(r.token.address, config)) {
      operatorEngine?.checkScannedReport(k, r);
    }
    if (lane === 'auto' && !isOwnToken(r.token.address, config)) {
      void store.logScan({
        address: k,
        symbol: r.token.symbol.slice(0, 32),
        score: r.score,
        band: r.band,
        launchpad: r.token.launchpad,
        source: 'auto',
        scoreVersion: r.scoreVersion ?? CURRENT_SCORE_VERSION,
        at: Date.now(),
      }).catch(() => {});
    }
    if (!isOwnToken(r.token.address, config) && store.updateRadarLaunchFromReport) {
      void store.updateRadarLaunchFromReport(k, r).catch(() => {});
    }
    const savePromise: Promise<boolean> =
      !isOwnToken(r.token.address, config) && store.putReportSnapshot
        ? Promise.resolve(
            store.putReportSnapshot(k, r.scoreVersion ?? CURRENT_SCORE_VERSION, r, Date.now()),
          ).then(
            () => true,
            () => false,
          )
        : Promise.resolve(true);
    pendingSnapshotSaves.set(k, savePromise);
    void savePromise.finally(() => {
      if (pendingSnapshotSaves.get(k) === savePromise) pendingSnapshotSaves.delete(k);
    });

    // Clear creator1hRescoreNeeded ONLY after putReportSnapshot actually succeeded;
    // when forcedRescore is actively awaiting this scan, let forcedRescore.runOne drive onCleared.
    if (hasCreatorFirstHourDump(r) && !forcedRescore.isActive(k)) {
      void savePromise.then(async (saved) => {
        if (!saved) return;
        if (forcedRescore.has(k)) {
          await forcedRescore.markDone(k, r.score);
        } else {
          await watch24?.markRescoreDone(k).catch(() => {});
        }
      });
    }
  };

  // Fix 9 + H1: Bounded single-concurrency background partial retry for BOTH visitor and auto scans.
  // Auto partial retries are capped (max 30 pending, 2 tries) and yield behind visitor scans AND queued/running new launches.
  const partialRetry = createPartialRetryScheduler({
    retry: async (partialReport) =>
      trimReport(
        await runWithRpcPriority('auto', () =>
          retryIncompleteChecks(partialReport, {
            timeoutMs: SERVER_SCAN_TIMEOUT_MS,
            resolveLive,
            resolveOperator: resolveOperator('auto'),
          }),
        ),
      ),
    onComplete: (k, fixed, lane) => {
      saveCompleteReport(k, fixed, lane);
    },
    shouldYield: (lane) =>
      lane === 'user'
        ? queue.waiting.user > 0 || queue.waiting.running > 0
        : queue.waiting.user > 0 || queue.waiting.auto > 0 || queue.waiting.running > 0,
    alreadyFresh: (k, partialReport) => {
      const cached = cache.get(k);
      if (!cached) return false;
      if (cached.scannedAt < partialReport.scannedAt) return false;
      if (forcedRescore.has(k) && !hasCreatorFirstHourDump(cached)) return false;
      return true;
    },
    maxAutoPending: 30,
    userDelaysMs: [10_000],
    autoDelaysMs: [12_000, 28_000],
    log,
  });

  const queue = createScanQueue(async (a, lane, prioBox) => {
    const t0 = Date.now();
    const r = trimReport(
      await runWithRpcPriority(prioBox, () =>
        scanToken(a, { timeoutMs: SERVER_SCAN_TIMEOUT_MS, resolveLive, resolveOperator: resolveOperator(lane) }),
      ),
    );
    const complete = isReportComplete(r);
    if (complete && r.token) {
      saveCompleteReport(a, r, lane);
    } else if (!r.token && !r.error) {
      cache.put(a, r);
    } else if (!complete && r.token) {
      // H1 + Fix 9: Incomplete server scan — never cache; retry only incomplete checks quietly in background
      partialRetry.schedule(a, r, lane);
    }
    log('scanned', { token: a, lane, prio: prioBox.priority, ms: Date.now() - t0, score: r.score, complete, error: r.error ?? null });
    return r;
  }, { autoConcurrency: config.concurrency, userConcurrency: Math.max(config.concurrency, 2), maxAuto: 60, jobTimeoutMs: 35_000 });

  // C3.0b: Unscored tokens that receive a Rug feed event go straight to the front of the auto lane (1 request/token, bypasses farm throttle)
  const feedAutoScan = createFeedAutoScanRequester({
    autoScanEnabled: config.autoScan,
    isOwnToken: (a) => isOwnToken(a, config),
    hasCachedScore: (a) => {
      const rep = cache.last(a);
      return Boolean(rep && (rep.scoreVersion ?? CURRENT_SCORE_VERSION) === CURRENT_SCORE_VERSION && rep.score !== null && rep.band);
    },
    hasStoredScore: async (a) => {
      if (!store.getReportSnapshot) return false;
      const snap = await store.getReportSnapshot(a, CURRENT_SCORE_VERSION);
      return Boolean(snap && snap.score !== null && snap.band);
    },
    requestUrgentAuto: (a) => queue.request(a, 'auto', { urgent: true }),
    log,
  });

  // Fix 1 (C2.3): Reliable forced-HIGH re-score scheduler with backoff retries and restart/periodic pickup
  forcedRescore = createForcedRescoreScheduler({
    requestAuto: (a) => queue.request(a, 'auto', { urgent: true }),
    onCleared: async (a) => {
      const saveP = pendingSnapshotSaves.get(a);
      if (saveP) {
        const ok = await saveP;
        if (!ok) throw new Error('report_snapshot_save_failed');
      }
      await watch24?.markRescoreDone(a);
    },
    log,
  });

  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidate = path.resolve(here, '..', '..', 'dist');
  const distDir = process.env.DIST_DIR || (fs.existsSync(candidate) ? candidate : path.resolve(process.cwd(), 'dist'));

  srv = createUnifiedServer({
    distDir,
    config,
    dbConfigured,
    store,
    ai,
    cache,
    scan: (a, opts) => {
      if (!opts?.fresh) {
        const hit = cache.get(a);
        if (hit) return Promise.resolve(hit);
      }
      const p = queue.request(a, 'user');
      return p ? p.catch(() => null) : Promise.resolve(null);
    },
    refreshExit: async (_a, cur) =>
      runWithRpcPriority('user', async () => trimReport(await refreshExitOnReport(cur))),
    readFirstBuyers: async (tokenMeta) =>
      runWithRpcPriority('user', () => readFirstBuyers(tokenMeta)),
    refreshFirstBuyers: async (stored, tokenMeta) =>
      runWithRpcPriority('user', () => refreshFirstBuyerStatuses(stored, tokenMeta)),
    freshness: () => fresh,
    lastTickAgeSec: () => watcher?.lastTickAgeSec() ?? 0,
    rpcLatencyMs: () => rpcLatencyMs(),
    watch24Status: () => watch24?.status() ?? null,
    watch24StoppedToken: (a) => watch24?.stoppedToken(a) ?? null,
    radarBackfillStatus: () => radarBackfill?.status() ?? null,
    getCreatorOperator: (wallet, hintBlock) =>
      operatorEngine
        ? operatorEngine.getCreatorOperator(wallet, { hintBlock })
        : Promise.resolve({
            wallet: wallet.toLowerCase(),
            walletAgeMinutes: null,
            fundingStatus: 'not_read',
            firstFunder: null,
            operator: null,
            chainCreatorCount: 0,
            summaryLine: 'Funding not read.',
            excludedFunderReason: null,
          }),
    getOperatorById: (idOrAlias) => (operatorEngine ? operatorEngine.getOperatorById(idOrAlias) : Promise.resolve(null)),
    getCreatorRadarOperator: (creator, token) => operatorEngine?.getCreatorRadarOperator(creator, token) ?? null,
    operatorStats: () => operatorEngine?.healthStats() ?? null,
    queueInfo: () => queue.waiting,
    tierOf,
  });

  // Symbol lookup cache: batch via 1 Multicall3 call instead of 30 individual RPC calls
  const symbols = new Map<string, string>();
  async function resolveSymbols(tokens: string[]): Promise<Map<string, string>> {
    const missing = [...new Set(tokens.map((t) => t.toLowerCase()).filter((t) => !symbols.has(t)))];
    if (missing.length) {
      const batch = await symbolsOf(missing).catch(() => new Map<string, string>());
      if (symbols.size > 20_000) symbols.clear();
      for (const [k, v] of batch) symbols.set(k, v);
    }
    const out = new Map<string, string>();
    for (const t of tokens) {
      const k = t.toLowerCase();
      out.set(k, symbols.get(k) ?? short(k));
    }
    return out;
  }
  async function symbolOf(t: string): Promise<string> {
    const k = t.toLowerCase();
    const hit = symbols.get(k);
    if (hit) return hit;
    try {
      const decoded = decodeString(await ethCall(k, '0x95d89b41'));
      if (decoded) {
        if (symbols.size > 20_000) symbols.clear();
        symbols.set(k, decoded);
        return decoded;
      }
    } catch { /* transient failure: return fallback without caching */ }
    return short(k);
  }

  const lastBlockState = await store.getState('last_block').catch(() => null);
  // R3: Hydrate rolling 24h creator launch counts per hour so each pre-restart hour drops out as it leaves the 24h window
  const startupAtSec = Math.floor(Date.now() / 1000);
  const sinceHour = Math.floor(startupAtSec / 3600) * 3600 - 23 * 3600;
  const initialCreatorHours = store.creatorHourCountsSince
    ? await store.creatorHourCountsSince(sinceHour).catch(() => [])
    : [];
  if (initialCreatorHours.length) {
    log('creator_window_hydrated', { rows: initialCreatorHours.length });
  }
  const farmTracker = createCreatorFarmTracker(initialCreatorHours, { threshold: FARM_THRESHOLD_24H });
  // R2: Bounded FIFO writer keeps the live feed running during DB outages and drains missed batches in order on recovery
  const pulseWriter = createPulseWriter(store, {
    maxPending: 200,
    onError: (e, pending) => log('pulse_batch_error', { error: String((e as Error)?.message ?? e), pending }),
  });

  // Stage 2 C1: Shared 24 h watcher running at lowest RPC priority ('watch24').
  // Initialize persisted startedAt/cursor/watched_tokens BEFORE launch watcher & warmLaunchCache so older tokens stay unwatched.
  watch24 = createWatch24({
    store,
    autostart: false,
    intervalMs: 15_000,
    maxSpan: 2_000,
    isUserBusy: () => queue.isUserActive(),
    isOwnToken: (a) => isOwnToken(a, config),
    onEvent: (ev, meta) => {
      invalidateFeedCache();
      const rep = cache.last(ev.token);
      const validRep = rep && (rep.scoreVersion ?? CURRENT_SCORE_VERSION) === CURRENT_SCORE_VERSION && rep.score !== null ? rep : null;
      srv.event(ev.token, ev, {
        symbol: meta?.symbol || validRep?.token?.symbol || short(ev.token),
        creator: meta?.creator ?? validRep?.token?.creator ?? null,
        score: validRep?.score ?? null,
        band: validRep?.band ?? null,
        scoreVersion: validRep ? CURRENT_SCORE_VERSION : null,
      });
      log('watch24_event', { token: ev.token, type: ev.type, block: ev.block, tx: ev.txHash });
      void feedAutoScan.onEvent(ev);
    },
    onNewLaunch: (info) => {
      if (!info.creator || isOwnToken(info.token, config)) return;
      const nowSec = Math.floor(Date.now() / 1000);
      if (info.timestamp > 0 && info.timestamp < nowSec - 3600) return;
      const n24 = farmTracker.count24h(info.creator, nowSec);
      void operatorEngine?.enqueueLaunchCreator({
        creator: info.creator,
        token: info.token,
        block: info.block,
        timestamp: info.timestamp,
        launchFarm: n24 >= FARM_THRESHOLD_24H,
      });
    },
    onCreatorFirstHourDump: (info) => {
      if (isOwnToken(info.token, config)) return;
      log('watch24_creator_1h_rescore', { token: info.token, pct: Math.round(info.pct * 10) / 10, txs: info.txHashes.length });
      forcedRescore.enqueue(info.token);
    },
    onTick: (info) => {
      if (info.events > 0) log('watch24_tick', info);
      if (!isWatch24Behind()) {
        if (launchOperatorRescore && launchOperatorRescore.stats().deferred > 0) {
          void launchOperatorRescore.drain();
        }
        if (operatorRescore && operatorRescore.stats().deferred > 0) {
          void operatorRescore.drain();
        }
      }
    },
    onError: (e) => log('watch24_error', { error: String((e as Error)?.message ?? e).slice(0, 180) }),
    onTokenDataError: (info) => log('watch24_token_data_error', info),
    onDegradedChange: (info) =>
      log(info.degraded ? 'watch24_degraded_start' : 'watch24_degraded_end', {
        reason: info.reason,
        lagSec: info.lagSec,
        consecutiveFailures: info.consecutiveFailures,
      }),
  });
  try {
    await watch24.init();
  } catch (e) {
    log('watch24_init_error', { error: String((e as Error)?.message ?? e).slice(0, 180) });
  }
  // Fix 1 + Small #2: Pick up open forced-HIGH re-scores on startup AND every 10 minutes
  const resumePendingForcedRescores = async () => {
    if (!store.listPendingForcedRescores) return;
    try {
      const pendingRows = await store.listPendingForcedRescores();
      for (const row of pendingRows) {
        if (!isOwnToken(row.token, config) && !forcedRescore.has(row.token)) {
          log('watch24_creator_1h_rescore', { token: row.token, resume: true });
          forcedRescore.enqueue(row.token);
        }
      }
    } catch (e) {
      log('watch24_rescore_resume_error', { error: String((e as Error)?.message ?? e).slice(0, 160) });
    }
  };
  await resumePendingForcedRescores();
  const forcedRescoreSweepTimer = setInterval(() => {
    void resumePendingForcedRescores();
  }, 10 * 60_000);
  forcedRescoreSweepTimer.unref();
  watch24.start();

  // Stage 2 C1.1: One-time idempotent startup repair of pre-fix multi-wallet sell rows at low RPC priority.
  void repairMultiWalletSellEvents({
    store,
    log: (ev, extra) => log(ev, extra),
  }).catch((e) => log('watch24_repair_error', { error: String((e as Error)?.message ?? e).slice(0, 180) }));

  // Warm RAM launch cache on restart so Home ticker & /live radar aren't empty when last_block is near head
  if (lastBlockState !== null) {
    void warmLaunchCache({ cache, lookback: 6000, symbolOf, resolveSymbols })
      .then(async (warmed) => {
        if (!warmed.length) return;
        const nowSec = Math.floor(Date.now() / 1000);
        const toks = warmed.filter((l) => !isOwnToken(l.token, config)).map((l) => l.token.toLowerCase());
        const storedSnaps = store.getReportSnapshotsByTokens
          ? await store.getReportSnapshotsByTokens(toks, CURRENT_SCORE_VERSION).catch(() => new Map<string, ScanReport>())
          : new Map<string, ScanReport>();
        for (const l of warmed) {
          if (l.creator) {
            const n24 = farmTracker.count24h(l.creator, nowSec);
            l.creatorLaunches24h = n24;
            l.launchFarm = n24 >= FARM_THRESHOLD_24H;
          }
          if (!isOwnToken(l.token, config)) {
            void watch24?.registerLaunch({
              token: l.token,
              symbol: l.symbol,
              launchpad: l.launchpad,
              creator: l.creator,
              block: l.block,
              timestamp: l.timestamp,
            }).catch(() => {});
          }
        }
        if (store.upsertRadarLaunches) {
          const radarRows = warmed
            .filter((l) => !isOwnToken(l.token, config))
            .map((l) => launchView(l, cache.last(l.token) ?? storedSnaps.get(l.token.toLowerCase())));
          if (radarRows.length) void store.upsertRadarLaunches(radarRows).catch(() => {});
        }
        // C3.8 #4: Queue any warmed non-farm launches from the last hour that have no stored score yet
        if (config.autoScan) {
          const cutoffSec = nowSec - 3600;
          for (const l of warmed) {
            const k = l.token.toLowerCase();
            if (isOwnToken(k, config) || l.launchFarm || l.timestamp < cutoffSec) continue;
            if (!cache.last(k) && !storedSnaps.has(k)) {
              queue.request(k, 'auto')?.catch(() => {});
            }
          }
        }
        log('cache_warmed', { launches: warmed.length });
      })
      .catch(() => {});
  }

  // Stage 2 C3.8: Fill `radar_launches` for the entire last 24 h in 8,000-block chunks at lowest RPC priority (idempotent across restarts)
  radarBackfill = createRadarBackfill({
    store,
    cache,
    farmThreshold: FARM_THRESHOLD_24H,
    isOwnToken: (a) => isOwnToken(a, config),
    shouldYield: () => queue.isUserActive(),
    shouldSlow: () => queue.waiting.running > 0 || queue.waiting.auto > 0,
    resolveSymbols,
    onComplete: ({ creatorHours }) => {
      if (creatorHours.length) farmTracker.mergeHourCounts?.(creatorHours);
    },
    log,
  });
  radarBackfill.start();

  // Stage 2 C3.8 #4: Idle-only sweeper catches missed non-farm launches (> 1 min old) so >= 95% older than 5 min have a score without raising 429s
  unscoredSweeper = createUnscoredNonFarmSweeper({
    store,
    isIdle: () =>
      config.autoScan &&
      queue.waiting.user === 0 &&
      queue.waiting.auto === 0 &&
      queue.waiting.running === 0 &&
      !(radarBackfill?.status().active),
    isOwnToken: (a) => isOwnToken(a, config),
    requestAuto: (a) => queue.request(a, 'auto', { paced: true }),
    get429Count: rpc429Count,
    cooldown429Ms: 12_000,
    intervalMs: 4_000,
    batchSize: 1,
    minAgeSec: 60,
    maxAgeSec: 86_400,
    log,
  });
  unscoredSweeper.start();

  // Stage 3 D2 / D2.1 / D3: Separate auto-lane rescore schedulers — 30/hour for backfill and 60/hour for new launches,
  // both with bounded deferred FIFO, re-checks on drain, and watch24-behind pause.
  const canStillRescore = (token: string, entry: { meta: { creator: string; operatorId: string; minCreatorLevel: 'caution' | 'high' | null; applyFloor: boolean } }) =>
    operatorEngine
      ? operatorEngine.canRescoreDeferredToken(token, entry.meta)
      : { ok: false, reason: 'engine_unavailable' };

  operatorRescore = createOperatorRescoreScheduler({
    lane: 'backfill',
    requestAuto: (a) => (isOwnToken(a, config) ? null : queue.request(a, 'auto', { paced: true })),
    maxPerHour: BACKFILL_RESCORE_MAX_PER_HOUR,
    maxDeferred: DEFAULT_MAX_DEFERRED_RESCORES,
    isWatch24Behind,
    canStillRescore,
    log,
  });

  launchOperatorRescore = createOperatorRescoreScheduler({
    lane: 'launch',
    requestAuto: (a) => (isOwnToken(a, config) ? null : queue.request(a, 'auto', { paced: true })),
    maxPerHour: LAUNCH_RESCORE_MAX_PER_HOUR,
    maxDeferred: DEFAULT_MAX_DEFERRED_RESCORES,
    isWatch24Behind,
    canStillRescore,
    log,
  });

  // Stage 3 D1 / D1.2 / D2 / D2.1 / D3: Non-blocking operator engine with dedicated 30/min launch-reads lane
  // (below watch24 & user scans, above deep traces & enrichment) and separate 60/hr new-launch rescore budget.
  operatorEngine = createOperatorEngine({
    store,
    shouldYield: () => queue.isUserActive(),
    isWatch24Behind,
    onRescoreToken: (token, rank, meta) => operatorRescore?.enqueue(token, rank, meta) ?? false,
    onNewLaunchRescoreToken: (token, rank, meta) => launchOperatorRescore?.enqueue(token, rank, meta) ?? false,
    getLatestReport: async (token) => {
      const cached = cache.last(token);
      if (cached && isReportComplete(cached) && (cached.scoreVersion ?? CURRENT_SCORE_VERSION) === CURRENT_SCORE_VERSION) {
        return cached;
      }
      if (store.getReportSnapshot) {
        return await store.getReportSnapshot(token, CURRENT_SCORE_VERSION).catch(() => null);
      }
      return null;
    },
    getOperatorRescoreStats: () => {
      const stBack = operatorRescore?.stats();
      const stLaunch = launchOperatorRescore?.stats();
      return {
        queued: (stBack?.queued ?? 0) + (stLaunch?.queued ?? 0),
        deferred: (stBack?.deferred ?? 0) + (stLaunch?.deferred ?? 0),
        dropped: (stBack?.dropped ?? 0) + (stLaunch?.dropped ?? 0),
      };
    },
    log,
  });
  operatorEngine.start();

  watcher = startWatcher({
    initialLastBlock: lastBlockState,
    tickTimeoutMs: 30_000,
    watchdogMs: 60_000,
    maxWatchdogRestarts: 3,
    onLaunches: async (rows: Launch[], meta) => {
      // Persist Pulse launch & creator counts atomically even if rows is empty (advances last_block)
      const chainLaunches = rows.map((l) => ({
        launchpad: l.launchpad,
        block: l.block,
        timestamp: l.timestamp,
        creator: l.creator || null,
        token: l.token || null,
      }));
      const { counts } = bucketLaunches(chainLaunches, meta.head, meta.ts);
      const creatorsByDay = groupCreatorsByDay(chainLaunches, meta.head, meta.ts);
      const creatorHours = bucketCreatorHours(chainLaunches, meta.head, meta.ts);
      const oldestTs = Math.floor(
        rows.length ? Math.min(...rows.map((r) => r.timestamp)) : meta.ts - (meta.head - meta.from) * BLOCK_TIME_S,
      );
      const batchRes = await pulseWriter.write({
        counts,
        creatorsByDay,
        creatorHours,
        fromBlock: meta.from,
        lastBlock: meta.to,
        since: oldestTs,
      });

      // R2: If the store rejected a duplicate or overlapping batch, return its lastBlock immediately without double-counting in farmTracker
      if (batchRes && !batchRes.applied) {
        return { lastBlock: batchRes.lastBlock };
      }

      if (!rows.length) return batchRes ? { lastBlock: batchRes.lastBlock } : undefined;
      const countsByCreator = new Map<string, number>();
      const nowSec = Math.max(meta.ts, Math.floor(Date.now() / 1000));
      for (const l of rows) {
        if (l.creator) countsByCreator.set(l.creator.toLowerCase(), farmTracker.record(l.creator, l.timestamp, nowSec));
      }
      // Pulse counts every launch above; live feed & symbol lookups only need the newest 30 per batch (1 Multicall3 call)
      const newest = rows.slice(0, 30);
      const symMap = await resolveSymbols(newest.map((l) => l.token));
      const withSym: LaunchRow[] = newest.map((l) => {
        const n24 = l.creator ? (countsByCreator.get(l.creator.toLowerCase()) ?? 1) : 1;
        return {
          ...l,
          symbol: symMap.get(l.token.toLowerCase()) ?? short(l.token),
          creatorLaunches24h: n24,
          launchFarm: n24 >= FARM_THRESHOLD_24H,
        };
      });
      const added = cache.addLaunches(withSym);
      for (const l of added) {
        srv.launch(l);
      }
      // Register ALL launches in this batch (not just the newest 30) with watch24 & radar_launches so 24 h server filtering sees every launch
      if (store.upsertRadarLaunches) {
        const allRadarRows = rows
          .filter((l) => !isOwnToken(l.token, config))
          .map((l) => {
            const n24 = l.creator ? (countsByCreator.get(l.creator.toLowerCase()) ?? 1) : 1;
            return launchView(
              {
                ...l,
                symbol: symMap.get(l.token.toLowerCase()) ?? short(l.token),
                creatorLaunches24h: n24,
                launchFarm: n24 >= FARM_THRESHOLD_24H,
              },
              cache.last(l.token),
            );
          });
        if (allRadarRows.length) void store.upsertRadarLaunches(allRadarRows).catch(() => {});
        if (store.markCreatorFarmInRadar) {
          for (const [cr, n24] of countsByCreator) {
            if (n24 >= FARM_THRESHOLD_24H) {
              void store.markCreatorFarmInRadar(cr, n24, true, nowSec).catch(() => {});
            }
          }
        }
      }
      const w24First = watch24?.status()?.firstBlock ?? null;
      const launchCutoffSec = meta.ts - 3600;
      for (const l of rows) {
        if (!isOwnToken(l.token, config)) {
          const n24 = l.creator ? (countsByCreator.get(l.creator.toLowerCase()) ?? 1) : 1;
          if (
            l.creator &&
            l.timestamp >= launchCutoffSec &&
            (w24First === null ? l.timestamp >= startupAtSec - 60 : l.block >= w24First)
          ) {
            void operatorEngine?.enqueueLaunchCreator({
              creator: l.creator,
              token: l.token,
              block: l.block,
              timestamp: l.timestamp,
              launchFarm: n24 >= FARM_THRESHOLD_24H,
            });
          }
          void watch24?.registerLaunch({
            token: l.token,
            symbol: symMap.get(l.token.toLowerCase()) ?? short(l.token),
            launchpad: l.launchpad,
            creator: l.creator,
            block: l.block,
            timestamp: l.timestamp,
          }).catch(() => {});
        }
      }
      if (added.length) log('launches', { n: added.length, totalBatch: rows.length, newest: added[0].token });
      if (config.autoScan) {
        // Catch-up guard (7.0 step 0 #5): only auto-scan launches from the last hour;
        // B22 + C3.8 #4: queue all recent non-farm launches (bounded queue protects load) while throttling launch farms
        const cutoffSec = meta.ts - 3600;
        const recentNonFarm = added.filter((x) => x.timestamp >= cutoffSec && !x.launchFarm);
        const recentFarm = added.filter((x) => x.timestamp >= cutoffSec && x.launchFarm).slice(0, 1);
        for (const l of [...recentNonFarm, ...recentFarm]) {
          if (!isOwnToken(l.token, config)) queue.request(l.token, 'auto')?.catch(() => {});
        }
      }
      return batchRes ? { lastBlock: batchRes.lastBlock } : undefined;
    },
    onHead: (h) => {
      if (pulseWriter.pending > 0) void pulseWriter.flush();
      const changed = !fresh || fresh.head !== h.head;
      fresh = { head: h.head, indexed: h.indexed, ts: h.ts };
      if (changed) srv.head(fresh);
    },
    onError: (e) => log('watch_error', { error: String((e as Error)?.message ?? e).slice(0, 200) }),
    onWatchdog: (restarts, ageMs) => log('watcher_watchdog_restart', { restarts, ageSec: Math.round(ageMs / 1000), rpc: rpcStats(), queue: queue.waiting }),
    onFatal: (reason) => {
      log('watcher_watchdog_fatal', { reason, rpc: rpcStats(), queue: queue.waiting });
      process.exit(1);
    },
  });

  // Log RPC slot utilization & queue length once a minute (7.0 step 0 #1)
  const rpcLogTimer = setInterval(() => {
    log('rpc_stats', {
      ...rpcStats(),
      rpcCalls: rpcCallCount(),
      latencyMs: rpcLatencyMs(),
      queue: queue.waiting,
      partialRetry: partialRetry.size,
      forcedRescore: forcedRescore.stats(),
      lastTickAgeSec: watcher?.lastTickAgeSec() ?? null,
      watch24: watch24?.status() ?? null,
    });
  }, 60_000);
  rpcLogTimer.unref();

  // Prune expired hits, nonces, summaries, and old pulse buckets every 30 minutes
  const pruneTimer = setInterval(() => {
    void store.prune(Date.now()).catch((e) => log('prune_error', { error: String((e as Error)?.message ?? e) }));
  }, 30 * 60_000);
  pruneTimer.unref();

  // Stage 3 D6 / D6.1: Paced <=500-token batch decision + 10-minute track-record snapshot job (zero RPC)
  const ownTokenAddr =
    config.tokenAddress && isAddress(config.tokenAddress) ? config.tokenAddress.toLowerCase() : null;
  const trackRecordJob = startTrackRecordJob(store, {
    excludeToken: ownTokenAddr,
    isBusy: () => queue.waiting.user > 0,
    log,
  });

  const shutdown = async () => {
    log('shutting_down');
    watcher?.stop();
    watch24?.stop();
    radarBackfill?.stop();
    unscoredSweeper?.stop();
    operatorEngine?.stop();
    operatorRescore?.stop();
    launchOperatorRescore?.stop();
    forcedRescore.stop();
    partialRetry.stop();
    trackRecordJob.stop();
    clearInterval(rpcLogTimer);
    clearInterval(pruneTimer);
    clearInterval(forcedRescoreSweepTimer);
    await srv.close().catch(() => {});
    await store.close().catch(() => {});
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());

  srv.server.listen(config.port, '0.0.0.0', () => {
    log('listening', {
      port: config.port,
      db: dbConfigured ? 'postgres' : 'memory',
      ai: ai.configured,
      autoScan: config.autoScan,
      keyedRpc: !!config.rpcCallUrl,
      launched: !!config.tokenAddress,
    });
  });
}

void main();
