// Plain-words summary built from the check results alone. Always available; used whenever the AI is not.
import type { CheckResult, ScanReport } from '../lib/types';

const NAME: Record<CheckResult['id'], string> = { creator: 'Creator', holders: 'Holders', liquidity: 'Liquidity', contract: 'Contract', socials: 'Socials' };
const RANK = { high: 0, caution: 1, unknown: 2, low: 3 } as const;
const BAND_TEXT = { low: 'low risk', caution: 'caution', high: 'high risk' } as const;

export function templateSummary(report: ScanReport): string {
  if (report.score === null || report.band === null) return 'Not enough data to score this token right now.';
  const sym = report.token ? '$' + report.token.symbol : 'This token';
  const worst = [...report.checks].filter((c) => c.level === 'high' || c.level === 'caution').sort((a, b) => RANK[a.level] - RANK[b.level]).slice(0, 2);
  const first = `${sym} scores ${report.score}: ${BAND_TEXT[report.band]}.`;
  const fhBit = report.forcedHigh ? ` Forced HIGH: ${report.forcedHigh.reason}.` : '';
  if (!worst.length && !report.forcedHigh) return `${first} None of the five checks raised a flag. A low score is a signal, not a guarantee.`;
  const flags = worst.map((c) => `${NAME[c.id]}: ${c.value}`).join('; ');
  const tail = report.band === 'low' ? 'A low score is a signal, not a guarantee.' : 'Check the evidence below before you decide.';
  return flags ? `${first}${fhBit} Main flags: ${flags}. ${tail}` : `${first}${fhBit} ${tail}`;
}
