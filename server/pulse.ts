import type { Launchpad, PulseData } from '../src/lib/types';
import { BLOCK_TIME_S } from '../src/chain/launchpads';
import type { ChainLaunch, CountRow, CreatorRow, PulseScan } from './types';

export const MIN_SCANNED = 20;
const PADS: Launchpad[] = ['montra', 'ascend', 'eleos'];
const HOUR = 3600;

export function bucketLaunches(launches: ChainLaunch[], head: number, headTs: number): { counts: CountRow[]; creators: CreatorRow[] } {
  const counts = new Map<string, CountRow>();
  const creators = new Map<string, CreatorRow>();
  for (const l of [...launches].sort((a, b) => a.block - b.block)) {
    const hour = Math.floor((headTs - (head - l.block) * BLOCK_TIME_S) / HOUR) * HOUR;
    const ck = `${hour}:${l.launchpad}`;
    const c = counts.get(ck) ?? { hour, launchpad: l.launchpad, n: 0 };
    c.n++;
    counts.set(ck, c);
    if (l.creator && l.token) {
      const crk = `${l.creator}:${l.launchpad}`;
      const r = creators.get(crk) ?? { creator: l.creator, launchpad: l.launchpad, last_token: l.token, n: 0 };
      r.n++;
      r.last_token = l.token;
      creators.set(crk, r);
    }
  }
  return { counts: [...counts.values()], creators: [...creators.values()] };
}

export function groupCreatorsByDay(launches: ChainLaunch[], head: number, headTs: number): { day: string; rows: CreatorRow[] }[] {
  const byDay = new Map<string, ChainLaunch[]>();
  for (const l of launches) {
    if (!l.creator || !l.token) continue;
    const sec = headTs - (head - l.block) * BLOCK_TIME_S;
    const d = new Date(sec * 1000).toISOString().slice(0, 10);
    const list = byDay.get(d);
    if (list) list.push(l); else byDay.set(d, [l]);
  }
  return [...byDay.entries()].map(([day, ls]) => ({ day, rows: bucketLaunches(ls, head, headTs).creators }));
}

export function buildPulse(counts: CountRow[], scans: PulseScan[], busiest: CreatorRow | null, since: number | null, nowSec: number): PulseData {
  const thisHour = Math.floor(nowSec / HOUR) * HOUR;
  const first = thisHour - 23 * HOUR;
  const hours = Array.from({ length: 24 }, (_, i) => ({ hour: first + i * HOUR, launches: 0, low: 0, caution: 0, high: 0 }));
  const byLp = new Map(PADS.map((p) => [p, { launchpad: p, launches: 0, low: 0, caution: 0, high: 0 }]));

  for (const c of counts) {
    const i = (c.hour - first) / HOUR;
    if (i < 0 || i > 23) continue;
    hours[i].launches += c.n;
    byLp.get(c.launchpad)!.launches += c.n;
  }

  const seen = new Set<string>();
  const latest: PulseScan[] = [];
  for (const s of [...scans].sort((a, b) => b.at - a.at)) {
    if (!seen.has(s.address) && s.at / 1000 >= first) {
      seen.add(s.address);
      latest.push(s);
    }
  }
  const scored = latest.filter((s) => s.band === 'low' || s.band === 'caution' || s.band === 'high');
  for (const s of scored) {
    const b = s.band as 'low' | 'caution' | 'high';
    const i = Math.floor((s.at / 1000 - first) / HOUR);
    if (i >= 0 && i < 24) hours[i][b]++;
    const lp = byLp.get(s.launchpad as Launchpad);
    if (lp) lp[b]++;
  }

  const split = { low: 0, caution: 0, high: 0 };
  for (const s of scored) split[s.band as 'low' | 'caution' | 'high']++;

  const cleanest = scored
    .filter((s) => s.score !== null)
    .sort((a, b) => a.score! - b.score! || b.at - a.at)
    .slice(0, 5)
    .map((s) => ({
      address: s.address,
      symbol: s.symbol,
      launchpad: (PADS as string[]).includes(s.launchpad ?? '') ? (s.launchpad as Launchpad) : null,
      score: s.score!,
    }));

  return {
    hours,
    launches24h: hours.reduce((a, h) => a + h.launches, 0),
    scanned: scored.length,
    split: scored.length >= MIN_SCANNED ? split : null,
    byLaunchpad: [...byLp.values()],
    cleanest,
    busiestCreator: busiest && busiest.n > 1 ? { address: busiest.creator, launches: busiest.n, launchpad: busiest.launchpad, lastToken: busiest.last_token } : null,
    countingSince: since !== null && since > first ? since : null,
  };
}
