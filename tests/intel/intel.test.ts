import { dossierFrom } from '../../src/intel/dossier';
import { holderGraph } from '../../src/intel/holderMap';
import { compareReports } from '../../src/intel/compare';
import type { ScanReport, CheckResult } from '../../src/lib/types';
import { CHECK_IDS } from '../../src/lib/types';

const T = (n: number) => '0x' + n.toString(16).padStart(40, '0');

describe('dossierFrom', () => {
  const now = 1_800_000_000;
  const l = (n: number, liq: number | null | undefined, daysAgo: number) => ({ token: T(n), symbol: 'T' + n, launchpad: 'montra' as const, block: n, timestamp: now - daysAgo * 86400, liquidityUsd: liq });
  it('labels a serial launcher and repeat dead launches, newest first', () => {
    const d = dossierFrom([l(1, 100, 9), l(2, 50, 7), l(3, 9000, 5), l(4, null, 3), l(5, 20, 1), l(6, undefined, 0.5)], now);
    expect(d.labels).toEqual(expect.arrayContaining(['SERIAL LAUNCHER', 'REPEAT DEAD LAUNCHES']));
    expect(d.launches.map((x) => x.token)).toEqual([T(6), T(5), T(4), T(3), T(2), T(1)]);
    expect(d.launches.find((x) => x.token === T(5))!.outcome).toBe('died');
    expect(d.launches.find((x) => x.token === T(3))!.outcome).toBe('live');
    expect(d.launches.find((x) => x.token === T(4))!.outcome).toBe('no pool');
    expect(d.launches.find((x) => x.token === T(6))!.outcome).toBe('unknown');
    expect(d.counts).toEqual({ total: 6, died: 3, live: 1, unknown: 2 });
    expect(d.pattern).toBe('3 of 4 checkable tokens died.');
  });
  it('a creator with one launch is a FIRST LAUNCH', () => {
    expect(dossierFrom([l(1, 9000, 1)], now).labels).toEqual(['FIRST LAUNCH']);
  });
  it('preserves launchpad: null without mislabeling non-launchpad tokens as montra', () => {
    const d = dossierFrom([{ token: T(9), symbol: 'EXT', launchpad: null, block: 9, timestamp: now - 60, liquidityUsd: 5000 }], now);
    expect(d.launches[0].launchpad).toBeNull();
  });
});

describe('holderGraph', () => {
  const holders = Array.from({ length: 40 }, (_, i) => ({ address: T(100 + i), share: (40 - i) / 1000 }));
  it('keeps depth wallets plus the pool, groups first-block buyers and creator-fed wallets', () => {
    const g = holderGraph(holders, { firstBlockBuyers: [T(100), T(101), T(102), T(103)], fromCreator: [T(104)], poolShare: 0.22, creator: T(999) }, 10);
    expect(g.nodes.filter((n) => n.group !== 'pool')).toHaveLength(10);
    expect(g.nodes.find((n) => n.group === 'pool')?.share).toBe(0.22);
    expect(g.nodes.filter((n) => n.group === 'cluster')).toHaveLength(4);
    expect(g.nodes.find((n) => n.id === T(104))?.group).toBe('fedByCreator');
    expect(g.edges.length).toBeGreaterThanOrEqual(3);
    expect(g.findings[0]).toBe('4 of the top 10 wallets bought in the launch block · hold 15.4%' /* 4.0+3.9+3.8+3.7 */);
  });
  it('places bubbles without overlap inside the box', () => {
    const g = holderGraph(holders, { firstBlockBuyers: [], fromCreator: [], poolShare: 0.3, creator: null }, 25);
    for (const a of g.nodes) {
      expect(a.x - a.r).toBeGreaterThanOrEqual(-1); expect(a.x + a.r).toBeLessThanOrEqual(701);
      for (const b of g.nodes) if (a !== b) expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThan(a.r + b.r - 2);
    }
  });
});

describe('compareReports', () => {
  const mk = (levels: CheckResult['level'][], values: string[]): ScanReport => ({ token: { address: T(1), name: 'x', symbol: 'X', launchpad: 'montra', createdBlock: 1 }, checks: CHECK_IDS.map((id, i) => ({ id, level: levels[i] ?? 'unknown', value: values[i] ?? '—', evidence: [] })), score: 50, band: 'caution', scannedAt: '', durationMs: 1 });
  it('lines the checks up and names the biggest difference', () => {
    const a = mk(['high', 'high', 'low', 'low', 'low', 'caution'], ['5 of 6 rugged', 'top 10 · 58%', '$50→$48', 'locked', 'standard', 'X listed']);
    const b = { ...mk(['low', 'low', 'low', 'low', 'low', 'low'], ['0 of 2 rugged', 'top 10 · 21%', '$50→$49', 'locked', 'standard', 'X · website']), token: { ...a.token!, symbol: 'GLOW' } };
    a.token!.symbol = 'MOONRA';
    const c = compareReports([a, b]);
    expect(c.rows).toHaveLength(7);
    expect(c.rows[0].cells.map((x) => x.value)).toEqual(['5 of 6 rugged', '0 of 2 rugged']);
    expect(c.sentence).toBe('The biggest difference is the creator: $MOONRA 5 of 6 rugged, $GLOW 0 of 2 rugged.');
  });
  it('identical results say so', () => {
    const a = mk(['low', 'low', 'low', 'low', 'low', 'low'], ['a', 'b', 'c', 'd', 'e', 'f']);
    expect(compareReports([a, a]).sentence).toBe('These tokens score the same on all seven checks.');
  });
});
