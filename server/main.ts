// Aletheia unified Railway Node.js server:
// Serves static SPA (dist/), dynamic /scan/:address OG tags, /api/*, /v1/*, WS /ws,
// 2s Elysium launchpad watcher, 2-lane scan queue, and atomic Pulse aggregation.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rpcConfig, rpcStats, rpcLatencyMs, rpcCallCount, ethCall } from '../src/chain/rpc';
import { symbolsOf } from '../src/chain/multicall';
import { scanToken, SERVER_SCAN_TIMEOUT_MS, retryIncompleteChecks, refreshExitOnReport, decodeString } from '../src/scan/scanToken';
import { CURRENT_SCORE_VERSION } from '../src/scan/config';
import { short, pad32, isAddress } from '../src/lib/address';
import { tierFromBalance } from '../src/wallet/tier';
import type { Launch, ScanReport, Tier } from '../src/lib/types';
import { loadConfig, type AppStore, type Freshness, type LaunchRow } from './types';
import { createMemoryStore } from './db/memoryStore';
import { createPgStore } from './db/pgStore';
import { createAiClient } from './ai';
import { createReportCache, createScanQueue, isReportComplete } from './engine/cache';
import { runWithRpcPriority } from './engine/rpcPriority';
import { startWatcher, warmLaunchCache } from './engine/watcher';
import { createWatch24, firstScoreFromReport, repairMultiWalletSellEvents, type Watch24 } from './engine/watch24';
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

  const recordFirstCompleteScore = (r: ScanReport) => {
    if (!r.token || !isReportComplete(r) || isOwnToken(r.token.address, config)) return;
    const rec = firstScoreFromReport(r);
    if (rec && store.putFirstScore) void Promise.resolve(store.putFirstScore(rec)).catch(() => {});
    if (watch24) void watch24.enrichFromReport(r).catch(() => {});
  };

  // H1: Deduplicated single-concurrency background retry for incomplete checks only (never counts against visitor scan limit)
  const partialRetryPending = new Set<string>();
  let partialRetryChain: Promise<void> = Promise.resolve();
  function schedulePartialRetry(address: string, partialReport: ScanReport) {
    const k = address.toLowerCase();
    if (partialRetryPending.has(k)) return;
    partialRetryPending.add(k);
    setTimeout(() => {
      partialRetryChain = partialRetryChain
        .then(async () => {
          // Wait briefly if visitor scans are currently active so background retries never starve visitor traffic
          for (let waited = 0; waited < 6 && (queue.waiting.user > 0 || queue.waiting.running > 0); waited++) {
            await new Promise<void>((res) => setTimeout(res, 5_000).unref());
          }
          if (cache.get(k)) return; // complete report already cached meanwhile
          const rt0 = Date.now();
          try {
            const fixed = trimReport(
              await runWithRpcPriority('auto', () =>
                retryIncompleteChecks(partialReport, { timeoutMs: SERVER_SCAN_TIMEOUT_MS }),
              ),
            );
            const complete = isReportComplete(fixed);
            if (complete && fixed.token) {
              cache.put(k, fixed);
              recordFirstCompleteScore(fixed);
              if (!isOwnToken(fixed.token.address, config) && store.putReportSnapshot) {
                void Promise.resolve(
                  store.putReportSnapshot(k, fixed.scoreVersion ?? CURRENT_SCORE_VERSION, fixed, Date.now()),
                ).catch(() => {});
              }
              srv.scanned(k, fixed);
            }
            log('partial_retry', { token: k, ms: Date.now() - rt0, score: fixed.score, complete });
          } catch (e) {
            log('partial_retry_error', { token: k, error: String((e as Error)?.message ?? e).slice(0, 160) });
          }
        })
        .finally(() => {
          partialRetryPending.delete(k);
        });
    }, 10_000).unref();
  }

  const queue = createScanQueue(async (a, lane, prioBox) => {
    const t0 = Date.now();
    const r = trimReport(
      await runWithRpcPriority(prioBox, () => scanToken(a, { timeoutMs: SERVER_SCAN_TIMEOUT_MS })),
    );
    cache.put(a, r);
    const complete = isReportComplete(r);
    if (complete && r.token) {
      recordFirstCompleteScore(r);
      srv.scanned(a, r);
      if (lane === 'auto' && !isOwnToken(r.token.address, config)) {
        void store.logScan({
          address: r.token.address.toLowerCase(),
          symbol: r.token.symbol.slice(0, 32),
          score: r.score,
          band: r.band,
          launchpad: r.token.launchpad,
          source: 'auto',
          scoreVersion: r.scoreVersion ?? CURRENT_SCORE_VERSION,
          at: Date.now(),
        }).catch(() => {});
      }
    } else if (!complete && r.token && lane === 'user') {
      // H1: Incomplete server scan — never cache; retry only incomplete checks quietly in background after 10 s
      schedulePartialRetry(a, r);
    }
    log('scanned', { token: a, lane, prio: prioBox.priority, ms: Date.now() - t0, score: r.score, complete, error: r.error ?? null });
    return r;
  }, { autoConcurrency: config.concurrency, userConcurrency: Math.max(config.concurrency, 2), jobTimeoutMs: 35_000 });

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
    freshness: () => fresh,
    lastTickAgeSec: () => watcher?.lastTickAgeSec() ?? 0,
    rpcLatencyMs: () => rpcLatencyMs(),
    watch24Status: () => watch24?.status() ?? null,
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
    onEvent: (ev) => {
      srv.event(ev.token, ev);
      log('watch24_event', { token: ev.token, type: ev.type, block: ev.block, tx: ev.txHash });
    },
    onTick: (info) => {
      if (info.events > 0) log('watch24_tick', info);
    },
    onError: (e) => log('watch24_error', { error: String((e as Error)?.message ?? e).slice(0, 180) }),
  });
  try {
    await watch24.init();
  } catch (e) {
    log('watch24_init_error', { error: String((e as Error)?.message ?? e).slice(0, 180) });
  }
  watch24.start();

  // Stage 2 C1.1: One-time idempotent startup repair of pre-fix multi-wallet sell rows at low RPC priority.
  void repairMultiWalletSellEvents({
    store,
    log: (ev, extra) => log(ev, extra),
  }).catch((e) => log('watch24_repair_error', { error: String((e as Error)?.message ?? e).slice(0, 180) }));

  // Warm RAM launch cache on restart so Home ticker & /live radar aren't empty when last_block is near head
  if (lastBlockState !== null) {
    void warmLaunchCache({ cache, lookback: 6000, symbolOf })
      .then((warmed) => {
        if (!warmed.length) return;
        const nowSec = Math.floor(Date.now() / 1000);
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
        log('cache_warmed', { launches: warmed.length });
      })
      .catch(() => {});
  }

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
      const oldestTs = rows.length ? Math.min(...rows.map((r) => r.timestamp)) : Math.floor(meta.ts - (meta.head - meta.from) * BLOCK_TIME_S);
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
      // Register ALL launches in this batch (not just the newest 30) with watch24 so high-volume bursts never drop coverage
      for (const l of rows) {
        if (!isOwnToken(l.token, config)) {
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
        // B22: throttle repeat auto-scans from already-flagged launch farms so legitimate tokens & user scans stay fast
        const cutoffSec = meta.ts - 3600;
        const recentNonFarm = added.filter((x) => x.timestamp >= cutoffSec && !x.launchFarm).slice(0, 8);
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

  const shutdown = async () => {
    log('shutting_down');
    watcher?.stop();
    watch24?.stop();
    clearInterval(rpcLogTimer);
    clearInterval(pruneTimer);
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
