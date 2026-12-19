import { BLOCK_TIME_S } from '../../src/chain/launchpads';
import {
  rpcCallCount,
  rpcCallCountsByPriority,
  rpcCallsLast5Min,
  rpc429Count,
  rpc429sLast5Min,
  rpcHttpRequestCount,
  rpcHttpRequestsLast5Min,
  rpcByPriorityLast5Min,
  rpcByMethodLast5Min,
  rpcPacingFactor,
  ethCall,
} from '../../src/chain/rpc';
import { isAddress, normalise, short } from '../../src/lib/address';
import type { FirstBuyersResponse, RugFeedItem, RugFeedResponse, ScanReport, TokenEventsResponse, TokenInfo, TokenTimelineStatus, WatchedEventsResponse } from '../../src/lib/types';
import { CURRENT_SCORE_VERSION, EXIT } from '../../src/scan/config';
import { findLaunch } from '../../src/scan/launchInfo';
import { readFirstBuyers, refreshFirstBuyerStatuses, summarizeFirstBuyers } from '../../src/scan/firstBuyers';
import { decodeString, refreshExitOnReport } from '../../src/scan/scanToken';
import { isReportComplete } from '../engine/cache';
import { runWithRpcPriority } from '../engine/rpcPriority';
import { firstScoreFromReport, WATCH_WINDOW_SEC } from '../engine/watch24';
import type { OperatorHealthStats, RadarOperatorChipInfo } from '../engine/operators';
import {
  getOperatorsDirectoryHealth,
  OPERATORS_DIRECTORY_DEFAULT_LIMIT,
  OPERATORS_DIRECTORY_MAX_LIMIT,
  parseOperatorDirectorySort,
  queryOperatorsDirectory,
  resetOperatorsDirectoryCache,
} from '../engine/operatorDirectory';
import {
  getTrackRecordHealth,
  parseTrackRecordWindow,
  queryTrackRecord,
  resetTrackRecordCache,
} from '../engine/trackRecord';
import {
  parseWalletCursor,
  parseWalletLimit,
  queryWalletProfile,
  resetWalletProfileCache,
} from '../engine/walletProfile';
import { getMcpHealth, resetMcpStats } from '../engine/mcpStats';
import {
  evaluateRadarFilter,
  extractReportRadarMetrics,
  formatRadarCursor,
  parseRadarCursor,
  parseRadarFilters,
  type RadarLaunchItem,
  type RadarQueryResponse,
} from '../../src/live/radarFilter';
import { readJson } from '../validate';
import type { LaunchRow } from '../types';
import { handleParseError, isOwnToken, json, type RouteCtx } from './context';

export const SCAN_MISS_PER_MINUTE = 20;
export const SCAN_FRESH_PER_MINUTE = 10;
export const EXIT_REFRESH_PER_MINUTE = 15;
export const FEED_PER_MINUTE = 60;
export const WATCHED_EVENTS_PER_MINUTE = 30;
export const BUYERS_PER_MINUTE = 20;
export const OPERATOR_PER_MINUTE = 40;
export const TRACK_RECORD_PER_MINUTE = 40;
export const WALLET_PER_MINUTE = OPERATOR_PER_MINUTE;
const BUYERS_CACHE_TTL_MS = 60_000;
const BUYERS_CACHE_MAX = 500;
const FEED_CACHE_TTL_MS = 3_000;
const MAX_FEED_LIMIT = 50;
const MAX_WATCHED_ADDRESSES = 100;
const MAX_WATCHED_EVENTS = 200;
const USER_LOG_DEDUP_MS = 5 * 60_000;
const SNAPSHOT_WRITE_COOLDOWN_MS = 10 * 60_000;
const STALE_MAX_AGE_MS = 24 * 3600_000;
const STALE_MIN_LAUNCH_AGE_SEC = 3600;

export const launchView = (
  l: LaunchRow,
  r: ScanReport | undefined,
  op?: RadarOperatorChipInfo | null,
): RadarLaunchItem => {
  const m = extractReportRadarMetrics(r);
  return {
    ...l,
    token: l.token.toLowerCase(),
    creator: l.creator.toLowerCase(),
    launchFarm: Boolean(l.launchFarm),
    creatorLaunches24h: l.creatorLaunches24h ?? 1,
    score: m.score,
    band: m.band,
    forcedHigh: m.forcedHigh,
    forcedHighs: m.forcedHighs,
    scanned: m.scanned,
    liquidityUsd: m.liquidityUsd,
    quoteLiquidityUsd: m.quoteLiquidityUsd,
    creatorHoldingPct: m.creatorHoldingPct,
    top10Pct: m.top10Pct,
    firstBlockBuyPct: m.firstBlockBuyPct,
    ...(op ? { operatorId: op.operatorId, operatorLevel: op.level } : {}),
  };
};

const userLogDedup = new Map<string, number>();
const snapshotWriteDedup = new Map<string, { hash: string; at: number }>();
const exitRefreshCache = new Map<string, { report: ScanReport; at: number }>();
const exitRefreshInFlight = new Map<string, { promise: Promise<ScanReport>; baseScannedAt: string; baseHash: string }>();
const staleRefreshInFlight = new Map<string, Promise<ScanReport | null>>();
const feedCache = new Map<string, { at: number; body: RugFeedResponse }>();
const buyersMemCache = new Map<string, { data: FirstBuyersResponse; at: number }>();
const buyersInFlight = new Map<string, Promise<FirstBuyersResponse>>();

export function invalidateFeedCache() {
  feedCache.clear();
}

export function resetScanDedup() {
  userLogDedup.clear();
  snapshotWriteDedup.clear();
  exitRefreshCache.clear();
  exitRefreshInFlight.clear();
  staleRefreshInFlight.clear();
  feedCache.clear();
  buyersMemCache.clear();
  buyersInFlight.clear();
  resetOperatorsDirectoryCache();
  resetTrackRecordCache();
  resetWalletProfileCache();
  resetMcpStats();
}

function parseFeedCursor(raw: string): { eventAt: number; block: number; logIndex: number; eventKey?: string } | null {
  const m = /^(\d{1,12}):(\d{1,12}):(\d{1,8})(?::([0-9a-zA-Z:_-]{1,200}))?$/.exec(raw.trim());
  if (!m) return null;
  const eventAt = Number(m[1]);
  const block = Number(m[2]);
  const logIndex = Number(m[3]);
  if (!Number.isSafeInteger(eventAt) || !Number.isSafeInteger(block) || !Number.isSafeInteger(logIndex)) return null;
  return m[4] !== undefined ? { eventAt, block, logIndex, eventKey: m[4] } : { eventAt, block, logIndex };
}

function formatFeedCursor(item: { eventAt: number; block: number; logIndex: number; eventKey: string }): string {
  return `${item.eventAt}:${item.block}:${item.logIndex}:${item.eventKey}`;
}

function enrichScoreFromCache(ctx: RouteCtx, item: RugFeedItem): RugFeedItem {
  if (item.score !== null) return item;
  const rep = ctx.cache.last(item.token);
  if (rep && rep.score !== null && rep.band && (rep.scoreVersion ?? CURRENT_SCORE_VERSION) === CURRENT_SCORE_VERSION) {
    return {
      ...item,
      symbol: item.symbol || rep.token?.symbol || item.symbol,
      score: rep.score,
      band: rep.band,
      scoreVersion: CURRENT_SCORE_VERSION,
    };
  }
  return item;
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
  if (ctx.store.updateRadarLaunchFromReport) {
    void ctx.store.updateRadarLaunchFromReport(report.token.address.toLowerCase(), report).catch(() => {});
  }
  // C1.3 (E7): write-once first complete score (ON CONFLICT DO NOTHING)
  if (ctx.store.putFirstScore) {
    const fsRec = firstScoreFromReport(report, Math.floor(nowMs / 1000));
    if (fsRec) void Promise.resolve(ctx.store.putFirstScore(fsRec)).catch(() => {});
  }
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
    const nowMs = now();
    const db = await ctx.store.ping().catch(() => false);
    const tickAge = ctx.lastTickAgeSec ? ctx.lastTickAgeSec() : null;
    const stale = tickAge !== null && tickAge > 120;
    const ok = (!ctx.dbConfigured || db) && !stale;
    const f = ctx.freshness();
    const w24 = ctx.watch24Status ? ctx.watch24Status() : null;
    const degraded = Boolean(w24?.degraded);
    let operators: OperatorHealthStats | null = null;
    if (ctx.operatorStats) {
      try {
        operators = ctx.operatorStats() ?? null;
      } catch {
        operators = null;
      }
    }
    return json({
      ok,
      degraded,
      ...(degraded && w24?.degradedReason ? { degradedReason: w24.degradedReason } : {}),
      db,
      ai: ctx.ai.configured,
      head: f?.head ?? null,
      indexed: f?.indexed ?? null,
      lagBlocks: f ? f.head - f.indexed : null,
      lastTickAgeSec: tickAge,
      rpcLatencyMs: ctx.rpcLatencyMs ? ctx.rpcLatencyMs() : null,
      rpcCalls: rpcCallCount(),
      rpc429s: rpc429Count(),
      rpcCallsLast5Min: rpcCallsLast5Min(nowMs),
      rpc429sLast5Min: rpc429sLast5Min(nowMs),
      rpcHttpRequests: rpcHttpRequestCount(),
      rpcHttpRequestsLast5Min: rpcHttpRequestsLast5Min(nowMs),
      rpcCallsByPriority: rpcCallCountsByPriority(),
      rpcByPriorityLast5Min: rpcByPriorityLast5Min(nowMs),
      rpcByMethodLast5Min: rpcByMethodLast5Min(nowMs),
      rpcPacingFactor: rpcPacingFactor(nowMs),
      ...(w24 ? { watch24: w24 } : {}),
      operators,
      operatorsDirectory: getOperatorsDirectoryHealth(ctx.store),
      trackRecord: getTrackRecordHealth(ctx.store),
      mcp: getMcpHealth(nowMs),
      ...ctx.cache.size,
      queue: ctx.queueInfo(),
    }, ok ? 200 : 503);
  }

  // Stage 2 C2.1: Global Rug feed (Live page only): GET /v1/events?limit=30&before=<cursor>
  if (method === 'GET' && path === '/v1/events') {
    const rawLimit = url.searchParams.get('limit');
    let limit = 30;
    if (rawLimit !== null) {
      if (!/^\d+$/.test(rawLimit)) return json({ error: 'invalid_limit' }, 400);
      limit = Number(rawLimit);
      if (limit < 1 || limit > MAX_FEED_LIMIT) return json({ error: 'invalid_limit' }, 400);
    }
    const rawBefore = url.searchParams.get('before');
    let before: { eventAt: number; block: number; logIndex: number; eventKey?: string } | null = null;
    if (rawBefore !== null && rawBefore !== '') {
      before = parseFeedCursor(rawBefore);
      if (!before) return json({ error: 'invalid_cursor' }, 400);
    }

    const nowMs = now();
    const minute = Math.floor(nowMs / 60_000);
    try {
      if ((await ctx.store.hit('feed:' + ctx.clientIp(req), minute)) > FEED_PER_MINUTE) {
        return json({ error: 'rate_limited' }, 429, retryAfterHeader(nowMs));
      }
    } catch {
      return json({ error: 'unavailable' }, 503, { 'cache-control': 'no-store' });
    }

    const cacheKey = `${limit}:${rawBefore ?? ''}`;
    const cached = feedCache.get(cacheKey);
    if (cached && nowMs - cached.at < FEED_CACHE_TTL_MS) {
      return json(cached.body, 200, { 'cache-control': 'public, max-age=3' });
    }

    try {
      const res = ctx.store.listFeedEvents
        ? await ctx.store.listFeedEvents({ limit, before })
        : { items: [], hasMore: false, nextCursor: null };
      const items = res.items
        .filter((it) => !isOwnToken(it.token, ctx.config))
        .map((it) => enrichScoreFromCache(ctx, it));
      const curObj = res.nextCursor ?? (res.hasMore && items.length > 0 ? items[items.length - 1] : null);
      const nextCursor = res.hasMore && curObj ? formatFeedCursor(curObj) : null;
      const w24 = ctx.watch24Status ? ctx.watch24Status() : null;
      const body: RugFeedResponse = {
        items,
        nextCursor,
        watcherBehind: w24 ? w24.behind : false,
        watcherLagSec: w24 ? w24.lagSec : null,
      };
      if (feedCache.size > 100) feedCache.clear();
      feedCache.set(cacheKey, { at: nowMs, body });
      return json(body, 200, { 'cache-control': 'public, max-age=3' });
    } catch {
      return json({ error: 'unavailable' }, 503, { 'cache-control': 'no-store' });
    }
  }

  // Stage 2 C2.4: Away catch-up for Watchlist tokens & creators (POST so addresses never appear in URLs; never logged/stored).
  if (method === 'POST' && path === '/v1/events/watched') {
    let body: Record<string, unknown>;
    try {
      body = await readJson(req, 16 * 1024);
    } catch (e) {
      return handleParseError(e) ?? json({ error: 'bad_request' }, 400);
    }
    const rawTokens = body.tokens === undefined ? [] : body.tokens;
    const rawCreators = body.creators === undefined ? [] : body.creators;
    const since = body.since;
    if (!Array.isArray(rawTokens) || !Array.isArray(rawCreators)) {
      return json({ error: 'bad_request' }, 400);
    }
    if (typeof since !== 'number' || !Number.isFinite(since) || since < 0) {
      return json({ error: 'invalid_since' }, 400);
    }
    if (rawTokens.length + rawCreators.length > MAX_WATCHED_ADDRESSES) {
      return json({ error: 'too_many_addresses', max: MAX_WATCHED_ADDRESSES }, 400);
    }
    const tokens: string[] = [];
    for (const a of rawTokens) {
      if (typeof a !== 'string' || !isAddress(a)) return json({ error: 'invalid_address' }, 400);
      const norm = normalise(a);
      if (!isOwnToken(norm, ctx.config)) tokens.push(norm);
    }
    const creators: string[] = [];
    for (const a of rawCreators) {
      if (typeof a !== 'string' || !isAddress(a)) return json({ error: 'invalid_address' }, 400);
      creators.push(normalise(a));
    }

    const nowMs = now();
    const minute = Math.floor(nowMs / 60_000);
    try {
      if ((await ctx.store.hit('wev:' + ctx.clientIp(req), minute)) > WATCHED_EVENTS_PER_MINUTE) {
        return json({ error: 'rate_limited' }, 429, retryAfterHeader(nowMs));
      }
      const rows = ctx.store.listWatchedEventsSince
        ? await ctx.store.listWatchedEventsSince({
            tokens,
            creators,
            since: Math.floor(since),
            limit: MAX_WATCHED_EVENTS,
          })
        : [];
      const items = rows
        .filter((it) => !isOwnToken(it.token, ctx.config))
        .map((it) => enrichScoreFromCache(ctx, it))
        .slice(0, MAX_WATCHED_EVENTS);
      return json({ items } satisfies WatchedEventsResponse, 200, { 'cache-control': 'no-store' });
    } catch {
      return json({ error: 'unavailable' }, 503, { 'cache-control': 'no-store' });
    }
  }

  // Stage 2 C1.4: Token 24 h live timeline events & honest watcher state
  const mEv = method === 'GET' ? /^\/v1\/events\/([^/]+)$/.exec(path) : null;
  if (mEv) {
    let raw: string;
    try { raw = decodeURIComponent(mEv[1]); } catch { return json({ error: 'invalid_address' }, 400); }
    if (!isAddress(raw)) return json({ error: 'invalid_address' }, 400);
    const addr = normalise(raw);
    if (isOwnToken(addr, ctx.config)) {
      return json({
        token: addr,
        status: 'not_watched_from_launch',
        watchedFromLaunch: false,
        watchStartAt: null,
        watchUntilAt: null,
        watcherStartedAt: null,
        watcherBehind: false,
        watcherLagSec: null,
        gaps: [],
        events: [],
      } satisfies TokenEventsResponse);
    }

    const nowSec = Math.floor(now() / 1000);
    let watchedRow: Awaited<ReturnType<NonNullable<typeof ctx.store.getWatchedToken>>> = null;
    let eventsPage: { events: TokenEventsResponse['events']; total: number } = { events: [], total: 0 };
    let watcherSinceState: number | null = null;
    let watcherFirstBlockState: number | null = null;
    // L45.4: Never hide DB errors behind HTTP 200 empty list or not_watched_from_launch — return 503!
    try {
      const resAll = await Promise.all([
        ctx.store.getWatchedToken ? ctx.store.getWatchedToken(addr) : Promise.resolve(null),
        ctx.store.getTokenEventsPage
          ? ctx.store.getTokenEventsPage(addr, 100)
          : ctx.store.getTokenEvents
            ? ctx.store.getTokenEvents(addr, 100).then((evs) => ({ events: evs, total: evs.length }))
            : Promise.resolve({ events: [], total: 0 }),
        ctx.store.getState('watch24_since'),
        ctx.store.getState('watch24_first_block'),
      ]);
      watchedRow = resAll[0];
      eventsPage = resAll[1];
      watcherSinceState = resAll[2];
      watcherFirstBlockState = resAll[3];
    } catch {
      return json({ error: 'unavailable' }, 503, { 'cache-control': 'no-store' });
    }
    const events = eventsPage.events;
    const total = eventsPage.total;
    const w24 = ctx.watch24Status ? ctx.watch24Status() : null;
    const watcherStartedAt = w24?.startedAt ?? watcherSinceState ?? null;
    const watcherFirstBlock = w24?.firstBlock ?? watcherFirstBlockState ?? null;

    let stoppedGap: { fromBlock: number; toBlock: number; reason: string } | null = null;
    let stoppedData: { reason: string; field: string | null; code: string; stoppedAt: number } | null =
      ctx.watch24StoppedToken ? ctx.watch24StoppedToken(addr) : null;
    if (watchedRow?.stateJson) {
      try {
        const parsed = JSON.parse(watchedRow.stateJson) as {
          gapStopped?: { fromBlock: number; toBlock: number; reason: string } | null;
          dataStopped?: { reason: string; field: string | null; code: string; stoppedAt: number } | null;
        };
        if (parsed?.gapStopped && typeof parsed.gapStopped.fromBlock === 'number' && typeof parsed.gapStopped.toBlock === 'number') {
          stoppedGap = parsed.gapStopped;
        }
        if (!stoppedData && parsed?.dataStopped && typeof parsed.dataStopped.reason === 'string') {
          stoppedData = parsed.dataStopped;
        }
      } catch { /* ignore malformed stateJson */ }
    }

    let watchStartAt: number | null = watchedRow?.createdAt ?? null;
    let watchUntilAt: number | null = watchedRow?.watchUntil ?? null;
    let createdBlock: number | null = watchedRow?.createdBlock ?? null;
    let knownLaunchpad = watchedRow?.launchpad ?? null;
    if (watchStartAt === null || knownLaunchpad === null) {
      const rep = ctx.cache.last(addr) ?? (await ctx.store.getReportSnapshot?.(addr, CURRENT_SCORE_VERSION).catch(() => null)) ?? null;
      if (rep?.token) {
        if (knownLaunchpad === null) knownLaunchpad = rep.token.launchpad ?? null;
        if (createdBlock === null && rep.token.createdBlock) createdBlock = rep.token.createdBlock;
        if (watchStartAt === null && rep.token.createdAtTs && Number.isFinite(rep.token.createdAtTs)) {
          watchStartAt = rep.token.createdAtTs;
          watchUntilAt = watchStartAt + WATCH_WINDOW_SEC;
        }
      }
      if (watchStartAt === null || knownLaunchpad === null) {
        const l = ctx.cache.launches(300).find((x) => x.token.toLowerCase() === addr);
        if (l) {
          if (knownLaunchpad === null) knownLaunchpad = l.launchpad ?? null;
          if (createdBlock === null && l.block) createdBlock = l.block;
          if (watchStartAt === null && l.timestamp > 0) {
            watchStartAt = l.timestamp;
            watchUntilAt = watchStartAt + WATCH_WINDOW_SEC;
          }
        }
      }
    }

    // P5 & P6 & L45.3: Only a persisted watched_tokens row may give 'watching' or 'ended' (stoppedGap forces 'ended').
    // A brand-new launchpad token (<= 2 min old and block >= watch24_first_block) gets 'starting'; everything else gets 'not_watched_from_launch'.
    let watchedFromLaunch = false;
    let status: TokenTimelineStatus = 'not_watched_from_launch';
    if (stoppedData) {
      watchedFromLaunch = watchedRow ? watchedRow.watchedFromLaunch : true;
      status = 'ended';
    } else if (watchedRow) {
      watchedFromLaunch = watchedRow.watchedFromLaunch;
      if (!watchedFromLaunch) {
        status = 'not_watched_from_launch';
      } else if (stoppedGap || nowSec >= watchedRow.watchUntil) {
        status = 'ended';
      } else {
        status = 'watching';
      }
    } else if (
      knownLaunchpad !== null &&
      watchStartAt !== null &&
      nowSec - watchStartAt >= 0 &&
      nowSec - watchStartAt <= 120 &&
      (watcherFirstBlock === null || createdBlock === null || createdBlock >= watcherFirstBlock)
    ) {
      watchedFromLaunch = true;
      status = 'starting';
    } else {
      watchedFromLaunch = false;
      status = 'not_watched_from_launch';
    }

    let gaps: TokenEventsResponse['gaps'] = [];
    try {
      gaps = ctx.store.getWatchGaps
        ? await ctx.store.getWatchGaps(createdBlock ?? undefined, 20)
        : [];
    } catch {
      return json({ error: 'unavailable' }, 503, { 'cache-control': 'no-store' });
    }

    return json({
      token: addr,
      status,
      watchedFromLaunch,
      watchStartAt,
      watchUntilAt,
      watcherStartedAt,
      watcherBehind: Boolean(w24?.behind),
      watcherLagSec: w24 ? w24.lagSec : null,
      gaps,
      ...(stoppedGap ? { stoppedGap } : {}),
      ...(stoppedData ? { stoppedData } : {}),
      events,
      total,
    } satisfies TokenEventsResponse, 200, { 'cache-control': 'no-store' });
  }

  if (method === 'GET' && path === '/v1/launches') {
    const rawLimit = url.searchParams.get('limit');
    const limit = Math.max(1, Math.min(100, Number(rawLimit ?? 20) || 20));
    const { filters, ignored } = parseRadarFilters(url.searchParams, true);
    const rawBefore = url.searchParams.get('before');
    let before = null;
    if (rawBefore !== null && rawBefore.trim() !== '') {
      before = parseRadarCursor(rawBefore);
      if (!before) ignored.push(`before=${rawBefore}`);
    }
    const nowSec = Math.floor(now() / 1000);
    const backfill = ctx.radarBackfillStatus ? ctx.radarBackfillStatus() : null;

    const attachOperatorChip = (it: RadarLaunchItem): RadarLaunchItem => {
      if (!ctx.getCreatorRadarOperator || !it.creator) return it;
      const op = ctx.getCreatorRadarOperator(it.creator, it.token);
      if (!op) return it;
      return { ...it, operatorId: op.operatorId, operatorLevel: op.level };
    };

    if (ctx.store.queryRadarLaunches) {
      try {
        const dbRes = await ctx.store.queryRadarLaunches({ filters, limit, before, nowSec });
        if (dbRes.total24h > 0 || before !== null) {
          const launches = dbRes.items.map((it) => {
            let row = it;
            if (!row.scanned) {
              const rep = ctx.cache.last(row.token);
              if (rep && isReportComplete(rep) && (rep.scoreVersion ?? CURRENT_SCORE_VERSION) === CURRENT_SCORE_VERSION) {
                row = { ...row, ...extractReportRadarMetrics(rep) };
              }
            }
            return attachOperatorChip(row);
          });
          const body: RadarQueryResponse = {
            launches,
            freshness: ctx.freshness(),
            nextCursor: dbRes.nextCursor ? formatRadarCursor(dbRes.nextCursor) : null,
            totalMatching: dbRes.totalMatching,
            hiddenFarmsCount: dbRes.hiddenFarmsCount,
            missingDataCount: dbRes.missingDataCount,
            ignoredFilters: ignored,
            ...(backfill ? { backfill } : {}),
          };
          return json(body, 200, { 'cache-control': 'public, max-age=2' });
        }
      } catch {
        return json({ error: 'unavailable' }, 503, { 'cache-control': 'no-store' });
      }
    }

    // Fallback when store has no radar_launches rows yet (e.g. cold startup or cache-only unit tests)
    const all = ctx.cache.launches(300).map((l) =>
      launchView(l, ctx.cache.last(l.token), ctx.getCreatorRadarOperator?.(l.creator, l.token)),
    );
    let hiddenFarmsCount = 0;
    let missingDataCount = 0;
    const matching: RadarLaunchItem[] = [];
    for (const row of all) {
      const lpOk = filters.launchpad === null || row.launchpad === filters.launchpad;
      const ageOk = filters.minAgeMin === null || nowSec - row.timestamp >= filters.minAgeMin * 60;
      if (lpOk && ageOk && row.launchFarm) hiddenFarmsCount++;
      const ev = evaluateRadarFilter(row, filters, nowSec);
      if (ev.match) matching.push(row);
      else if (ev.missingData) missingDataCount++;
    }
    matching.sort((a, b) => b.block - a.block || (b.token > a.token ? 1 : b.token < a.token ? -1 : 0));
    const afterCursor = before
      ? matching.filter((r) => r.block < before!.block || (r.block === before!.block && r.token < before!.token))
      : matching;
    const hasMore = afterCursor.length > limit;
    const page = afterCursor.slice(0, limit);
    const last = page.length > 0 ? page[page.length - 1] : null;
    const body: RadarQueryResponse = {
      launches: page,
      freshness: ctx.freshness(),
      nextCursor: hasMore && last ? formatRadarCursor({ block: last.block, token: last.token }) : null,
      totalMatching: matching.length,
      hiddenFarmsCount,
      missingDataCount,
      ignoredFilters: ignored,
      ...(backfill ? { backfill } : {}),
    };
    return json(body, 200, { 'cache-control': 'public, max-age=2' });
  }

  // Stage 2 C3.3: First 70 buyers from the launch pool (on-demand, visitor RPC priority, 60 s balance cache, single in-flight per token)
  const mBuyers = method === 'GET' ? /^\/v1\/buyers\/([^/]+)$/.exec(path) : null;
  if (mBuyers) {
    let raw: string;
    try { raw = decodeURIComponent(mBuyers[1]); } catch { return json({ error: 'invalid_address' }, 400); }
    if (!isAddress(raw)) return json({ error: 'invalid_address' }, 400);
    const addr = normalise(raw);

    if (isOwnToken(addr, ctx.config)) {
      return json({
        ownToken: true,
        token: addr,
        symbol: null,
        launchpad: null,
        createdBlock: null,
        createdAtTs: null,
        launchSupply: null,
        readStatus: 'no_pool',
        complete: false,
        windowEndBlock: null,
        windowEndTs: null,
        balancesBlock: null,
        balancesBlockTs: null,
        summary: summarizeFirstBuyers([]),
        buyers: [],
      } satisfies FirstBuyersResponse & { ownToken: true });
    }

    const nowMs = now();
    const cached = buyersMemCache.get(addr);
    if (cached && nowMs - cached.at < BUYERS_CACHE_TTL_MS) {
      const balancesAgeSec = Math.max(0, Math.floor((nowMs - cached.at) / 1000));
      return json({ ...cached.data, cached: true, balancesAgeSec }, 200, { 'cache-control': 'private, max-age=15' });
    }

    const minute = Math.floor(nowMs / 60_000);
    try {
      if ((await ctx.store.hit('buyers:' + ctx.clientIp(req), minute)) > BUYERS_PER_MINUTE) {
        return json({ error: 'rate_limited' }, 429, retryAfterHeader(nowMs));
      }
    } catch {
      return json({ error: 'unavailable' }, 503, { 'cache-control': 'no-store' });
    }

    let p = buyersInFlight.get(addr);
    if (!p) {
      const readFn = ctx.readFirstBuyers ?? ((t: TokenInfo) => readFirstBuyers(t));
      const refreshFn = ctx.refreshFirstBuyers ?? ((stored: FirstBuyersResponse, t: TokenInfo) => refreshFirstBuyerStatuses(stored, t));
      const resolveTokenMeta = async (): Promise<TokenInfo> => {
        const cachedRep = ctx.cache.last(addr);
        if (cachedRep?.token?.poolId && cachedRep.token.poolManager && cachedRep.token.createdBlock !== null) {
          return cachedRep.token;
        }
        const snap = ctx.store.getReportSnapshot
          ? await ctx.store.getReportSnapshot(addr, CURRENT_SCORE_VERSION).catch(() => null)
          : null;
        if (snap?.token?.poolId && snap.token.poolManager && snap.token.createdBlock !== null) {
          return snap.token;
        }
        const watchedRow = ctx.store.getWatchedToken
          ? await ctx.store.getWatchedToken(addr).catch(() => null)
          : null;
        if (watchedRow && watchedRow.createdBlock > 0 && watchedRow.stateJson) {
          try {
            const st = JSON.parse(watchedRow.stateJson) as {
              supply?: string;
              decimals?: number;
              pools?: Array<{ poolId?: string; poolManager?: string; currency0?: string; currency1?: string; isPrimary?: boolean }>;
            };
            const primary = st.pools?.find((x) => x.isPrimary) ?? st.pools?.[0];
            if (primary?.poolId && primary?.poolManager) {
              return {
                address: addr,
                name: watchedRow.symbol || short(addr),
                symbol: watchedRow.symbol || short(addr),
                launchpad: watchedRow.launchpad ?? null,
                createdBlock: watchedRow.createdBlock,
                createdAtTs: watchedRow.createdAt || null,
                creator: watchedRow.creator ?? null,
                poolId: primary.poolId,
                poolManager: primary.poolManager,
                currency0: primary.currency0 ?? null,
                currency1: primary.currency1 ?? null,
                decimals: typeof st.decimals === 'number' ? st.decimals : 18,
                supply: st.supply ?? null,
              };
            }
          } catch { /* fall through to resolver */ }
        }
        if (ctx.resolveTokenForBuyers) {
          return ctx.resolveTokenForBuyers(addr);
        }
        const [launch, symHex, supHex] = await runWithRpcPriority('user', () =>
          Promise.all([
            findLaunch(addr).catch(() => null),
            ethCall(addr, '0x95d89b41').catch(() => ''),
            ethCall(addr, '0x18160ddd').catch(() => ''),
          ]),
        );
        const sym = symHex ? decodeString(symHex) || short(addr) : short(addr);
        let sup: string | null = null;
        try { if (supHex && supHex !== '0x') sup = BigInt(supHex).toString(); } catch { sup = null; }
        return {
          address: addr,
          name: sym,
          symbol: sym,
          launchpad: launch?.launchpad ?? null,
          createdBlock: launch?.createdBlock ?? null,
          createdAtTs: launch?.createdAtTs ?? null,
          creator: launch?.creator ?? null,
          hook: launch?.hook ?? null,
          poolId: launch?.pool ?? null,
          poolManager: launch?.poolManager ?? null,
          currency0: launch?.currency0 ?? null,
          currency1: launch?.currency1 ?? null,
          otherPools: launch?.otherPools ?? [],
          supply: sup,
        };
      };

      p = (async (): Promise<FirstBuyersResponse> => {
        const stored = ctx.store.getFirstBuyers ? await ctx.store.getFirstBuyers(addr).catch(() => null) : null;
        const tokenMeta = await resolveTokenMeta();
        if (stored && stored.complete) {
          const refreshed = await refreshFn(stored, tokenMeta);
          if (ctx.store.putFirstBuyers) {
            void ctx.store.putFirstBuyers(refreshed, Math.floor(now() / 1000)).catch(() => {});
          }
          return refreshed;
        }
        const freshData = await readFn(tokenMeta);
        if (ctx.store.putFirstBuyers && (freshData.complete || (freshData.readStatus === 'young' && freshData.buyers.length > 0))) {
          void ctx.store.putFirstBuyers(freshData, Math.floor(now() / 1000)).catch(() => {});
        }
        return freshData;
      })().finally(() => {
        if (buyersInFlight.get(addr) === p) buyersInFlight.delete(addr);
      });
      buyersInFlight.set(addr, p);
    }

    try {
      const result = await p;
      if (result.readStatus === 'not_read') {
        return json({ error: 'unavailable', ...result }, 503, { 'cache-control': 'no-store' });
      }
      const doneMs = now();
      if (result.readStatus !== 'partial' && result.readStatus !== 'no_pool') {
        if (buyersMemCache.size >= BUYERS_CACHE_MAX) {
          const oldest = buyersMemCache.keys().next().value;
          if (oldest !== undefined) buyersMemCache.delete(oldest);
        }
        buyersMemCache.set(addr, { data: result, at: doneMs });
      }
      return json({ ...result, cached: false, balancesAgeSec: 0 }, 200, { 'cache-control': 'private, max-age=15' });
    } catch {
      return json({ error: 'unavailable' }, 503, { 'cache-control': 'no-store' });
    }
  }

  // Stage 3 D5: Read-only Operators directory (operator store only, zero RPC calls, 60 s in-memory cache)
  if (method === 'GET' && path === '/v1/operators') {
    const sort = parseOperatorDirectorySort(url.searchParams.get('sort'));
    if (!sort) return json({ error: 'invalid_sort' }, 400);

    const rawLimit = url.searchParams.get('limit');
    let limit = OPERATORS_DIRECTORY_DEFAULT_LIMIT;
    if (rawLimit !== null && rawLimit.trim() !== '') {
      if (!/^\d+$/.test(rawLimit.trim())) return json({ error: 'invalid_limit' }, 400);
      const parsed = Number(rawLimit.trim());
      if (!Number.isSafeInteger(parsed) || parsed < 1) return json({ error: 'invalid_limit' }, 400);
      limit = Math.min(OPERATORS_DIRECTORY_MAX_LIMIT, parsed);
    }

    const rawCursor = url.searchParams.get('cursor');
    let offset = 0;
    if (rawCursor !== null && rawCursor.trim() !== '') {
      if (!/^\d+$/.test(rawCursor.trim())) return json({ error: 'invalid_cursor' }, 400);
      const parsed = Number(rawCursor.trim());
      if (!Number.isSafeInteger(parsed) || parsed < 0) return json({ error: 'invalid_cursor' }, 400);
      offset = parsed;
    }

    const ip = ctx.clientIp(req);
    const nowMs = now();
    const minute = Math.floor(nowMs / 60_000);
    try {
      if ((await ctx.store.hit('operators:' + ip, minute)) > OPERATOR_PER_MINUTE) {
        return json({ error: 'rate_limited' }, 429, retryAfterHeader(nowMs));
      }
    } catch {
      return json({ error: 'unavailable' }, 503);
    }

    try {
      const body = await queryOperatorsDirectory(ctx.store, { sort, limit, offset, nowMs });
      return json(body, 200, { 'cache-control': 'no-store' });
    } catch {
      return json({ error: 'unavailable' }, 503);
    }
  }

  // Stage 3 D6: Public Track record (DB read-only, zero RPC calls, 10-minute shared snapshot cache)
  if (method === 'GET' && path === '/v1/track-record') {
    const window = parseTrackRecordWindow(url.searchParams.get('window'));
    if (!window) return json({ error: 'invalid_window' }, 400);

    const ip = ctx.clientIp(req);
    const nowMs = now();
    const minute = Math.floor(nowMs / 60_000);
    try {
      if ((await ctx.store.hit('track-record:' + ip, minute)) > TRACK_RECORD_PER_MINUTE) {
        return json({ error: 'rate_limited' }, 429, retryAfterHeader(nowMs));
      }
    } catch {
      return json({ error: 'unavailable' }, 503);
    }

    try {
      const ownAddr =
        ctx.config.tokenAddress && isAddress(ctx.config.tokenAddress)
          ? normalise(ctx.config.tokenAddress)
          : null;
      const body = await queryTrackRecord(ctx.store, {
        window,
        nowMs,
        excludeToken: ownAddr,
      });
      return json(body, 200, { 'cache-control': 'public, max-age=60' });
    } catch {
      return json({ error: 'unavailable' }, 503);
    }
  }

  // Stage 3 D7: Wallet profile (DB first + at most 2 cheap RPC reads cached 60 s at user priority)
  const mWallet = method === 'GET' ? /^\/v1\/wallet\/([^/]+)$/.exec(path) : null;
  if (mWallet) {
    let raw: string;
    try { raw = decodeURIComponent(mWallet[1]); } catch { return json({ error: 'invalid_address' }, 400); }
    if (!isAddress(raw)) return json({ error: 'invalid_address' }, 400);
    const wallet = normalise(raw);

    const limit = parseWalletLimit(url.searchParams.get('limit'));
    if (limit === null) return json({ error: 'invalid_limit' }, 400);
    const cursor = parseWalletCursor(url.searchParams.get('cursor'));
    if (cursor === 'invalid') return json({ error: 'invalid_cursor' }, 400);

    const ip = ctx.clientIp(req);
    const nowMs = now();
    const minute = Math.floor(nowMs / 60_000);
    try {
      if ((await ctx.store.hit('wallet:' + ip, minute)) > WALLET_PER_MINUTE) {
        return json({ error: 'rate_limited' }, 429, retryAfterHeader(nowMs));
      }
    } catch {
      return json({ error: 'unavailable' }, 503);
    }

    try {
      const ownAddr =
        ctx.config.tokenAddress && isAddress(ctx.config.tokenAddress)
          ? normalise(ctx.config.tokenAddress)
          : null;
      const body = await queryWalletProfile(ctx.store, {
        address: wallet,
        nowMs,
        limit,
        cursor,
        excludeToken: ownAddr,
        readChainState: ctx.readWalletChainState,
      });
      return json(body, 200, { 'cache-control': 'public, max-age=30' });
    } catch {
      return json({ error: 'unavailable' }, 503);
    }
  }

  // Stage 3 D1: Non-blocking creator operator lookup (arrives after report, never delays /v1/scan)
  const mOpCreator = method === 'GET' ? /^\/v1\/operator\/creator\/([^/]+)$/.exec(path) : null;
  if (mOpCreator) {
    let raw: string;
    try { raw = decodeURIComponent(mOpCreator[1]); } catch { return json({ error: 'invalid_address' }, 400); }
    if (!isAddress(raw)) return json({ error: 'invalid_address' }, 400);
    const wallet = normalise(raw);
    const ip = ctx.clientIp(req);
    const nowMs = now();
    const minute = Math.floor(nowMs / 60_000);
    try {
      if ((await ctx.store.hit('operator:' + ip, minute)) > OPERATOR_PER_MINUTE) {
        return json({ error: 'rate_limited' }, 429, retryAfterHeader(nowMs));
      }
    } catch {
      return json({ error: 'unavailable' }, 503);
    }
    const rawHint = url.searchParams.get('hintBlock');
    const hintBlock = rawHint && /^\d+$/.test(rawHint) ? Number(rawHint) : null;
    if (!ctx.getCreatorOperator) {
      return json({
        wallet,
        walletAgeMinutes: null,
        fundingStatus: 'not_read',
        firstFunder: null,
        operator: null,
        chainCreatorCount: 0,
        summaryLine: 'Funding not read.',
        excludedFunderReason: null,
      }, 200);
    }
    try {
      const resp = await ctx.getCreatorOperator(wallet, hintBlock);
      return json(resp, 200, { 'cache-control': 'no-store' });
    } catch {
      return json({ error: 'unavailable' }, 503);
    }
  }

  // Stage 3 D1: Operator group lookup by neutral ID (`Operator #A3F2` or `A3F2`) including historical merged aliases
  const mOpId = method === 'GET' ? /^\/v1\/operator\/([^/]+)$/.exec(path) : null;
  if (mOpId) {
    let raw: string;
    try { raw = decodeURIComponent(mOpId[1]); } catch { return json({ error: 'invalid_operator_id' }, 400); }
    if (!raw || raw.length > 32) return json({ error: 'invalid_operator_id' }, 400);
    const ip = ctx.clientIp(req);
    const nowMs = now();
    const minute = Math.floor(nowMs / 60_000);
    try {
      if ((await ctx.store.hit('operator:' + ip, minute)) > OPERATOR_PER_MINUTE) {
        return json({ error: 'rate_limited' }, 429, retryAfterHeader(nowMs));
      }
    } catch {
      return json({ error: 'unavailable' }, 503);
    }
    if (!ctx.getOperatorById) return json({ error: 'not_found' }, 404);
    try {
      const grp = await ctx.getOperatorById(raw);
      if (!grp) return json({ error: 'not_found' }, 404);
      return json(grp, 200, { 'cache-control': 'no-store' });
    } catch {
      return json({ error: 'unavailable' }, 503);
    }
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
