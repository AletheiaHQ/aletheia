import type { ScanReport } from '../../src/lib/types';
import { CURRENT_SCORE_VERSION } from '../../src/scan/config';
import { isReportComplete } from '../../src/scan/score';
import {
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
      trimSnapshots(nowMs, CURRENT_SCORE_VERSION);
    },
    async close() {},
  };
}
