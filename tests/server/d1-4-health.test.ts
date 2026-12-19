// Stage 3 D1.4: /health operator engine stats + 5-minute rolling RPC call & 429 window tests
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../server/types';
import { createAiClient } from '../../server/ai';
import { createMemoryStore } from '../../server/db/memoryStore';
import { createReportCache } from '../../server/engine/cache';
import { createOperatorEngine, type OperatorHealthStats } from '../../server/engine/operators';
import type { RouteCtx } from '../../server/routes/context';
import { handleEngine } from '../../server/routes/engine';
import { rpc, rpcConfig, rpc429Count, rpcCallCount } from '../../src/chain/rpc';
import type { FirstFunderRecord } from '../../src/lib/types';

const addr = (n: number) => '0x' + n.toString(16).padStart(40, '0');
const txHash = (n: number) => '0x' + n.toString(16).padStart(64, 'a');

function makeCtx(overrides: Partial<RouteCtx> = {}): RouteCtx {
  return {
    config: loadConfig({}),
    dbConfigured: false,
    store: createMemoryStore(),
    ai: createAiClient({ apiKey: '', baseUrl: '', models: [] }),
    cache: createReportCache(),
    scan: async () => null,
    freshness: () => ({ head: 27_100_000, indexed: 27_100_000, ts: 1_800_000_000 }),
    lastTickAgeSec: () => 1,
    queueInfo: () => ({ user: 0, auto: 0, running: 0 }),
    tierOf: async () => 'scout',
    htmlTemplate: () => '',
    clientIp: () => '127.0.0.1',
    now: () => 1_800_000_000_000,
    ...overrides,
  };
}

async function getHealth(ctx: RouteCtx) {
  const u = new URL('http://localhost/health');
  const res = await handleEngine(new Request(u), u, 'GET', '/health', ctx);
  expect(res).not.toBeNull();
  return { status: res!.status, body: await res!.json() };
}

async function waitUntil(pred: () => boolean | Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('Timed out waiting for condition');
}

describe('D1.4: /health operator engine stats and 5-minute RPC rolling window', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('exposes exact operators shape on /health while running/queued and after completions since start', async () => {
    const store = createMemoryStore();
    const nowSec = 1_800_000_000;
    const nowMs = nowSec * 1000;

    // Two 6-wallet chains: Chain A (capped at maxHops=4 -> max_hops_4), Chain B (natural end -> non_creator_funder)
    const A = Array.from({ length: 6 }, (_, i) => addr(6100 + i));
    const B = Array.from({ length: 6 }, (_, i) => addr(6200 + i));
    const OLD_DONE = addr(6399);

    await store.upsertRadarLaunches!(
      [...A, ...B.slice(1)].map((w, i) => ({
        token: addr(6400 + i),
        symbol: `H${i}`,
        launchpad: 'eleos' as const,
        creator: w,
        block: 1000 + i * 50,
        timestamp: nowSec - 1000 + i * 10,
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
      })),
    );

    const seedHop = async (w: string, f: string, n: number) => {
      await store.putFirstFunder!({
        wallet: w,
        funder: f,
        txHash: txHash(n),
        block: 1500,
        blockTs: nowSec - 500,
        valueWei: '46000000000000000000',
        valueHype: 46,
        funderBalBeforeWei: '46010000000000000000',
        funderPctMoved: 99.9,
        funderNonceNow: 15,
        funderIsContract: false,
        funderLaunchCount: 1,
        funderLaunchCountAt: nowSec,
        status: 'found',
        readAt: nowSec,
      });
    };
    await seedHop(A[5], A[4], 6105);
    await seedHop(A[4], A[3], 6104);
    await seedHop(B[5], B[4], 6205);
    await seedHop(B[4], B[3], 6204);

    // Pre-existing completed job from before start: must NOT count in completedDeepTraces or stopReasons
    await store.upsertOperatorTraceJob!({
      rootWallet: OLD_DONE,
      nextWallet: OLD_DONE,
      hintBlock: 1200,
      hopsDone: 10,
      maxHops: 200,
      status: 'done',
      stopReason: 'chain_end:not_direct',
      createdAt: nowSec - 3600,
      updatedAt: nowSec - 3500,
    });
    // Two pending jobs in FIFO order: A older (createdAt - 120s), B newer (createdAt - 45s)
    await store.upsertOperatorTraceJob!({
      rootWallet: A[5],
      nextWallet: A[3],
      hintBlock: 1500,
      hopsDone: 2,
      maxHops: 4,
      status: 'queued',
      stopReason: null,
      createdAt: nowSec - 120,
      updatedAt: nowSec - 120,
    });
    await store.upsertOperatorTraceJob!({
      rootWallet: B[5],
      nextWallet: B[3],
      hintBlock: 1500,
      hopsDone: 2,
      maxHops: 6,
      status: 'queued',
      stopReason: null,
      createdAt: nowSec - 45,
      updatedAt: nowSec - 45,
    });

    let gateHit = false;
    let releaseGate!: () => void;
    const gate = new Promise<void>((r) => {
      releaseGate = r;
    });

    const engine = createOperatorEngine({
      store,
      maxAutoHops: 2,
      maxDeepHops: 6,
      maxDeepRpcPerMin: 0,
      quietAfterUserMs: 0,
      now: () => nowMs,
      getLaunchCountFn: async () => 1,
      findFunderFn: async (wallet: string): Promise<FirstFunderRecord> => {
        const w = wallet.toLowerCase();
        if (w === A[3] && !gateHit) {
          gateHit = true;
          await gate;
        }
        const idxA = A.indexOf(w);
        if (idxA >= 0) {
          return {
            wallet: w,
            funder: idxA > 0 ? A[idxA - 1] : null,
            txHash: idxA > 0 ? txHash(6100 + idxA) : null,
            block: 1400 + idxA,
            blockTs: nowSec - 600,
            valueWei: '46000000000000000000',
            valueHype: 46,
            funderBalBeforeWei: '46010000000000000000',
            funderPctMoved: 99.9,
            funderNonceNow: 15,
            funderIsContract: false,
            funderLaunchCount: 1,
            funderLaunchCountAt: nowSec,
            status: idxA > 0 ? 'found' : 'not_direct',
            readAt: nowSec,
          };
        }
        const idxB = B.indexOf(w);
        return {
          wallet: w,
          funder: idxB > 0 ? B[idxB - 1] : null,
          txHash: idxB > 0 ? txHash(6200 + idxB) : null,
          block: 1400 + idxB,
          blockTs: nowSec - 600,
          valueWei: '46000000000000000000',
          valueHype: 46,
          funderBalBeforeWei: '46010000000000000000',
          funderPctMoved: 99.9,
          funderNonceNow: 15,
          funderIsContract: false,
          funderLaunchCount: idxB > 1 ? 1 : 0,
          funderLaunchCountAt: nowSec,
          status: idxB > 0 ? 'found' : 'not_direct',
          readAt: nowSec,
        };
      },
    });

    const ctx = makeCtx({
      store,
      now: () => nowMs,
      operatorStats: () => engine.healthStats(),
    });

    engine.start();
    await waitUntil(() => gateHit);

    // Mid-run: A is running, B is queued (age 45s), 0 completed since start (OLD_DONE excluded)
    const mid = await getHealth(ctx);
    expect(mid.status).toBe(200);
    expect(mid.body.ok).toBe(true);
    const opsMid: OperatorHealthStats = mid.body.operators;
    expect(opsMid).not.toBeNull();
    expect(Object.keys(opsMid).sort()).toEqual([
      'completedDeepTraces',
      'deepTraceCallsLastMin',
      'launchReadCallsLastMin',
      'launchReadMedianDelaySec',
      'launchReadsDoneLastHour',
      'launchReadsQueued',
      'launchReadsSkipped',
      'oldestQueuedAgeSec',
      'operatorRescores',
      'operatorRescoresDeferred',
      'operatorRescoresDropped',
      'queuedDeepTraces',
      'runningDeepTraces',
      'stopReasons',
    ]);
    expect(opsMid.runningDeepTraces).toBe(1);
    expect(opsMid.queuedDeepTraces).toBe(1);
    expect(opsMid.oldestQueuedAgeSec).toBe(45);
    expect(opsMid.deepTraceCallsLastMin).toBeGreaterThanOrEqual(1);
    expect(opsMid.completedDeepTraces).toBe(0);
    expect(opsMid.stopReasons).toEqual({});

    // Release gate and wait for both jobs to complete
    releaseGate();
    await waitUntil(async () => {
      const jA = await store.getOperatorTraceJob!(A[5]);
      const jB = await store.getOperatorTraceJob!(B[5]);
      return jA?.status === 'done' && jB?.status === 'done';
    });

    const done = await getHealth(ctx);
    expect(done.status).toBe(200);
    expect(done.body.operators).toEqual({
      runningDeepTraces: 0,
      queuedDeepTraces: 0,
      deepTraceCallsLastMin: expect.any(Number),
      completedDeepTraces: 2,
      stopReasons: {
        max_hops_4: 1,
        non_creator_funder: 1,
      },
      oldestQueuedAgeSec: null,
      operatorRescores: 0,
      operatorRescoresDeferred: 0,
      operatorRescoresDropped: 0,
      launchReadsQueued: 0,
      launchReadsDoneLastHour: 0,
      launchReadsSkipped: 0,
      launchReadCallsLastMin: 0,
      launchReadMedianDelaySec: null,
    });
    expect(done.body.operators.deepTraceCallsLastMin).toBeGreaterThanOrEqual(4);
    engine.stop();
  });

  it('returns operators: null when engine is not started, not configured, stopped, or throws', async () => {
    // 1. operatorStats not provided at all
    const rMissing = await getHealth(makeCtx());
    expect(rMissing.status).toBe(200);
    expect(rMissing.body.ok).toBe(true);
    expect(rMissing.body.operators).toBeNull();

    // 2. Engine created & wired, but start() has NOT been called yet
    const store = createMemoryStore();
    const engine = createOperatorEngine({ store, now: () => 1_800_000_000_000 });
    const ctx = makeCtx({ store, operatorStats: () => engine.healthStats() });

    const rNotStarted = await getHealth(ctx);
    expect(rNotStarted.status).toBe(200);
    expect(rNotStarted.body.operators).toBeNull();

    // Once started, returns live stats object
    engine.start();
    const rStarted = await getHealth(ctx);
    expect(rStarted.status).toBe(200);
    expect(rStarted.body.operators).toEqual({
      runningDeepTraces: 0,
      queuedDeepTraces: 0,
      deepTraceCallsLastMin: 0,
      completedDeepTraces: 0,
      stopReasons: {},
      oldestQueuedAgeSec: null,
      operatorRescores: 0,
      operatorRescoresDeferred: 0,
      operatorRescoresDropped: 0,
      launchReadsQueued: 0,
      launchReadsDoneLastHour: 0,
      launchReadsSkipped: 0,
      launchReadCallsLastMin: 0,
      launchReadMedianDelaySec: null,
    });

    // Once stopped, returns null again
    engine.stop();
    const rStopped = await getHealth(ctx);
    expect(rStopped.status).toBe(200);
    expect(rStopped.body.operators).toBeNull();

    // 3. Throwing operatorStats callback must never fail /health
    const rThrows = await getHealth(
      makeCtx({
        operatorStats: () => {
          throw new Error('stats unavailable');
        },
      }),
    );
    expect(rThrows.status).toBe(200);
    expect(rThrows.body.ok).toBe(true);
    expect(rThrows.body.operators).toBeNull();
  });

  it('tracks rpcCallsLast5Min and rpc429sLast5Min on /health and rolls them off after 5 minutes', async () => {
    const prevRetryBase = rpcConfig.retryBaseMs;
    const prevRetries = rpcConfig.retries;
    const prevMinGap = rpcConfig.minCallGapMs;
    const prevLogsGap = rpcConfig.logsGapMs;
    const prevCallUrl = rpcConfig.callUrl;

    // Pick a timestamp far ahead of real clock so prior test traffic is outside this 5-min window
    let fakeNow = 1_900_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

    rpcConfig.retryBaseMs = 1;
    rpcConfig.retries = 4;
    rpcConfig.minCallGapMs = 0;
    rpcConfig.logsGapMs = 0;
    rpcConfig.callUrl = null;

    const responses: Array<{ status: number; body: unknown }> = [
      // Burst 1 at T0: 429 -> 200 (2 calls, 1 x 429), then 200 (1 call) => +3 calls, +1 x 429
      { status: 429, body: { error: 'rate limited' } },
      { status: 200, body: { jsonrpc: '2.0', id: 1, result: '0x1' } },
      { status: 200, body: { jsonrpc: '2.0', id: 2, result: '0x2' } },
      // Burst 2 at T0 + 3 min: 429 -> 429 -> 200 => +3 calls, +2 x 429
      { status: 429, body: { error: 'rate limited' } },
      { status: 429, body: { error: 'rate limited' } },
      { status: 200, body: { jsonrpc: '2.0', id: 3, result: '0x3' } },
    ];
    let respIdx = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      const next = responses[respIdx++] ?? { status: 200, body: { jsonrpc: '2.0', id: 99, result: '0x0' } };
      return new Response(JSON.stringify(next.body), {
        status: next.status,
        headers: { 'content-type': 'application/json', 'retry-after': '0' },
      });
    });

    try {
      const baseTotalCalls = rpcCallCount();
      const baseTotal429s = rpc429Count();
      const ctx = makeCtx({ now: () => fakeNow });

      // Clean baseline at T0
      const h0 = await getHealth(ctx);
      expect(h0.body.rpcCallsLast5Min).toBe(0);
      expect(h0.body.rpc429sLast5Min).toBe(0);

      // Burst 1 at T0
      expect(await rpc<string>('eth_blockNumber', [])).toBe('0x1');
      expect(await rpc<string>('eth_blockNumber', [])).toBe('0x2');

      const hBurst1 = await getHealth(ctx);
      expect(hBurst1.body.rpcCallsLast5Min).toBe(3);
      expect(hBurst1.body.rpc429sLast5Min).toBe(1);
      expect(hBurst1.body.rpcCalls).toBe(baseTotalCalls + 3);
      expect(hBurst1.body.rpc429s).toBe(baseTotal429s + 1);

      // Burst 2 at T0 + 3 minutes
      fakeNow += 180_000;
      expect(await rpc<string>('eth_blockNumber', [])).toBe('0x3');

      const hBurst2 = await getHealth(ctx);
      expect(hBurst2.body.rpcCallsLast5Min).toBe(6);
      expect(hBurst2.body.rpc429sLast5Min).toBe(3);

      // At T0 + 4m 59s: Burst 1 is still inside the 300-second window
      fakeNow = 1_900_000_000_000 + 299_000;
      const hBeforeRoll = await getHealth(ctx);
      expect(hBeforeRoll.body.rpcCallsLast5Min).toBe(6);
      expect(hBeforeRoll.body.rpc429sLast5Min).toBe(3);

      // At T0 + 5m 00s: Burst 1 has rolled off cleanly; only Burst 2 remains
      fakeNow = 1_900_000_000_000 + 300_000;
      const hAfterFirstRoll = await getHealth(ctx);
      expect(hAfterFirstRoll.body.rpcCallsLast5Min).toBe(3);
      expect(hAfterFirstRoll.body.rpc429sLast5Min).toBe(2);

      // At T0 + 8m 00s: Burst 2 has also rolled off cleanly; cumulative totals stay intact
      fakeNow = 1_900_000_000_000 + 480_000;
      const hAfterAllRoll = await getHealth(ctx);
      expect(hAfterAllRoll.body.rpcCallsLast5Min).toBe(0);
      expect(hAfterAllRoll.body.rpc429sLast5Min).toBe(0);
      expect(hAfterAllRoll.body.rpcCalls).toBe(baseTotalCalls + 6);
      expect(hAfterAllRoll.body.rpc429s).toBe(baseTotal429s + 3);
    } finally {
      rpcConfig.retryBaseMs = prevRetryBase;
      rpcConfig.retries = prevRetries;
      rpcConfig.minCallGapMs = prevMinGap;
      rpcConfig.logsGapMs = prevLogsGap;
      rpcConfig.callUrl = prevCallUrl;
    }
  });
});
