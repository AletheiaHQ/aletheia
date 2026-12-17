import { BLOCK_TIME_S } from '../../src/chain/launchpads';
import { isAddress, normalise } from '../../src/lib/address';
import type { ScanReport } from '../../src/lib/types';
import { CURRENT_SCORE_VERSION, EXIT } from '../../src/scan/config';
import { refreshExitOnReport } from '../../src/scan/scanToken';
import { isReportComplete } from '../engine/cache';
import type { LaunchRow } from '../types';
import { isOwnToken, json, type RouteCtx } from './context';

export const SCAN_MISS_PER_MINUTE = 20;
export const SCAN_FRESH_PER_MINUTE = 10;
export const EXIT_REFRESH_PER_MINUTE = 15;
const USER_LOG_DEDUP_MS = 5 * 60_000;
const SNAPSHOT_WRITE_COOLDOWN_MS = 10 * 60_000;
const STALE_MAX_AGE_MS = 24 * 3600_000;
const STALE_MIN_LAUNCH_AGE_SEC = 3600;

export const launchView = (l: LaunchRow, r: ScanReport | undefined) => ({
  ...l,
  score: r?.score ?? null,
  band: r?.band ?? null,
  forcedHigh: r?.forcedHigh ?? null,
  forcedHighs: r?.forcedHighs ?? (r?.forcedHigh ? [r.forcedHigh] : []),
  scanned: !!r,
  liquidityUsd: r?.token?.twoSidedLiquidityUsd ?? r?.token?.quoteLiquidityUsd ?? null,
  quoteLiquidityUsd: r?.token?.quoteLiquidityUsd ?? null,
});

const userLogDedup = new Map<string, number>();
const snapshotWriteDedup = new Map<string, { hash: string; at: number }>();
const exitRefreshCache = new Map<string, { report: ScanReport; at: number }>();
const exitRefreshInFlight = new Map<string, { promise: Promise<ScanReport>; baseScannedAt: string; baseHash: string }>();
const staleRefreshInFlight = new Map<string, Promise<ScanReport | null>>();

export function resetScanDedup() {
  userLogDedup.clear();
  snapshotWriteDedup.clear();
  exitRefreshCache.clear();
  exitRefreshInFlight.clear();
  staleRefreshInFlight.clear();
}

function estimateLaunchAgeSec(ctx: RouteCtx, addr: string, saved: ScanReport, nowMs: number): number | null {
  const nowSec = Math.floor(nowMs / 1000);
  const createdAtTs = saved.token?.createdAtTs;
  if (typeof createdAtTs === 'number' && Number.isFinite(createdAtTs) && createdAtTs > 0) {
    return Math.max(0, nowSec - createdAtTs);
  }
  const launch = ctx.cache.launches(300).find((l) => l.token.toLowerCase() === addr);
  if (launch && Number.isFinite(launch.timestamp) && launch.timestamp > 0) {
    return Math.max(0, nowSec - launch.timestamp);
  }
  const f = ctx.freshness();
  const createdBlock = saved.token?.createdBlock;
  if (f && typeof createdBlock === 'number' && createdBlock > 0 && f.head >= createdBlock) {
    return Math.round((f.head - createdBlock) * BLOCK_TIME_S);
  }
  const savedMs = Date.parse(saved.scannedAt);
  if (Number.isFinite(savedMs) && nowMs - savedMs >= STALE_MIN_LAUNCH_AGE_SEC * 1000) {
    return Math.floor((nowMs - savedMs) / 1000);
  }
  return null;
}

function retryAfterHeader(nowMs: number): Record<string, string> {
  return { 'retry-after': String(Math.max(1, 60 - Math.floor((nowMs % 60_000) / 1000))) };
}

function persistVisitorSnapshot(ctx: RouteCtx, report: ScanReport, nowMs: number) {
  if (!report.token || !isReportComplete(report)) return;
  if (isOwnToken(report.token.address, ctx.config)) return;
  const ver = report.scoreVersion ?? CURRENT_SCORE_VERSION;
  if (ver !== CURRENT_SCORE_VERSION) return;
  if (!ctx.store.putReportSnapshot) return;
  // D3: write only when reportHash differs from last saved for that address, and at most once per 10 minutes per address
  const addr = report.token.address.toLowerCase();
  const hash = report.reportHash ?? '';
  const prev = snapshotWriteDedup.get(addr);
  if (prev && (prev.hash === hash || nowMs - prev.at < SNAPSHOT_WRITE_COOLDOWN_MS)) return;
  if (snapshotWriteDedup.size > 20_000) snapshotWriteDedup.clear();
  snapshotWriteDedup.set(addr, { hash, at: nowMs });
  try {
    void Promise.resolve(ctx.store.putReportSnapshot(addr, ver, report, nowMs)).catch(() => {
      if (snapshotWriteDedup.get(addr)?.at === nowMs) snapshotWriteDedup.delete(addr);
    });
  } catch {
    if (snapshotWriteDedup.get(addr)?.at === nowMs) snapshotWriteDedup.delete(addr);
  }
}

function recordUserVisit(ctx: RouteCtx, ip: string, report: ScanReport, nowMs: number) {
  if (!report.token || !isReportComplete(report)) return;
  if (isOwnToken(report.token.address, ctx.config)) return;
  // A5: always persist last complete visitor-scanned report snapshot (never blocks or fails the scan response)
  persistVisitorSnapshot(ctx, report, nowMs);
  if (report.score === null) return;
  const k = `${ip}:${report.token.address.toLowerCase()}`;
  const prev = userLogDedup.get(k);
  if (prev && nowMs - prev < USER_LOG_DEDUP_MS) return;
  if (userLogDedup.size > 20_000) userLogDedup.clear();
  userLogDedup.set(k, nowMs);
  void ctx.store.logScan({
    address: report.token.address.toLowerCase(),
    symbol: report.token.symbol.slice(0, 32),
    score: report.score,
    band: report.band,
    launchpad: report.token.launchpad,
    source: 'user',
    scoreVersion: report.scoreVersion ?? CURRENT_SCORE_VERSION,
    at: nowMs,
  }).catch(() => {});
}

export async function handleEngine(req: Request, url: URL, method: string, path: string, ctx: RouteCtx): Promise<Response | null> {
  const now = ctx.now ?? Date.now;

  if (method === 'GET' && path === '/health') {
    const db = await ctx.store.ping().catch(() => false);
    const tickAge = ctx.lastTickAgeSec ? ctx.lastTickAgeSec() : null;
    const stale = tickAge !== null && tickAge > 120;
    const ok = (!ctx.dbConfigured || db) && !stale;
    const f = ctx.freshness();
    return json({
      ok,
      db,
      ai: ctx.ai.configured,
      head: f?.head ?? null,
      indexed: f?.indexed ?? null,
      lagBlocks: f ? f.head - f.indexed : null,
      lastTickAgeSec: tickAge,
      rpcLatencyMs: ctx.rpcLatencyMs ? ctx.rpcLatencyMs() : null,
      ...ctx.cache.size,
      queue: ctx.queueInfo(),
    }, ok ? 200 : 503);
  }

  if (method === 'GET' && path === '/v1/launches') {
    const limit = Math.max(1, Math.min(100, Number(url.searchParams.get('limit') ?? 20) || 20));
    const launches = ctx.cache.launches(limit).map((l) => launchView(l, ctx.cache.last(l.token)));
    return json({ launches, freshness: ctx.freshness() }, 200, { 'cache-control': 'public, max-age=2' });
  }

  const m = method === 'GET' ? /^\/v1\/scan\/([^/]+)$/.exec(path) : null;
  if (m) {
    let raw: string;
    try { raw = decodeURIComponent(m[1]); } catch { return json({ error: 'invalid_address' }, 400); }
    if (!isAddress(raw)) return json({ error: 'invalid_address' }, 400);
    const addr = normalise(raw);

    if (isOwnToken(addr, ctx.config)) {
      return json({ ownToken: true, report: null, cached: false });
    }

    const fresh = url.searchParams.get('fresh') === '1';
    const waitRefresh = url.searchParams.get('waitRefresh') === '1';
    const ip = ctx.clientIp(req);
    const nowMs = now();
    const minute = Math.floor(nowMs / 60_000);

    // H2: Allow clients that received a stale saved report to await the single shared background refresh
    if (waitRefresh && !fresh) {
      const inflight = staleRefreshInFlight.get(addr);
      if (inflight) {
        const refreshed = await inflight;
        if (!refreshed) return json({ error: 'busy' }, 503);
        return json({ report: refreshed, cached: false, refreshed: true }, refreshed.error ? 503 : 200, { 'cache-control': 'no-store' });
      }
      const hit = ctx.cache.get(addr);
      if (hit) {
        return json({ report: hit, cached: true, refreshed: true }, 200, { 'cache-control': 'no-store' });
      }
    }

    if (!fresh) {
      const hit = ctx.cache.get(addr);
      if (hit) {
        recordUserVisit(ctx, ip, hit, nowMs);
        return json({ report: hit, cached: true }, 200, { 'cache-control': 'no-store' });
      }
      try {
        if ((await ctx.store.hit('scan:' + ip, minute)) > SCAN_MISS_PER_MINUTE) {
          return json({ error: 'rate_limited' }, 429, retryAfterHeader(nowMs));
        }
      } catch {
        return json({ error: 'unavailable' }, 503);
      }

      // H2: Serve complete saved report (<24h, current score version, launch >=1h) at once while one shared refresh runs
      let saved: ScanReport | null = ctx.cache.last(addr) ?? null;
      if (!saved || !saved.token || !isReportComplete(saved) || (saved.scoreVersion ?? CURRENT_SCORE_VERSION) !== CURRENT_SCORE_VERSION) {
        saved = (await ctx.store.getReportSnapshot?.(addr, CURRENT_SCORE_VERSION).catch(() => null)) ?? null;
      }
      if (saved && saved.token && isReportComplete(saved) && (saved.scoreVersion ?? CURRENT_SCORE_VERSION) === CURRENT_SCORE_VERSION) {
        const savedAtMs = Date.parse(saved.scannedAt);
        const ageMs = Number.isFinite(savedAtMs) ? nowMs - savedAtMs : Number.POSITIVE_INFINITY;
        const launchAgeSec = estimateLaunchAgeSec(ctx, addr, saved, nowMs);
        if (ageMs >= 0 && ageMs < STALE_MAX_AGE_MS && launchAgeSec !== null && launchAgeSec >= STALE_MIN_LAUNCH_AGE_SEC) {
          const savedAgeSec = Math.max(0, Math.floor(ageMs / 1000));
          if (!staleRefreshInFlight.has(addr)) {
            const p = Promise.resolve(ctx.scan(addr, { fresh: true }))
              .then((refreshed) => {
                if (refreshed && refreshed.token && isReportComplete(refreshed)) {
                  ctx.cache.put(addr, refreshed);
                  exitRefreshCache.delete(addr);
                  recordUserVisit(ctx, ip, refreshed, now());
                  ctx.onReportUpdated?.(addr, refreshed);
                }
                return refreshed;
              })
              .catch(() => null)
              .finally(() => {
                if (staleRefreshInFlight.get(addr) === p) staleRefreshInFlight.delete(addr);
              });
            staleRefreshInFlight.set(addr, p);
          }
          return json(
            { report: saved, cached: true, stale: true, refreshing: true, savedAgeSec },
            200,
            { 'cache-control': 'no-store' },
          );
        }
      }
    } else {
      try {
        if ((await ctx.store.hit('scan_fresh:' + ip, minute)) > SCAN_FRESH_PER_MINUTE) {
          return json({ error: 'rate_limited' }, 429, retryAfterHeader(nowMs));
        }
      } catch {
        return json({ error: 'unavailable' }, 503);
      }
    }

    const report = await ctx.scan(addr, { fresh });
    if (!report) return json({ error: 'busy' }, 503);
    if (fresh) exitRefreshCache.delete(addr);
    recordUserVisit(ctx, ip, report, nowMs);
    return json({ report, cached: false }, report.error ? 503 : 200);
  }

  const mExit = method === 'POST' ? /^\/v1\/scan\/([^/]+)\/refresh-exit$/.exec(path) : null;
  if (mExit) {
    let raw: string;
    try { raw = decodeURIComponent(mExit[1]); } catch { return json({ error: 'invalid_address' }, 400); }
    if (!isAddress(raw)) return json({ error: 'invalid_address' }, 400);
    const addr = normalise(raw);

    if (isOwnToken(addr, ctx.config)) {
      return json({ ownToken: true, report: null, cached: false, exitCacheAgeSec: 0 });
    }

    const ip = ctx.clientIp(req);
    const nowMs = now();
    const minute = Math.floor(nowMs / 60_000);
    try {
      if ((await ctx.store.hit('exit_refresh:' + ip, minute)) > EXIT_REFRESH_PER_MINUTE) {
        return json({ error: 'rate_limited' }, 429, retryAfterHeader(nowMs));
      }
    } catch {
      return json({ error: 'unavailable' }, 503);
    }

    const isExitFailed = (r: ScanReport) =>
      r.exit?.state === 'failed' || r.checks.some((c) => c.id === 'exit' && c.incomplete === true);

    // C6: Check current non-expired base report first so expired reports or newer full scans invalidate the 30 s cache
    const curLive = ctx.cache.get(addr);
    const hit = exitRefreshCache.get(addr);
    if (hit) {
      const stillFresh = nowMs - hit.at < EXIT.cacheTtlMs;
      const matchesBase =
        !!curLive &&
        curLive.scoreVersion === CURRENT_SCORE_VERSION &&
        curLive.scannedAt === hit.report.scannedAt &&
        (curLive.reportHash ?? '') === (hit.report.reportHash ?? '');
      if (stillFresh && matchesBase && !isExitFailed(hit.report)) {
        const ageSec = Math.max(0, Math.floor((nowMs - hit.at) / 1000));
        return json({ report: hit.report, cached: true, exitCacheAgeSec: ageSec }, 200);
      }
      exitRefreshCache.delete(addr);
    }

    // C6: If the base report is missing, expired, or has an older score version, run a full scan instead
    if (!curLive || curLive.scoreVersion !== CURRENT_SCORE_VERSION) {
      // D5: Count full-scan fallback against scan_fresh so refresh-exit cannot bypass the 10/min fresh-scan limit
      try {
        if ((await ctx.store.hit('scan_fresh:' + ip, minute)) > SCAN_FRESH_PER_MINUTE) {
          return json({ error: 'rate_limited' }, 429, retryAfterHeader(nowMs));
        }
      } catch {
        return json({ error: 'unavailable' }, 503);
      }
      const full = await ctx.scan(addr, { fresh: true });
      if (!full) return json({ error: 'busy' }, 503);
      if (!full.token) return json({ report: full, cached: false, exitCacheAgeSec: 0 }, full.error ? 503 : 200);
      if (isReportComplete(full) && ctx.cache.get(addr)?.reportHash !== full.reportHash) {
        ctx.cache.put(addr, full);
      }
      if (!isExitFailed(full) && isReportComplete(full)) {
        if (exitRefreshCache.size > 2_000) exitRefreshCache.clear();
        exitRefreshCache.set(addr, { report: full, at: nowMs });
        persistVisitorSnapshot(ctx, full, nowMs);
      }
      return json({ report: full, cached: false, exitCacheAgeSec: 0 }, 200);
    }

    if (!curLive.token) return json({ report: curLive, cached: false, exitCacheAgeSec: 0 }, curLive.error ? 503 : 200);

    const startedFrom = curLive;
    const startedHash = startedFrom.reportHash ?? '';
    const hadGoodExit = Boolean(startedFrom.exit && startedFrom.exit.state !== 'failed');
    const failedFallback = () => {
      const latestNow = ctx.cache.get(addr);
      const base = latestNow ?? startedFrom;
      const prevAt = base.exit?.simulatedAt || Date.parse(base.scannedAt) || nowMs;
      const ageSec = Math.max(0, Math.floor((now() - prevAt) / 1000));
      return json({
        report: base,
        cached: false,
        failed: true,
        exitCacheAgeSec: ageSec,
        message: `refresh failed, showing the result from ${ageSec} s ago`,
      }, 200);
    };

    let inflight = exitRefreshInFlight.get(addr);
    if (!inflight || inflight.baseScannedAt !== startedFrom.scannedAt || inflight.baseHash !== startedHash) {
      const fn = ctx.refreshExit ?? ((_a: string, r: ScanReport) => refreshExitOnReport(r));
      const p = fn(addr, startedFrom).finally(() => {
        if (exitRefreshInFlight.get(addr)?.promise === p) exitRefreshInFlight.delete(addr);
      });
      inflight = { promise: p, baseScannedAt: startedFrom.scannedAt, baseHash: startedHash };
      exitRefreshInFlight.set(addr, inflight);
    }
    try {
      const updated = await inflight.promise;
      // D4: Before updating cache, check that the cache still holds the exact report this refresh started from.
      // If a newer full scan finished meanwhile, keep the newer report untouched and return it.
      const latestInCache = ctx.cache.get(addr);
      const stillSameBase =
        !!latestInCache &&
        latestInCache.scannedAt === inflight.baseScannedAt &&
        (latestInCache.reportHash ?? '') === inflight.baseHash;
      if (!stillSameBase && latestInCache && isReportComplete(latestInCache)) {
        return json({ report: latestInCache, cached: false, exitCacheAgeSec: 0 }, 200);
      }
      // C6: Never cache a failed Exit in the 30 s cache, and never replace a good Exit with a failed one
      if (isExitFailed(updated)) {
        if (hadGoodExit) return failedFallback();
        return json({ report: updated, cached: false, failed: true, exitCacheAgeSec: 0, message: 'refresh failed' }, 200);
      }
      if (!stillSameBase) {
        // Base expired while refresh was running — return updated Exit without re-inserting an expired base into cache
        return json({ report: updated, cached: false, exitCacheAgeSec: 0 }, 200);
      }
      const doneMs = now();
      if (exitRefreshCache.size > 2_000) exitRefreshCache.clear();
      exitRefreshCache.set(addr, { report: updated, at: doneMs });
      ctx.cache.put(addr, updated, { preserveAt: true });
      persistVisitorSnapshot(ctx, updated, doneMs);
      ctx.onReportUpdated?.(addr, updated);
      return json({ report: updated, cached: false, exitCacheAgeSec: 0 }, 200);
    } catch {
      if (hadGoodExit) return failedFallback();
      return json({ error: 'unavailable' }, 503);
    }
  }

  return null;
}
