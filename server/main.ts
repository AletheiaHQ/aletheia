// Aletheia unified Railway Node.js server:
// Serves static SPA (dist/), dynamic /scan/:address OG tags, /api/*, /v1/*, WS /ws,
// 2s Elysium launchpad watcher, 2-lane scan queue, and atomic Pulse aggregation.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rpcConfig, ethCall } from '../src/chain/rpc';
import { symbolsOf } from '../src/chain/multicall';
import { scanToken, decodeString } from '../src/scan/scanToken';
import { short, pad32, isAddress } from '../src/lib/address';
import { tierFromBalance } from '../src/wallet/tier';
import type { Launch, ScanReport, Tier } from '../src/lib/types';
import { loadConfig, type AppStore, type Freshness, type LaunchRow } from './types';
import { createMemoryStore } from './db/memoryStore';
import { createPgStore } from './db/pgStore';
import { createAiClient } from './ai';
import { createReportCache, createScanQueue } from './engine/cache';
import { startWatcher, warmLaunchCache } from './engine/watcher';
import { bucketLaunches, groupCreatorsByDay } from './pulse';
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
  rpcConfig.maxInFlight = config.rpcCallUrl ? 8 : 4;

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
      if (tokenDecimals === null) {
        tokenDecimals = Number(BigInt(await ethCall(config.tokenAddress, '0x313ce567')));
      }
      const bal = BigInt(await ethCall(config.tokenAddress, '0x70a08231' + pad32(k).slice(2)));
      const tier = tierFromBalance(bal, tokenDecimals, config.tierThresholds);
      if (tierCache.size > 10_000) tierCache.clear();
      tierCache.set(k, { tier, at: Date.now() });
      return tier;
    } catch {
      return 'scout';
    }
  }

  let srv!: ReturnType<typeof createUnifiedServer>;

  const queue = createScanQueue(async (a, lane) => {
    const t0 = Date.now();
    const r = trimReport(await scanToken(a));
    cache.put(a, r);
    if (!r.error && r.token) {
      srv.scanned(a, r);
      if (lane === 'auto' && !isOwnToken(r.token.address, config)) {
        void store.logScan({
          address: r.token.address.toLowerCase(),
          symbol: r.token.symbol.slice(0, 32),
          score: r.score,
          band: r.band,
          launchpad: r.token.launchpad,
          source: 'auto',
          at: Date.now(),
        }).catch(() => {});
      }
    }
    log('scanned', { token: a, lane, ms: Date.now() - t0, score: r.score, error: r.error ?? null });
    return r;
  }, { concurrency: config.concurrency });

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
      return p ?? Promise.resolve(null);
    },
    freshness: () => fresh,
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
  // Warm RAM launch cache on restart so Home ticker & /live radar aren't empty when last_block is near head
  if (lastBlockState !== null) {
    void warmLaunchCache({ cache, lookback: 6000, symbolOf })
      .then((warmed) => { if (warmed.length) log('cache_warmed', { launches: warmed.length }); })
      .catch(() => {});
  }
  const watcher = startWatcher({
    initialLastBlock: lastBlockState,
    onLaunches: async (rows: Launch[], meta) => {
      // Persist Pulse launch & creator counts atomically even if rows is empty (advances last_block)
      const chainLaunches = rows.map((l) => ({
        launchpad: l.launchpad,
        block: l.block,
        creator: l.creator || null,
        token: l.token || null,
      }));
      const { counts } = bucketLaunches(chainLaunches, meta.head, meta.ts);
      const creatorsByDay = groupCreatorsByDay(chainLaunches, meta.head, meta.ts);
      await store.recordPulseBatch({
        counts,
        creatorsByDay,
        lastBlock: meta.to,
        since: Math.floor(meta.ts - (meta.head - meta.from) * BLOCK_TIME_S),
      }).catch((e) => log('pulse_batch_error', { error: String((e as Error)?.message ?? e) }));

      if (!rows.length) return;
      // Pulse counts every launch above; live feed & symbol lookups only need the newest 30 per batch (1 Multicall3 call)
      const newest = rows.slice(0, 30);
      const symMap = await resolveSymbols(newest.map((l) => l.token));
      const withSym: LaunchRow[] = newest.map((l) => ({ ...l, symbol: symMap.get(l.token.toLowerCase()) ?? short(l.token) }));
      const added = cache.addLaunches(withSym);
      for (const l of added) srv.launch(l);
      if (added.length) log('launches', { n: added.length, totalBatch: rows.length, newest: added[0].token });
      if (config.autoScan) {
        for (const l of added.slice(0, 15)) {
          if (!isOwnToken(l.token, config)) queue.request(l.token, 'auto')?.catch(() => {});
        }
      }
    },
    onHead: (h) => {
      const changed = !fresh || fresh.head !== h.head;
      fresh = { head: h.head, indexed: h.indexed, ts: h.ts };
      if (changed) srv.head(fresh);
    },
    onError: (e) => log('watch_error', { error: String((e as Error)?.message ?? e).slice(0, 200) }),
  });

  // Prune expired hits, nonces, summaries, and old pulse buckets every 30 minutes
  const pruneTimer = setInterval(() => {
    void store.prune(Date.now()).catch((e) => log('prune_error', { error: String((e as Error)?.message ?? e) }));
  }, 30 * 60_000);
  pruneTimer.unref();

  const shutdown = async () => {
    log('shutting_down');
    watcher.stop();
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
