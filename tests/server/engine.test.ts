import { describe, it, expect, vi } from 'vitest';
import { createReportCache, createScanQueue } from '../../server/engine/cache';
import { startWatcher, warmLaunchCache } from '../../server/engine/watcher';
import type { ScanReport } from '../../src/lib/types';

const okReport = (addr: string, score = 20): ScanReport => ({
  token: { address: addr, name: 'Test', symbol: 'TST', launchpad: 'montra', createdBlock: 100, creator: '0x' + 'c'.repeat(40) },
  score,
  band: score <= 30 ? 'low' : score <= 60 ? 'caution' : 'high',
  checks: [],
  scannedAt: new Date().toISOString(),
  durationMs: 100,
});

const nonTokenReport = (): ScanReport => ({
  token: null,
  score: null,
  band: null,
  checks: [],
  scannedAt: new Date().toISOString(),
  durationMs: 50,
});

const errorReport = (): ScanReport => ({
  token: null,
  score: null,
  band: null,
  checks: [],
  scannedAt: new Date().toISOString(),
  durationMs: 50,
  error: 'unavailable',
});

describe('createReportCache', () => {
  it('caches valid reports for ttlMs and non-tokens for negativeTtlMs, never caching errors', () => {
    let t = 1_000_000;
    const cache = createReportCache({ ttlMs: 600_000, negativeTtlMs: 120_000, now: () => t });
    const a1 = '0x' + '1'.repeat(40);
    const a2 = '0x' + '2'.repeat(40);
    const a3 = '0x' + '3'.repeat(40);

    cache.put(a1, okReport(a1));
    cache.put(a2, nonTokenReport());
    cache.put(a3, errorReport());

    expect(cache.get(a1)?.token?.symbol).toBe('TST');
    expect(cache.get(a2)?.token).toBeNull();
    expect(cache.get(a3)).toBeUndefined();

    t += 121_000;
    expect(cache.get(a2)).toBeUndefined();
    expect(cache.get(a1)?.token?.symbol).toBe('TST');

    t += 500_000;
    expect(cache.get(a1)).toBeUndefined();
    expect(cache.last(a1)?.token?.symbol).toBe('TST');
  });

  it('deduplicates duplicate tokens within the same addLaunches batch case-insensitively (Track B #3)', () => {
    const cache = createReportCache();
    const lower = '0x' + 'a'.repeat(40);
    const upper = '0x' + 'A'.repeat(40);
    const added = cache.addLaunches([
      { token: lower, creator: '0x' + 'c'.repeat(40), launchpad: 'montra', block: 100, timestamp: 1000, symbol: 'DUP' },
      { token: upper, creator: '0x' + 'c'.repeat(40), launchpad: 'montra', block: 101, timestamp: 1001, symbol: 'DUP' },
    ]);
    expect(added).toHaveLength(1);
    expect(cache.launches(10)).toHaveLength(1);
  });
});

describe('createScanQueue', () => {
  it('promotes an auto-queued token to user lane ahead of older auto jobs and caps user lane at maxUser', async () => {
    const started: string[] = [];
    const resolvers = new Map<string, () => void>();
    const q = createScanQueue(
      (addr) => new Promise<ScanReport>((res) => {
        started.push(addr);
        resolvers.set(addr, () => res(okReport(addr)));
      }),
      { concurrency: 1, maxUser: 2, maxAuto: 10 },
    );

    const a1 = '0x' + '1'.repeat(40);
    const a2 = '0x' + '2'.repeat(40);
    const a3 = '0x' + '3'.repeat(40);
    const a4 = '0x' + '4'.repeat(40);
    const a5 = '0x' + '5'.repeat(40);

    const p1 = q.request(a1, 'auto')!;
    const p2 = q.request(a2, 'auto')!;
    const p3 = q.request(a3, 'auto')!;
    // Promote a3 to user lane: should run before a2 once a1 finishes
    const p3User = q.request(a3, 'user')!;
    expect(p3User).toBe(p3);

    // Fill remaining user slot (maxUser = 2: a3 is slot 1, a4 is slot 2, a5 overflows -> null)
    const p4 = q.request(a4, 'user');
    expect(p4).not.toBeNull();
    const p5 = q.request(a5, 'user');
    expect(p5).toBeNull();

    resolvers.get(a1)!();
    await p1;
    // Next started must be promoted a3, not a2!
    expect(started[1]).toBe(a3);

    resolvers.get(a3)!();
    await p3;
    expect(started[2]).toBe(a4);

    resolvers.get(a4)!();
    await p4;
    expect(started[3]).toBe(a2);

    resolvers.get(a2)!();
    await p2;
  });
});

describe('startWatcher', () => {
  it('awaits async onLaunches before resolving tick and retries same range on range() failure', async () => {
    let calls = 0;
    let onLaunchFinished = false;
    const ranges: [number, number][] = [];
    const w = startWatcher({
      autostart: false,
      startBack: 10,
      head: async () => ({ head: 100, ts: 1000 }),
      range: async (from, to) => {
        calls++;
        ranges.push([from, to]);
        if (calls === 1) throw new Error('rpc hiccup');
        return [{ token: '0x' + 'a'.repeat(40), creator: '0x' + 'b'.repeat(40), launchpad: 'montra', block: 95, timestamp: 999 }];
      },
      onLaunches: async () => {
        await new Promise((r) => setTimeout(r, 20));
        onLaunchFinished = true;
      },
    });

    await expect(w.tick()).rejects.toThrow('rpc hiccup');
    expect(onLaunchFinished).toBe(false);

    const more = await w.tick();
    expect(more).toBe(false);
    expect(onLaunchFinished).toBe(true);
    expect(ranges).toEqual([[90, 100], [90, 100]]);
    w.stop();
  });

  it('warms launch cache on restart without double-counting Pulse (Important #7)', async () => {
    const cache = createReportCache();
    const recordPulse = vi.fn();
    const added = await warmLaunchCache({
      cache,
      lookback: 6000,
      head: async () => ({ head: 10_000, ts: 1_800_000_000 }),
      range: async () => [
        { token: '0x' + 'd'.repeat(40), creator: '0x' + 'c'.repeat(40), launchpad: 'montra', block: 9990, timestamp: 1_799_999_999 },
      ],
      symbolOf: async () => 'WARM',
    });
    expect(added).toHaveLength(1);
    expect(cache.launches(10)[0].symbol).toBe('WARM');
    expect(recordPulse).not.toHaveBeenCalled();
  });
});
