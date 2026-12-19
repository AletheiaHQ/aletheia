// @vitest-environment jsdom
// Stage 3 D3: Launch-reads lane, 30/min budget, watch24-behind pause, priority over deep traces,
// separate 60/hr new-launch vs 30/hr backfill rescore budgets, Radar Operator chip + 375px layout, and /health fields.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { createMemoryStore } from '../../server/db/memoryStore';
import { createReportCache } from '../../server/engine/cache';
import {
  BACKFILL_RESCORE_MAX_PER_HOUR,
  createOperatorEngine,
  createOperatorRescoreScheduler,
  isWatch24StatusBehind,
  LAUNCH_READ_MAX_RPC_PER_MIN,
  LAUNCH_RESCORE_MAX_PER_HOUR,
  type OperatorHealthStats,
} from '../../server/engine/operators';
import { createWatch24 } from '../../server/engine/watch24';
import { handleEngine } from '../../server/routes/engine';
import { handleApi } from '../../server/routes/api';
import type { RouteCtx } from '../../server/routes/context';
import { loadConfig } from '../../server/types';
import { createAiClient } from '../../server/ai';
import { EXCLUDED_INFRA_ADDRESSES, OPERATOR_RULES } from '../../src/scan/operators';
import { LiveRadar } from '../../src/components/LiveRadar';
import { Shell } from '../../src/components/Shell';
import OperatorPage from '../../src/pages/OperatorPage';
import { api } from '../../src/api/client';
import { engineWs } from '../../src/api/ws';
import type { FirstFunderRecord, OperatorGroup, ScanReport } from '../../src/lib/types';
import type { RadarLaunchItem } from '../../src/live/radarFilter';

const addr = (n: number) => ('0x' + n.toString(16).padStart(40, '0')).toLowerCase();
const txHash = (n: number) => ('0x' + n.toString(16).padStart(64, 'b')).toLowerCase();

async function waitUntil(pred: () => boolean | Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for condition');
}

function makeReport(token: string, creator: string, score = 20, creatorLevel: 'low' | 'caution' | 'high' = 'low'): ScanReport {
  return {
    token: {
      address: token,
      name: 'Test Token',
      symbol: 'TST',
      decimals: 18,
      supply: '1000000000000000000000000000',
      launchpad: 'montra',
      creator,
      createdBlock: 20_000,
      createdAtTs: 1_800_000_000,
      twoSidedLiquidityUsd: 4_000,
      quoteLiquidityUsd: 2_000,
    },
    score,
    band: score >= 65 ? 'high' : score >= 35 ? 'caution' : 'low',
    scoreVersion: 2,
    scannedAt: new Date(1_800_000_000_000).toISOString(),
    checks: [
      { id: 'creator', level: creatorLevel, value: '1 launch', evidence: [] },
      { id: 'holders', level: 'low', value: '10% top 10', evidence: [] },
      { id: 'exit', level: 'low', value: 'Sellable', evidence: [] },
      { id: 'liquidity', level: 'low', value: '$4k', evidence: [] },
      { id: 'contract', level: 'low', value: 'Standard', evidence: [] },
      { id: 'socials', level: 'low', value: 'Present', evidence: [] },
      { id: 'live', level: 'low', value: 'Clean', evidence: [] },
    ],
  } as unknown as ScanReport;
}

function makeCtx(overrides: Partial<RouteCtx> = {}): RouteCtx {
  return {
    config: loadConfig({}),
    dbConfigured: false,
    store: createMemoryStore(),
    ai: createAiClient({ apiKey: '', baseUrl: '', models: [] }),
    cache: createReportCache(),
    scan: async () => null,
    freshness: () => ({ head: 27_100_000, indexed: 27_100_000, ts: 1_800_000_000 }),
    lastTickAgeSec: () => 2,
    queueInfo: () => ({ user: 0, auto: 0, running: 0 }),
    tierOf: async () => 'scout',
    htmlTemplate: () => '<!doctype html><html><head><title>Aletheia</title></head><body></body></html>',
    clientIp: () => '127.0.0.1',
    now: () => 1_800_000_000_000,
    ...overrides,
  };
}

function makeRadarItem(overrides: Partial<RadarLaunchItem> & { token: string }): RadarLaunchItem {
  return {
    symbol: 'NEWTOK',
    launchpad: 'montra',
    creator: addr(9001),
    block: 20_500,
    timestamp: 1_800_000_000,
    launchFarm: false,
    creatorLaunches24h: 1,
    score: 72,
    band: 'high',
    forcedHigh: null,
    forcedHighs: [],
    scanned: true,
    liquidityUsd: 4_500,
    quoteLiquidityUsd: 2_250,
    creatorHoldingPct: 6.5,
    top10Pct: 24.1,
    firstBlockBuyPct: 18.2,
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('D3 #1: One read per creator across many launches + skip farm/infra/contract/fresh', () => {
  it('reads a creator at most once even when 12 launches arrive simultaneously, and skips already-read farm, infra, contract, and fresh records', async () => {
    const store = createMemoryStore();
    const nowSec = 1_800_000_000;
    const nowMs = nowSec * 1000;
    const readCounts = new Map<string, number>();

    const CREATOR_MULTI = addr(101);
    const CREATOR_FARM = addr(102);
    const CREATOR_CONTRACT_FUNDER = addr(103);
    const CREATOR_STALE = addr(104);
    const INFRA = [...EXCLUDED_INFRA_ADDRESSES][0];

    // Pre-store already-read farm creator (even if launchCount is stale, launchFarm already read must be skipped)
    await store.putFirstFunder!({
      wallet: CREATOR_FARM,
      funder: addr(190),
      txHash: txHash(102),
      block: 1000,
      blockTs: nowSec - 90_000,
      valueWei: '1000000000000000000',
      valueHype: 1,
      funderBalBeforeWei: '2000000000000000000',
      funderPctMoved: 50,
      funderNonceNow: 10,
      funderIsContract: false,
      funderLaunchCount: 0,
      funderLaunchCountAt: nowSec - OPERATOR_RULES.launchCountRefreshSec - 60,
      status: 'found',
      readAt: nowSec - 90_000,
    });

    // Pre-store creator funded by a contract wallet -> must skip
    await store.putFirstFunder!({
      wallet: CREATOR_CONTRACT_FUNDER,
      funder: addr(191),
      txHash: txHash(103),
      block: 1000,
      blockTs: nowSec - 90_000,
      valueWei: '1000000000000000000',
      valueHype: 1,
      funderBalBeforeWei: '2000000000000000000',
      funderPctMoved: 50,
      funderNonceNow: 10,
      funderIsContract: true,
      funderLaunchCount: null,
      funderLaunchCountAt: null,
      status: 'found',
      readAt: nowSec - 90_000,
    });

    // Pre-store non-farm creator whose funderLaunchCount is older than launchCountRefreshSec -> MUST refresh
    await store.putFirstFunder!({
      wallet: CREATOR_STALE,
      funder: addr(192),
      txHash: txHash(104),
      block: 1000,
      blockTs: nowSec - 90_000,
      valueWei: '1000000000000000000',
      valueHype: 1,
      funderBalBeforeWei: '2000000000000000000',
      funderPctMoved: 95,
      funderNonceNow: 5,
      funderIsContract: false,
      funderLaunchCount: 1,
      funderLaunchCountAt: nowSec - OPERATOR_RULES.launchCountRefreshSec - 10,
      status: 'found',
      readAt: nowSec - 90_000,
    });

    let launchCountRefreshCalls = 0;
    const engine = createOperatorEngine({
      store,
      maxLaunchReadRpcPerMin: 0,
      quietAfterUserMs: 0,
      yieldPollMs: 10,
      now: () => nowMs,
      getLaunchCountFn: async () => {
        launchCountRefreshCalls++;
        return 3;
      },
      findFunderFn: async (wallet: string, opts): Promise<FirstFunderRecord> => {
        const w = wallet.toLowerCase();
        await opts?.beforeStep?.(1);
        readCounts.set(w, (readCounts.get(w) ?? 0) + 1);
        return {
          wallet: w,
          funder: addr(199),
          txHash: txHash(101),
          block: 20_000,
          blockTs: nowSec - 120,
          valueWei: '5000000000000000000',
          valueHype: 5,
          funderBalBeforeWei: '5100000000000000000',
          funderPctMoved: 98,
          funderNonceNow: 8,
          funderIsContract: false,
          funderLaunchCount: 0,
          funderLaunchCountAt: nowSec,
          status: 'found',
          readAt: nowSec,
        };
      },
    });
    engine.start();

    // Fire 12 launches from the exact same creator concurrently
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        engine.enqueueLaunchCreator({
          creator: CREATOR_MULTI,
          token: addr(1000 + i),
          block: 20_100 + i,
          timestamp: nowSec - 5,
        }),
      ),
    );
    expect(results.filter(Boolean).length).toBe(1);

    // Excluded cases must all return false
    expect(
      await engine.enqueueLaunchCreator({ creator: INFRA, token: addr(2001), block: 20_200, timestamp: nowSec }),
    ).toBe(false);
    expect(
      await engine.enqueueLaunchCreator({
        creator: CREATOR_FARM,
        token: addr(2002),
        block: 20_201,
        timestamp: nowSec,
        launchFarm: true,
      }),
    ).toBe(false);
    expect(
      await engine.enqueueLaunchCreator({
        creator: CREATOR_CONTRACT_FUNDER,
        token: addr(2003),
        block: 20_202,
        timestamp: nowSec,
      }),
    ).toBe(false);

    // Stale non-farm creator (> 24h launchCount) MUST be queued for refresh
    expect(
      await engine.enqueueLaunchCreator({
        creator: CREATOR_STALE,
        token: addr(2004),
        block: 20_203,
        timestamp: nowSec,
      }),
    ).toBe(true);

    await waitUntil(() => (engine.healthStats()?.launchReadsDoneLastHour ?? 0) === 2);

    // Subsequent launch from CREATOR_MULTI now has a fresh stored record -> skipped!
    expect(
      await engine.enqueueLaunchCreator({
        creator: CREATOR_MULTI,
        token: addr(1999),
        block: 20_300,
        timestamp: nowSec,
      }),
    ).toBe(false);

    expect(readCounts.get(CREATOR_MULTI)).toBe(1);
    expect(readCounts.get(CREATOR_FARM) ?? 0).toBe(0);
    expect(readCounts.get(CREATOR_CONTRACT_FUNDER) ?? 0).toBe(0);
    expect(readCounts.get(INFRA) ?? 0).toBe(0);
    expect(launchCountRefreshCalls).toBe(1);
    const updatedStale = await store.getFirstFunder!(CREATOR_STALE);
    expect(updatedStale?.funderLaunchCount).toBe(3);

    engine.stop();
  });

  it('watch24 invokes onNewLaunch when registering a new launch', async () => {
    const store = createMemoryStore();
    const seen: Array<{ token: string; creator: string | null; block: number }> = [];
    const w24 = createWatch24({
      store,
      autostart: false,
      now: () => 1_800_000_000_000,
      head: async () => ({ head: 50_000, ts: 1_800_000_000 }),
      onNewLaunch: (info) => seen.push({ token: info.token, creator: info.creator, block: info.block }),
    });
    await w24.init();
    await w24.registerLaunch({
      token: addr(777),
      symbol: 'NEW1',
      launchpad: 'montra',
      creator: addr(888),
      block: 50_001,
      timestamp: 1_800_000_000,
    });
    // Registering the same token a second time must NOT double-fire onNewLaunch
    await w24.registerLaunch({
      token: addr(777),
      symbol: 'NEW1',
      launchpad: 'montra',
      creator: addr(888),
      block: 50_001,
      timestamp: 1_800_000_000,
    });
    expect(seen).toEqual([{ token: addr(777), creator: addr(888), block: 50_001 }]);
    w24.stop();
  });
});

describe('D3 #2: 30 calls/min budget holds & launch reads take priority over deep traces', () => {
  it('enforces maxLaunchReadRpcPerMin strictly in any rolling 60-second window (default 30/min)', async () => {
    expect(LAUNCH_READ_MAX_RPC_PER_MIN).toBe(30);
    const store = createMemoryStore();
    let fakeNowMs = 1_800_000_000_000;
    const callTimestamps: number[] = [];

    const engine = createOperatorEngine({
      store,
      maxLaunchReadRpcPerMin: 30,
      quietAfterUserMs: 0,
      yieldPollMs: 10,
      now: () => fakeNowMs,
      findFunderFn: async (wallet: string, opts): Promise<FirstFunderRecord> => {
        // Simulate a 32-call first-funder read across 2 launches/reads (exceeds 30 in 1 minute!)
        for (let i = 0; i < 32; i++) {
          await opts?.beforeStep?.(1);
          callTimestamps.push(fakeNowMs);
        }
        return {
          wallet: wallet.toLowerCase(),
          funder: null,
          txHash: null,
          block: null,
          blockTs: null,
          valueWei: null,
          valueHype: null,
          funderBalBeforeWei: null,
          funderPctMoved: null,
          funderNonceNow: null,
          funderIsContract: null,
          funderLaunchCount: null,
          funderLaunchCountAt: null,
          status: 'not_direct',
          readAt: Math.floor(fakeNowMs / 1000),
        };
      },
    });
    engine.start();

    await engine.enqueueLaunchCreator({
      creator: addr(301),
      token: addr(3001),
      block: 30_000,
      timestamp: Math.floor(fakeNowMs / 1000),
    });

    // Advance simulated clock in 2-second steps and verify rolling 60s calls NEVER exceed 30
    for (let step = 0; step < 35; step++) {
      await new Promise((r) => setTimeout(r, 15));
      const hs = engine.healthStats()!;
      expect(hs.launchReadCallsLastMin).toBeLessThanOrEqual(30);
      if (hs.launchReadsDoneLastHour >= 1) break;
      fakeNowMs += 2_000;
    }

    await waitUntil(() => (engine.healthStats()?.launchReadsDoneLastHour ?? 0) === 1);
    expect(callTimestamps.length).toBe(32);
    // Sliding 60-second window check across every recorded call timestamp
    for (let i = 0; i < callTimestamps.length; i++) {
      const winCount = callTimestamps.filter((t) => t > callTimestamps[i] - 60_000 && t <= callTimestamps[i]).length;
      expect(winCount).toBeLessThanOrEqual(30);
    }
    engine.stop();
  });

  it('gives launch reads priority above deep traces (deep trace yields while launch read runs)', async () => {
    const store = createMemoryStore();
    const nowSec = 1_800_000_000;
    const order: string[] = [];

    const DEEP_ROOT = addr(401);
    const DEEP_NEXT = addr(402);
    const LAUNCH_CR = addr(403);

    await store.upsertOperatorTraceJob!({
      rootWallet: DEEP_ROOT,
      nextWallet: DEEP_NEXT,
      hintBlock: 1000,
      hopsDone: 1,
      maxHops: 4,
      status: 'queued',
      stopReason: null,
      createdAt: nowSec - 60,
      updatedAt: nowSec - 60,
    });

    let watch24Behind = true; // Hold both lanes at start so both are queued together
    const engine = createOperatorEngine({
      store,
      maxDeepRpcPerMin: 0,
      maxLaunchReadRpcPerMin: 0,
      quietAfterUserMs: 0,
      yieldPollMs: 10,
      isWatch24Behind: () => watch24Behind,
      now: () => nowSec * 1000,
      findFunderFn: async (wallet: string, opts): Promise<FirstFunderRecord> => {
        const w = wallet.toLowerCase();
        await opts?.beforeStep?.(1);
        order.push(w === LAUNCH_CR ? 'launch_read' : 'deep_trace');
        return {
          wallet: w,
          funder: null,
          txHash: null,
          block: null,
          blockTs: null,
          valueWei: null,
          valueHype: null,
          funderBalBeforeWei: null,
          funderPctMoved: null,
          funderNonceNow: null,
          funderIsContract: null,
          funderLaunchCount: null,
          funderLaunchCountAt: null,
          status: 'not_direct',
          readAt: nowSec,
        };
      },
    });
    engine.start();

    await engine.enqueueLaunchCreator({
      creator: LAUNCH_CR,
      token: addr(4003),
      block: 40_000,
      timestamp: nowSec - 2,
    });

    // Release watch24 gate -> launch read MUST run before deep trace!
    watch24Behind = false;
    await waitUntil(() => order.length >= 2);
    expect(order[0]).toBe('launch_read');
    expect(order[1]).toBe('deep_trace');
    engine.stop();
  });

  it('gives launch reads priority above creator enrichment too', async () => {
    const store = createMemoryStore();
    const nowSec = 1_800_000_000;
    const order: string[] = [];
    const LAUNCH_CR = addr(411);
    const VISITOR_CR = addr(412);
    let releaseLaunchRead!: () => void;
    let launchReadStarted = false;
    const gate = new Promise<void>((r) => {
      releaseLaunchRead = r;
    });

    const engine = createOperatorEngine({
      store,
      maxLaunchReadRpcPerMin: 0,
      quietAfterUserMs: 0,
      yieldPollMs: 10,
      now: () => nowSec * 1000,
      enrichLaunchesFn: async () => {
        order.push('enrichment');
        return [];
      },
      findFunderFn: async (wallet: string, opts): Promise<FirstFunderRecord> => {
        const w = wallet.toLowerCase();
        await opts?.beforeStep?.(1);
        if (w === LAUNCH_CR) {
          launchReadStarted = true;
          order.push('launch_read_start');
          await gate;
          order.push('launch_read_end');
        }
        return {
          wallet: w,
          funder: null,
          txHash: null,
          block: null,
          blockTs: null,
          valueWei: null,
          valueHype: null,
          funderBalBeforeWei: null,
          funderPctMoved: null,
          funderNonceNow: null,
          funderIsContract: null,
          funderLaunchCount: null,
          funderLaunchCountAt: null,
          status: 'not_direct',
          readAt: nowSec,
        };
      },
    });
    engine.start();

    await engine.enqueueLaunchCreator({
      creator: LAUNCH_CR,
      token: addr(4111),
      block: 41_000,
      timestamp: nowSec - 1,
    });
    await waitUntil(() => launchReadStarted);

    // Trigger visitor lookup (which calls enrichCreatorLaunches before readAndStoreFunder) while launch read is active
    await engine.getCreatorOperator(VISITOR_CR, { hintBlock: 41_000 });
    await new Promise((r) => setTimeout(r, 60));
    // Enrichment MUST NOT have run while launch read is active!
    expect(order).toEqual(['launch_read_start']);

    releaseLaunchRead();
    await waitUntil(() => order.includes('enrichment'));
    expect(order).toEqual(['launch_read_start', 'launch_read_end', 'enrichment']);
    engine.stop();
  });
});

describe('D3 #3: Launch reads pause while watch24 is behind and resume on catch-up', () => {
  it('pauses launch reads while watch24 is behind (behind=true or lagBlocks > 300) and resumes when caught up', async () => {
    const store = createMemoryStore();
    const nowSec = 1_800_000_000;
    let watch24State: { behind: boolean; lagBlocks: number } = { behind: false, lagBlocks: 450 };
    const readsDone: string[] = [];

    const engine = createOperatorEngine({
      store,
      maxLaunchReadRpcPerMin: 0,
      quietAfterUserMs: 0,
      yieldPollMs: 10,
      isWatch24Behind: () => isWatch24StatusBehind(watch24State),
      now: () => nowSec * 1000,
      findFunderFn: async (wallet: string, opts): Promise<FirstFunderRecord> => {
        await opts?.beforeStep?.(1);
        readsDone.push(wallet.toLowerCase());
        return {
          wallet: wallet.toLowerCase(),
          funder: null,
          txHash: null,
          block: null,
          blockTs: null,
          valueWei: null,
          valueHype: null,
          funderBalBeforeWei: null,
          funderPctMoved: null,
          funderNonceNow: null,
          funderIsContract: null,
          funderLaunchCount: null,
          funderLaunchCountAt: null,
          status: 'not_direct',
          readAt: nowSec,
        };
      },
    });
    engine.start();

    await engine.enqueueLaunchCreator({
      creator: addr(501),
      token: addr(5001),
      block: 50_000,
      timestamp: nowSec - 10,
    });

    await new Promise((r) => setTimeout(r, 80));
    expect(readsDone.length).toBe(0);
    expect(engine.healthStats()?.launchReadsQueued).toBe(1);

    // Still behind when behind=true even with lagBlocks=50
    watch24State = { behind: true, lagBlocks: 50 };
    await new Promise((r) => setTimeout(r, 60));
    expect(readsDone.length).toBe(0);

    // Catch up -> resumes immediately!
    watch24State = { behind: false, lagBlocks: 20 };
    await waitUntil(() => readsDone.length === 1);
    expect(readsDone).toEqual([addr(501)]);
    expect(engine.healthStats()?.launchReadsQueued).toBe(0);
    expect(engine.healthStats()?.launchReadsDoneLastHour).toBe(1);
    engine.stop();
  });

  it('auto-lane non-enqueuing lookup returns pending without stealing a queued creator from the launch-reads lane', async () => {
    const store = createMemoryStore();
    const nowSec = 1_800_000_000;
    let watch24Behind = true;
    const CR = addr(555);
    let readCount = 0;

    const engine = createOperatorEngine({
      store,
      maxLaunchReadRpcPerMin: 0,
      quietAfterUserMs: 0,
      yieldPollMs: 10,
      isWatch24Behind: () => watch24Behind,
      now: () => nowSec * 1000,
      findFunderFn: async (wallet: string, opts): Promise<FirstFunderRecord> => {
        await opts?.beforeStep?.(1);
        readCount++;
        return {
          wallet: wallet.toLowerCase(),
          funder: null,
          txHash: null,
          block: null,
          blockTs: null,
          valueWei: null,
          valueHype: null,
          funderBalBeforeWei: null,
          funderPctMoved: null,
          funderNonceNow: null,
          funderIsContract: null,
          funderLaunchCount: null,
          funderLaunchCountAt: null,
          status: 'not_direct',
          readAt: nowSec,
        };
      },
    });
    engine.start();

    await engine.enqueueLaunchCreator({ creator: CR, token: addr(5551), block: 55_000, timestamp: nowSec - 5 });
    expect(engine.healthStats()?.launchReadsQueued).toBe(1);

    // Auto-scan read (`enqueueIfMissing: false`) sees `pending` and leaves the creator on the launch-reads lane!
    const autoResp = await engine.getCreatorOperator(CR, { hintBlock: 55_000, enqueueIfMissing: false });
    expect(autoResp.fundingStatus).toBe('pending');
    expect(engine.healthStats()?.launchReadsQueued).toBe(1);
    expect(readCount).toBe(0);

    // Release watch24 -> launch-reads lane executes the read cleanly once
    watch24Behind = false;
    await waitUntil(() => (engine.healthStats()?.launchReadsDoneLastHour ?? 0) === 1);
    expect(readCount).toBe(1);
    engine.stop();
  });
});

describe('D3 #4: Separate 60/hr new-launch vs 30/hr backfill rescore budgets + skip unscanned launches', () => {
  it('keeps the 60/hr new-launch rescore budget completely separate from the 30/hr backfill budget and skips unscanned tokens', async () => {
    expect(BACKFILL_RESCORE_MAX_PER_HOUR).toBe(30);
    expect(LAUNCH_RESCORE_MAX_PER_HOUR).toBe(60);

    const store = createMemoryStore();
    const nowSec = 1_800_000_000;
    const nowMs = nowSec * 1000;
    const backfillCalls: string[] = [];
    const launchCalls: string[] = [];

    const backfillSched = createOperatorRescoreScheduler({
      lane: 'backfill',
      maxPerHour: BACKFILL_RESCORE_MAX_PER_HOUR,
      now: () => nowMs,
      requestAuto: (tok) => {
        backfillCalls.push(tok);
        return Promise.resolve(makeReport(tok, addr(600), 70, 'high'));
      },
    });
    const launchSched = createOperatorRescoreScheduler({
      lane: 'launch',
      maxPerHour: LAUNCH_RESCORE_MAX_PER_HOUR,
      now: () => nowMs,
      requestAuto: (tok) => {
        launchCalls.push(tok);
        return Promise.resolve(makeReport(tok, addr(600), 70, 'high'));
      },
    });

    // Exhaust the entire 30/hour backfill budget first!
    for (let i = 0; i < 30; i++) {
      expect(
        backfillSched.enqueue(addr(6100 + i), 2, {
          creator: addr(600),
          operatorId: 'Operator #CAFE',
          minCreatorLevel: 'high',
          applyFloor: false,
        }),
      ).toBe(true);
    }
    // 31st backfill token is capped & deferred
    expect(
      backfillSched.enqueue(addr(6199), 2, {
        creator: addr(600),
        operatorId: 'Operator #CAFE',
        minCreatorLevel: 'high',
        applyFloor: false,
      }),
    ).toBe(false);
    expect(backfillSched.stats().deferred).toBe(1);

    // Seed an existing operator group (W_OLD1 -> W_OLD2 with 2 dead tokens -> high impact)
    const W_OLD1 = addr(6201);
    const W_OLD2 = addr(6202);
    const W_NEW = addr(6203);
    const TOK_SCANNED_NEW = addr(6301);
    const TOK_UNSCANNED_NEW = addr(6302);
    const TOK_OLD_BACKFILL = addr(6303);

    await store.upsertRadarLaunches!([
      makeRadarItem({ token: addr(6250), creator: W_OLD1, block: 1000, timestamp: nowSec - 7200, liquidityUsd: 0, quoteLiquidityUsd: 0 }),
      makeRadarItem({ token: addr(6251), creator: W_OLD2, block: 1001, timestamp: nowSec - 7000, liquidityUsd: 0, quoteLiquidityUsd: 0 }),
      makeRadarItem({ token: TOK_OLD_BACKFILL, creator: W_NEW, block: 18_000, timestamp: nowSec - 3600, score: 20, band: 'low' }),
    ]);
    await store.putFirstFunder!({
      wallet: W_OLD1,
      funder: W_OLD2,
      txHash: txHash(6201),
      block: 900,
      blockTs: nowSec - 10_000,
      valueWei: '5000000000000000000',
      valueHype: 5,
      funderBalBeforeWei: '5050000000000000000',
      funderPctMoved: 99,
      funderNonceNow: 5,
      funderIsContract: false,
      funderLaunchCount: 1,
      funderLaunchCountAt: nowSec,
      status: 'found',
      readAt: nowSec,
    });

    // Save first scan for TOK_SCANNED_NEW and TOK_OLD_BACKFILL, but leave TOK_UNSCANNED_NEW completely unscanned!
    const reports = new Map<string, ScanReport>([
      [TOK_SCANNED_NEW, makeReport(TOK_SCANNED_NEW, W_NEW, 20, 'low')],
      [TOK_OLD_BACKFILL, makeReport(TOK_OLD_BACKFILL, W_NEW, 20, 'low')],
    ]);
    await store.putFirstScore!({
      token: TOK_SCANNED_NEW,
      block: 20_500,
      scoredAt: nowSec - 30,
      scoreVersion: 2,
      score: 20,
      band: 'low',
      checks: [{ id: 'creator', level: 'low', value: '1 launch' }],
      forcedRules: [],
    });
    await store.putFirstScore!({
      token: TOK_OLD_BACKFILL,
      block: 18_000,
      scoredAt: nowSec - 3600,
      scoreVersion: 2,
      score: 20,
      band: 'low',
      checks: [{ id: 'creator', level: 'low', value: '1 launch' }],
      forcedRules: [],
    });

    const engine = createOperatorEngine({
      store,
      maxLaunchReadRpcPerMin: 0,
      quietAfterUserMs: 0,
      yieldPollMs: 10,
      now: () => nowMs,
      getLatestReport: async (t) => reports.get(t.toLowerCase()) ?? null,
      onRescoreToken: (tok, rank, meta) => backfillSched.enqueue(tok, rank, meta),
      onNewLaunchRescoreToken: (tok, rank, meta) => launchSched.enqueue(tok, rank, meta),
      getOperatorRescoreStats: () => ({
        queued: backfillSched.stats().queued + launchSched.stats().queued,
        deferred: backfillSched.stats().deferred + launchSched.stats().deferred,
        dropped: backfillSched.stats().dropped + launchSched.stats().dropped,
      }),
      findFunderFn: async (wallet: string, opts): Promise<FirstFunderRecord> => {
        await opts?.beforeStep?.(1);
        return {
          wallet: wallet.toLowerCase(),
          funder: W_OLD1,
          txHash: txHash(6203),
          block: 20_000,
          blockTs: nowSec - 60,
          valueWei: '5000000000000000000',
          valueHype: 5,
          funderBalBeforeWei: '5050000000000000000',
          funderPctMoved: 99,
          funderNonceNow: 5,
          funderIsContract: false,
          funderLaunchCount: 1,
          funderLaunchCountAt: nowSec,
          status: 'found',
          readAt: nowSec,
        };
      },
    });
    engine.start();

    // Register two new launches from W_NEW: one already scanned, one NOT scanned yet
    await engine.enqueueLaunchCreator({ creator: W_NEW, token: TOK_SCANNED_NEW, block: 20_500, timestamp: nowSec - 15 });
    await engine.enqueueLaunchCreator({ creator: W_NEW, token: TOK_UNSCANNED_NEW, block: 20_501, timestamp: nowSec - 10 });

    await waitUntil(() => (engine.healthStats()?.launchReadsDoneLastHour ?? 0) === 1);
    await waitUntil(() => launchCalls.includes(TOK_SCANNED_NEW));

    // Even though the 30/hr backfill budget was 100% full, TOK_SCANNED_NEW admitted immediately on the 60/hr launch budget!
    expect(launchCalls).toEqual([TOK_SCANNED_NEW]);
    // TOK_UNSCANNED_NEW was NEVER rescored (no first scan yet!)
    expect(launchCalls).not.toContain(TOK_UNSCANNED_NEW);
    expect(backfillCalls).not.toContain(TOK_UNSCANNED_NEW);
    // Older TOK_OLD_BACKFILL went to the backfill scheduler (which was full -> deferred, now 2 deferred!)
    expect(backfillSched.isDeferred(TOK_OLD_BACKFILL)).toBe(true);
    expect(backfillSched.stats().deferred).toBe(2);

    // Verify the launch scheduler itself enforces its own 60/hr cap independently
    for (let i = 0; i < 59; i++) {
      expect(
        launchSched.enqueue(addr(6400 + i), 2, {
          creator: W_NEW,
          operatorId: 'Operator #CAFE',
          minCreatorLevel: 'high',
          applyFloor: false,
        }),
      ).toBe(true);
    }
    expect(launchSched.stats().lastHour).toBe(60);
    // 61st launch rescore defers in FIFO without touching backfill
    expect(
      launchSched.enqueue(addr(6499), 2, {
        creator: W_NEW,
        operatorId: 'Operator #CAFE',
        minCreatorLevel: 'high',
        applyFloor: false,
      }),
    ).toBe(false);
    expect(launchSched.stats().deferred).toBe(1);

    // getCreatorRadarOperator returns raising chip for W_NEW and null for unlinked creator
    expect(engine.getCreatorRadarOperator(W_NEW, TOK_SCANNED_NEW)).toEqual({
      operatorId: expect.stringMatching(/^Operator #[0-9A-F]{4}$/),
      level: 'high',
    });
    expect(engine.getCreatorRadarOperator(addr(9999), addr(9998))).toBeNull();

    // In-flight scan race check: a fresh report saved WITHOUT operator impact queues rescore; one ALREADY high does not
    const raceTok = addr(6501);
    await engine.enqueueLaunchCreator({ creator: W_NEW, token: raceTok, block: 20_600, timestamp: nowSec });
    expect(engine.checkScannedReport(raceTok, makeReport(raceTok, W_NEW, 70, 'high'))).toBe(false);
    // Low report that raced past launch read triggers rescore (defers because launchSched already at 60/hr!)
    engine.checkScannedReport(raceTok, makeReport(raceTok, W_NEW, 20, 'low'));
    expect(launchSched.isDeferred(raceTok)).toBe(true);

    engine.stop();
    backfillSched.stop();
    launchSched.stop();
  });
});

describe('D3 #5: Radar Operator #XXXX chip, /operator/:id route, and 375 px non-overflow layout', () => {
  it('attaches operatorId/operatorLevel on GET /v1/launches only for raising groups, renders chip next to creator linking to OperatorCard, and fits 375 px without overflow', async () => {
    const store = createMemoryStore();
    const nowSec = 1_800_000_000;
    const CR_HIGH = addr(7001);
    const CR_CAUTION = addr(7002);
    const CR_CLEAN = addr(7003);

    await store.upsertRadarLaunches!([
      makeRadarItem({ token: addr(7101), symbol: 'HIGHTOK', creator: CR_HIGH, block: 21_003, timestamp: nowSec - 10 }),
      makeRadarItem({ token: addr(7102), symbol: 'CAUTTOK', creator: CR_CAUTION, block: 21_002, timestamp: nowSec - 20, score: 42, band: 'caution' }),
      makeRadarItem({ token: addr(7103), symbol: 'CLEANTOK', creator: CR_CLEAN, block: 21_001, timestamp: nowSec - 30, score: 15, band: 'low' }),
    ]);

    const ctx = makeCtx({
      store,
      now: () => nowSec * 1000,
      getCreatorRadarOperator: (creator) => {
        if (creator === CR_HIGH) return { operatorId: 'Operator #A3F2', level: 'high' };
        if (creator === CR_CAUTION) return { operatorId: 'Operator #B7C1', level: 'caution' };
        return null;
      },
    });

    const u = new URL('http://localhost/v1/launches?limit=10');
    const res = await handleEngine(new Request(u), u, 'GET', '/v1/launches', ctx);
    expect(res!.status).toBe(200);
    const body = await res!.json();
    expect(body.launches[0]).toMatchObject({ symbol: 'HIGHTOK', operatorId: 'Operator #A3F2', operatorLevel: 'high' });
    expect(body.launches[1]).toMatchObject({ symbol: 'CAUTTOK', operatorId: 'Operator #B7C1', operatorLevel: 'caution' });
    expect(body.launches[2].operatorId).toBeUndefined();

    // Server /operator/:id route returns HTTP 200 for valid operator IDs and 404 for invalid IDs
    const opPageUrl = new URL('http://localhost/operator/A3F2');
    const opPageRes = await handleApi(new Request(opPageUrl), opPageUrl, 'GET', '/operator/A3F2', ctx);
    expect(opPageRes!.status).toBe(200);
    expect(await opPageRes!.text()).toContain('Operator #A3F2 · Aletheia');

    const badOpUrl = new URL('http://localhost/operator/not-valid-op');
    const badOpRes = await handleApi(new Request(badOpUrl), badOpUrl, 'GET', '/operator/not-valid-op', ctx);
    expect(badOpRes!.status).toBe(404);

    // Render LiveRadar with both scanned (Creator X%) and unscanned (Creator 0x…) operator rows
    vi.spyOn(engineWs, 'subscribe').mockImplementation(() => () => {});
    vi.spyOn(api, 'radarLaunches').mockResolvedValue({
      launches: [
        makeRadarItem({
          token: addr(7101),
          symbol: 'HIGHTOK',
          creator: CR_HIGH,
          creatorHoldingPct: 8.5,
          top10Pct: 31.2,
          firstBlockBuyPct: 22.0,
          operatorId: 'Operator #A3F2',
          operatorLevel: 'high',
        }),
        makeRadarItem({
          token: addr(7102),
          symbol: 'CAUTTOK',
          creator: CR_CAUTION,
          scanned: false,
          score: null,
          band: null,
          creatorHoldingPct: null,
          top10Pct: null,
          firstBlockBuyPct: null,
          operatorId: 'Operator #B7C1',
          operatorLevel: 'caution',
        }),
        makeRadarItem({
          token: addr(7103),
          symbol: 'CLEANTOK',
          creator: CR_CLEAN,
          score: 12,
          band: 'low',
          creatorHoldingPct: 1,
        }),
      ],
      freshness: { head: 21_003, indexed: 21_003, ts: nowSec },
      nextCursor: null,
      totalMatching: 3,
      hiddenFarmsCount: 0,
      missingDataCount: 0,
      ignoredFilters: [],
    });
    vi.spyOn(api, 'health').mockResolvedValue({ ok: true, db: true, ai: true, lastTickAgeSec: 2 });

    const { container } = render(
      <MemoryRouter initialEntries={['/live']}>
        <LiveRadar />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText('$HIGHTOK')).toBeTruthy();
    });

    // Both chips render with existing high/caution classes (zero new colors) and link to /operator/XXXX
    const highChip = screen.getByRole('link', { name: 'Operator #A3F2' });
    expect(highChip.className).toContain('bchip');
    expect(highChip.className).toContain('high');
    expect(highChip.getAttribute('href')).toBe(`/operator/A3F2?wallet=${encodeURIComponent(CR_HIGH)}`);

    const cautChip = screen.getByRole('link', { name: 'Operator #B7C1' });
    expect(cautChip.className).toContain('bchip');
    expect(cautChip.className).toContain('caution');
    expect(cautChip.getAttribute('href')).toBe(`/operator/B7C1?wallet=${encodeURIComponent(CR_CAUTION)}`);

    // Clean row has NO operator chip
    const cleanRow = container.querySelector(`[data-t="${addr(7103)}"]`)!;
    expect(cleanRow.querySelector('.rad-op-chip')).toBeNull();

    // Valid HTML: zero nested <a> tags inside <a>
    expect(container.querySelectorAll('a a').length).toBe(0);

    // Chip sits inside the same .rad-creator-cell right next to the Creator label
    const highCreatorCell = highChip.closest('.rad-creator-cell')!;
    expect(highCreatorCell.textContent).toContain('Creator 8.5%');
    expect(highCreatorCell.textContent).toContain('Operator #A3F2');

    // Verify CSS rules enforce 375px non-overflow wrapping & reuse existing high/caution styles with zero new hex colors
    const appCss = fs.readFileSync(path.resolve(process.cwd(), 'src/styles/app.css'), 'utf8');
    expect(appCss).toMatch(/\.rad-list\{[^}]*overflow-x:\s*hidden/);
    expect(appCss).toMatch(/\.rad-row-sub\{[^}]*flex-wrap:\s*wrap[^}]*max-width:\s*100%/);
    expect(appCss).toMatch(/\.rad-creator-cell\{[^}]*flex-wrap:\s*wrap[^}]*max-width:\s*100%/);
    const chipRule = /\.rrow\s+\.rad-op-chip\{([^}]+)\}/.exec(appCss)?.[1] ?? '';
    expect(chipRule).toContain('max-width:100%');
    expect(chipRule).not.toMatch(/#[0-9a-f]{3,8}|rgb|hsl/i);

    // Render /operator/:id page and verify OperatorCard loads
    const mockOp: OperatorGroup = {
      id: 'Operator #A3F2',
      aliases: [],
      anchorWallet: CR_HIGH,
      wallets: [CR_HIGH, addr(7999)],
      links: [
        {
          linkKey: 'k1',
          fromWallet: addr(7999),
          toWallet: CR_HIGH,
          rule: 'money_chain',
          secondSignal: null,
          txHash: txHash(7001),
          block: 20_000,
          blockTs: nowSec - 500,
          valueHype: 10,
          pctMoved: 99,
          createdAt: nowSec - 500,
        },
      ],
      totalTokens: 3,
      deadTokens: 2,
      emptiedTokens: 0,
      aliveTokens: 1,
      unknownTokens: 0,
      tokens: [],
      updatedAt: nowSec,
    };
    vi.spyOn(api, 'operatorById').mockResolvedValue(mockOp);

    render(
      <MemoryRouter initialEntries={[`/operator/A3F2?wallet=${encodeURIComponent(CR_HIGH)}`]}>
        <Routes>
          <Route path="/operator/:id" element={<OperatorPage />} />
        </Routes>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('operator-card')).toBeTruthy();
    });
    expect(screen.getByText('Linked by funding transfers')).toBeTruthy();
  });

  it('sets browser tab title to Operator #XXXX for DC21, #DC21, and Operator #DC21, and keeps Not found for unknown paths', async () => {
    vi.spyOn(api, 'operatorById').mockResolvedValue(null);
    vi.spyOn(api, 'health').mockResolvedValue({ ok: true, db: true, ai: true, lastTickAgeSec: 1 });
    vi.spyOn(engineWs, 'subscribe').mockImplementation(() => () => {});

    const cases: Array<{ path: string; expected: string }> = [
      { path: '/operator/DC21?wallet=' + addr(7001), expected: 'Operator #DC21 · Aletheia' },
      { path: '/operator/%23DC21', expected: 'Operator #DC21 · Aletheia' },
      { path: '/operator/Operator%20%23dc21', expected: 'Operator #DC21 · Aletheia' },
      { path: '/operator/not-valid-op', expected: 'Not found · Aletheia' },
      { path: '/does-not-exist', expected: 'Not found · Aletheia' },
    ];

    for (const c of cases) {
      document.title = 'Aletheia';
      const { unmount } = render(
        <MemoryRouter initialEntries={[c.path]}>
          <Shell>
            <Routes>
              <Route path="/operator/:id" element={<OperatorPage />} />
              <Route path="*" element={<div>Not found</div>} />
            </Routes>
          </Shell>
        </MemoryRouter>,
      );
      await waitFor(() => {
        expect(document.title).toBe(c.expected);
      });
      unmount();
    }

    // Server /operator/%23DC21 also normalizes to Operator #DC21 (HTTP 200)
    const ctx = makeCtx();
    const uHash = new URL('http://localhost/operator/%23DC21');
    const rHash = await handleApi(new Request(uHash), uHash, 'GET', '/operator/%23DC21', ctx);
    expect(rHash!.status).toBe(200);
    expect(await rHash!.text()).toContain('Operator #DC21 · Aletheia');
  });
});

describe('D3 #6: /health operators launch-read fields and rolling median delay', () => {
  it('exposes launchReadsQueued, launchReadsDoneLastHour, launchReadCallsLastMin, and launchReadMedianDelaySec on /health', async () => {
    const store = createMemoryStore();
    let fakeNowMs = 1_800_000_000_000;
    const baseSec = Math.floor(fakeNowMs / 1000);

    const delaysToSimulate = [10, 30, 50]; // median = 30, all within 60s window
    let idx = 0;
    const engine = createOperatorEngine({
      store,
      maxLaunchReadRpcPerMin: 0,
      quietAfterUserMs: 0,
      yieldPollMs: 10,
      now: () => fakeNowMs,
      findFunderFn: async (wallet: string, opts): Promise<FirstFunderRecord> => {
        fakeNowMs = (baseSec + delaysToSimulate[idx++]) * 1000;
        await opts?.beforeStep?.(3);
        return {
          wallet: wallet.toLowerCase(),
          funder: null,
          txHash: null,
          block: null,
          blockTs: null,
          valueWei: null,
          valueHype: null,
          funderBalBeforeWei: null,
          funderPctMoved: null,
          funderNonceNow: null,
          funderIsContract: null,
          funderLaunchCount: null,
          funderLaunchCountAt: null,
          status: 'not_direct',
          readAt: Math.floor(fakeNowMs / 1000),
        };
      },
    });
    engine.start();

    const ctx = makeCtx({
      store,
      now: () => fakeNowMs,
      operatorStats: () => engine.healthStats(),
    });

    // Initially empty -> 0 done, median null
    const u = new URL('http://localhost/health');
    const h0 = await (await handleEngine(new Request(u), u, 'GET', '/health', ctx))!.json();
    expect(h0.operators.launchReadsQueued).toBe(0);
    expect(h0.operators.launchReadsDoneLastHour).toBe(0);
    expect(h0.operators.launchReadCallsLastMin).toBe(0);
    expect(h0.operators.launchReadMedianDelaySec).toBeNull();

    // Queue 3 launches all stamped at baseSec; finish at +10s, +30s, +90s -> median 30s
    await engine.enqueueLaunchCreator({ creator: addr(8001), token: addr(8101), block: 80_001, timestamp: baseSec });
    await engine.enqueueLaunchCreator({ creator: addr(8002), token: addr(8102), block: 80_002, timestamp: baseSec });
    await engine.enqueueLaunchCreator({ creator: addr(8003), token: addr(8103), block: 80_003, timestamp: baseSec });

    await waitUntil(() => (engine.healthStats()?.launchReadsDoneLastHour ?? 0) === 3);

    const h1 = await (await handleEngine(new Request(u), u, 'GET', '/health', ctx))!.json();
    const ops: OperatorHealthStats = h1.operators;
    expect(ops.launchReadsQueued).toBe(0);
    expect(ops.launchReadsDoneLastHour).toBe(3);
    expect(ops.launchReadCallsLastMin).toBe(9);
    expect(ops.launchReadMedianDelaySec).toBe(30);

    // Advance past 1 hour -> rolling 1h stats clear cleanly
    fakeNowMs = (baseSec + 3700) * 1000;
    const h2 = await (await handleEngine(new Request(u), u, 'GET', '/health', ctx))!.json();
    expect(h2.operators.launchReadsDoneLastHour).toBe(0);
    expect(h2.operators.launchReadsSkipped).toBe(0);
    expect(h2.operators.launchReadCallsLastMin).toBe(0);
    expect(h2.operators.launchReadMedianDelaySec).toBeNull();

    engine.stop();
  });

  it('logs operator_launch_read_skipped with reason queue_full and increments /health launchReadsSkipped when queue is full', async () => {
    const store = createMemoryStore();
    const nowSec = 1_800_000_000;
    const logs: Array<{ event: string; extra?: Record<string, unknown> }> = [];

    // Hold launch reads paused via watch24-behind so the bounded queue fills deterministically
    const engine = createOperatorEngine({
      store,
      maxLaunchQueue: 2,
      maxLaunchReadRpcPerMin: 0,
      quietAfterUserMs: 0,
      yieldPollMs: 10,
      isWatch24Behind: () => true,
      now: () => nowSec * 1000,
      log: (event, extra) => logs.push({ event, extra }),
      findFunderFn: async (wallet: string): Promise<FirstFunderRecord> => ({
        wallet: wallet.toLowerCase(),
        funder: null,
        txHash: null,
        block: null,
        blockTs: null,
        valueWei: null,
        valueHype: null,
        funderBalBeforeWei: null,
        funderPctMoved: null,
        funderNonceNow: null,
        funderIsContract: null,
        funderLaunchCount: null,
        funderLaunchCountAt: null,
        status: 'not_direct',
        readAt: nowSec,
      }),
    });
    engine.start();

    const ctx = makeCtx({
      store,
      now: () => nowSec * 1000,
      operatorStats: () => engine.healthStats(),
    });

    expect(await engine.enqueueLaunchCreator({ creator: addr(9101), token: addr(9201), block: 90_001, timestamp: nowSec })).toBe(true);
    expect(await engine.enqueueLaunchCreator({ creator: addr(9102), token: addr(9202), block: 90_002, timestamp: nowSec })).toBe(true);
    // 3rd distinct unread creator hits maxLaunchQueue=2 -> skipped with log & /health counter
    expect(await engine.enqueueLaunchCreator({ creator: addr(9103), token: addr(9203), block: 90_003, timestamp: nowSec })).toBe(false);

    const skippedLogs = logs.filter((l) => l.event === 'operator_launch_read_skipped');
    expect(skippedLogs).toHaveLength(1);
    expect(skippedLogs[0].extra).toMatchObject({
      wallet: addr(9103),
      token: addr(9203),
      reason: 'queue_full',
      maxLaunchQueue: 2,
    });

    const u = new URL('http://localhost/health');
    const h = await (await handleEngine(new Request(u), u, 'GET', '/health', ctx))!.json();
    expect(h.operators.launchReadsQueued).toBe(2);
    expect(h.operators.launchReadsSkipped).toBe(1);

    engine.stop();
  });
});
