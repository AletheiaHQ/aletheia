// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { createMemoryStore } from '../../server/db/memoryStore';
import { createReportCache, createScanQueue } from '../../server/engine/cache';
import { runWithRpcPriority } from '../../server/engine/rpcPriority';
import { rpc, rpcConfig } from '../../src/chain/rpc';
import { createRadarBackfill, createUnscoredNonFarmSweeper } from '../../server/engine/radarBackfill';
import { handleEngine } from '../../server/routes/engine';
import { loadConfig } from '../../server/types';
import { createAiClient } from '../../server/ai';
import { CURRENT_SCORE_VERSION } from '../../src/scan/config';
import type { Launch, ScanReport } from '../../src/lib/types';
import { LiveRadar } from '../../src/components/LiveRadar';
import { api } from '../../src/api/client';

const addr = (n: number) => ('0x' + n.toString(16).padStart(40, '0')).toLowerCase();

function makeCompleteReport(token: string, symbol: string, score: number, band: 'low' | 'caution' | 'high'): ScanReport {
  return {
    scoreVersion: CURRENT_SCORE_VERSION,
    scannedAt: new Date(1_800_000_000_000).toISOString(),
    durationMs: 1200,
    score,
    band,
    why: ['holders: top 10 · 18%'],
    token: {
      address: token,
      name: symbol,
      symbol,
      launchpad: 'montra',
      createdBlock: 99_000,
      creator: addr(999),
      twoSidedLiquidityUsd: 12_000,
      quoteLiquidityUsd: 6_000,
    },
    checks: [
      { id: 'creator', level: 'low', value: 'clean', evidence: [] },
      { id: 'holders', level: 'low', value: 'top 10 · 18%', evidence: [], holders: [{ address: addr(999), share: 0.04 }, { address: addr(500), share: 0.14 }] } as any,
      { id: 'liquidity', level: 'low', value: '$12,000', evidence: [] },
      { id: 'contract', level: 'low', value: 'standard', evidence: [] },
      { id: 'exit', level: 'low', value: 'sell ok', evidence: [] },
      { id: 'socials', level: 'unknown', value: 'none', evidence: [] },
      { id: 'live', level: 'low', value: 'quiet', evidence: [] },
    ],
    firstBlockBuyPct: 8.5,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('C3.8: 24 h Radar backfill, restart idempotency, non-farm scoring & UI loading line', () => {
  it('backfills full 24 h in 8,000-block chunks, enriches ONLY from stored reports, retries 429s, recomputes farm flags, and is idempotent on restart', async () => {
    const store = createMemoryStore();
    const cache = createReportCache();
    const head = 100_000;
    const headTs = 1_800_000_000;
    // Simulate 1 second per 0.25 block = 4 s/block so 24 h = 21,600 blocks -> 3 chunks of 8,000 blocks
    const tsOfBlk = (b: number) => headTs - (head - b) * 4;
    const farmCreator = addr(888);
    const normalCreator = addr(777);

    // 10 launches from farmCreator + 2 from normalCreator across the 24 h window (blocks 78,400..100,000)
    const chainLaunches: Launch[] = [
      ...Array.from({ length: 10 }, (_, i) => ({
        token: addr(100 + i),
        creator: farmCreator,
        launchpad: 'eleos' as const,
        block: 80_000 + i * 1_800,
        timestamp: tsOfBlk(80_000 + i * 1_800),
      })),
      { token: addr(201), creator: normalCreator, launchpad: 'montra', block: 95_000, timestamp: tsOfBlk(95_000) },
      { token: addr(202), creator: normalCreator, launchpad: 'ascend', block: 82_000, timestamp: tsOfBlk(82_000) },
      // Older than 24 h (block 75,000 -> ts = headTs - 100,000s) — must NOT be counted in 24 h query
      { token: addr(299), creator: normalCreator, launchpad: 'montra', block: 75_000, timestamp: tsOfBlk(75_000) },
    ];

    // Pre-store report snapshot ONLY for addr(201); addr(202) has NO stored report (must stay unscanned/null!)
    await store.putReportSnapshot!(addr(201), CURRENT_SCORE_VERSION, makeCompleteReport(addr(201), 'STORED', 32, 'low'), headTs * 1000);

    let failed429Once = false;
    const seenRanges: [number, number][] = [];
    const seenProgress: { active: boolean; done: number; total: number }[] = [];

    const bf = createRadarBackfill({
      store,
      cache,
      chunkBlocks: 8_000,
      pauseMs: 0,
      retryBaseMs: 5,
      farmThreshold: 10,
      head: async () => ({ head, ts: headTs }),
      blockTs: async (b) => tsOfBlk(b),
      launchesInRange: async (from, to) => {
        if (!failed429Once && from <= 90_000) {
          failed429Once = true;
          throw new Error('eth_getLogs HTTP 429');
        }
        seenRanges.push([from, to]);
        return chainLaunches.filter((l) => l.block >= from && l.block <= to);
      },
      resolveSymbols: async (toks) => new Map(toks.map((t) => [t.toLowerCase(), 'T' + t.slice(-3)])),
      onProgress: (p) => seenProgress.push({ active: p.active, done: p.done, total: p.total }),
      now: () => headTs * 1000,
    });

    await bf.run();

    // 1. Retried HTTP 429 cleanly and covered all chunks <= 8,000 blocks
    expect(failed429Once).toBe(true);
    expect(seenRanges.every(([f, t]) => t - f + 1 <= 8_000)).toBe(true);
    expect(bf.status().active).toBe(false);
    expect(bf.status().done).toBe(bf.status().total);
    expect(seenProgress.some((p) => p.active && p.done < p.total)).toBe(true);

    // 2. Exact 12 launches inside 24 h window (0 missing, 0 extras)
    const allRes = await store.queryRadarLaunches!({
      filters: { launchpad: null, maxCreatorPct: null, maxTop10Pct: null, maxFirstBlockPct: null, minLiquidityUsd: null, minAgeMin: null, band: null, hideFarms: false },
      limit: 100,
      nowSec: headTs,
    });
    expect(allRes.totalMatching).toBe(12);

    // 3. Stored report hydrated ONLY for addr(201); addr(202) left null (never invented!)
    const r201 = allRes.items.find((x) => x.token === addr(201))!;
    const r202 = allRes.items.find((x) => x.token === addr(202))!;
    expect(r201.scanned).toBe(true);
    expect(r201.score).toBe(32);
    expect(r201.band).toBe('low');
    expect(r201.liquidityUsd).toBe(12_000);
    expect(r201.creatorHoldingPct).toBe(4);
    expect(r201.top10Pct).toBe(18);
    expect(r201.firstBlockBuyPct).toBe(8.5);
    expect(r202.scanned).toBe(false);
    expect(r202.score).toBeNull();
    expect(r202.band).toBeNull();
    expect(r202.liquidityUsd).toBeNull();

    // 4. Farm flags recomputed accurately across full 24 h window (10 launches from farmCreator -> farm!)
    const nonFarmRes = await store.queryRadarLaunches!({
      filters: { launchpad: null, maxCreatorPct: null, maxTop10Pct: null, maxFirstBlockPct: null, minLiquidityUsd: null, minAgeMin: null, band: null, hideFarms: true },
      limit: 100,
      nowSec: headTs,
    });
    expect(nonFarmRes.totalMatching).toBe(2);
    expect(nonFarmRes.hiddenFarmsCount).toBe(10);

    // 5. Simulate restart: running backfill a SECOND time on the same store never shrinks list, adds no duplicates, and preserves stored scores!
    const bf2 = createRadarBackfill({
      store,
      cache: createReportCache(),
      chunkBlocks: 8_000,
      pauseMs: 0,
      farmThreshold: 10,
      head: async () => ({ head, ts: headTs }),
      blockTs: async (b) => tsOfBlk(b),
      launchesInRange: async (from, to) => chainLaunches.filter((l) => l.block >= from && l.block <= to),
      resolveSymbols: async (toks) => new Map(toks.map((t) => [t.toLowerCase(), 'T' + t.slice(-3)])),
      now: () => headTs * 1000,
    });
    await bf2.run();

    const afterRestart = await store.queryRadarLaunches!({
      filters: { launchpad: null, maxCreatorPct: null, maxTop10Pct: null, maxFirstBlockPct: null, minLiquidityUsd: null, minAgeMin: null, band: null, hideFarms: false },
      limit: 100,
      nowSec: headTs,
    });
    expect(afterRestart.totalMatching).toBe(12);
    expect(afterRestart.items.find((x) => x.token === addr(201))!.score).toBe(32);
  });

  it('unscored non-farm sweeper queues missed non-farm tokens ONLY when idle and skips farms', async () => {
    const store = createMemoryStore();
    const nowSec = 1_800_000_000;
    await store.upsertRadarLaunches!([
      { token: addr(1), symbol: 'NF1', launchpad: 'montra', creator: addr(50), block: 1000, timestamp: nowSec - 600, launchFarm: false, creatorLaunches24h: 1, scanned: false, score: null, band: null, forcedHigh: null, forcedHighs: [], liquidityUsd: null, quoteLiquidityUsd: null, creatorHoldingPct: null, top10Pct: null, firstBlockBuyPct: null },
      { token: addr(2), symbol: 'FRM', launchpad: 'eleos', creator: addr(51), block: 1001, timestamp: nowSec - 600, launchFarm: true, creatorLaunches24h: 15, scanned: false, score: null, band: null, forcedHigh: null, forcedHighs: [], liquidityUsd: null, quoteLiquidityUsd: null, creatorHoldingPct: null, top10Pct: null, firstBlockBuyPct: null },
      { token: addr(3), symbol: 'NEW', launchpad: 'montra', creator: addr(52), block: 1002, timestamp: nowSec - 10, launchFarm: false, creatorLaunches24h: 1, scanned: false, score: null, band: null, forcedHigh: null, forcedHighs: [], liquidityUsd: null, quoteLiquidityUsd: null, creatorHoldingPct: null, top10Pct: null, firstBlockBuyPct: null },
      { token: addr(4), symbol: 'OK', launchpad: 'montra', creator: addr(53), block: 1003, timestamp: nowSec - 600, launchFarm: false, creatorLaunches24h: 1, scanned: true, score: 50, band: 'caution', forcedHigh: null, forcedHighs: [], liquidityUsd: 500, quoteLiquidityUsd: 250, creatorHoldingPct: 2, top10Pct: 12, firstBlockBuyPct: 0 },
    ]);

    const queued: string[] = [];
    let busy = true;
    let fake429 = 0;
    let fakeNow = nowSec * 1000;
    const sweeper = createUnscoredNonFarmSweeper({
      store,
      isIdle: () => !busy,
      isOwnToken: () => false,
      requestAuto: (tok) => { queued.push(tok); return Promise.resolve(null); },
      get429Count: () => fake429,
      cooldown429Ms: 30_000,
      now: () => fakeNow,
    });

    // While busy: does NOTHING
    await sweeper.tick();
    expect(queued).toEqual([]);

    // If a new HTTP 429 occurred since last tick, sweeper backs off instead of adding load
    busy = false;
    fake429 = 1;
    await sweeper.tick();
    expect(queued).toEqual([]);

    // Once cooldown passes with no new 429s, queues ONLY NF1 (skips FRM farm, NEW <60s old, and OK already scanned)
    fakeNow += 31_000;
    await sweeper.tick();
    expect(queued).toEqual([addr(1)]);
  });

  it('GET /v1/launches includes backfill progress and LiveRadar renders "Loading the last 24 h… N of M"', async () => {
    const store = createMemoryStore();
    const ctx = {
      config: loadConfig({}),
      dbConfigured: false,
      store,
      ai: createAiClient({ apiKey: '', baseUrl: '', models: [] }),
      cache: createReportCache(),
      scan: async () => null,
      freshness: () => ({ head: 100, indexed: 100, ts: 1_800_000_000 }),
      lastTickAgeSec: () => 1,
      radarBackfillStatus: () => ({ active: true, done: 14, total: 75 }),
      queueInfo: () => ({ user: 0, auto: 0, running: 0 }),
      tierOf: async () => 'scout' as const,
      htmlTemplate: () => '',
      clientIp: () => '127.0.0.1',
      now: () => 1_800_000_000_000,
    };

    const u = new URL('http://localhost/v1/launches?limit=10');
    const res = await handleEngine(new Request(u), u, 'GET', '/v1/launches', ctx);
    expect(res!.status).toBe(200);
    const body = await res!.json();
    expect(body.backfill).toEqual({ active: true, done: 14, total: 75 });

    // LiveRadar renders exact loading line while backfill is active
    vi.spyOn(api, 'radarLaunches').mockResolvedValue({
      launches: [],
      freshness: { head: 100, indexed: 100, ts: 1_800_000_000 },
      nextCursor: null,
      totalMatching: 0,
      hiddenFarmsCount: 0,
      missingDataCount: 0,
      ignoredFilters: [],
      backfill: { active: true, done: 14, total: 75 },
    });
    render(
      <MemoryRouter initialEntries={['/live']}>
        <LiveRadar />
      </MemoryRouter>,
    );
    await waitFor(() => {
      expect(screen.getByText('Loading the last 24 h… 14 of 75')).toBeTruthy();
    });
  });

  it('C3.8.1: paces ONLY watch24 and paced sweeper calls, never user/watcher, and clears paced on visitor promotion', async () => {
    const prevGap = rpcConfig.minCallGapMs;
    const prevLogsGap = rpcConfig.logsGapMs;
    const prevRetries = rpcConfig.retries;
    rpcConfig.minCallGapMs = 80;
    rpcConfig.logsGapMs = 120;
    rpcConfig.retries = 0;

    globalThis.fetch = vi.fn(async (_u: any, init: any) => {
      const b = JSON.parse(init.body);
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x1' }));
    }) as any;

    try {
      // 3 parallel user eth_getLogs calls MUST finish fast (unpaced, << 240 ms)
      const tUser = Date.now();
      await runWithRpcPriority('user', () =>
        Promise.all([rpc('eth_getLogs', [{}]), rpc('eth_getLogs', [{}]), rpc('eth_getLogs', [{}])]),
      );
      expect(Date.now() - tUser).toBeLessThan(120);

      // 3 parallel watcher eth_getLogs calls MUST also be unpaced
      const tWatch = Date.now();
      await runWithRpcPriority('watcher', () =>
        Promise.all([rpc('eth_getLogs', [{}]), rpc('eth_getLogs', [{}]), rpc('eth_getLogs', [{}])]),
      );
      expect(Date.now() - tWatch).toBeLessThan(120);

      // 3 parallel watch24 eth_getLogs calls MUST be paced (~240 ms across 3 calls at 120 ms gap)
      const tBg = Date.now();
      await runWithRpcPriority('watch24', () =>
        Promise.all([rpc('eth_getLogs', [{}]), rpc('eth_getLogs', [{}]), rpc('eth_getLogs', [{}])]),
      );
      expect(Date.now() - tBg).toBeGreaterThanOrEqual(200);

      // Visitor promotion on createScanQueue clears paced flag immediately
      let seenBox: { priority: 'user' | 'auto'; paced?: boolean } | null = null;
      let release!: () => void;
      const hold = new Promise<void>((r) => { release = r; });
      const q = createScanQueue(async (_a, _lane, box) => {
        seenBox = box;
        await hold;
        return makeCompleteReport(addr(88), 'PROM', 20, 'low');
      }, { autoConcurrency: 1, userConcurrency: 2 });

      const pAuto = q.request(addr(88), 'auto', { paced: true })!;
      await waitFor(() => expect(seenBox).not.toBeNull());
      expect(seenBox!.priority).toBe('auto');
      expect(seenBox!.paced).toBe(true);

      const pUser = q.request(addr(88), 'user')!;
      expect(pUser).toBe(pAuto);
      expect(seenBox!.priority).toBe('user');
      expect(seenBox!.paced).toBe(false);
      release();
      await pAuto;
    } finally {
      rpcConfig.minCallGapMs = prevGap;
      rpcConfig.logsGapMs = prevLogsGap;
      rpcConfig.retries = prevRetries;
    }
  });
});
