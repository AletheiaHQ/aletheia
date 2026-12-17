// Watchlist snapshot alerts: free for every visitor while the site is open.
import type { Band, ScanReport } from '../lib/types';

export interface Snap {
  liquidityUsd: number | null;
  liqSource?: 'chain' | 'dex' | null;
  band: Band | null;
  scoreVersion?: number | null;
  creatorBalance: bigint | null;
  supply: bigint | null;
  /** True ONLY while the 24 h live watcher is actively running for this token (suppresses duplicate liquidity/creator snapshot alerts). */
  liveWatchRunning?: boolean;
  /** @deprecated Alias kept for existing callers; prefer liveWatchRunning. */
  hasLiveTimeline?: boolean;
}
export interface Alert { kind: 'liquidity' | 'band' | 'creator'; text: string; tone: 'low' | 'caution' | 'high' }

/** True only when the token's 24 h live watch is actively running (based on watchUntil timestamp, never check text). */
export function isLiveWatchRunning(r: Pick<ScanReport, 'checks'>, nowSec = Math.floor(Date.now() / 1000)): boolean {
  const live = r.checks.find((c) => c.id === 'live');
  return typeof live?.watchUntil === 'number' && Number.isFinite(live.watchUntil) && nowSec < live.watchUntil;
}

const RANK: Record<Band, number> = { low: 0, caution: 1, high: 2 };
const NAME: Record<Band, string> = { low: 'low risk', caution: 'caution', high: 'high risk' };

/** What changed between two looks at one token that is worth telling someone about. */
export function diffSnapshot(prev: Snap, next: Snap): Alert[] {
  const out: Alert[] = [];
  const suppressLiveDupes = Boolean(next.liveWatchRunning ?? next.hasLiveTimeline);
  // A7: compare liquidity only when both measurements come from the same source
  const sameLiqSource = (prev.liqSource ?? null) === (next.liqSource ?? null);
  if (!suppressLiveDupes && sameLiqSource && prev.liquidityUsd !== null && next.liquidityUsd !== null && prev.liquidityUsd > 0) {
    const drop = (prev.liquidityUsd - next.liquidityUsd) / prev.liquidityUsd;
    if (drop >= 0.3) out.push({ kind: 'liquidity', text: `liquidity down ${Math.round(drop * 100)}%`, tone: 'high' });
  }
  // A7: never raise a band-change alert across a scoreVersion change
  const sameVersion = (prev.scoreVersion ?? null) === (next.scoreVersion ?? null);
  if (sameVersion && prev.band && next.band && prev.band !== next.band) {
    out.push({ kind: 'band', text: `now ${NAME[next.band]} (was ${NAME[prev.band]})`, tone: RANK[next.band] > RANK[prev.band] ? 'high' : 'low' });
  }
  if (!suppressLiveDupes && prev.creatorBalance !== null && next.creatorBalance !== null && next.supply && next.supply > 0n) {
    const sold = prev.creatorBalance - next.creatorBalance;
    // 1% of supply or more, in basis points to stay in bigint
    if (sold * 10000n >= next.supply * 100n) out.push({ kind: 'creator', text: `creator sold ${(Number((sold * 10000n) / next.supply) / 100).toFixed(1)}% of supply`, tone: 'caution' });
  }
  return out;
}

export interface AlertsOpts { intervalMs?: number; minGapMs?: number; now?: () => number }

/**
 * Looks at each watched token every `intervalMs` (skipped while the tab is hidden) and reports changes.
 * At most one alert is passed on per `minGapMs`; the rest wait for the next round. Returns a stop function.
 */
export function startAlerts(tokens: () => string[], snapshot: (t: string) => Promise<Snap | null>, onAlert: (token: string, a: Alert) => void, opts: AlertsOpts = {}) {
  const { intervalMs = 60_000, minGapMs = 60_000, now = Date.now } = opts;
  const last = new Map<string, Snap>();
  const queue: [string, Alert][] = [];
  let lastShown = -Infinity, busy = false, stopped = false;
  const flush = () => { if (!stopped && queue.length && now() - lastShown >= minGapMs) { const [t, a] = queue.shift()!; lastShown = now(); onAlert(t, a); } };
  async function round() {
    if (stopped || busy || (typeof document !== 'undefined' && document.hidden)) return;
    busy = true;
    try {
      for (const t of tokens()) {
        if (stopped) return;
        const s = await snapshot(t).catch(() => null);
        if (stopped) return;
        if (!s) continue;
        const p = last.get(t);
        if (p) for (const a of diffSnapshot(p, s)) queue.push([t, a]);
        last.set(t, s);
      }
    } finally { busy = false; }
    if (!stopped) flush();
  }
  void round();
  const id = setInterval(round, intervalMs);
  const fl = setInterval(flush, Math.min(minGapMs, 15_000));
  return () => { stopped = true; clearInterval(id); clearInterval(fl); };
}
