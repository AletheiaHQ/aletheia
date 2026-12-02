import type { Band, CheckId, CheckResult } from '../lib/types';
import { SCORE } from './config';

export const bandOf = (s: number): Band => (s <= SCORE.bands.low ? 'low' : s <= SCORE.bands.caution ? 'caution' : 'high');

const CRITICAL_CHECKS = new Set<CheckId>(['creator', 'holders', 'liquidity', 'contract']);

/** Weighted points of the known checks, renormalised, with deterministic risk floors; null with fewer than 3 known checks. */
export function score(checks: CheckResult[]): { score: number | null; band: Band | null } {
  const known = checks.filter((c) => c.level !== 'unknown');
  if (known.length < SCORE.minKnown) return { score: null, band: null };
  let w = 0, sum = 0;
  let criticalHighs = 0;
  let floor = 0;
  for (const c of known) {
    const weight = SCORE.weights[c.id];
    w += weight;
    sum += weight * SCORE.points[c.level as Band];
    if (c.level === 'high' && CRITICAL_CHECKS.has(c.id)) {
      criticalHighs++;
      if (c.id === 'contract') floor = Math.max(floor, SCORE.floors.contractHigh);
      else if (c.id === 'holders') floor = Math.max(floor, SCORE.floors.holdersHigh);
      else if (c.id === 'liquidity') floor = Math.max(floor, SCORE.floors.liquidityHigh);
    }
  }
  if (criticalHighs >= 2) floor = Math.max(floor, SCORE.floors.twoCriticalHigh);
  const s = Math.max(Math.round(sum / w), floor);
  return { score: s, band: bandOf(s) };
}
