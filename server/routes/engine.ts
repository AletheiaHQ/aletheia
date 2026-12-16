import { isAddress, normalise } from '../../src/lib/address';
import type { ScanReport } from '../../src/lib/types';
import { CURRENT_SCORE_VERSION } from '../../src/scan/config';
import { isReportComplete } from '../engine/cache';
import type { LaunchRow } from '../types';
import { isOwnToken, json, type RouteCtx } from './context';

export const SCAN_MISS_PER_MINUTE = 20;
export const SCAN_FRESH_PER_MINUTE = 10;
const USER_LOG_DEDUP_MS = 5 * 60_000;

export const launchView = (l: LaunchRow, r: ScanReport | undefined) => ({
  ...l,
  score: r?.score ?? null,
  band: r?.band ?? null,
  forcedHigh: r?.forcedHigh ?? null,
  scanned: !!r,
  liquidityUsd: r?.token?.twoSidedLiquidityUsd ?? r?.token?.quoteLiquidityUsd ?? null,
  quoteLiquidityUsd: r?.token?.quoteLiquidityUsd ?? null,
});

const userLogDedup = new Map<string, number>();

export function resetScanDedup() {
  userLogDedup.clear();
}

function recordUserVisit(ctx: RouteCtx, ip: string, report: ScanReport, nowMs: number) {
  if (!report.token || !isReportComplete(report) || report.score === null) return;
  if (isOwnToken(report.token.address, ctx.config)) return;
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
    const ip = ctx.clientIp(req);
    const nowMs = now();
    const minute = Math.floor(nowMs / 60_000);

    if (!fresh) {
      const hit = ctx.cache.get(addr);
      if (hit) {
        recordUserVisit(ctx, ip, hit, nowMs);
        return json({ report: hit, cached: true }, 200, { 'cache-control': 'public, max-age=10' });
      }
      try {
        if ((await ctx.store.hit('scan:' + ip, minute)) > SCAN_MISS_PER_MINUTE) {
          return json({ error: 'rate_limited' }, 429);
        }
      } catch {
        return json({ error: 'unavailable' }, 503);
      }
    } else {
      try {
        if ((await ctx.store.hit('scan_fresh:' + ip, minute)) > SCAN_FRESH_PER_MINUTE) {
          return json({ error: 'rate_limited' }, 429);
        }
      } catch {
        return json({ error: 'unavailable' }, 503);
      }
    }

    const report = await ctx.scan(addr, { fresh });
    if (!report) return json({ error: 'busy' }, 503);
    recordUserVisit(ctx, ip, report, nowMs);
    return json({ report, cached: false }, report.error ? 503 : 200);
  }

  return null;
}
