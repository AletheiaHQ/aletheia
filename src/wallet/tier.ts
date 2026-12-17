import type { Tier } from '../lib/types';

export interface TierLimits { asks: number; dossier: number | 'full'; mapTop: number; watch: number; alerts: boolean; compare: number; badge: boolean }

/** The holder perks table (Holders page). Watchlist alerts are free for every visitor; holding raises tool limits only. */
export const TIER_LIMITS: Record<Tier, TierLimits> = {
  scout: { asks: 5, dossier: 3, mapTop: 10, watch: 3, alerts: true, compare: 2, badge: false },
  bronze: { asks: 25, dossier: 'full', mapTop: 25, watch: 10, alerts: true, compare: 2, badge: true },
  silver: { asks: 100, dossier: 'full', mapTop: 50, watch: 25, alerts: true, compare: 3, badge: true },
  gold: { asks: 250, dossier: 'full', mapTop: 100, watch: 50, alerts: true, compare: 4, badge: true },
};

export const tierLimits = (t: Tier): TierLimits => TIER_LIMITS[t];

/**
 * Tier from a token balance and the thresholds set at launch ("bronze,silver,gold" in whole tokens, e.g. "100000,500000,2000000").
 * No thresholds (before launch) means everyone is a Scout.
 */
export function tierFromBalance(balance: bigint, decimals: number, thresholds: string | undefined): Tier {
  const t = (thresholds ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (t.length !== 3 || t.some((s) => !/^\d+$/.test(s))) return 'scout';
  const unit = 10n ** BigInt(decimals);
  const [b, s, g] = t.map((x) => BigInt(x) * unit);
  return balance >= g ? 'gold' : balance >= s ? 'silver' : balance >= b ? 'bronze' : 'scout';
}
