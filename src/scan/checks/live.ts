// Stage 2 C2.2 & C2.3: Live behaviour check (#7, weight 5%) and Creator first-hour dump Forced HIGH.
// Built strictly from the server engine's stored 24 h events and watched_tokens state.
import type { CheckResult, ForcedHigh, TokenEvent } from '../../lib/types';
import { LIVE } from '../config';

export interface LiveCheckInput {
  /** False on browser-side scans without the server (shows "not read", never makes scan PARTIAL). */
  available: boolean;
  watchedFromLaunch: boolean;
  watchStartAt: number | null;
  watchUntilAt: number | null;
  stoppedGap?: { fromBlock: number; toBlock: number; reason: string } | null;
  events: TokenEvent[];
  nowSec: number;
  /** Exact cumulative creator sold % within the first 60 min after launch block (from watched_tokens state). */
  creator1hSoldPct?: number;
  /** Transaction hashes of creator sells inside the first 60 min. */
  creator1hTxHashes?: string[];
}

function fmtPct(pct: number): string {
  const r = Math.round(pct * 10) / 10;
  return Number.isInteger(r) ? String(r) : r.toFixed(1);
}

/** Evaluates check #7 (`live`, weight 5%). Never sets `incomplete: true` so unwatched/early/browser scans stay non-PARTIAL. */
export function evaluateLiveCheck(input: LiveCheckInput): CheckResult {
  if (!input.available) {
    return {
      id: 'live',
      level: 'unknown',
      value: 'not read',
      evidence: ['Live 24 h behaviour is read on the server engine.'],
    };
  }
  if (!input.watchedFromLaunch) {
    return {
      id: 'live',
      level: 'unknown',
      value: 'not watched from launch',
      evidence: ['Launched before the 24 h watcher started or outside Montra, Ascend and Eleos.'],
    };
  }
  if (input.stoppedGap) {
    return {
      id: 'live',
      level: 'unknown',
      value: 'stopped by a gap',
      evidence: [
        `24 h watch stopped after unreadable block range #${input.stoppedGap.fromBlock.toLocaleString('en-US')}–#${input.stoppedGap.toBlock.toLocaleString('en-US')}.`,
      ],
    };
  }

  const endSec = input.watchUntilAt ?? (input.watchStartAt !== null ? input.watchStartAt + 86_400 : null);
  const watchMeta = endSec !== null ? { watchUntil: endSec } : {};
  const inWindow = input.events.filter((e) => endSec === null || e.eventAt <= endSec);

  const creatorEvs = inWindow.filter((e) => e.type === 'creator_sell');
  const sniperEvs = inWindow.filter((e) => e.type === 'sniper_dump');
  const liqDropEvs = inWindow.filter((e) => e.type === 'liquidity_drop');
  const diedEvs = inWindow.filter((e) => e.type === 'died');

  const totalCreatorSellPct = creatorEvs.reduce(
    (acc, e) => acc + (typeof e.data?.pct === 'number' && Number.isFinite(e.data.pct) ? e.data.pct : 0),
    0,
  );
  const maxLiqDropPct = Math.max(
    diedEvs.length > 0 ? 100 : 0,
    ...liqDropEvs.map((e) => (typeof e.data?.dropPct === 'number' && Number.isFinite(e.data.dropPct) ? e.data.dropPct : 0)),
  );

  const evidence: string[] = [];
  if (diedEvs.length > 0) evidence.push(diedEvs[0].sentence);
  if (totalCreatorSellPct > 0) {
    evidence.push(`Creator sold ${fmtPct(totalCreatorSellPct)}% of supply across ${creatorEvs.length} recorded ${creatorEvs.length === 1 ? 'event' : 'events'} in the first 24 h.`);
  }
  if (maxLiqDropPct > 0 && diedEvs.length === 0) {
    evidence.push(`Pool liquidity fell up to ${fmtPct(maxLiqDropPct)}% from peak.`);
  }
  if (sniperEvs.length > 0) {
    evidence.push(sniperEvs[0].sentence);
  }
  if (typeof input.creator1hSoldPct === 'number' && input.creator1hSoldPct >= LIVE.forcedHighCreator1hPct) {
    const line = `Creator sold ${fmtPct(input.creator1hSoldPct)}% of supply within the first hour.`;
    if (!evidence.includes(line)) evidence.unshift(line);
  }

  // HIGH: creator sold >= 10% in total, or liquidity fell >= 80%, or died (= 100% drop)
  const creatorHigh = totalCreatorSellPct >= LIVE.creatorSellHighPct;
  const liqHigh = maxLiqDropPct >= LIVE.liquidityDropHighPct || diedEvs.length > 0;
  if (diedEvs.length > 0 || creatorHigh || liqHigh) {
    const parts: string[] = [];
    if (diedEvs.length > 0) parts.push('pool emptied');
    if (creatorHigh) parts.push(`creator sold ${fmtPct(totalCreatorSellPct)}%`);
    else if (totalCreatorSellPct > 0) parts.push(`creator sold ${fmtPct(totalCreatorSellPct)}%`);
    if (!diedEvs.length && liqHigh) parts.push(`liquidity fell ${fmtPct(maxLiqDropPct)}%`);
    return {
      id: 'live',
      level: 'high',
      value: parts.join(' · '),
      evidence,
      ...watchMeta,
    };
  }

  // CAUTION: any smaller creator sell event, sniper dump, or liquidity drop
  if (creatorEvs.length > 0 || sniperEvs.length > 0 || liqDropEvs.length > 0) {
    const parts: string[] = [];
    if (creatorEvs.length > 0) parts.push(`creator sold ${fmtPct(totalCreatorSellPct)}%`);
    if (liqDropEvs.length > 0) parts.push(`liquidity fell ${fmtPct(maxLiqDropPct)}%`);
    if (sniperEvs.length > 0) parts.push('sniper dump');
    return {
      id: 'live',
      level: 'caution',
      value: parts.join(' · '),
      evidence,
      ...watchMeta,
    };
  }

  // Clean so far: requires >= 1 h (60 min) of watched history for LOW; otherwise "too early" (unknown, not counted)
  const startSec = input.watchStartAt ?? input.nowSec;
  const clampedNow = endSec !== null ? Math.min(input.nowSec, endSec) : input.nowSec;
  const elapsedSec = Math.max(0, clampedNow - startSec);
  if (elapsedSec < LIVE.minHistorySec) {
    const mins = Math.floor(elapsedSec / 60);
    const label = mins < 1 ? 'too early (<1 min watched)' : `too early (${mins} min watched)`;
    return {
      id: 'live',
      level: 'unknown',
      value: label,
      evidence: [`Watched for ${mins < 1 ? 'under 1 minute' : `${mins} minutes`}; needs at least 1 h before scoring low.`],
      ...watchMeta,
    };
  }

  const finished = endSec !== null && input.nowSec >= endSec;
  const hrs = Math.max(1, Math.floor(elapsedSec / 3600));
  return {
    id: 'live',
    level: 'low',
    value: finished ? 'clean first 24 h' : `clean (${hrs} h watched)`,
    evidence: [
      finished
        ? 'No creator sells, sniper dumps, liquidity drops or pool drain recorded in the first 24 h.'
        : `No creator sells, sniper dumps, liquidity drops or pool drain recorded across ${hrs} h of live watch.`,
    ],
    ...watchMeta,
  };
}

/** Builds C2.3 Forced HIGH override when creator sold >= 50% in the first hour (stays true after 24 h). */
export function buildCreatorFirstHourForcedHigh(
  creator1hSoldPct: number | undefined,
  txHashes?: string[],
): ForcedHigh | null {
  if (typeof creator1hSoldPct !== 'number' || !Number.isFinite(creator1hSoldPct) || creator1hSoldPct < LIVE.forcedHighCreator1hPct) {
    return null;
  }
  const cleanTxs = Array.isArray(txHashes)
    ? [...new Set(txHashes.filter((h) => typeof h === 'string' && /^0x[0-9a-f]{64}$/i.test(h)).map((h) => h.toLowerCase()))]
    : [];
  return {
    code: 'creator_first_hour_dump',
    reason: `Creator sold ${fmtPct(creator1hSoldPct)}% of supply within the first hour`,
    ...(cleanTxs.length ? { txHashes: cleanTxs } : {}),
  };
}

/** Helper used by server scan routes and tests to turn a persisted watched_tokens row + events into check #7 + C2.3 Forced HIGH. */
export function evaluateLiveFromState(
  watchedRow: {
    watchedFromLaunch: boolean;
    createdAt: number;
    watchUntil: number;
    stateJson: string;
  } | null,
  events: TokenEvent[],
  nowSec: number,
): { check: CheckResult; forcedHigh: ForcedHigh | null } {
  if (!watchedRow) {
    return {
      check: evaluateLiveCheck({
        available: true,
        watchedFromLaunch: false,
        watchStartAt: null,
        watchUntilAt: null,
        events: [],
        nowSec,
      }),
      forcedHigh: null,
    };
  }
  let stoppedGap: { fromBlock: number; toBlock: number; reason: string } | null = null;
  let creator1hSoldPct = 0;
  let creator1hTxHashes: string[] = [];
  if (watchedRow.stateJson) {
    try {
      const parsed = JSON.parse(watchedRow.stateJson) as {
        gapStopped?: { fromBlock: number; toBlock: number; reason: string } | null;
        creator1hSoldPct?: number;
        creator1hTxHashes?: string[];
      };
      if (parsed.gapStopped && typeof parsed.gapStopped.fromBlock === 'number' && typeof parsed.gapStopped.toBlock === 'number') {
        stoppedGap = parsed.gapStopped;
      }
      if (typeof parsed.creator1hSoldPct === 'number' && Number.isFinite(parsed.creator1hSoldPct)) {
        creator1hSoldPct = parsed.creator1hSoldPct;
      }
      if (Array.isArray(parsed.creator1hTxHashes)) {
        creator1hTxHashes = parsed.creator1hTxHashes.filter((h): h is string => typeof h === 'string');
      }
    } catch { /* ignore malformed stateJson */ }
  }
  const forcedHigh = watchedRow.watchedFromLaunch
    ? buildCreatorFirstHourForcedHigh(creator1hSoldPct, creator1hTxHashes)
    : null;
  const check = evaluateLiveCheck({
    available: true,
    watchedFromLaunch: watchedRow.watchedFromLaunch,
    watchStartAt: watchedRow.createdAt,
    watchUntilAt: watchedRow.watchUntil,
    stoppedGap,
    events,
    nowSec,
    creator1hSoldPct,
    creator1hTxHashes,
  });
  return { check, forcedHigh };
}
