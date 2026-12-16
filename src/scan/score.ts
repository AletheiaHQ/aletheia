import type { Band, CheckId, CheckResult, ForcedHigh, ScanReport } from '../lib/types';
import { SCORE } from './config';

export const bandOf = (s: number): Band => (s <= SCORE.bands.low ? 'low' : s <= SCORE.bands.caution ? 'caution' : 'high');

const CRITICAL_CHECKS = new Set<CheckId>(['creator', 'holders', 'liquidity', 'contract']);
const CHECK_LABEL: Record<CheckId, string> = {
  creator: 'creator',
  holders: 'holders',
  liquidity: 'liquidity',
  contract: 'contract',
  socials: 'socials',
};

/**
 * Weighted points of the known checks, renormalised, with deterministic risk floors;
 * null with fewer than 3 known checks — UNLESS a forced HIGH override applies (B1.3),
 * in which case score is max(score, 65) and band is 'high'.
 */
export function score(checks: CheckResult[], opts: { forcedHigh?: ForcedHigh | null } = {}): { score: number | null; band: Band | null } {
  const known = checks.filter((c) => c.level !== 'unknown');
  let base: number | null = null;
  if (known.length >= SCORE.minKnown) {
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
    base = Math.max(Math.round(sum / w), floor);
  }
  if (opts.forcedHigh) {
    const s = Math.max(base ?? 0, SCORE.forcedHighFloor);
    return { score: s, band: 'high' };
  }
  if (base === null) return { score: null, band: null };
  return { score: base, band: bandOf(base) };
}

/** Top 2 checks that pushed the risk score most (7.7.2: "Why this score" line). */
export function whyScore(checks: CheckResult[]): string[] {
  const ranked = checks
    .filter((c) => c.level !== 'unknown')
    .map((c) => ({
      c,
      pts: SCORE.points[c.level as Band],
      impact: SCORE.weights[c.id] * SCORE.points[c.level as Band],
    }))
    .sort((a, b) => b.pts - a.pts || b.impact - a.impact);

  const drivers = ranked.filter((x) => x.c.level === 'high' || x.c.level === 'caution').slice(0, 2);
  const picked = drivers.length ? drivers : ranked.slice(0, 2);
  return picked.map(({ c }) => `${CHECK_LABEL[c.id]}: ${c.value}`);
}

/** Canonical completeness check (M3 / B1): true iff the report had no transport/read failures. */
export function isReportComplete(r: Pick<ScanReport, 'error' | 'token' | 'checks' | 'firstBlockIncomplete'>): boolean {
  if (r.error) return false;
  if (!r.token) return true;
  if (r.firstBlockIncomplete === true) return false;
  return !r.checks.some((c) => c.incomplete === true);
}

/** Stable content hash (FNV-1a 64-bit hex) over the report's core facts, used to bind AI/Ask/OG to the exact on-screen report (B2 / E0.2). */
export function reportContentHash(r: Pick<ScanReport, 'token' | 'checks' | 'score' | 'band' | 'forcedHigh' | 'scoreVersion'>): string {
  const canonical = JSON.stringify({
    a: r.token?.address?.toLowerCase() ?? null,
    s: r.score,
    b: r.band,
    fh: r.forcedHigh?.reason ?? null,
    sv: r.scoreVersion ?? null,
    c: r.checks.map((c) => [c.id, c.level, c.value]),
  });
  let h1 = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < canonical.length; i++) {
    h1 ^= BigInt(canonical.charCodeAt(i));
    h1 = (h1 * prime) & mask;
  }
  return h1.toString(16).padStart(16, '0');
}
