// Stage 3 D2.1: Deferred operator rescore FIFO, watch24-behind pause gate, and 25-hop deep-trace fairness tests
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../server/types';
import { createAiClient } from '../../server/ai';
import { createMemoryStore } from '../../server/db/memoryStore';
import { createReportCache } from '../../server/engine/cache';
import {
  createOperatorEngine,
  createOperatorRescoreScheduler,
  DEEP_TRACE_YIELD_HOPS,
  isWatch24StatusBehind,
  WATCH24_LAG_BLOCK_THRESHOLD,
} from '../../server/engine/operators';
import type { RouteCtx } from '../../server/routes/context';
import { handleEngine } from '../../server/routes/engine';
import { CURRENT_SCORE_VERSION } from '../../src/scan/config';
import type { CheckResult, FirstFunderRecord, ScanReport } from '../../src/lib/types';

const addr = (n: number) => '0x' + n.toString(16).padStart(40, '0');
const txHash = (n: number) => '0x' + n.toString(16).padStart(64, 'd');

function cleanChecks(creatorOverride?: Partial<CheckResult>): CheckResult[] {
  return [
    { id: 'creator', level: 'low', value: 'first launch', evidence: [], ...creatorOverride },
    { id: 'holders', level: 'low', value: 'top 10 hold 12%', evidence: [] },
    { id: 'exit', level: 'low', value: '0% fee', evidence: [] },
    { id: 'liquidity', level: 'low', value: '$10k quote', evidence: [] },
    { id: 'contract', level: 'low', value: 'standard launchpad token', evidence: [] },
    { id: 'socials', level: 'low', value: 'links listed', evidence: [] },
  ];
}

function makeReport(
  token: string,
  creator: string,
  creatorLevel: 'low' | 'caution' | 'high',
  score: number,
  band: 'low' | 'caution' | 'high',
  nowMs: number,
): ScanReport {
  return {
    token: { address: token, name: 'TK', symbol: 'TK', launchpad: 'eleos', createdBlock: 1000, creator },
    checks: cleanChecks({
      level: creatorLevel,
      value: creatorLevel === 'high' ? '3 earlier tokens · 3 died' : 'first launch',
    }),
    score,
    band,
    scoreVersion: CURRENT_SCORE_VERSION,
    scannedAt: new Date(nowMs - 60_000).toISOString(),
    durationMs: 400,
  };
}

function makeHealthCtx(store: ReturnType<typeof createMemoryStore>, nowMs: () => number, operatorStats: RouteCtx['operatorStats']): RouteCtx {
  return {
    config: loadConfig({}),
    dbConfigured: false,
    store,
    ai: createAiClient({ apiKey: '', baseUrl: '', models: [] }),
    cache: createReportCache(),
    scan: async () => null,
    freshness: () => ({ head: 27_100_000, indexed: 27_100_000, ts: Math.floor(nowMs() / 1000) }),
    lastTickAgeSec: () => 1,
    operatorStats,
    queueInfo: () => ({ user: 0, auto: 0, running: 0 }),
    tierOf: async () => 'scout',
    htmlTemplate: () => '',
    clientIp: () => '127.0.0.1',
    now: nowMs,
  };
}

async function getHealth(ctx: RouteCtx) {
  const u = new URL('http://localhost/health');
  const res = await handleEngine(new Request(u), u, 'GET', '/health', ctx);
  expect(res).not.toBeNull();
  return { status: res!.status, body: await res!.json() };
}

async function waitUntil(pred: () => boolean | Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for condition');
}

function runLengths(seq: string[]): Array<{ label: string; count: number }> {
  const out: Array<{ label: string; count: number }> = [];
  for (const s of seq) {
    const last = out[out.length - 1];
    if (last && last.label === s) last.count++;
    else out.push({ label: s, count: 1 });
  }
  return out;
}

describe('Stage 3 D2.1: Deferred rescores, watch24 lag pause, and 25-hop deep-trace fairness', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('D2.1 #1a: defers capped rescores in FIFO order, dedupes keeping highest rank, drains when hourly budget frees, and reports /health counters', async () => {
    const store = createMemoryStore();
    let nowMs = 1_800_000_000_000;
    const requested: string[] = [];
    const logs: Array<{ event: string; extra?: Record<string, unknown> }> = [];

    const scheduler = createOperatorRescoreScheduler({
      maxPerHour: 2,
      maxDeferred: 10,
      retryDelaysMs: [10],
      drainMaxDelayMs: 25,
      now: () => nowMs,
      log: (event, extra) => logs.push({ event, extra }),
      requestAuto: (tok) => {
        requested.push(tok);
        return Promise.resolve(makeReport(tok, addr(10), 'high', 70, 'high', nowMs));
      },
    });

    const engine = createOperatorEngine({
      store,
      now: () => nowMs,
      getOperatorRescoreStats: () => scheduler.stats(),
    });
    engine.start();

    const meta = (creator: string, applyFloor = false) => ({
      creator,
      operatorId: 'Operator #DC21',
      minCreatorLevel: 'high' as const,
      applyFloor,
    });

    const T1 = addr(101);
    const T2 = addr(102);
    const T3 = addr(103);
    const T4 = addr(104);
    const T5 = addr(105);

    expect(scheduler.enqueue(T1, 2, meta(addr(11)))).toBe(true);
    expect(scheduler.enqueue(T2, 2, meta(addr(12)))).toBe(true);
    // Hourly cap (2) is full: T3, T4, T5 are deferred in FIFO order
    expect(scheduler.enqueue(T3, 2, meta(addr(13)))).toBe(false);
    expect(scheduler.enqueue(T4, 1, meta(addr(14), false))).toBe(false);
    expect(scheduler.enqueue(T5, 2, meta(addr(15)))).toBe(false);

    // Re-offering T4 with higher rank upgrades it in-place without changing FIFO position or duplicating;
    // re-offering with lower rank keeps the higher rank.
    expect(scheduler.enqueue(T4, 3, meta(addr(14), true))).toBe(false);
    expect(scheduler.enqueue(T4, 1, meta(addr(14), false))).toBe(false);

    expect(scheduler.deferredTokens().map((d) => [d.token, d.rank, d.meta.applyFloor])).toEqual([
      [T3, 2, false],
      [T4, 3, true],
      [T5, 2, false],
    ]);

    await waitUntil(() => scheduler.stats().completed === 2);
    expect(requested).toEqual([T1, T2]);

    const ctx = makeHealthCtx(store, () => nowMs, () => engine.healthStats());
    const h1 = await getHealth(ctx);
    expect(h1.status).toBe(200);
    expect(h1.body.operators.operatorRescores).toBe(2);
    expect(h1.body.operators.operatorRescoresDeferred).toBe(3);
    expect(h1.body.operators.operatorRescoresDropped).toBe(0);

    // Advance 61 minutes: 2 hourly slots open -> T3 and T4 (with rank 3!) drain in FIFO order; T5 waits
    nowMs += 61 * 60_000;
    const drained1 = await scheduler.drain();
    expect(drained1).toBe(2);
    await waitUntil(() => scheduler.stats().completed === 4);
    expect(requested).toEqual([T1, T2, T3, T4]);
    expect(
      logs.some((l) => l.event === 'operator_rescore_queued' && l.extra?.token === T4 && l.extra?.rank === 3 && l.extra?.fromDeferred === true),
    ).toBe(true);
    expect(scheduler.stats().deferred).toBe(1);

    // Advance another 61 minutes: T5 drains automatically via the scheduled timer (no manual drain() call!)
    nowMs += 61 * 60_000;
    await waitUntil(() => scheduler.stats().completed === 5);
    expect(requested).toEqual([T1, T2, T3, T4, T5]);

    const h2 = await getHealth(ctx);
    expect(h2.body.operators.operatorRescores).toBe(5);
    expect(h2.body.operators.operatorRescoresDeferred).toBe(0);
    expect(h2.body.operators.operatorRescoresDropped).toBe(0);

    scheduler.stop();
    engine.stop();
  });

  it('D2.1 #1b: bounds deferred FIFO (drops oldest with log), and re-checks 24h freshness + wouldOperatorRaiseReport before draining', async () => {
    const store = createMemoryStore();
    let nowMs = 1_800_000_000_000;
    const nowSec = () => Math.floor(nowMs / 1000);

    const C0 = addr(200);
    const C1 = addr(201);
    const T_DEAD1 = addr(210);
    const T_DEAD2 = addr(211);
    const T_ADMITTED = addr(220);
    const T_OLDEST = addr(221);
    const T_EXPIRE = addr(222);
    const T_ALREADY_HIGH = addr(223);
    const T_VALID = addr(224);

    // Seed C0 (2 dead tokens) and C1 (5 recent tokens, first scanned within 24h)
    await store.upsertRadarLaunches!([
      { token: T_DEAD1, symbol: 'D1', launchpad: 'eleos', creator: C0, block: 900, timestamp: nowSec() - 7200, launchFarm: false, creatorLaunches24h: 2, scanned: true, score: 80, band: 'high', forcedHigh: null, forcedHighs: [], liquidityUsd: 0, quoteLiquidityUsd: 0, creatorHoldingPct: 0, top10Pct: 10, firstBlockBuyPct: 0 },
      { token: T_DEAD2, symbol: 'D2', launchpad: 'eleos', creator: C0, block: 901, timestamp: nowSec() - 7100, launchFarm: false, creatorLaunches24h: 2, scanned: true, score: 80, band: 'high', forcedHigh: null, forcedHighs: [], liquidityUsd: 0, quoteLiquidityUsd: 0, creatorHoldingPct: 0, top10Pct: 10, firstBlockBuyPct: 0 },
      ...[T_ADMITTED, T_OLDEST, T_EXPIRE, T_ALREADY_HIGH, T_VALID].map((tok, i) => ({
        token: tok,
        symbol: `C${i}`,
        launchpad: 'eleos' as const,
        creator: C1,
        block: 1000 + i,
        timestamp: nowSec() - 3600,
        launchFarm: false,
        creatorLaunches24h: 5,
        scanned: true,
        score: 20,
        band: 'low' as const,
        forcedHigh: null,
        forcedHighs: [],
        liquidityUsd: 5000,
        quoteLiquidityUsd: 2500,
        creatorHoldingPct: 0,
        top10Pct: 10,
        firstBlockBuyPct: 0,
      })),
    ]);

    // T_EXPIRE was first scanned 23.5 h ago -> valid at t=0, expired (> 24 h) after 61 min!
    await store.putFirstScore!({ token: T_ADMITTED, block: 1000, scoredAt: nowSec() - 600, scoreVersion: CURRENT_SCORE_VERSION, band: 'low', score: 20, checks: [{ id: 'creator', level: 'low', value: 'first launch' }], forcedRules: [] });
    await store.putFirstScore!({ token: T_OLDEST, block: 1001, scoredAt: nowSec() - 600, scoreVersion: CURRENT_SCORE_VERSION, band: 'low', score: 20, checks: [{ id: 'creator', level: 'low', value: 'first launch' }], forcedRules: [] });
    await store.putFirstScore!({ token: T_EXPIRE, block: 1002, scoredAt: nowSec() - (23 * 3600 + 1800), scoreVersion: CURRENT_SCORE_VERSION, band: 'low', score: 20, checks: [{ id: 'creator', level: 'low', value: 'first launch' }], forcedRules: [] });
    await store.putFirstScore!({ token: T_ALREADY_HIGH, block: 1003, scoredAt: nowSec() - 600, scoreVersion: CURRENT_SCORE_VERSION, band: 'low', score: 20, checks: [{ id: 'creator', level: 'low', value: 'first launch' }], forcedRules: [] });
    await store.putFirstScore!({ token: T_VALID, block: 1004, scoredAt: nowSec() - 600, scoreVersion: CURRENT_SCORE_VERSION, band: 'low', score: 20, checks: [{ id: 'creator', level: 'low', value: 'first launch' }], forcedRules: [] });

    for (const tok of [T_ADMITTED, T_OLDEST, T_EXPIRE, T_ALREADY_HIGH, T_VALID]) {
      await store.putReportSnapshot!(tok, CURRENT_SCORE_VERSION, makeReport(tok, C1, 'low', 20, 'low', nowMs), nowMs - 600_000);
    }

    await store.putFirstFunder!({
      wallet: C1,
      funder: C0,
      txHash: txHash(201),
      block: 950,
      blockTs: nowSec() - 5000,
      valueWei: '46000000000000000000',
      valueHype: 46,
      funderBalBeforeWei: '46010000000000000000',
      funderPctMoved: 99.9,
      funderNonceNow: 10,
      funderIsContract: false,
      funderLaunchCount: 2,
      funderLaunchCountAt: nowSec(),
      status: 'found',
      readAt: nowSec(),
    });

    const requested: string[] = [];
    const logs: Array<{ event: string; extra?: Record<string, unknown> }> = [];
    let engine!: ReturnType<typeof createOperatorEngine>;

    const scheduler = createOperatorRescoreScheduler({
      maxPerHour: 1,
      maxDeferred: 3,
      retryDelaysMs: [10],
      now: () => nowMs,
      log: (event, extra) => logs.push({ event, extra }),
      canStillRescore: (token, entry) => engine.canRescoreDeferredToken(token, entry.meta),
      requestAuto: (tok) => {
        requested.push(tok);
        return Promise.resolve(makeReport(tok, C1, 'high', 42, 'caution', nowMs));
      },
    });

    engine = createOperatorEngine({
      store,
      now: () => nowMs,
      getOperatorRescoreStats: () => scheduler.stats(),
    });
    engine.start();
    await engine.rebuildGroups();

    const meta = { creator: C1, operatorId: 'Operator #TEST', minCreatorLevel: 'high' as const, applyFloor: false };
    // Admit T_ADMITTED (fills 1/hr cap), then defer 4 tokens with maxDeferred = 3 -> T_OLDEST dropped!
    expect(scheduler.enqueue(T_ADMITTED, 2, meta)).toBe(true);
    expect(scheduler.enqueue(T_OLDEST, 2, meta)).toBe(false);
    expect(scheduler.enqueue(T_EXPIRE, 2, meta)).toBe(false);
    expect(scheduler.enqueue(T_ALREADY_HIGH, 2, meta)).toBe(false);
    expect(scheduler.enqueue(T_VALID, 2, meta)).toBe(false);

    await waitUntil(() => scheduler.stats().completed === 1);
    expect(scheduler.deferredTokens().map((d) => d.token)).toEqual([T_EXPIRE, T_ALREADY_HIGH, T_VALID]);
    expect(scheduler.stats().dropped).toBe(1);
    expect(
      logs.some((l) => l.event === 'operator_rescore_dropped' && l.extra?.token === T_OLDEST && l.extra?.reason === 'deferred_queue_full'),
    ).toBe(true);

    // Before the next hour opens: T_ALREADY_HIGH gets a fresh high report (no longer raised by operator!)
    await store.putReportSnapshot!(T_ALREADY_HIGH, CURRENT_SCORE_VERSION, makeReport(T_ALREADY_HIGH, C1, 'high', 72, 'high', nowMs), nowMs);

    // Advance 61 minutes: T_EXPIRE crosses 24 h (dropped), T_ALREADY_HIGH no longer raises (dropped),
    // and T_VALID passes both re-checks and consumes the newly opened hourly slot!
    nowMs += 61 * 60_000;
    const admitted = await scheduler.drain();
    expect(admitted).toBe(1);
    await waitUntil(() => scheduler.stats().completed === 2);

    expect(requested).toEqual([T_ADMITTED, T_VALID]);
    expect(logs.some((l) => l.event === 'operator_rescore_dropped' && l.extra?.token === T_EXPIRE && l.extra?.reason === 'older_than_24h')).toBe(true);
    expect(logs.some((l) => l.event === 'operator_rescore_dropped' && l.extra?.token === T_ALREADY_HIGH && l.extra?.reason === 'no_longer_raises')).toBe(true);

    const ctx = makeHealthCtx(store, () => nowMs, () => engine.healthStats());
    const h = await getHealth(ctx);
    expect(h.body.operators.operatorRescores).toBe(2);
    expect(h.body.operators.operatorRescoresDeferred).toBe(0);
    expect(h.body.operators.operatorRescoresDropped).toBe(3);

    scheduler.stop();
    engine.stop();
  });

  it('D2.1 #2: pauses both operator rescores and deep-trace hops while watch24 is behind (behind=true or lagBlocks > 300), and resumes both when caught up', async () => {
    expect(WATCH24_LAG_BLOCK_THRESHOLD).toBe(300);
    expect(isWatch24StatusBehind(null)).toBe(false);
    expect(isWatch24StatusBehind({ behind: true, lagBlocks: 0 })).toBe(true);
    expect(isWatch24StatusBehind({ behind: false, lagBlocks: 300 })).toBe(false);
    expect(isWatch24StatusBehind({ behind: false, lagBlocks: 301 })).toBe(true);
    expect(isWatch24StatusBehind({ behind: false, lagBlocks: 120 })).toBe(false);

    const store = createMemoryStore();
    const nowSec = 1_800_000_000;
    const nowMs = nowSec * 1000;

    // 5-wallet chain for deep trace (W4 -> W3 -> W2 -> W1 -> W0) + rescore token on W4
    const W = Array.from({ length: 5 }, (_, i) => addr(300 + i));
    const T_RESCORE = addr(350);

    await store.upsertRadarLaunches!([
      { token: addr(340), symbol: 'D1', launchpad: 'eleos', creator: W[3], block: 900, timestamp: nowSec - 4000, launchFarm: false, creatorLaunches24h: 2, scanned: true, score: 80, band: 'high', forcedHigh: null, forcedHighs: [], liquidityUsd: 0, quoteLiquidityUsd: 0, creatorHoldingPct: 0, top10Pct: 10, firstBlockBuyPct: 0 },
      { token: addr(341), symbol: 'D2', launchpad: 'eleos', creator: W[3], block: 901, timestamp: nowSec - 3900, launchFarm: false, creatorLaunches24h: 2, scanned: true, score: 80, band: 'high', forcedHigh: null, forcedHighs: [], liquidityUsd: 0, quoteLiquidityUsd: 0, creatorHoldingPct: 0, top10Pct: 10, firstBlockBuyPct: 0 },
      { token: T_RESCORE, symbol: 'RES', launchpad: 'eleos', creator: W[4], block: 1000, timestamp: nowSec - 300, launchFarm: false, creatorLaunches24h: 1, scanned: true, score: 20, band: 'low', forcedHigh: null, forcedHighs: [], liquidityUsd: 5000, quoteLiquidityUsd: 2500, creatorHoldingPct: 0, top10Pct: 10, firstBlockBuyPct: 0 },
    ]);
    await store.putFirstScore!({ token: T_RESCORE, block: 1000, scoredAt: nowSec - 300, scoreVersion: CURRENT_SCORE_VERSION, band: 'low', score: 20, checks: [{ id: 'creator', level: 'low', value: 'first launch' }], forcedRules: [] });
    await store.putReportSnapshot!(T_RESCORE, CURRENT_SCORE_VERSION, makeReport(T_RESCORE, W[4], 'low', 20, 'low', nowMs), nowMs - 300_000);

    await store.putFirstFunder!({
      wallet: W[4],
      funder: W[3],
      txHash: txHash(304),
      block: 980,
      blockTs: nowSec - 1000,
      valueWei: '46000000000000000000',
      valueHype: 46,
      funderBalBeforeWei: '46010000000000000000',
      funderPctMoved: 99.9,
      funderNonceNow: 10,
      funderIsContract: false,
      funderLaunchCount: 2,
      funderLaunchCountAt: nowSec,
      status: 'found',
      readAt: nowSec,
    });

    // Queued deep trace starting at W[3]
    await store.upsertOperatorTraceJob!({
      rootWallet: W[4],
      nextWallet: W[3],
      hintBlock: 980,
      hopsDone: 1,
      maxHops: 200,
      status: 'queued',
      stopReason: null,
      createdAt: nowSec - 30,
      updatedAt: nowSec - 30,
    });

    let watch24State = { behind: true, lagBlocks: 40 };
    const isBehind = () => isWatch24StatusBehind(watch24State);
    const requestedRescores: string[] = [];
    const deepHopsRead: string[] = [];
    let pauseAfterFirstHop = true;

    let engine!: ReturnType<typeof createOperatorEngine>;
    const scheduler = createOperatorRescoreScheduler({
      maxPerHour: 30,
      watch24PollMs: 20,
      retryDelaysMs: [10],
      now: () => nowMs,
      isWatch24Behind: isBehind,
      canStillRescore: (tok, entry) => engine.canRescoreDeferredToken(tok, entry.meta),
      requestAuto: (tok) => {
        requestedRescores.push(tok);
        return Promise.resolve(makeReport(tok, W[4], 'high', 42, 'caution', nowMs));
      },
    });

    engine = createOperatorEngine({
      store,
      maxDeepRpcPerMin: 0,
      deepTraceHopPauseMs: 0,
      yieldPollMs: 15,
      quietAfterUserMs: 0,
      now: () => nowMs,
      isWatch24Behind: isBehind,
      onRescoreToken: (tok, rank, meta) => scheduler.enqueue(tok, rank, meta),
      getOperatorRescoreStats: () => scheduler.stats(),
      getLaunchCountFn: async () => 1,
      findFunderFn: async (wallet: string): Promise<FirstFunderRecord> => {
        const w = wallet.toLowerCase();
        deepHopsRead.push(w);
        if (pauseAfterFirstHop && w === W[3]) {
          pauseAfterFirstHop = false;
          // Simulate watch24 falling behind mid-trace right after hop 1 starts
          watch24State = { behind: false, lagBlocks: 450 };
        }
        const idx = W.indexOf(w);
        return {
          wallet: w,
          funder: idx > 0 ? W[idx - 1] : null,
          txHash: idx > 0 ? txHash(300 + idx) : null,
          block: 900 + idx,
          blockTs: nowSec - 2000,
          valueWei: '46000000000000000000',
          valueHype: 46,
          funderBalBeforeWei: '46010000000000000000',
          funderPctMoved: 99.9,
          funderNonceNow: 10,
          funderIsContract: false,
          funderLaunchCount: idx > 0 ? 1 : 0,
          funderLaunchCountAt: nowSec,
          status: idx > 0 ? 'found' : 'not_direct',
          readAt: nowSec,
        };
      },
    });

    engine.start();
    // Trigger group rebuild while watch24.behind === true
    await engine.rebuildGroups();
    await new Promise((r) => setTimeout(r, 90));

    // While watch24.behind === true: NO rescore queued and NO deep-trace hop started!
    expect(requestedRescores).toEqual([]);
    expect(scheduler.stats().queued).toBe(0);
    expect(scheduler.stats().deferred).toBe(1);
    expect(deepHopsRead).toEqual([]);

    // Also verify behind === false with lagBlocks > 300 still keeps both paused!
    watch24State = { behind: false, lagBlocks: 350 };
    await new Promise((r) => setTimeout(r, 90));
    expect(requestedRescores).toEqual([]);
    expect(scheduler.stats().queued).toBe(0);
    expect(scheduler.stats().deferred).toBe(1);
    expect(deepHopsRead).toEqual([]);

    // Watch24 catches up (behind === false and lagBlocks <= 300) -> deep trace starts hop 1 (W[3]),
    // which simulates watch24 falling behind again mid-trace (lagBlocks = 450); hop 2 (W[2]) MUST wait!
    watch24State = { behind: false, lagBlocks: 100 };
    await waitUntil(() => deepHopsRead.length === 1);
    await new Promise((r) => setTimeout(r, 90));
    expect(deepHopsRead).toEqual([W[3]]); // Did NOT start hop 2 (W[2]) while lagBlocks = 450!

    // Watch24 catches up cleanly -> BOTH deferred rescore and remaining deep-trace hops finish!
    watch24State = { behind: false, lagBlocks: 0 };
    await waitUntil(async () => {
      const job = await store.getOperatorTraceJob!(W[4]);
      return scheduler.stats().completed === 1 && job?.status === 'done';
    });

    expect(requestedRescores).toEqual([T_RESCORE]);
    expect(scheduler.stats().queued).toBe(1);
    expect(scheduler.stats().deferred).toBe(0);
    expect(deepHopsRead).toEqual([W[3], W[2], W[1], W[0]]);
    expect((await store.getOperatorTraceJob!(W[4]))?.stopReason).toBe('chain_end:not_direct');

    scheduler.stop();
    engine.stop();
  });

  it('D2.1 #3: two deep-trace jobs alternate every 25 hops; one job runs straight through; resume after restart preserves progress without re-reads', async () => {
    expect(DEEP_TRACE_YIELD_HOPS).toBe(25);

    const makeChainHelper = (prefix: string, base: number, len: number, nowSec: number) => {
      const wallets = Array.from({ length: len }, (_, i) => addr(base + i));
      const launches = wallets.map((w, i) => ({
        token: addr(base + 50_000 + i),
        symbol: `${prefix}${i}`,
        launchpad: 'eleos' as const,
        creator: w,
        block: 1000 + i,
        timestamp: nowSec - 1000,
        launchFarm: false,
        creatorLaunches24h: 1,
        scanned: true,
        score: 70,
        band: 'high' as const,
        forcedHigh: null,
        forcedHighs: [],
        liquidityUsd: 0,
        quoteLiquidityUsd: 0,
        creatorHoldingPct: 0,
        top10Pct: 20,
        firstBlockBuyPct: 0,
      }));
      return { wallets, launches };
    };

    const makeRecord = (wallets: string[], idx: number, base: number, nowSec: number): FirstFunderRecord => ({
      wallet: wallets[idx],
      funder: idx > 0 ? wallets[idx - 1] : null,
      txHash: idx > 0 ? txHash(base + idx) : null,
      block: 1000 + idx,
      blockTs: nowSec - 2000,
      valueWei: '46000000000000000000',
      valueHype: 46,
      funderBalBeforeWei: '46010000000000000000',
      funderPctMoved: 99.9,
      funderNonceNow: 15,
      funderIsContract: false,
      funderLaunchCount: idx > 0 ? 1 : 0,
      funderLaunchCountAt: nowSec,
      status: idx > 0 ? 'found' : 'not_direct',
      readAt: nowSec,
    });

    // --- Part A: Two 60-hop jobs alternate strictly every 25 hops (25, 25, 25, 25, 10, 10) ---
    {
      const store = createMemoryStore();
      const nowSec = 1_800_000_000;
      const chainA = makeChainHelper('A', 10_000, 60, nowSec); // 60 wallets -> 60 hops to reach W[0]'s not_direct
      const chainB = makeChainHelper('B', 20_000, 60, nowSec);
      await store.upsertRadarLaunches!([...chainA.launches, ...chainB.launches]);

      // Queue A (older) and B (newer), both with 60 hops to run and maxHops = 200
      await store.upsertOperatorTraceJob!({
        rootWallet: chainA.wallets[59],
        nextWallet: chainA.wallets[59],
        hintBlock: 2000,
        hopsDone: 0,
        maxHops: 200,
        status: 'queued',
        stopReason: null,
        createdAt: nowSec - 20,
        updatedAt: nowSec - 20,
      });
      await store.upsertOperatorTraceJob!({
        rootWallet: chainB.wallets[59],
        nextWallet: chainB.wallets[59],
        hintBlock: 2000,
        hopsDone: 0,
        maxHops: 200,
        status: 'queued',
        stopReason: null,
        createdAt: nowSec - 10,
        updatedAt: nowSec - 10,
      });

      const orderLog: string[] = [];
      let maxConcurrentRunning = 0;
      const logs: Array<{ event: string; extra?: Record<string, unknown> }> = [];

      const engine = createOperatorEngine({
        store,
        maxDeepHops: 200,
        maxDeepRpcPerMin: 0,
        deepTraceHopPauseMs: 0,
        quietAfterUserMs: 0,
        now: () => nowSec * 1000, // Frozen clock proves fairness does not depend on wall-clock ticks!
        log: (event, extra) => logs.push({ event, extra }),
        getLaunchCountFn: async () => 1,
        findFunderFn: async (wallet: string) => {
          const jobs = await store.listRunningOperatorTraceJobs!();
          const running = jobs.filter((j) => j.status === 'running');
          if (running.length > maxConcurrentRunning) maxConcurrentRunning = running.length;
          const w = wallet.toLowerCase();
          const idxA = chainA.wallets.indexOf(w);
          if (idxA >= 0) {
            orderLog.push('A');
            return makeRecord(chainA.wallets, idxA, 10_000, nowSec);
          }
          const idxB = chainB.wallets.indexOf(w);
          orderLog.push('B');
          return makeRecord(chainB.wallets, idxB, 20_000, nowSec);
        },
      });

      engine.start();
      await waitUntil(async () => {
        const jA = await store.getOperatorTraceJob!(chainA.wallets[59]);
        const jB = await store.getOperatorTraceJob!(chainB.wallets[59]);
        return jA?.status === 'done' && jB?.status === 'done';
      });

      expect(maxConcurrentRunning).toBe(1);
      expect(runLengths(orderLog)).toEqual([
        { label: 'A', count: 25 },
        { label: 'B', count: 25 },
        { label: 'A', count: 25 },
        { label: 'B', count: 25 },
        { label: 'A', count: 10 },
        { label: 'B', count: 10 },
      ]);
      expect((await store.getOperatorTraceJob!(chainA.wallets[59]))?.stopReason).toBe('chain_end:not_direct');
      expect((await store.getOperatorTraceJob!(chainB.wallets[59]))?.stopReason).toBe('chain_end:not_direct');
      expect(logs.filter((l) => l.event === 'operator_deep_trace_yield').length).toBe(4);
      engine.stop();
    }

    // --- Part B: Single 60-hop job with no other job queued runs straight through (0 yields) ---
    {
      const store = createMemoryStore();
      const nowSec = 1_800_000_000;
      const chainS = makeChainHelper('S', 30_000, 60, nowSec);
      await store.upsertRadarLaunches!(chainS.launches);

      await store.upsertOperatorTraceJob!({
        rootWallet: chainS.wallets[59],
        nextWallet: chainS.wallets[59],
        hintBlock: 2000,
        hopsDone: 0,
        maxHops: 200,
        status: 'queued',
        stopReason: null,
        createdAt: nowSec - 10,
        updatedAt: nowSec - 10,
      });

      const logs: Array<{ event: string; extra?: Record<string, unknown> }> = [];
      let hops = 0;

      const engine = createOperatorEngine({
        store,
        maxDeepHops: 200,
        maxDeepRpcPerMin: 0,
        deepTraceHopPauseMs: 0,
        quietAfterUserMs: 0,
        now: () => nowSec * 1000,
        log: (event, extra) => logs.push({ event, extra }),
        getLaunchCountFn: async () => 1,
        findFunderFn: async (wallet: string) => {
          hops++;
          const idx = chainS.wallets.indexOf(wallet.toLowerCase());
          return makeRecord(chainS.wallets, idx, 30_000, nowSec);
        },
      });

      engine.start();
      await waitUntil(async () => (await store.getOperatorTraceJob!(chainS.wallets[59]))?.status === 'done');

      expect(hops).toBe(60);
      expect(logs.filter((l) => l.event === 'operator_deep_trace_yield').length).toBe(0);
      expect((await store.getOperatorTraceJob!(chainS.wallets[59]))?.stopReason).toBe('chain_end:not_direct');
      engine.stop();
    }

    // --- Part C: Resume after restart mid-alternation finishes both jobs without re-reading earlier hops ---
    {
      const store = createMemoryStore();
      let nowSec = 1_800_000_000;
      const chainX = makeChainHelper('X', 40_000, 40, nowSec);
      const chainY = makeChainHelper('Y', 50_000, 40, nowSec);
      await store.upsertRadarLaunches!([...chainX.launches, ...chainY.launches]);

      await store.upsertOperatorTraceJob!({
        rootWallet: chainX.wallets[39],
        nextWallet: chainX.wallets[39],
        hintBlock: 2000,
        hopsDone: 0,
        maxHops: 200,
        status: 'queued',
        stopReason: null,
        createdAt: nowSec - 20,
        updatedAt: nowSec - 20,
      });
      await store.upsertOperatorTraceJob!({
        rootWallet: chainY.wallets[39],
        nextWallet: chainY.wallets[39],
        hintBlock: 2000,
        hopsDone: 0,
        maxHops: 200,
        status: 'queued',
        stopReason: null,
        createdAt: nowSec - 10,
        updatedAt: nowSec - 10,
      });

      const readCounts = new Map<string, number>();
      let yReadsInEngine1 = 0;
      let stoppedEngine1 = false;
      let engine1!: ReturnType<typeof createOperatorEngine>;

      const makeFinder = (stopOnY10: boolean) => async (wallet: string) => {
        const w = wallet.toLowerCase();
        readCounts.set(w, (readCounts.get(w) ?? 0) + 1);
        nowSec += 1;
        const idxX = chainX.wallets.indexOf(w);
        if (idxX >= 0) {
          return makeRecord(chainX.wallets, idxX, 40_000, nowSec);
        }
        const idxY = chainY.wallets.indexOf(w);
        if (stopOnY10) {
          yReadsInEngine1++;
          if (yReadsInEngine1 >= 10 && !stoppedEngine1) {
            stoppedEngine1 = true;
            // Let this hop finish saving before stopping on next microtask
            setTimeout(() => engine1.stop(), 0);
          }
        }
        return makeRecord(chainY.wallets, idxY, 50_000, nowSec);
      };

      engine1 = createOperatorEngine({
        store,
        maxDeepHops: 200,
        maxDeepRpcPerMin: 0,
        deepTraceHopPauseMs: 5,
        quietAfterUserMs: 0,
        now: () => nowSec * 1000,
        getLaunchCountFn: async () => 1,
        findFunderFn: makeFinder(true),
      });

      engine1.start();
      await waitUntil(() => stoppedEngine1);
      await new Promise((r) => setTimeout(r, 30));
      engine1.stop();

      const midX = await store.getOperatorTraceJob!(chainX.wallets[39]);
      const midY = await store.getOperatorTraceJob!(chainY.wallets[39]);
      expect(midX?.status).toBe('queued');
      expect(midX?.hopsDone).toBe(25);
      expect(midY?.status).toBe('running');
      expect((midY?.hopsDone ?? 0) >= 10).toBe(true);

      // Fresh process (engine2) resumes Y right where engine1 stopped, then finishes X
      const engine2 = createOperatorEngine({
        store,
        maxDeepHops: 200,
        maxDeepRpcPerMin: 0,
        deepTraceHopPauseMs: 0,
        quietAfterUserMs: 0,
        now: () => nowSec * 1000,
        getLaunchCountFn: async () => 1,
        findFunderFn: makeFinder(false),
      });
      engine2.start();
      await waitUntil(async () => {
        const jX = await store.getOperatorTraceJob!(chainX.wallets[39]);
        const jY = await store.getOperatorTraceJob!(chainY.wallets[39]);
        return jX?.status === 'done' && jY?.status === 'done';
      });

      expect((await store.getOperatorTraceJob!(chainX.wallets[39]))?.hopsDone).toBe(40);
      expect((await store.getOperatorTraceJob!(chainY.wallets[39]))?.hopsDone).toBe(40);
      for (const w of [...chainX.wallets, ...chainY.wallets]) {
        expect(readCounts.get(w)).toBe(1);
      }
      engine2.stop();
    }

    // --- Part D: 200-hop cap & stop reason stay intact when alternating with another job ---
    {
      const store = createMemoryStore();
      const nowSec = 1_800_000_000;
      const chainLong = makeChainHelper('L', 60_000, 206, nowSec); // > 200 hops -> must stop at max_hops_200
      const chainShort = makeChainHelper('M', 70_000, 30, nowSec); // 30 hops -> natural chain_end:not_direct
      await store.upsertRadarLaunches!([...chainLong.launches, ...chainShort.launches]);

      await store.upsertOperatorTraceJob!({
        rootWallet: chainLong.wallets[205],
        nextWallet: chainLong.wallets[205],
        hintBlock: 2000,
        hopsDone: 0,
        maxHops: 200,
        status: 'queued',
        stopReason: null,
        createdAt: nowSec - 20,
        updatedAt: nowSec - 20,
      });
      await store.upsertOperatorTraceJob!({
        rootWallet: chainShort.wallets[29],
        nextWallet: chainShort.wallets[29],
        hintBlock: 2000,
        hopsDone: 0,
        maxHops: 200,
        status: 'queued',
        stopReason: null,
        createdAt: nowSec - 10,
        updatedAt: nowSec - 10,
      });

      const engine = createOperatorEngine({
        store,
        maxDeepHops: 200,
        maxDeepRpcPerMin: 0,
        deepTraceHopPauseMs: 0,
        quietAfterUserMs: 0,
        now: () => nowSec * 1000,
        getLaunchCountFn: async () => 1,
        findFunderFn: async (wallet: string) => {
          const w = wallet.toLowerCase();
          const idxL = chainLong.wallets.indexOf(w);
          if (idxL >= 0) return makeRecord(chainLong.wallets, idxL, 60_000, nowSec);
          const idxM = chainShort.wallets.indexOf(w);
          return makeRecord(chainShort.wallets, idxM, 70_000, nowSec);
        },
      });

      engine.start();
      await waitUntil(async () => {
        const jL = await store.getOperatorTraceJob!(chainLong.wallets[205]);
        const jM = await store.getOperatorTraceJob!(chainShort.wallets[29]);
        return jL?.status === 'done' && jM?.status === 'done';
      }, 10_000);

      const doneL = await store.getOperatorTraceJob!(chainLong.wallets[205]);
      const doneM = await store.getOperatorTraceJob!(chainShort.wallets[29]);
      expect(doneL?.hopsDone).toBe(200);
      expect(doneL?.stopReason).toBe('max_hops_200');
      expect(doneM?.hopsDone).toBe(30);
      expect(doneM?.stopReason).toBe('chain_end:not_direct');
      engine.stop();
    }
  });
});
