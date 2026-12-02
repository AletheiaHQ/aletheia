import { describe, it, expect } from 'vitest';
import { bucketLaunches, buildPulse, MIN_SCANNED } from '../../server/pulse';

describe('server/pulse', () => {
  it('buckets hourly counts and keeps multi-launchpad creator counts separate', () => {
    const head = 15_000_000;
    const headTs = 1_790_000_000;
    const creator = '0x' + 'c'.repeat(40);
    const { counts, creators } = bucketLaunches([
      { launchpad: 'montra', block: head - 10, creator, token: '0x' + '1'.repeat(40) },
      { launchpad: 'montra', block: head - 5, creator, token: '0x' + '2'.repeat(40) },
      { launchpad: 'eleos', block: head - 2, creator, token: '0x' + '3'.repeat(40) },
    ], head, headTs);

    expect(counts).toHaveLength(2);
    expect(creators).toHaveLength(2);
    const m = creators.find((c) => c.launchpad === 'montra')!;
    const e = creators.find((c) => c.launchpad === 'eleos')!;
    expect(m.n).toBe(2);
    expect(m.last_token).toBe('0x' + '2'.repeat(40));
    expect(e.n).toBe(1);
  });

  it('builds 24h pulse data, deduplicating repeated scans per token and enforcing MIN_SCANNED for split', () => {
    const nowSec = 1_790_000_000;
    const thisHour = Math.floor(nowSec / 3600) * 3600;
    const counts = [{ hour: thisHour, launchpad: 'montra' as const, n: 12 }];
    const scans = Array.from({ length: MIN_SCANNED }, (_, i) => ({
      address: '0x' + (i + 1).toString(16).padStart(40, '0'),
      symbol: `T${i}`,
      score: i < 5 ? 10 : 70,
      band: i < 5 ? 'low' : 'high',
      launchpad: 'montra',
      at: nowSec * 1000 - i * 1000,
    }));
    const p = buildPulse(counts, scans, { creator: '0x' + 'c'.repeat(40), launchpad: 'montra', last_token: '0x' + '1'.repeat(40), n: 4 }, thisHour - 3600, nowSec);
    expect(p.launches24h).toBe(12);
    expect(p.scanned).toBe(MIN_SCANNED);
    expect(p.split).toEqual({ low: 5, caution: 0, high: MIN_SCANNED - 5 });
    expect(p.cleanest).toHaveLength(5);
    expect(p.cleanest[0].score).toBe(10);
    expect(p.busiestCreator?.launches).toBe(4);
    expect(p.countingSince).toBe(thisHour - 3600);
  });
});
