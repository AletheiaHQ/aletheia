import type { AppStore, CountRow, CreatorRow, PulseBatch, PulseScan, ScanRow } from '../types';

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
  const nonces = new Map<string, number>();
  const watchlists = new Map<string, string[]>();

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
      scans.push({ ...row, source: row.source ?? 'user' });
      if (scans.length > 20_000) scans.splice(0, scans.length - 10_000);
    },
    async scansSince(at) {
      return scans.filter((s) => s.source === 'user' && s.at >= at).length;
    },
    async recent(n) {
      return [...scans].filter((s) => s.source === 'user').sort((a, b) => b.at - a.at).slice(0, n);
    },
    async lastScan(address) {
      const a = address.toLowerCase();
      for (let i = scans.length - 1; i >= 0; i--) {
        if (scans[i].address.toLowerCase() === a) return scans[i];
      }
      return null;
    },
    async ping() { return true; },

    async getState(k) { return state.get(k) ?? null; },
    async setState(k, v) { state.set(k, v); },
    async recordPulseBatch(batch: PulseBatch) {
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
      state.set('last_block', batch.lastBlock);
      if (batch.since !== undefined && !state.has('since')) state.set('since', batch.since);
    },
    async counts(sinceHour) {
      return [...launchCounts.values()].filter((c) => c.hour >= sinceHour);
    },
    async pulseScansSince(at): Promise<PulseScan[]> {
      return [...scans]
        .filter((s) => s.at >= at)
        .sort((a, b) => b.at - a.at)
        .slice(0, 5000)
        .map((s) => ({
          address: s.address,
          symbol: s.symbol,
          score: s.score,
          band: s.band,
          launchpad: s.launchpad ?? null,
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
    },
    async close() {},
  };
}
