// Compare: the same seven checks side by side, and one sentence on the biggest difference.
// Never compares scores across different scoreVersion schemas (C2.2).
import type { CheckId, Level, ScanReport } from '../lib/types';
import { CHECK_IDS } from '../lib/types';
import { SCORE } from '../scan/config';

const NAME: Record<CheckId, string> = {
  creator: 'creator',
  holders: 'holders',
  exit: 'exit',
  liquidity: 'liquidity',
  contract: 'contract + hook',
  socials: 'socials',
  live: 'live behaviour',
};
const pts = (l: Level) => (l === 'unknown' ? null : SCORE.points[l]);

export function compareReports(reports: ScanReport[]): {
  rows: { check: CheckId; cells: { value: string; level: Level }[] }[];
  sentence: string;
  versionMismatch?: boolean;
} {
  const rows = CHECK_IDS.map((id) => ({
    check: id,
    cells: reports.map((r) => {
      const c = r.checks.find((x) => x.id === id);
      return { value: c?.value ?? '—', level: c?.level ?? 'unknown' };
    }),
  }));

  const versions = new Set(
    reports
      .map((r) => r.scoreVersion)
      .filter((v): v is number => typeof v === 'number' && Number.isFinite(v)),
  );
  if (versions.size > 1) {
    return {
      rows,
      versionMismatch: true,
      sentence: 'Scores use different scoring versions and cannot be compared directly. Rescan both tokens to compare.',
    };
  }

  let best: { id: CheckId; weightedGap: number; gap: number } | null = null;
  for (const row of rows) {
    const p = row.cells.map((c) => pts(c.level)).filter((x): x is number => x !== null);
    if (p.length < 2) continue;
    const gap = Math.max(...p) - Math.min(...p);
    // B10 / 7.7.5: rank biggest risk difference by weight × severity, never socials first
    const weightedGap = SCORE.weights[row.check] * gap;
    if (gap > 0 && (!best || weightedGap > best.weightedGap || (weightedGap === best.weightedGap && SCORE.weights[row.check] > SCORE.weights[best.id]))) {
      best = { id: row.check, weightedGap, gap };
    }
  }
  if (!best) return { rows, sentence: 'These tokens score the same on all seven checks.' };
  const row = rows.find((r) => r.check === best!.id)!;
  const parts = reports.map((r, i) => `$${r.token?.symbol ?? '?'} ${row.cells[i].value}`).join(', ');
  return { rows, sentence: `The biggest difference is the ${NAME[best.id]}: ${parts}.` };
}
