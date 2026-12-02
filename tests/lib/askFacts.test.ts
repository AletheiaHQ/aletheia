import { describe, it, expect } from 'vitest';
import { factsFrom, factsText } from '../../src/lib/askFacts';
import { CHECK_IDS, type ScanReport } from '../../src/lib/types';
import type { HoldersResult } from '../../src/scan/checks/holders';

const baseReport = (holdersOver: Partial<HoldersResult>): ScanReport => ({
  token: { address: '0x' + 'a'.repeat(40), name: 'BurnCoin', symbol: 'BRN', launchpad: 'montra', createdBlock: 100, creator: '0x' + 'c'.repeat(40) },
  score: 20,
  band: 'low',
  checks: CHECK_IDS.map((id) =>
    id === 'holders'
      ? ({ id: 'holders', level: 'low', value: 'top 10 · 5%', evidence: [], ...holdersOver } as HoldersResult)
      : { id, level: 'low', value: 'ok', evidence: [] },
  ),
  scannedAt: new Date().toISOString(),
  durationMs: 200,
});

describe('askFacts grounding', () => {
  it('never claims the pool is the largest holder when poolPct is 0', () => {
    const r = baseReport({
      holders: [{ address: '0x' + '1'.repeat(40), share: 0.005 }],
      poolShare: 0,
      burnShare: 0.5,
      firstBlockBuyers: [],
      fromCreator: [],
    });
    const f = factsFrom(r)!;
    const text = factsText(f);
    expect(text).not.toContain('largest holder is the pool itself');
    expect(text).toContain('50% of the supply sits in burn addresses');
  });

  it('reports poolPct and burnPct separately and only states pool is largest when poolPct > top[0].pct', () => {
    const r = baseReport({
      holders: [{ address: '0x' + '1'.repeat(40), share: 0.005 }],
      poolShare: 0.35,
      burnShare: 0.4,
      firstBlockBuyers: [],
      fromCreator: [],
    });
    const text = factsText(factsFrom(r)!);
    expect(text).toContain('The pool holds 35% of the supply.');
    expect(text).toContain('40% of the supply sits in burn addresses.');
    expect(text).toContain('largest holder is the pool itself');
  });

  it('explicitly explains deterministic risk floors to the AI when a floor raises the score (Important #8)', () => {
    const r = baseReport({});
    r.checks = CHECK_IDS.map((id) => ({
      id,
      level: id === 'contract' ? 'high' : 'low',
      value: id === 'contract' ? 'mint · owner active' : 'ok',
      evidence: [],
    }));
    r.score = 65;
    r.band = 'high';
    const text = factsText(factsFrom(r)!);
    expect(text).toContain('floored at 65');
    expect(text).toContain('weighted average alone is 22');
  });
});
