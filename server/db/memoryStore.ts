import type { FirstBuyersResponse, FirstFunderRecord, FirstScoreRecord, Launchpad, OperatorGroup, OperatorLink, OperatorTraceJob, RugFeedItem, ScanReport, TokenEvent, TrackRecordMiss, WalletEarlyBuy, WatchGap } from '../../src/lib/types';
import { BLOCK_TIME_S } from '../../src/chain/launchpads';
import { short } from '../../src/lib/address';
import { isRugFeedEvent, isWatchAlertEvent } from '../../src/live/rugFeed';
import { evaluateRadarFilter, extractReportRadarMetrics, type RadarCursor, type RadarLaunchItem } from '../../src/live/radarFilter';
import { normalizeOperatorId, type CreatorLaunchInfo } from '../../src/scan/operators';
import { CURRENT_SCORE_VERSION } from '../../src/scan/config';
import { isReportComplete } from '../../src/scan/score';
import {
  FIRST_BUYERS_MAX_ROWS,
  FIRST_BUYERS_TTL_SEC,
  REPORT_SNAPSHOT_MAX_ROWS,
  REPORT_SNAPSHOT_TTL_MS,
  type AppStore,
  type CountRow,
  type CreatorHourRow,
  type CreatorRow,
  type PulseBatch,
  type PulseBatchResult,
  type PulseScan,
  type ScanRow,
  type TokenOutcomeRow,
  type TrackRecordAggregateBundle,
  type TrackRecordAggregateRow,
  type TrackRecordBatchBundle,
  type TrackRecordSourceToken,
  type WalletProfileDbBundle,
  type WalletProfileLaunchDbRow,
  type WatchedTokenRow,
} from '../types';

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export function createMemoryStore(): AppStore {
  const summaries = new Map<string, { text: string; at: number }>();
  const hits = new Map<string, { minute: number; n: number }>();
  const aiCalls = new Map<string, number>();
  const asks = new Map<string, number>();
  const offTopic = new Map<string, number>();
  const scans: ScanRow[] = [];
  const state = new Map<string, number>();
  const launchCounts = new Map<string, CountRow>();
  const creatorCounts = new Map<string, CreatorRow & { day: string }>();
  const creatorHourCounts = new Map<string, { hour: number; creator: string; n: number }>();
  const nonces = new Map<string, number>();
  const watchlists = new Map<string, string[]>();
  const reportSnapshots = new Map<string, { scoreVersion: number; report: ScanReport; updatedAt: number }>();
  const tokenEvents = new Map<string, TokenEvent>();
  const watchedTokens = new Map<string, WatchedTokenRow>();
  const firstScores = new Map<string, FirstScoreRecord>();
  const watchGaps: WatchGap[] = [];
  const firstBuyers = new Map<string, { data: FirstBuyersResponse; updatedAt: number }>();
  const radarLaunches = new Map<string, RadarLaunchItem>();
  const firstFunders = new Map<string, FirstFunderRecord>();
  const operatorLinks = new Map<string, OperatorLink>();
  const operatorGroups = new Map<string, OperatorGroup>();
  const operatorAliases = new Map<string, string>();
  const operatorTraceJobs = new Map<string, OperatorTraceJob>();
  const operatorCreatorLaunches = new Map<string, CreatorLaunchInfo>();
  const tokenOutcomes = new Map<string, TokenOutcomeRow>();

  const trimSnapshots = (nowMs: number, keepVersion?: number) => {
    const cutoff = nowMs - REPORT_SNAPSHOT_TTL_MS;
    for (const [k, v] of reportSnapshots) {
      if (v.updatedAt < cutoff || (keepVersion !== undefined && v.scoreVersion !== keepVersion)) {
        reportSnapshots.delete(k);
      }
    }
    if (reportSnapshots.size > REPORT_SNAPSHOT_MAX_ROWS) {
      const oldest = [...reportSnapshots.entries()]
        .sort((a, b) => a[1].updatedAt - b[1].updatedAt)
        .slice(0, reportSnapshots.size - REPORT_SNAPSHOT_MAX_ROWS);
      for (const [k] of oldest) reportSnapshots.delete(k);
    }
  };

  return {
    async getSummary(address) { return summaries.get(address) ?? null; },
    async putSummary(address, text, at) { summaries.set(address, { text, at }); },
    async hit(key, minute) {
      const k = `${key}:${minute}`;
      const n = (hits.get(k)?.n ?? 0) + 1;
      hits.set(k, { minute, n });
      return n;
    },
    async takeAiCall(day, max) {
      if (max <= 0) return false;
      const cur = aiCalls.get(day) ?? 0;
      if (cur >= max) return false;
      aiCalls.set(day, cur + 1);
      return true;
    },
    async asksToday(who, day) { return asks.get(`${who}:${day}`) ?? 0; },
    async takeAsk(who, day, limit) {
      const k = `${who}:${day}`;
      const cur = asks.get(k) ?? 0;
      if (cur >= limit) return { allowed: false, used: cur };
      const next = cur + 1;
      asks.set(k, next);
      return { allowed: true, used: next };
    },
    async uncountAsk(who, day) {
      const k = `${who}:${day}`;
      const cur = asks.get(k) ?? 0;
      if (cur > 0) asks.set(k, cur - 1);
    },
    async offTopicToday(who, day) { return offTopic.get(`${who}:${day}`) ?? 0; },
    async takeOffTopic(who, day, max) {
      if (max <= 0) return false;
      const k = `${who}:${day}`;
      const cur = offTopic.get(k) ?? 0;
      if (cur >= max) return false;
      offTopic.set(k, cur + 1);
      return true;
    },
    async logScan(row) {
      scans.push({ ...row, source: row.source ?? 'user', scoreVersion: row.scoreVersion ?? null });
      if (scans.length > 20_000) scans.splice(0, scans.length - 10_000);
    },
    async scansSince(at) {
      return scans.filter((s) => s.source === 'user' && s.at >= at).length;
    },
    async autoScansSince(at) {
      return scans.filter((s) => s.source === 'auto' && s.at >= at).length;
    },
    async recent(n, scoreVersion) {
      const seen = new Set<string>();
      const out: ScanRow[] = [];
      for (const s of [...scans]
        .filter((x) => x.source === 'user' && x.score !== null && (scoreVersion === undefined || x.scoreVersion === scoreVersion))
        .sort((a, b) => b.at - a.at)) {
        const k = s.address.toLowerCase();
        if (seen.has(k)) continue;
        seen.add(k);
        out.push(s);
        if (out.length >= n) break;
      }
      return out;
    },
    async lastScan(address, scoreVersion) {
      const a = address.toLowerCase();
      for (let i = scans.length - 1; i >= 0; i--) {
        const s = scans[i];
        if (s.address.toLowerCase() === a && (scoreVersion === undefined || s.scoreVersion === scoreVersion)) return s;
      }
      return null;
    },
    async putReportSnapshot(address, scoreVersion, report, at) {
      if (!report.token || !isReportComplete(report)) return;
      const k = address.toLowerCase();
      reportSnapshots.delete(k);
      reportSnapshots.set(k, { scoreVersion, report, updatedAt: at });
    },
    async getReportSnapshot(address, scoreVersion) {
      const hit = reportSnapshots.get(address.toLowerCase());
      if (!hit || hit.scoreVersion !== scoreVersion) return null;
      if (Date.now() - hit.updatedAt > REPORT_SNAPSHOT_TTL_MS) {
        reportSnapshots.delete(address.toLowerCase());
        return null;
      }
      return isReportComplete(hit.report) ? hit.report : null;
    },
    async getReportSnapshotsByTokens(addresses, scoreVersion) {
      const out = new Map<string, ScanReport>();
      const nowMs = Date.now();
      for (const raw of addresses) {
        const k = raw.toLowerCase();
        const hit = reportSnapshots.get(k);
        if (!hit || hit.scoreVersion !== scoreVersion) continue;
        if (nowMs - hit.updatedAt > REPORT_SNAPSHOT_TTL_MS) continue;
        if (isReportComplete(hit.report)) out.set(k, hit.report);
      }
      return out;
    },
    async ping() { return true; },

    async getState(k) { return state.get(k) ?? null; },
    async setState(k, v) { state.set(k, v); },
    async recordPulseBatch(batch: PulseBatch): Promise<PulseBatchResult> {
      // M2 / R2: skip if already recorded up to batch.lastBlock OR if batch overlaps an already-recorded block
      const prevLast = state.get('last_block');
      if (prevLast !== undefined && (prevLast >= batch.lastBlock || (batch.fromBlock !== undefined && prevLast >= batch.fromBlock))) {
        return { applied: false, lastBlock: prevLast };
      }
      for (const c of batch.counts) {
        const k = `${c.hour}:${c.launchpad}`;
        const prev = launchCounts.get(k);
        launchCounts.set(k, { hour: c.hour, launchpad: c.launchpad, n: (prev?.n ?? 0) + c.n });
      }
      for (const grp of batch.creatorsByDay) {
        for (const r of grp.rows) {
          const k = `${grp.day}:${r.creator}:${r.launchpad}`;
          const prev = creatorCounts.get(k);
          creatorCounts.set(k, {
            day: grp.day,
            creator: r.creator,
            launchpad: r.launchpad,
            last_token: r.last_token,
            n: (prev?.n ?? 0) + r.n,
          });
        }
      }
      for (const ch of batch.creatorHours ?? []) {
        const k = `${ch.hour}:${ch.creator}`;
        const prev = creatorHourCounts.get(k);
        creatorHourCounts.set(k, { hour: ch.hour, creator: ch.creator, n: (prev?.n ?? 0) + ch.n });
      }
      state.set('last_block', batch.lastBlock);
      if (batch.since !== undefined && !state.has('since')) state.set('since', batch.since);
      // R4: record when creator-hour tracking began so Pulse hides farmSharePct until a full 24h window is covered
      if (batch.creatorHours !== undefined && !state.has('creator_hours_since')) {
        const chSince = batch.since ?? (batch.creatorHours.length ? Math.min(...batch.creatorHours.map((x) => x.hour)) : undefined);
        if (chSince !== undefined) state.set('creator_hours_since', chSince);
      }
      return { applied: true, lastBlock: batch.lastBlock };
    },
    async counts(sinceHour) {
      return [...launchCounts.values()].filter((c) => c.hour >= sinceHour);
    },
    async pulseScansSince(at, scoreVersion): Promise<PulseScan[]> {
      return [...scans]
        .filter((s) => s.at >= at && (scoreVersion === undefined || s.scoreVersion === scoreVersion))
        .sort((a, b) => b.at - a.at)
        .slice(0, 5000)
        .map((s) => ({
          address: s.address,
          symbol: s.symbol,
          score: s.score,
          band: s.band,
          launchpad: s.launchpad ?? null,
          scoreVersion: s.scoreVersion ?? null,
          at: s.at,
        }));
    },
    async busiest(day) {
      let best: CreatorRow | null = null;
      for (const r of creatorCounts.values()) {
        if (r.day !== day) continue;
        if (!best || r.n > best.n) best = { creator: r.creator, launchpad: r.launchpad, last_token: r.last_token, n: r.n };
      }
      return best;
    },
    async farmLaunchesOnDay(day, minLaunches) {
      const byCreator = new Map<string, number>();
      for (const r of creatorCounts.values()) {
        if (r.day !== day) continue;
        byCreator.set(r.creator, (byCreator.get(r.creator) ?? 0) + r.n);
      }
      let total = 0;
      for (const n of byCreator.values()) if (n >= minLaunches) total += n;
      return total;
    },
    async farmLaunchesSince(sinceHour, minLaunches) {
      const byCreator = new Map<string, number>();
      for (const r of creatorHourCounts.values()) {
        if (r.hour < sinceHour) continue;
        byCreator.set(r.creator, (byCreator.get(r.creator) ?? 0) + r.n);
      }
      let total = 0;
      for (const n of byCreator.values()) if (n >= minLaunches) total += n;
      return total;
    },
    async creatorCountsSince(sinceHour) {
      const byCreator = new Map<string, number>();
      for (const r of creatorHourCounts.values()) {
        if (r.hour < sinceHour) continue;
        byCreator.set(r.creator, (byCreator.get(r.creator) ?? 0) + r.n);
      }
      return byCreator;
    },
    async creatorHourCountsSince(sinceHour) {
      const out: CreatorHourRow[] = [];
      for (const r of creatorHourCounts.values()) {
        if (r.hour >= sinceHour) out.push({ hour: r.hour, creator: r.creator, n: r.n });
      }
      return out;
    },

    async putNonce(nonce, at) { nonces.set(nonce, at); },
    async takeNonce(nonce) {
      const v = nonces.get(nonce);
      if (v === undefined) return null;
      nonces.delete(nonce);
      return v;
    },
    async getWatch(wallet) { return watchlists.get(wallet) ?? null; },
    async putWatch(wallet, tokens) { watchlists.set(wallet, [...tokens]); },

    async putTokenEvent(ev) {
      if (tokenEvents.has(ev.eventKey)) return false;
      tokenEvents.set(ev.eventKey, { ...ev, token: ev.token.toLowerCase(), txHash: ev.txHash.toLowerCase() });
      if (tokenEvents.size > 100_000) {
        const oldest = [...tokenEvents.entries()].sort((a, b) => a[1].eventAt - b[1].eventAt).slice(0, 20_000);
        for (const [k] of oldest) tokenEvents.delete(k);
      }
      return true;
    },
    async getTokenEventsPage(token, top10Limit = 100) {
      const rank: Record<string, number> = {
        fee_change: 1,
        creator_sell: 2,
        top10_sell: 3,
        sniper_dump: 4,
        wash_pattern: 5,
        liquidity_drop: 6,
        died: 7,
      };
      const cmp = (x: TokenEvent, y: TokenEvent) =>
        y.eventAt - x.eventAt ||
        y.block - x.block ||
        y.logIndex - x.logIndex ||
        (rank[y.type] ?? 0) - (rank[x.type] ?? 0);
      const a = token.toLowerCase();
      const all = [...tokenEvents.values()].filter((e) => e.token === a);
      const nonTop10 = all.filter((e) => e.type !== 'top10_sell');
      const top10 = all.filter((e) => e.type === 'top10_sell').sort(cmp).slice(0, top10Limit);
      return {
        events: [...nonTop10, ...top10].sort(cmp),
        total: all.length,
      };
    },
    async getTokenEvents(token, top10Limit = 100) {
      const page = await this.getTokenEventsPage!(token, top10Limit);
      return page.events;
    },
    async listSellEventsForRepair(limit = 5000) {
      return [...tokenEvents.values()]
        .filter((e) => e.type === 'top10_sell' || e.type === 'creator_sell')
        .sort((a, b) => b.eventAt - a.eventAt || b.block - a.block || b.logIndex - a.logIndex)
        .slice(0, limit)
        .map((e) => ({ ...e, data: { ...(e.data ?? {}) } }));
    },
    async updateTokenEvent(eventKey, sentence, data) {
      const prev = tokenEvents.get(eventKey);
      if (!prev) return;
      tokenEvents.set(eventKey, { ...prev, sentence, data: { ...data } });
    },
    async listFeedEvents({ limit, before }) {
      const enrich = (e: TokenEvent): RugFeedItem => {
        const w = watchedTokens.get(e.token);
        const snap = reportSnapshots.get(e.token);
        const validSnap = snap && snap.scoreVersion === CURRENT_SCORE_VERSION ? snap.report : null;
        return {
          ...e,
          data: { ...(e.data ?? {}) },
          symbol: w?.symbol || validSnap?.token?.symbol || short(e.token),
          creator: w?.creator ?? validSnap?.token?.creator ?? null,
          score: validSnap?.score ?? null,
          band: validSnap?.band ?? null,
          scoreVersion: validSnap ? CURRENT_SCORE_VERSION : null,
        };
      };
      const filtered = [...tokenEvents.values()]
        .filter((e) => {
          if (!isRugFeedEvent(e)) return false;
          if (!before) return true;
          if (e.eventAt !== before.eventAt) return e.eventAt < before.eventAt;
          if (e.block !== before.block) return e.block < before.block;
          if (e.logIndex !== before.logIndex) return e.logIndex < before.logIndex;
          if (before.eventKey !== undefined) return e.eventKey < before.eventKey;
          return false;
        })
        .sort(
          (a, b) =>
            b.eventAt - a.eventAt ||
            b.block - a.block ||
            b.logIndex - a.logIndex ||
            (b.eventKey > a.eventKey ? 1 : b.eventKey < a.eventKey ? -1 : 0),
        );
      const hasMore = filtered.length > limit;
      const slice = filtered.slice(0, limit).map(enrich);
      const last = slice.length > 0 ? slice[slice.length - 1] : null;
      const nextCursor = hasMore && last
        ? { eventAt: last.eventAt, block: last.block, logIndex: last.logIndex, eventKey: last.eventKey }
        : null;
      return { items: slice, hasMore, nextCursor };
    },
    async listWatchedEventsSince({ tokens, creators, since, limit }) {
      const tokSet = new Set(tokens.map((t) => t.toLowerCase()));
      const crSet = new Set(creators.map((c) => c.toLowerCase()));
      if (!tokSet.size && !crSet.size) return [];
      const creatorTokens = new Set<string>();
      for (const w of watchedTokens.values()) {
        if (w.creator && crSet.has(w.creator.toLowerCase())) creatorTokens.add(w.token);
      }
      const out: RugFeedItem[] = [];
      const sorted = [...tokenEvents.values()]
        .filter((e) => e.eventAt > since)
        .sort((a, b) => b.eventAt - a.eventAt || b.block - a.block || b.logIndex - a.logIndex);
      for (const e of sorted) {
        const isWT = tokSet.has(e.token);
        const isWC = creatorTokens.has(e.token);
        if (!isWT && !isWC) continue;
        if (!isWatchAlertEvent(e, isWT)) continue;
        const w = watchedTokens.get(e.token);
        const snap = reportSnapshots.get(e.token);
        const validSnap = snap && snap.scoreVersion === CURRENT_SCORE_VERSION ? snap.report : null;
        out.push({
          ...e,
          data: { ...(e.data ?? {}) },
          symbol: w?.symbol || validSnap?.token?.symbol || short(e.token),
          creator: w?.creator ?? validSnap?.token?.creator ?? null,
          score: validSnap?.score ?? null,
          band: validSnap?.band ?? null,
          scoreVersion: validSnap ? CURRENT_SCORE_VERSION : null,
        });
        if (out.length >= limit) break;
      }
      return out;
    },
    async putWatchedToken(row) {
      watchedTokens.set(row.token.toLowerCase(), { ...row, token: row.token.toLowerCase(), creator: row.creator ? row.creator.toLowerCase() : null });
    },
    async getWatchedToken(token) {
      return watchedTokens.get(token.toLowerCase()) ?? null;
    },
    async listActiveWatchedTokens(nowSec) {
      return [...watchedTokens.values()].filter((r) => r.watchUntil >= nowSec);
    },
    async listPendingForcedRescores() {
      return [...watchedTokens.values()].filter((r) => r.stateJson.includes('"creator1hRescoreNeeded":true'));
    },
    async putFirstScore(rec) {
      const k = rec.token.toLowerCase();
      if (firstScores.has(k)) return false;
      firstScores.set(k, { ...rec, token: k, checks: [...rec.checks], forcedRules: [...rec.forcedRules] });
      return true;
    },
    async getFirstScore(token) {
      return firstScores.get(token.toLowerCase()) ?? null;
    },
    async recordWatchGap(gap) {
      watchGaps.push({ ...gap });
      if (watchGaps.length > 10_000) watchGaps.splice(0, watchGaps.length - 10_000);
    },
    async getWatchGaps(sinceBlock, limit = 50) {
      const filtered = sinceBlock !== undefined ? watchGaps.filter((g) => g.toBlock >= sinceBlock) : watchGaps;
      return filtered.slice(-limit);
    },
    async getFirstBuyers(token) {
      const hit = firstBuyers.get(token.toLowerCase());
      return hit ? structuredClone(hit.data) : null;
    },
    async putFirstBuyers(data, nowSec = Math.floor(Date.now() / 1000)) {
      const tok = data.token.toLowerCase();
      firstBuyers.delete(tok);
      firstBuyers.set(tok, { data: structuredClone(data), updatedAt: Math.floor(nowSec) });
    },
    async upsertRadarLaunches(items) {
      for (const it of items) {
        const k = it.token.toLowerCase();
        const prev = radarLaunches.get(k);
        if (!prev) {
          radarLaunches.set(k, {
            ...it,
            token: k,
            creator: it.creator.toLowerCase(),
            block: Math.trunc(it.block),
            timestamp: Math.floor(it.timestamp),
            forcedHighs: [...(it.forcedHighs ?? [])],
          });
        } else {
          radarLaunches.set(k, {
            ...prev,
            symbol: !prev.symbol || prev.symbol.includes('…') ? (it.symbol || prev.symbol) : prev.symbol,
            creatorLaunches24h: Math.max(prev.creatorLaunches24h, it.creatorLaunches24h),
            launchFarm: prev.launchFarm || it.launchFarm,
            scanned: prev.scanned || it.scanned,
            score: it.score ?? prev.score,
            band: it.band ?? prev.band,
            forcedHigh: it.forcedHigh ?? prev.forcedHigh,
            forcedHighs: it.forcedHighs?.length ? [...it.forcedHighs] : prev.forcedHighs,
            liquidityUsd: it.liquidityUsd ?? prev.liquidityUsd,
            quoteLiquidityUsd: it.quoteLiquidityUsd ?? prev.quoteLiquidityUsd,
            creatorHoldingPct: it.creatorHoldingPct ?? prev.creatorHoldingPct,
            top10Pct: it.top10Pct ?? prev.top10Pct,
            firstBlockBuyPct: it.firstBlockBuyPct ?? prev.firstBlockBuyPct,
          });
        }
      }
    },
    async updateRadarLaunchFromReport(token, report) {
      if (!report.token || !isReportComplete(report)) return;
      if ((report.scoreVersion ?? CURRENT_SCORE_VERSION) !== CURRENT_SCORE_VERSION) return;
      const k = token.toLowerCase();
      const prev = radarLaunches.get(k);
      if (!prev) return;
      const m = extractReportRadarMetrics(report);
      radarLaunches.set(k, {
        ...prev,
        symbol: report.token.symbol || prev.symbol,
        ...m,
      });
    },
    async markCreatorFarmInRadar(creator, count24h, isFarm, nowSec = Math.floor(Date.now() / 1000)) {
      const cr = creator.toLowerCase();
      const since24h = Math.floor(nowSec) - 86_400;
      for (const [k, row] of radarLaunches) {
        if (row.creator === cr && row.timestamp >= since24h) {
          radarLaunches.set(k, {
            ...row,
            creatorLaunches24h: Math.max(row.creatorLaunches24h, count24h),
            launchFarm: row.launchFarm || isFarm,
          });
        }
      }
    },
    async recomputeRadarFarms(threshold, nowSec = Math.floor(Date.now() / 1000)) {
      const since24h = Math.floor(nowSec) - 86_400;
      const counts = new Map<string, number>();
      for (const row of radarLaunches.values()) {
        if (row.timestamp >= since24h && row.creator) {
          counts.set(row.creator, (counts.get(row.creator) ?? 0) + 1);
        }
      }
      for (const [k, row] of radarLaunches) {
        if (row.timestamp >= since24h && row.creator) {
          const cnt = counts.get(row.creator) ?? 1;
          radarLaunches.set(k, {
            ...row,
            creatorLaunches24h: cnt,
            launchFarm: cnt >= threshold,
          });
        }
      }
    },
    async listUnscoredNonFarmLaunches({ minAgeSec, maxAgeSec, limit, nowSec = Math.floor(Date.now() / 1000) }) {
      const maxCreatedAt = Math.floor(nowSec) - Math.max(0, Math.floor(minAgeSec));
      const minCreatedAt = Math.floor(nowSec) - Math.max(1, Math.floor(maxAgeSec));
      return [...radarLaunches.values()]
        .filter((r) => !r.scanned && !r.launchFarm && r.timestamp <= maxCreatedAt && r.timestamp >= minCreatedAt)
        .sort((a, b) => b.block - a.block || (b.token > a.token ? 1 : b.token < a.token ? -1 : 0))
        .slice(0, limit)
        .map((r) => r.token);
    },
    async queryRadarLaunches({ filters, limit, before, nowSec = Math.floor(Date.now() / 1000) }) {
      const since24h = Math.floor(nowSec) - 86_400;
      const all24h = [...radarLaunches.values()].filter((r) => r.timestamp >= since24h);
      let hiddenFarmsCount = 0;
      let missingDataCount = 0;
      const matching: RadarLaunchItem[] = [];

      for (const row of all24h) {
        const lpOk = filters.launchpad === null || row.launchpad === filters.launchpad;
        const ageOk = filters.minAgeMin === null || nowSec - row.timestamp >= filters.minAgeMin * 60;
        if (lpOk && ageOk && row.launchFarm) hiddenFarmsCount++;

        const ev = evaluateRadarFilter(row, filters, nowSec);
        if (ev.match) matching.push(row);
        else if (ev.missingData) missingDataCount++;
      }

      matching.sort((a, b) => b.block - a.block || (b.token > a.token ? 1 : b.token < a.token ? -1 : 0));
      const afterCursor = before
        ? matching.filter((r) => r.block < before.block || (r.block === before.block && r.token < before.token.toLowerCase()))
        : matching;
      const hasMore = afterCursor.length > limit;
      const items = afterCursor.slice(0, limit).map((x) => ({ ...x, forcedHighs: [...x.forcedHighs] }));
      const last = items.length > 0 ? items[items.length - 1] : null;
      const nextCursor: RadarCursor | null = hasMore && last ? { block: last.block, token: last.token } : null;
      return {
        items,
        hasMore,
        nextCursor,
        totalMatching: matching.length,
        hiddenFarmsCount,
        missingDataCount,
        total24h: all24h.length,
      };
    },

    // Stage 3 D1: Operators
    async getFirstFunder(wallet) {
      const hit = firstFunders.get(wallet.toLowerCase());
      return hit ? { ...hit } : null;
    },
    async putFirstFunder(rec) {
      firstFunders.set(rec.wallet.toLowerCase(), {
        ...rec,
        wallet: rec.wallet.toLowerCase(),
        funder: rec.funder ? rec.funder.toLowerCase() : null,
        txHash: rec.txHash ? rec.txHash.toLowerCase() : null,
      });
    },
    async listFirstFunders(wallets) {
      if (!wallets) return [...firstFunders.values()].map((x) => ({ ...x }));
      const out: FirstFunderRecord[] = [];
      for (const w of wallets) {
        const hit = firstFunders.get(w.toLowerCase());
        if (hit) out.push({ ...hit });
      }
      return out;
    },
    async putOperatorLinks(links) {
      for (const l of links) operatorLinks.set(l.linkKey, { ...l });
    },
    async listOperatorLinks() {
      return [...operatorLinks.values()].map((x) => ({ ...x }));
    },
    async saveOperatorGroups(groups, aliases) {
      operatorGroups.clear();
      for (const g of groups) {
        operatorGroups.set(g.id, {
          ...g,
          aliases: [...g.aliases],
          wallets: [...g.wallets],
          links: g.links.map((l) => ({ ...l })),
          tokens: g.tokens.map((t) => ({ ...t })),
        });
      }
      for (const [k, v] of aliases) operatorAliases.set(k, v);
    },
    async getOperatorGroup(idOrAlias) {
      const norm = normalizeOperatorId(idOrAlias);
      const direct = operatorGroups.get(norm);
      if (direct) return direct;
      const canonical = operatorAliases.get(norm);
      return canonical ? (operatorGroups.get(canonical) ?? null) : null;
    },
    async listOperatorGroups() {
      return [...operatorGroups.values()];
    },
    async listOperatorAliases() {
      return new Map(operatorAliases);
    },
    async listCreatorLaunchesForOperators(creators) {
      const filter = creators ? new Set(creators.map((c) => c.toLowerCase())) : null;
      const diedSet = new Set<string>();
      const emptiedSet = new Set<string>();
      for (const ev of tokenEvents.values()) {
        if (ev.type === 'died') diedSet.add(ev.token.toLowerCase());
        if (ev.type === 'liquidity_drop') {
          const drop = Number((ev.data as { dropPct?: unknown })?.dropPct ?? 0);
          if (drop >= 95) emptiedSet.add(ev.token.toLowerCase());
        }
      }
      const byToken = new Map<string, CreatorLaunchInfo>();
      for (const opL of operatorCreatorLaunches.values()) {
        if (!opL.creator) continue;
        if (filter && !filter.has(opL.creator.toLowerCase())) continue;
        const tok = opL.token.toLowerCase();
        byToken.set(tok, {
          ...opL,
          token: tok,
          creator: opL.creator.toLowerCase(),
          hasDiedEvent: Boolean(opL.hasDiedEvent || diedSet.has(tok)),
          hasEmptiedEvent: Boolean(opL.hasEmptiedEvent || emptiedSet.has(tok)),
        });
      }
      for (const r of radarLaunches.values()) {
        if (!r.creator) continue;
        if (filter && !filter.has(r.creator.toLowerCase())) continue;
        const tok = r.token.toLowerCase();
        const prev = byToken.get(tok);
        byToken.set(tok, {
          token: tok,
          symbol: r.symbol || prev?.symbol || short(tok),
          launchpad: r.launchpad,
          creator: r.creator.toLowerCase(),
          block: r.block,
          timestamp: r.timestamp,
          score: r.score,
          band: r.band,
          liquidityUsd: r.liquidityUsd ?? prev?.liquidityUsd ?? null,
          quoteLiquidityUsd: r.quoteLiquidityUsd ?? prev?.quoteLiquidityUsd ?? null,
          hasDiedEvent: Boolean(diedSet.has(tok) || prev?.hasDiedEvent),
          hasEmptiedEvent: Boolean(emptiedSet.has(tok) || prev?.hasEmptiedEvent),
        });
      }
      return [...byToken.values()];
    },
    async upsertOperatorTraceJob(job) {
      const k = job.rootWallet.toLowerCase();
      const prev = operatorTraceJobs.get(k);
      operatorTraceJobs.set(k, {
        ...job,
        rootWallet: k,
        nextWallet: job.nextWallet.toLowerCase(),
        createdAt: prev?.createdAt ?? job.createdAt ?? job.updatedAt,
      });
    },
    async listRunningOperatorTraceJobs() {
      return [...operatorTraceJobs.values()]
        .filter((j) => j.status === 'running' || j.status === 'queued')
        .sort((a, b) => {
          const sa = a.status === 'running' ? 0 : 1;
          const sb = b.status === 'running' ? 0 : 1;
          if (sa !== sb) return sa - sb;
          const ca = a.createdAt ?? a.updatedAt;
          const cb = b.createdAt ?? b.updatedAt;
          if (ca !== cb) return ca - cb;
          return a.rootWallet.localeCompare(b.rootWallet);
        })
        .map((j) => ({ ...j }));
    },
    async listAllOperatorTraceJobs() {
      return [...operatorTraceJobs.values()].map((j) => ({ ...j }));
    },
    async getOperatorTraceJob(rootWallet) {
      const hit = operatorTraceJobs.get(rootWallet.toLowerCase());
      return hit ? { ...hit } : null;
    },
    async upsertOperatorCreatorLaunches(launches) {
      for (const l of launches) {
        const tok = l.token.toLowerCase();
        const prev = operatorCreatorLaunches.get(tok);
        operatorCreatorLaunches.set(tok, {
          ...prev,
          ...l,
          token: tok,
          creator: l.creator.toLowerCase(),
          symbol: l.symbol || prev?.symbol || short(tok),
          liquidityUsd: l.liquidityUsd ?? prev?.liquidityUsd ?? null,
          quoteLiquidityUsd: l.quoteLiquidityUsd ?? prev?.quoteLiquidityUsd ?? null,
          hasDiedEvent: Boolean(l.hasDiedEvent || prev?.hasDiedEvent),
          hasEmptiedEvent: Boolean(l.hasEmptiedEvent || prev?.hasEmptiedEvent),
        });
      }
    },
    async listCreatorTokensFirstScannedSince(creators, sinceSec) {
      if (!creators.length) return [];
      const creatorSet = new Set(creators.map((c) => c.toLowerCase()));
      const tokenToCreator = new Map<string, string>();
      for (const r of radarLaunches.values()) {
        const cr = r.creator.toLowerCase();
        if (creatorSet.has(cr)) tokenToCreator.set(r.token.toLowerCase(), cr);
      }
      for (const l of operatorCreatorLaunches.values()) {
        const cr = l.creator.toLowerCase();
        if (creatorSet.has(cr)) tokenToCreator.set(l.token.toLowerCase(), cr);
      }
      for (const w of watchedTokens.values()) {
        const cr = w.creator?.toLowerCase();
        if (cr && creatorSet.has(cr)) tokenToCreator.set(w.token.toLowerCase(), cr);
      }
      for (const [tok, snap] of reportSnapshots) {
        const cr = snap.report.token?.creator?.toLowerCase();
        if (cr && creatorSet.has(cr)) tokenToCreator.set(tok.toLowerCase(), cr);
      }
      const firstScanMsByToken = new Map<string, number>();
      for (const s of scans) {
        const k = s.address.toLowerCase();
        const prev = firstScanMsByToken.get(k);
        if (prev === undefined || s.at < prev) firstScanMsByToken.set(k, s.at);
      }
      const out: Array<{ creator: string; token: string; firstAt: number }> = [];
      for (const [tok, cr] of tokenToCreator) {
        let firstAt: number | null = null;
        const fsRec = firstScores.get(tok);
        if (fsRec) firstAt = fsRec.scoredAt;
        else if (firstScanMsByToken.has(tok)) firstAt = Math.floor(firstScanMsByToken.get(tok)! / 1000);
        else if (reportSnapshots.has(tok)) firstAt = Math.floor(reportSnapshots.get(tok)!.updatedAt / 1000);
        if (firstAt !== null && firstAt >= sinceSec) {
          out.push({ creator: cr, token: tok, firstAt });
        }
      }
      out.sort((a, b) => b.firstAt - a.firstAt || a.token.localeCompare(b.token));
      return out.slice(0, 100).map(({ creator, token }) => ({ creator, token }));
    },

    async loadTrackRecordPendingBatch(opts): Promise<TrackRecordBatchBundle> {
      const cut = Math.floor(opts.cutoffSec);
      const nowSec = Math.floor(opts.nowSec);
      const watchReadyLimit =
        opts.watch24LastBlockTs !== null && Number.isFinite(opts.watch24LastBlockTs)
          ? Math.floor(opts.watch24LastBlockTs) - 120
          : null;
      const cap = Math.max(1, Math.min(500, Math.trunc(opts.limit)));
      const excl = opts.excludeToken ? opts.excludeToken.toLowerCase() : null;

      const isReady = (fs: FirstScoreRecord): boolean => {
        if (fs.scoredAt > cut) return false;
        const tok = fs.token.toLowerCase();
        const w = watchedTokens.get(tok) ?? null;
        const r = radarLaunches.get(tok) ?? null;
        const o = operatorCreatorLaunches.get(tok) ?? null;
        const createdAt = w?.createdAt ?? r?.timestamp ?? o?.timestamp ?? null;
        if (createdAt !== null && fs.scoredAt - createdAt > 3_600) return true;
        if (!w || !w.watchedFromLaunch || w.watchUntil === null) return true;
        if (w.stateJson.includes('"gapStopped":{') || w.stateJson.includes('"dataStopped":{')) return true;
        if (w.watchUntil > nowSec) return false;
        return watchReadyLimit !== null && w.watchUntil <= watchReadyLimit;
      };

      const readyPending: FirstScoreRecord[] = [];
      let waitingCount = 0;
      for (const fs of firstScores.values()) {
        const tok = fs.token.toLowerCase();
        if (excl && tok === excl) continue;
        if (tokenOutcomes.has(tok)) continue;
        if (!((fs.band === 'low' || fs.band === 'caution' || fs.band === 'high') && fs.score !== null)) continue;
        if (isReady(fs)) readyPending.push(fs);
        else waitingCount++;
      }
      readyPending.sort((a, b) => a.scoredAt - b.scoredAt || a.token.localeCompare(b.token));

      const readyPendingBeforeBatch = readyPending.length;
      if (readyPendingBeforeBatch === 0) {
        return {
          tokens: [],
          eventsByToken: new Map(),
          gaps: [],
          operatorGroups: [],
          readyPendingBeforeBatch: 0,
          waitingCount,
        };
      }

      const slice = readyPending.slice(0, cap);
      const batchSet = new Set(slice.map((fs) => fs.token.toLowerCase()));

      const firstScanByToken = new Map<string, ScanRow>();
      for (const s of scans) {
        const tok = s.address.toLowerCase();
        if (!batchSet.has(tok)) continue;
        const prev = firstScanByToken.get(tok);
        if (!prev || s.at < prev.at) firstScanByToken.set(tok, s);
      }

      let minStartBlock: number | null = null;
      let maxEndBlock: number | null = null;
      let minCreatedAt: number | null = null;
      let maxWatchEndAt: number | null = null;
      let hasCreator = false;

      const tokens: TrackRecordSourceToken[] = slice.map((fs) => {
        const tok = fs.token.toLowerCase();
        const w = watchedTokens.get(tok) ?? null;
        const r = radarLaunches.get(tok) ?? null;
        const o = operatorCreatorLaunches.get(tok) ?? null;
        const sc = firstScanByToken.get(tok) ?? null;
        const fb = firstBuyers.get(tok)?.data ?? null;
        const rawLp = w?.launchpad ?? r?.launchpad ?? o?.launchpad ?? sc?.launchpad ?? null;
        const lp: Launchpad | null =
          rawLp === 'montra' || rawLp === 'ascend' || rawLp === 'eleos' ? rawLp : null;
        const creator = (w?.creator ?? (r?.creator || null) ?? (o?.creator || null))?.toLowerCase() ?? null;
        const createdBlock = w?.createdBlock ?? r?.block ?? o?.block ?? null;
        const createdAt = w?.createdAt ?? r?.timestamp ?? o?.timestamp ?? null;
        const watchUntil = w?.watchUntil ?? null;

        if (creator) hasCreator = true;
        const spanSec =
          createdAt !== null && watchUntil !== null && watchUntil > createdAt
            ? watchUntil - createdAt
            : 86_400;
        if (createdBlock !== null) {
          const endBlk = createdBlock + Math.ceil(spanSec / BLOCK_TIME_S);
          if (minStartBlock === null || createdBlock < minStartBlock) minStartBlock = createdBlock;
          if (maxEndBlock === null || endBlk > maxEndBlock) maxEndBlock = endBlk;
        } else if (createdAt !== null) {
          const endAt = (watchUntil ?? createdAt + 86_400) + 3_600;
          if (minCreatedAt === null || createdAt < minCreatedAt) minCreatedAt = createdAt;
          if (maxWatchEndAt === null || endAt > maxWatchEndAt) maxWatchEndAt = endAt;
        }

        return {
          firstScore: {
            ...fs,
            token: tok,
            checks: fs.checks.map((c) => ({ ...c })),
            forcedRules: fs.forcedRules.map((f) => ({ ...f })),
          },
          symbol: w?.symbol || r?.symbol || o?.symbol || sc?.symbol || short(tok),
          launchpad: lp,
          creator,
          createdBlock,
          createdAt,
          watchUntil,
          watchedFromLaunch: Boolean(w?.watchedFromLaunch),
          watchedStateJson: w?.stateJson ?? null,
          radarLaunchFarm: Boolean(r?.launchFarm),
          firstBuyers: fb,
        };
      });

      const eventsByToken = new Map<string, TokenEvent[]>();
      for (const ev of tokenEvents.values()) {
        const tok = ev.token.toLowerCase();
        if (!batchSet.has(tok)) continue;
        const relevant =
          ev.type === 'died' ||
          ev.type === 'liquidity_drop' ||
          ev.type === 'creator_sell' ||
          (ev.type === 'top10_sell' && typeof ev.data?.seller === 'string' && ev.data.seller.length > 0);
        if (!relevant) continue;
        const arr = eventsByToken.get(tok);
        if (arr) arr.push(ev);
        else eventsByToken.set(tok, [ev]);
      }
      for (const arr of eventsByToken.values()) {
        arr.sort((a, b) => a.eventAt - b.eventAt || a.block - b.block || a.logIndex - b.logIndex);
      }

      const gaps = watchGaps
        .filter((g) => {
          if (minStartBlock !== null && maxEndBlock !== null && g.toBlock >= minStartBlock && g.fromBlock <= maxEndBlock) {
            return true;
          }
          if (minCreatedAt !== null && maxWatchEndAt !== null && g.recordedAt >= minCreatedAt && g.recordedAt <= maxWatchEndAt) {
            return true;
          }
          return false;
        })
        .sort((a, b) => a.fromBlock - b.fromBlock);

      const groups = hasCreator ? [...operatorGroups.values()] : [];

      return { tokens, eventsByToken, gaps, operatorGroups: groups, readyPendingBeforeBatch, waitingCount };
    },

    async insertTokenOutcomes(rows: TokenOutcomeRow[]): Promise<number> {
      let inserted = 0;
      for (const r of rows) {
        const tok = r.token.toLowerCase();
        if (tokenOutcomes.has(tok)) continue;
        tokenOutcomes.set(tok, { ...r, token: tok });
        inserted++;
      }
      return inserted;
    },

    async queryTrackRecordAggregates(opts): Promise<TrackRecordAggregateBundle> {
      const minAt = opts.minScoredAt !== null ? Math.floor(opts.minScoredAt) : null;
      const cut = Math.floor(opts.cutoffSec);
      const nowSec = Math.floor(opts.nowSec);
      const watchReadyLimit =
        opts.watch24LastBlockTs !== null && Number.isFinite(opts.watch24LastBlockTs)
          ? Math.floor(opts.watch24LastBlockTs) - 120
          : null;
      const excl = opts.excludeToken ? opts.excludeToken.toLowerCase() : null;

      const groupMap = new Map<string, TrackRecordAggregateRow>();
      const lowDiedCandidates: TokenOutcomeRow[] = [];
      const highAliveCandidates: TokenOutcomeRow[] = [];
      let decidedTotal = 0;
      let scoredLate = 0;

      for (const r of tokenOutcomes.values()) {
        if (excl && r.token === excl) continue;
        decidedTotal++;
        if (minAt !== null && r.scoredAt < minAt) continue;
        if (r.outcome === 'scored_late') {
          scoredLate++;
          continue;
        }

        const key = `${r.band}|${r.launchpad ?? ''}|${r.launchFarm ? 1 : 0}|${r.scoreVersion}`;
        let g = groupMap.get(key);
        if (!g) {
          g = {
            band: r.band,
            launchpad: r.launchpad,
            launchFarm: r.launchFarm,
            scoreVersion: r.scoreVersion,
            tokens: 0,
            died: 0,
            alive: 0,
            notChecked: 0,
          };
          groupMap.set(key, g);
        }
        g.tokens++;
        if (r.outcome === 'died') g.died++;
        else if (r.outcome === 'alive') g.alive++;
        else g.notChecked++;

        if (r.band === 'low' && r.outcome === 'died') lowDiedCandidates.push(r);
        if (r.band === 'high' && r.outcome === 'alive') highAliveCandidates.push(r);
      }

      const sortMiss = (a: TokenOutcomeRow, b: TokenOutcomeRow) =>
        b.decidedAt - a.decidedAt || b.scoredAt - a.scoredAt || a.token.localeCompare(b.token);

      const toMiss = (r: TokenOutcomeRow): TrackRecordMiss => ({
        token: r.token,
        symbol: r.symbol,
        launchpad: r.launchpad,
        firstScore: r.score,
        band: r.band,
        scoreVersion: r.scoreVersion,
        scoredAt: r.scoredAt,
        reason: r.reason,
      });

      const lowDied = lowDiedCandidates.sort(sortMiss).slice(0, 20).map(toMiss);
      const highAlive = highAliveCandidates.sort(sortMiss).slice(0, 20).map(toMiss);

      let backlog = 0;
      let waiting = 0;
      for (const fs of firstScores.values()) {
        const tok = fs.token.toLowerCase();
        if (excl && tok === excl) continue;
        if (tokenOutcomes.has(tok)) continue;
        if (!((fs.band === 'low' || fs.band === 'caution' || fs.band === 'high') && fs.score !== null)) continue;
        let ready = false;
        if (fs.scoredAt <= cut) {
          const w = watchedTokens.get(tok) ?? null;
          const r = radarLaunches.get(tok) ?? null;
          const o = operatorCreatorLaunches.get(tok) ?? null;
          const createdAt = w?.createdAt ?? r?.timestamp ?? o?.timestamp ?? null;
          if (createdAt !== null && fs.scoredAt - createdAt > 3_600) {
            ready = true;
          } else if (!w || !w.watchedFromLaunch || w.watchUntil === null) {
            ready = true;
          } else if (w.stateJson.includes('"gapStopped":{') || w.stateJson.includes('"dataStopped":{')) {
            ready = true;
          } else if (w.watchUntil <= nowSec && watchReadyLimit !== null && w.watchUntil <= watchReadyLimit) {
            ready = true;
          }
        }
        if (ready) backlog++;
        else waiting++;
      }

      return {
        groups: [...groupMap.values()],
        lowDied,
        highAlive,
        scoredLate,
        decidedTotal,
        backlog,
        waiting,
      };
    },

    async loadWalletProfileData(opts): Promise<WalletProfileDbBundle> {
      const addr = opts.address.toLowerCase();
      const excl = opts.excludeToken ? opts.excludeToken.toLowerCase() : null;
      const normLp = (raw: string | null | undefined): Launchpad | null =>
        raw === 'montra' || raw === 'ascend' || raw === 'eleos' ? raw : null;

      type Acc = {
        token: string;
        symbol: string;
        launchpad: Launchpad | null;
        createdBlock: number | null;
        createdAt: number | null;
        radarLaunchFarm: boolean;
      };
      const byTok = new Map<string, Acc>();
      const mergeLaunch = (
        tokenRaw: string,
        symbol: string | null | undefined,
        lpRaw: string | null | undefined,
        createdBlock: number | null | undefined,
        createdAt: number | null | undefined,
        radarFarm: boolean,
      ) => {
        const tok = tokenRaw.toLowerCase();
        if (excl && tok === excl) return;
        const lp = normLp(lpRaw);
        const cur = byTok.get(tok);
        if (!cur) {
          byTok.set(tok, {
            token: tok,
            symbol: symbol?.trim() || '',
            launchpad: lp,
            createdBlock: createdBlock ?? null,
            createdAt: createdAt ?? null,
            radarLaunchFarm: radarFarm,
          });
        } else {
          if (!cur.symbol && symbol?.trim()) cur.symbol = symbol.trim();
          if (!cur.launchpad && lp) cur.launchpad = lp;
          if (createdBlock !== null && createdBlock !== undefined) {
            cur.createdBlock = cur.createdBlock !== null ? Math.max(cur.createdBlock, createdBlock) : createdBlock;
          }
          if (createdAt !== null && createdAt !== undefined) {
            cur.createdAt = cur.createdAt !== null ? Math.max(cur.createdAt, createdAt) : createdAt;
          }
          if (radarFarm) cur.radarLaunchFarm = true;
        }
      };

      for (const w of watchedTokens.values()) {
        if (w.creator?.toLowerCase() === addr) {
          mergeLaunch(w.token, w.symbol, w.launchpad, w.createdBlock, w.createdAt, false);
        }
      }
      for (const r of radarLaunches.values()) {
        if (r.creator?.toLowerCase() === addr) {
          mergeLaunch(r.token, r.symbol, r.launchpad, r.block, r.timestamp, Boolean(r.launchFarm));
        }
      }
      for (const o of operatorCreatorLaunches.values()) {
        if (o.creator?.toLowerCase() === addr) {
          mergeLaunch(o.token, o.symbol, o.launchpad, o.block, o.timestamp, false);
        }
      }
      for (const snap of reportSnapshots.values()) {
        const tokMeta = snap.report?.token;
        if (tokMeta?.creator?.toLowerCase() === addr) {
          mergeLaunch(
            tokMeta.address,
            tokMeta.symbol,
            tokMeta.launchpad,
            tokMeta.createdBlock,
            tokMeta.createdAtTs,
            false,
          );
        }
      }

      const launches: WalletProfileLaunchDbRow[] = [...byTok.values()].map((d) => {
        const fs = firstScores.get(d.token) ?? null;
        const out = tokenOutcomes.get(d.token) ?? null;
        return {
          token: d.token,
          symbol: d.symbol || out?.symbol || short(d.token),
          launchpad: d.launchpad ?? out?.launchpad ?? null,
          createdBlock: d.createdBlock,
          createdAt: d.createdAt ?? out?.createdAt ?? null,
          radarLaunchFarm: d.radarLaunchFarm,
          firstScore: fs?.score ?? null,
          firstBand: fs?.band ?? null,
          firstScoredAt: fs?.scoredAt ?? null,
          scoreVersion: fs?.scoreVersion ?? null,
          outcome: out?.outcome ?? null,
          outcomeReason: out?.reason ?? null,
          outcomeLaunchFarm: Boolean(out?.launchFarm),
        };
      });

      launches.sort(
        (a, b) =>
          (b.createdAt ?? b.firstScoredAt ?? 0) - (a.createdAt ?? a.firstScoredAt ?? 0) ||
          (b.createdBlock ?? 0) - (a.createdBlock ?? 0) ||
          a.token.localeCompare(b.token),
      );

      const firstFunder = firstFunders.get(addr) ? { ...firstFunders.get(addr)! } : null;
      const directFundedLinks: OperatorLink[] = [];
      const sharedFunderLinks: OperatorLink[] = [];
      const viaSuffix = ` via ${addr}`;
      for (const lnk of operatorLinks.values()) {
        if (lnk.rule === 'money_chain' && lnk.fromWallet.toLowerCase() === addr) {
          directFundedLinks.push({ ...lnk });
        } else if (lnk.rule === 'shared_funder' && lnk.secondSignal?.toLowerCase().endsWith(viaSuffix)) {
          sharedFunderLinks.push({ ...lnk });
        }
      }
      directFundedLinks.sort((a, b) => b.block - a.block || a.linkKey.localeCompare(b.linkKey));
      sharedFunderLinks.sort((a, b) => b.block - a.block || a.linkKey.localeCompare(b.linkKey));

      const fundedByMeRecords: FirstFunderRecord[] = [];
      for (const ff of firstFunders.values()) {
        if (ff.funder?.toLowerCase() === addr) fundedByMeRecords.push({ ...ff });
      }

      const fundedSet = new Set<string>();
      for (const l of directFundedLinks) fundedSet.add(l.toWallet.toLowerCase());
      for (const l of sharedFunderLinks) {
        fundedSet.add(l.fromWallet.toLowerCase());
        fundedSet.add(l.toWallet.toLowerCase());
      }
      fundedSet.delete(addr);

      const fundedCreatorLaunchCounts = new Map<string, number>();
      if (fundedSet.size > 0) {
        const toksByCreator = new Map<string, Set<string>>();
        const addC = (crRaw: string | null | undefined, tokRaw: string) => {
          if (!crRaw) return;
          const cr = crRaw.toLowerCase();
          if (!fundedSet.has(cr)) return;
          const tok = tokRaw.toLowerCase();
          if (excl && tok === excl) return;
          let set = toksByCreator.get(cr);
          if (!set) { set = new Set(); toksByCreator.set(cr, set); }
          set.add(tok);
        };
        for (const w of watchedTokens.values()) addC(w.creator, w.token);
        for (const r of radarLaunches.values()) addC(r.creator, r.token);
        for (const o of operatorCreatorLaunches.values()) addC(o.creator, o.token);
        for (const [cr, set] of toksByCreator) fundedCreatorLaunchCounts.set(cr, set.size);
      }

      const earlyBuys: WalletEarlyBuy[] = [];
      for (const [tok, entry] of firstBuyers) {
        if (excl && tok === excl) continue;
        const parsed = entry.data;
        if (!parsed || !Array.isArray(parsed.buyers)) continue;
        const b = parsed.buyers.find((x) => typeof x?.wallet === 'string' && x.wallet.toLowerCase() === addr);
        if (!b) continue;
        earlyBuys.push({
          token: tok,
          symbol: parsed.symbol || short(tok),
          launchpad: normLp(parsed.launchpad),
          launchedAt: typeof parsed.createdAtTs === 'number' && Number.isFinite(parsed.createdAtTs) ? parsed.createdAtTs : null,
          rank: Number(b.rank),
          blocksAfterLaunch: Number(b.blocksAfterLaunch ?? 0),
          firstBuyBlock: Number(b.firstBuyBlock ?? 0),
          firstBuyTx: String(b.firstBuyTx ?? ''),
          pctSupply: Number(b.pctSupply ?? 0),
          buyCount: Number(b.buyCount ?? 1),
          tags: Array.isArray(b.tags) ? [...b.tags] : [],
          status: b.status,
          pctLeft: typeof b.pctLeft === 'number' && Number.isFinite(b.pctLeft) ? b.pctLeft : null,
          soldPct: typeof b.soldPct === 'number' && Number.isFinite(b.soldPct) ? b.soldPct : null,
          movedPct: typeof b.movedPct === 'number' && Number.isFinite(b.movedPct) ? b.movedPct : null,
        });
      }
      earlyBuys.sort(
        (a, b) =>
          (b.launchedAt ?? 0) - (a.launchedAt ?? 0) ||
          b.firstBuyBlock - a.firstBuyBlock ||
          a.token.localeCompare(b.token),
      );

      const radarFarmMarked = launches.some((l) => l.radarLaunchFarm || l.outcomeLaunchFarm);

      return {
        launches,
        radarFarmMarked,
        firstFunder,
        directFundedLinks,
        fundedByMeRecords,
        sharedFunderLinks,
        fundedCreatorLaunchCounts,
        operatorGroups: [...operatorGroups.values()],
        earlyBuys,
      };
    },

    async prune(nowMs) {
      const nowSec = Math.floor(nowMs / 1000);
      const minMinute = Math.floor(nowMs / 60_000) - 120;
      for (const [k, v] of hits) if (v.minute < minMinute) hits.delete(k);
      const minNonceSec = nowSec - 600;
      for (const [k, v] of nonces) if (v < minNonceSec) nonces.delete(k);
      const minSumMs = nowMs - 24 * 3600 * 1000;
      for (const [k, v] of summaries) if (v.at < minSumMs) summaries.delete(k);
      const minHour = Math.floor(nowSec / 3600) * 3600 - 48 * 3600;
      for (const [k, v] of launchCounts) if (v.hour < minHour) launchCounts.delete(k);
      const minDay = utcDay(nowMs - 2 * 86_400 * 1000);
      for (const [k, v] of creatorCounts) if (v.day < minDay) creatorCounts.delete(k);
      for (const [k, v] of creatorHourCounts) if (v.hour < minHour) creatorHourCounts.delete(k);
      const minEventSec = nowSec - 30 * 86_400;
      for (const [k, v] of tokenEvents) if (v.eventAt < minEventSec) tokenEvents.delete(k);
      const minWatchedUntil = nowSec - 7 * 86_400;
      for (const [k, v] of watchedTokens) {
        if (v.watchUntil < nowSec && v.stateJson.includes('"creator1hForcedFired":true')) {
          try {
            const st = JSON.parse(v.stateJson) as Record<string, unknown>;
            if (st.pools !== undefined || st.liveBalances !== undefined || st.recentBuys !== undefined) {
              const compact: Record<string, unknown> = {
                creator1hSoldWei: st.creator1hSoldWei ?? '0',
                creator1hSoldPct: st.creator1hSoldPct ?? 0,
                creator1hTxHashes: Array.isArray(st.creator1hTxHashes) ? st.creator1hTxHashes.slice(0, 20) : [],
                creator1hForcedFired: true,
              };
              if (st.creator1hRescoreNeeded === true) compact.creator1hRescoreNeeded = true;
              v.stateJson = JSON.stringify(compact);
            }
          } catch { /* keep as-is */ }
        }
        if (v.watchUntil < minWatchedUntil && !v.stateJson.includes('"creator1hForcedFired":true')) {
          watchedTokens.delete(k);
        }
      }
      const minGapSec = nowSec - 7 * 86_400;
      for (let i = watchGaps.length - 1; i >= 0; i--) if (watchGaps[i].recordedAt < minGapSec) watchGaps.splice(i, 1);
      const minFbSec = nowSec - FIRST_BUYERS_TTL_SEC;
      for (const [k, v] of firstBuyers) if (v.updatedAt < minFbSec) firstBuyers.delete(k);
      if (firstBuyers.size > FIRST_BUYERS_MAX_ROWS) {
        const oldest = [...firstBuyers.entries()]
          .sort((a, b) => a[1].updatedAt - b[1].updatedAt)
          .slice(0, firstBuyers.size - FIRST_BUYERS_MAX_ROWS);
        for (const [k] of oldest) firstBuyers.delete(k);
      }
      const minRadarSec = nowSec - 48 * 3600;
      for (const [k, v] of radarLaunches) if (v.timestamp < minRadarSec) radarLaunches.delete(k);
      trimSnapshots(nowMs, CURRENT_SCORE_VERSION);
    },
    async close() {},
  };
}
