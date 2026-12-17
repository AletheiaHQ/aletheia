import { score } from '../../src/scan/score';
import { templateSummary } from '../../src/scan/template';
import type { CheckResult, ScanReport, Level } from '../../src/lib/types';
import { CHECK_IDS } from '../../src/lib/types';

const mk = (levels: Level[], values: string[] = []): CheckResult[] => CHECK_IDS.map((id, i) => ({ id, level: levels[i] ?? 'unknown', value: values[i] ?? id, evidence: [] }));

describe('score', () => {
  it('all high → 90 high', () => expect(score(mk(['high', 'high', 'high', 'high', 'high', 'high']))).toEqual({ score: 90, band: 'high' }));
  it('all low → 10 low', () => expect(score(mk(['low', 'low', 'low', 'low', 'low', 'low']))).toEqual({ score: 10, band: 'low' }));
  it('creator high, rest low → 31 caution', () => expect(score(mk(['high', 'low', 'low', 'low', 'low', 'low']))).toEqual({ score: 31, band: 'caution' }));
  it('hard veto: contract high alone cannot score low (floored to 65 high)', () => {
    expect(score(mk(['low', 'low', 'low', 'low', 'high', 'low']))).toEqual({ score: 65, band: 'high' });
  });
  it('hard veto: exit, liquidity or holders high alone cannot score low (floored to 45 caution)', () => {
    expect(score(mk(['low', 'low', 'high', 'low', 'low', 'low']))).toEqual({ score: 45, band: 'caution' });
    expect(score(mk(['low', 'low', 'low', 'high', 'low', 'low']))).toEqual({ score: 45, band: 'caution' });
    expect(score(mk(['low', 'high', 'low', 'low', 'low', 'low']))).toEqual({ score: 45, band: 'caution' });
  });
  it('hard veto: two or more critical high checks floor to 65 high', () => {
    expect(score(mk(['high', 'high', 'low', 'low', 'low', 'low']))).toEqual({ score: 65, band: 'high' });
    expect(score(mk(['low', 'high', 'low', 'high', 'low', 'low']))).toEqual({ score: 65, band: 'high' });
  });
  it('socials high alone stays weighted without triggering critical floor', () => {
    expect(score(mk(['low', 'low', 'low', 'low', 'low', 'high']))).toEqual({ score: 14, band: 'low' });
  });
  it('unknown checks drop out and weights renormalise', () => expect(score(mk(['high', 'high', 'unknown', 'unknown', 'unknown', 'low']))).toEqual({ score: 82, band: 'high' })); // (0.25·90 + 0.20·90 + 0.05·10) / 0.50 = 82
  it('2 known → null', () => expect(score(mk(['high', 'low', 'unknown', 'unknown', 'unknown', 'unknown']))).toEqual({ score: null, band: null }));
  it('band edges: 30 low, 31 caution, 60 caution, 61 high', async () => {
    const { bandOf } = await import('../../src/scan/score');
    expect([bandOf(30), bandOf(31), bandOf(60), bandOf(61)]).toEqual(['low', 'caution', 'caution', 'high']);
  });
});

describe('templateSummary', () => {
  const moonra: ScanReport = {
    token: { address: '0x' + 'a'.repeat(40), name: 'Moonra', symbol: 'MOONRA', launchpad: 'montra', createdBlock: 1 },
    checks: mk(['high', 'high', 'low', 'low', 'low', 'caution'], ['5 of 6 rugged', 'top 10 · 58%', '$50→$48', '$18.2k · lock unknown', 'standard launchpad token', 'X listed · no website']),
    score: 74, band: 'high', scannedAt: new Date().toISOString(), durationMs: 4000,
  };
  it('names the band and the two worst checks, in at most 3 sentences', () => {
    const s = templateSummary(moonra);
    expect(s).toContain('high risk'); expect(s).toContain('5 of 6');
    expect(s.split(/(?<=\.)\s/).filter(Boolean).length).toBeLessThanOrEqual(3);
  });
  it('says when there is not enough data', () => expect(templateSummary({ ...moonra, score: null, band: null })).toBe('Not enough data to score this token right now.'));
  it('low band reads as low risk with a caveat', () => {
    const s = templateSummary({ ...moonra, checks: mk(['low', 'low', 'low', 'low', 'low', 'low'], ['0 of 2 rugged', 'top 10 · 18%', '$50→$49', 'locked · $40k', 'standard launchpad token', 'X · website listed']), score: 10, band: 'low' });
    expect(s).toContain('low risk'); expect(s).toContain('not a guarantee');
  });
});
