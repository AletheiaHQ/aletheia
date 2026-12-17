// Stage 2 C2.1 & C2.4: Shared Rug feed filtering, ticker sanitization, and 2-minute token grouping.
import type { RugFeedItem, TokenEvent, TokenEventType } from '../lib/types';
import { LIVE } from '../scan/config';

/** Severity order for Rug feed grouping (worst first). */
export const RUG_FEED_SEVERITY: Record<TokenEventType, number> = {
  died: 7,
  creator_sell: 6,
  liquidity_drop: 5,
  sniper_dump: 4,
  top10_sell: 3,
  fee_change: 2,
  wash_pattern: 1,
};

/**
 * C2.1 exact Rug feed inclusion filter:
 * - creator_sell
 * - sniper_dump
 * - liquidity_drop >= 50%
 * - died
 * - fee_change
 * - multi-wallet top10_sell (wallets > 1) >= 10% of supply
 * Single top10_sell and wash_pattern stay in the token's own timeline only.
 */
export function isRugFeedEvent(ev: Pick<TokenEvent, 'type' | 'data'>): boolean {
  if (ev.type === 'creator_sell' || ev.type === 'sniper_dump' || ev.type === 'died' || ev.type === 'fee_change') {
    return true;
  }
  if (ev.type === 'liquidity_drop') {
    const drop = typeof ev.data?.dropPct === 'number' && Number.isFinite(ev.data.dropPct) ? ev.data.dropPct : 0;
    return drop >= LIVE.feedLiqDropMinPct;
  }
  if (ev.type === 'top10_sell') {
    const wallets = typeof ev.data?.wallets === 'number' && Number.isFinite(ev.data.wallets) ? ev.data.wallets : 0;
    const pct = typeof ev.data?.pct === 'number' && Number.isFinite(ev.data.pct) ? ev.data.pct : 0;
    return wallets > 1 && pct >= LIVE.feedMultiSellMinPct;
  }
  return false;
}

/**
 * C2.4 exact Watchlist alert filter:
 * - Watched token: every Rug feed event PLUS any top10_sell of that token.
 * - Watched creator (other token launched by that creator): every Rug feed event.
 */
export function isWatchAlertEvent(ev: Pick<TokenEvent, 'type' | 'data'>, isWatchedToken: boolean): boolean {
  if (isRugFeedEvent(ev)) return true;
  if (isWatchedToken && ev.type === 'top10_sell') return true;
  return false;
}

/**
 * Sanitizes untrusted on-chain ticker/name text:
 * strips ASCII/Unicode control characters, zero-width chars, and bidi/direction overrides,
 * collapses whitespace, and caps length by whole Unicode characters (never splitting surrogate pairs).
 */
// eslint-disable-next-line no-control-regex
const CTRL_AND_BIDI_RE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\u061c\ufeff]/g;

export function sanitizeTicker(raw: string | null | undefined, maxLen = 16): string {
  const cleaned = String(raw ?? '')
    .replace(CTRL_AND_BIDI_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return 'TOKEN';
  const chars = Array.from(cleaned);
  return chars.length > maxLen ? chars.slice(0, maxLen).join('') + '…' : cleaned;
}

export interface RugFeedGroup {
  key: string;
  token: string;
  symbol: string;
  /** Most recent timestamp in this group (Unix seconds). */
  eventAt: number;
  /** Oldest timestamp in this group (Unix seconds). */
  firstEventAt: number;
  /** Worst event in the group, shown as the headline line. */
  primary: RugFeedItem;
  /** All events in this group, ordered worst-first (then newest-first). */
  items: RugFeedItem[];
  score: number | null;
  band: RugFeedItem['band'];
}

function cmpWorstFirst(a: RugFeedItem, b: RugFeedItem): number {
  const sev = (RUG_FEED_SEVERITY[b.type] ?? 0) - (RUG_FEED_SEVERITY[a.type] ?? 0);
  if (sev !== 0) return sev;
  const pctA = typeof a.data?.pct === 'number' ? a.data.pct : typeof a.data?.dropPct === 'number' ? a.data.dropPct : 0;
  const pctB = typeof b.data?.pct === 'number' ? b.data.pct : typeof b.data?.dropPct === 'number' ? b.data.dropPct : 0;
  if (pctB !== pctA) return pctB - pctA;
  return b.eventAt - a.eventAt || b.block - a.block || b.logIndex - a.logIndex;
}

/**
 * Collapses events of the same token within `windowSec` (default 2 minutes) into one expandable group,
 * ordered newest group first and worst event first inside each group.
 */
export function groupRugFeedItems(items: RugFeedItem[], windowSec = LIVE.groupWindowSec): RugFeedGroup[] {
  const sorted = [...items].sort(
    (a, b) =>
      b.eventAt - a.eventAt ||
      b.block - a.block ||
      b.logIndex - a.logIndex ||
      (RUG_FEED_SEVERITY[b.type] ?? 0) - (RUG_FEED_SEVERITY[a.type] ?? 0),
  );
  const groups: RugFeedGroup[] = [];
  for (const item of sorted) {
    const tok = item.token.toLowerCase();
    // Match an existing group of the same token within `windowSec` of its newest/oldest event
    const match = groups.find(
      (g) => g.token === tok && Math.abs(g.eventAt - item.eventAt) <= windowSec,
    );
    if (match) {
      if (!match.items.some((x) => x.eventKey === item.eventKey)) {
        match.items.push(item);
        match.items.sort(cmpWorstFirst);
        match.primary = match.items[0];
        if (item.eventAt > match.eventAt) match.eventAt = item.eventAt;
        if (item.eventAt < match.firstEventAt) match.firstEventAt = item.eventAt;
        if (match.score === null && item.score !== null) {
          match.score = item.score;
          match.band = item.band;
        }
      }
    } else {
      groups.push({
        key: item.eventKey,
        token: tok,
        symbol: sanitizeTicker(item.symbol),
        eventAt: item.eventAt,
        firstEventAt: item.eventAt,
        primary: item,
        items: [item],
        score: item.score ?? null,
        band: item.band ?? null,
      });
    }
  }
  groups.sort((a, b) => b.eventAt - a.eventAt || b.primary.block - a.primary.block || b.primary.logIndex - a.primary.logIndex);
  return groups;
}
