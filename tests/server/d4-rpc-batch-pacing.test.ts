// Stage 3 D4: Part A (/health per-lane & per-method 5m RPC stats), Part B (JSON-RPC micro-batching),
// and Part C (adaptive pacing for background lanes without slowing user scans or watch24).
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RPC_BATCH_ENABLED,
  RPC_BATCH_MAX_SIZE,
  RPC_PACING_STEPS,
  RpcError,
  blockNumber,
  resetRpcPacing,
  rpc,
  rpc429Count,
  rpcByMethodLast5Min,
  rpcByPriorityLast5Min,
  rpcCallCount,
  rpcConfig,
  rpcHttpRequestCount,
  rpcHttpRequestsLast5Min,
  rpcPacingFactor,
  rpcStats,
} from '../../src/chain/rpc';
import { runWithRpcPriority } from '../../server/engine/rpcPriority';
import { createOperatorEngine } from '../../server/engine/operators';
import { createRadarBackfill } from '../../server/engine/radarBackfill';
import { createMemoryStore } from '../../server/db/memoryStore';
import { createReportCache } from '../../server/engine/cache';
import { handleEngine } from '../../server/routes/engine';
import type { RouteCtx } from '../../server/routes/context';
import { loadConfig } from '../../server/types';
import { createAiClient } from '../../server/ai';
import type { FirstFunderRecord } from '../../src/lib/types';

const origFetch = globalThis.fetch;

function restoreRpcDefaults() {
  globalThis.fetch = origFetch;
  rpcConfig.url = 'https://rpc.elysium.kinetiq.xyz';
  rpcConfig.callUrl = null;
  rpcConfig.maxInFlight = 4;
  rpcConfig.retryBaseMs = 5;
  rpcConfig.retries = 5;
  rpcConfig.minCallGapMs = 0;
  rpcConfig.logsGapMs = 0;
  rpcConfig.batchEnabled = RPC_BATCH_ENABLED;
  rpcConfig.batchWindowMs = 10;
  rpcConfig.batchMaxSize = RPC_BATCH_MAX_SIZE;
  rpcConfig.pacingStepIntervalMs = 30_000;
  rpcConfig.pacingMinCalls = 30;
  rpcConfig.publicCuPerSec = 0;
  rpcConfig.publicCuBurst = 5;
  resetRpcPacing();
}

function makeCtx(overrides: Partial<RouteCtx> = {}): RouteCtx {
  return {
    config: loadConfig({}),
    dbConfigured: false,
    store: createMemoryStore(),
    ai: createAiClient({ apiKey: '', baseUrl: '', models: [] }),
    cache: createReportCache(),
    scan: async () => null,
    freshness: () => ({ head: 27_600_000, indexed: 27_600_000, ts: 1_950_000_000 }),
    lastTickAgeSec: () => 1,
    queueInfo: () => ({ user: 0, auto: 0, running: 0 }),
    tierOf: async () => 'scout',
    htmlTemplate: () => '',
    clientIp: () => '127.0.0.1',
    now: () => 1_950_000_000_000,
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  restoreRpcDefaults();
});

describe('D4 Part B: JSON-RPC micro-batching', () => {
  it('merges ready calls within window and splits cleanly at max 20 per batch, counting HTTP requests separately from calls', async () => {
    expect(RPC_BATCH_ENABLED).toBe(true);
    expect(RPC_BATCH_MAX_SIZE).toBe(20);

    const postSizes: number[] = [];
    globalThis.fetch = vi.fn(async (_u: unknown, init: RequestInit) => {
      const parsed = JSON.parse(String(init.body));
      if (Array.isArray(parsed)) {
        postSizes.push(parsed.length);
        return new Response(
          JSON.stringify(
            parsed.map((item: { id: number; params: unknown[] }) => ({
              jsonrpc: '2.0',
              id: item.id,
              result: item.params[0] === 0 ? null : `0x${Number(item.params[0]).toString(16)}`,
            })),
          ),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      postSizes.push(1);
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: '0x0' }), { status: 200 });
    }) as typeof fetch;

    const callsBefore = rpcCallCount();
    const httpBefore = rpcHttpRequestCount();

    const results = await runWithRpcPriority('auto', () =>
      Promise.all(Array.from({ length: 25 }, (_, i) => rpc<string | null>('eth_call', [i]))),
    );

    expect(results[0]).toBeNull();
    expect(results[1]).toBe('0x1');
    expect(results[24]).toBe('0x18');
    expect(postSizes).toEqual([20, 5]);
    expect(rpcCallCount() - callsBefore).toBe(25);
    expect(rpcHttpRequestCount() - httpBefore).toBe(2);
  });

  it('falls back to single calls only for missing or malformed items while preserving valid results and JSON-RPC errors', async () => {
    const payloads: Array<{ isArray: boolean; methods: string[] }> = [];
    globalThis.fetch = vi.fn(async (_u: unknown, init: RequestInit) => {
      const parsed = JSON.parse(String(init.body));
      if (Array.isArray(parsed)) {
        payloads.push({ isArray: true, methods: parsed.map((x: { method: string }) => x.method) });
        const [a, b, _missing, malformed] = parsed;
        return new Response(
          JSON.stringify([
            { jsonrpc: '2.0', id: a.id, result: '0xok' },
            { jsonrpc: '2.0', id: b.id, error: { code: -32000, message: 'execution reverted', data: '0xdead' } },
            // _missing intentionally omitted
            { jsonrpc: '2.0', id: malformed.id }, // malformed: neither result nor error
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      payloads.push({ isArray: false, methods: [parsed.method] });
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: `single:${parsed.params[0]}` }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    const settled = await runWithRpcPriority('auto', () =>
      Promise.allSettled([
        rpc<string>('eth_call', ['good']),
        rpc<string>('eth_call', ['revert']),
        rpc<string>('eth_getBalance', ['missing']),
        rpc<string>('eth_getCode', ['malformed']),
      ]),
    );

    expect(settled[0]).toEqual({ status: 'fulfilled', value: '0xok' });
    expect(settled[1].status).toBe('rejected');
    expect((settled[1] as PromiseRejectedResult).reason).toMatchObject({
      name: 'RpcError',
      code: -32000,
      message: 'execution reverted',
      data: '0xdead',
    });
    expect(settled[2]).toEqual({ status: 'fulfilled', value: 'single:missing' });
    expect(settled[3]).toEqual({ status: 'fulfilled', value: 'single:malformed' });

    // Exactly 1 batch POST + 2 single fallback POSTs (only missing & malformed fell back; good & revert did not)
    expect(payloads.filter((p) => p.isArray).length).toBe(1);
    expect(payloads.filter((p) => !p.isArray).length).toBe(2);
  });

  it('retries every call when a batch POST returns HTTP 429 and counts 429s per call', async () => {
    let attempts = 0;
    globalThis.fetch = vi.fn(async (_u: unknown, init: RequestInit) => {
      attempts++;
      const parsed = JSON.parse(String(init.body));
      if (attempts === 1) {
        return new Response('rate limited', { status: 429, headers: { 'retry-after': '0' } });
      }
      if (Array.isArray(parsed)) {
        return new Response(
          JSON.stringify(parsed.map((x: { id: number; params: unknown[] }) => ({ jsonrpc: '2.0', id: x.id, result: `ok:${x.params[0]}` }))),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: `ok:${parsed.params[0]}` }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    const r429Before = rpc429Count();
    const res = await runWithRpcPriority('auto', () =>
      Promise.all([
        rpc<string>('eth_call', ['a']),
        rpc<string>('eth_call', ['b']),
        rpc<string>('eth_call', ['c']),
      ]),
    );
    expect(res).toEqual(['ok:a', 'ok:b', 'ok:c']);
    expect(rpc429Count() - r429Before).toBe(3);
    expect(attempts).toBeGreaterThanOrEqual(2);
  });

  it('never batches eth_getLogs calls', async () => {
    const seen: Array<{ isArray: boolean; method: string | string[] }> = [];
    globalThis.fetch = vi.fn(async (_u: unknown, init: RequestInit) => {
      const parsed = JSON.parse(String(init.body));
      if (Array.isArray(parsed)) {
        seen.push({ isArray: true, method: parsed.map((x: { method: string }) => x.method) });
        return new Response(
          JSON.stringify(parsed.map((x: { id: number }) => ({ jsonrpc: '2.0', id: x.id, result: '0x1' }))),
          { status: 200 },
        );
      }
      seen.push({ isArray: false, method: parsed.method });
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: parsed.method === 'eth_getLogs' ? [] : '0x1' }),
        { status: 200 },
      );
    }) as typeof fetch;

    await runWithRpcPriority('auto', () =>
      Promise.all([
        rpc('eth_getLogs', [{ fromBlock: '0x1', toBlock: '0x2' }]),
        rpc('eth_getLogs', [{ fromBlock: '0x3', toBlock: '0x4' }]),
        rpc('eth_blockNumber', []),
        rpc('eth_call', [{ to: '0x1', data: '0x' }, 'latest']),
      ]),
    );

    const logPosts = seen.filter((s) =>
      Array.isArray(s.method) ? s.method.includes('eth_getLogs') : s.method === 'eth_getLogs',
    );
    expect(logPosts.length).toBe(2);
    expect(logPosts.every((p) => !p.isArray)).toBe(true);
    // The 2 non-log calls coalesced into 1 batch
    expect(seen.some((s) => s.isArray && Array.isArray(s.method) && s.method.length === 2)).toBe(true);
  });

  it('sends every call singly when the off switch (batchEnabled=false) is set, and releases slots on hung batches', async () => {
    rpcConfig.batchEnabled = false;
    const isArrayFlags: boolean[] = [];
    globalThis.fetch = vi.fn(async (_u: unknown, init: RequestInit) => {
      const parsed = JSON.parse(String(init.body));
      isArrayFlags.push(Array.isArray(parsed));
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: '0x9' }), { status: 200 });
    }) as typeof fetch;

    const httpBefore = rpcHttpRequestCount();
    const res = await Promise.all(Array.from({ length: 6 }, () => rpc<string>('eth_blockNumber', [])));
    expect(res).toEqual(Array(6).fill('0x9'));
    expect(isArrayFlags).toEqual(Array(6).fill(false));
    expect(rpcHttpRequestCount() - httpBefore).toBe(6);

    // Re-enable batching and confirm a hung batch frees its slot immediately on timeout
    rpcConfig.batchEnabled = true;
    rpcConfig.retries = 0;
    globalThis.fetch = vi.fn(() => new Promise<Response>(() => {})) as typeof fetch;
    const errs = await Promise.all([
      rpc('eth_blockNumber', [], { timeoutMs: 30, retries: 0 }).catch((e) => e),
      rpc('eth_call', [{ to: '0x1', data: '0x' }, 'latest'], { timeoutMs: 30, retries: 0 }).catch((e) => e),
    ]);
    expect(errs.every((e) => e instanceof RpcError && e.code === 'timeout')).toBe(true);
    expect(rpcStats().inFlight).toBe(0);
  });
});

describe('D4 Part A & Part C: /health per-lane/per-method stats and adaptive pacing', () => {
  it('reports rpcByPriorityLast5Min, rpcByMethodLast5Min, rpcHttpRequests*, and rpcPacingFactor on /health and steps factor up/down cleanly', async () => {
    let fakeNow = 1_960_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    resetRpcPacing();
    rpcConfig.batchEnabled = true;
    rpcConfig.batchWindowMs = 5;
    rpcConfig.pacingStepIntervalMs = 10_000;
    rpcConfig.pacingMinCalls = 10;
    rpcConfig.retries = 0;

    let fail429 = false;
    globalThis.fetch = vi.fn(async (_u: unknown, init: RequestInit) => {
      if (fail429) return new Response('rate limited', { status: 429, headers: { 'retry-after': '0' } });
      const parsed = JSON.parse(String(init.body));
      if (Array.isArray(parsed)) {
        return new Response(
          JSON.stringify(parsed.map((x: { id: number }) => ({ jsonrpc: '2.0', id: x.id, result: '0x1' }))),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: '0x1' }), { status: 200 });
    }) as typeof fetch;

    // 1. Send 8 successful auto eth_call (1 batch HTTP req) + 4 failed 429 auto eth_getBalance (1 batch HTTP req) => 4/12 = 33.3% > 15%
    await runWithRpcPriority('auto', () => Promise.all(Array.from({ length: 8 }, () => rpc('eth_call', []))));
    fail429 = true;
    await runWithRpcPriority('auto', () =>
      Promise.allSettled(Array.from({ length: 4 }, () => rpc('eth_getBalance', [], { retries: 0 }))),
    );
    // Plus 2 user eth_blockNumber calls (ok) => total 4/14 = 28.6% > 15%
    fail429 = false;
    await runWithRpcPriority('user', () => Promise.all([rpc('eth_blockNumber', []), rpc('eth_blockNumber', [])]));

    const ctx = makeCtx({ now: () => fakeNow });
    const u = new URL('http://localhost/health');
    const h1 = await (await handleEngine(new Request(u), u, 'GET', '/health', ctx))!.json();

    expect(h1.rpcHttpRequestsLast5Min).toBe(3); // 3 batched HTTP POSTs for 14 JSON-RPC calls
    expect(h1.rpcCallsLast5Min).toBe(14);
    expect(h1.rpc429sLast5Min).toBe(4);
    expect(h1.rpcByPriorityLast5Min.auto).toEqual({ calls: 12, r429: 4 });
    expect(h1.rpcByPriorityLast5Min.user).toEqual({ calls: 2, r429: 0 });
    expect(h1.rpcByMethodLast5Min.eth_call).toEqual({ calls: 8, r429: 0 });
    expect(h1.rpcByMethodLast5Min.eth_getBalance).toEqual({ calls: 4, r429: 4 });
    expect(h1.rpcByMethodLast5Min.eth_blockNumber).toEqual({ calls: 2, r429: 0 });
    // First eval saw 28.6% > 15% -> stepped up from 1 to 1.25
    expect(h1.rpcPacingFactor).toBe(RPC_PACING_STEPS[1]);

    // Step up again after pacingStepIntervalMs while still > 15%
    fakeNow += 10_000;
    expect(rpcPacingFactor(fakeNow)).toBe(RPC_PACING_STEPS[2]); // 1.5

    // Now send 50 clean calls so 429 share drops to 4/64 = 6.25% < 8% -> steps back down!
    await runWithRpcPriority('auto', () => Promise.all(Array.from({ length: 50 }, () => rpc('eth_call', []))));
    fakeNow += 10_000;
    expect(rpcPacingFactor(fakeNow)).toBe(RPC_PACING_STEPS[1]); // 1.25
    fakeNow += 10_000;
    expect(rpcPacingFactor(fakeNow)).toBe(RPC_PACING_STEPS[0]); // 1

    // Advance past 5 minutes -> per-lane, per-method, and HTTP 5-min rings all roll off cleanly
    fakeNow += 305_000;
    expect(rpcHttpRequestsLast5Min(fakeNow)).toBe(0);
    expect(rpcByPriorityLast5Min(fakeNow).auto).toEqual({ calls: 0, r429: 0 });
    expect(rpcByMethodLast5Min(fakeNow)).toEqual({});
  });

  it('slows paced background lanes (auto paced, launch reads, radar backfill) under high 429s, while NEVER slowing user scans or watch24', async () => {
    let fakeNow = 1_970_000_000_000;
    resetRpcPacing();
    rpcConfig.batchEnabled = false; // isolate pure pacing gap timing
    rpcConfig.minCallGapMs = 30;
    rpcConfig.logsGapMs = 30;
    rpcConfig.pacingStepIntervalMs = 0;
    rpcConfig.pacingMinCalls = 4;
    rpcConfig.retries = 0;

    let fail429 = true;
    globalThis.fetch = vi.fn(async (_u: unknown, init: RequestInit) => {
      if (fail429) return new Response('rate limited', { status: 429, headers: { 'retry-after': '0' } });
      const parsed = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: '0x1' }), { status: 200 });
    }) as typeof fetch;

    // Drive adaptive factor all the way up to 4x via 429s
    for (let i = 0; i < 6; i++) {
      await runWithRpcPriority('auto', () => rpc('eth_call', [], { retries: 0 }).catch(() => {}));
    }
    fail429 = false;
    for (let s = 0; s < RPC_PACING_STEPS.length; s++) {
      rpcPacingFactor(Date.now() + s);
    }
    expect(rpcPacingFactor(Date.now() + 100)).toBe(4);
    // Clear 429 cooldowns without resetting pacingStepIndex by letting them expire (retryBaseMs=5ms)
    await new Promise((r) => setTimeout(r, 15));

    // 1. User scans: 2 sequential calls must NOT wait for minCallGapMs * 4 (120ms)
    const tUser0 = Date.now();
    await runWithRpcPriority('user', async () => {
      await rpc('eth_blockNumber', []);
      await rpc('eth_blockNumber', []);
    });
    const userMs = Date.now() - tUser0;
    expect(userMs).toBeLessThan(60);

    // 2. watch24 itself (without paced:true): 2 sequential calls use base 30ms gap (1x), NOT 120ms (4x)
    const tW240 = Date.now();
    await runWithRpcPriority('watch24', async () => {
      await rpc('eth_blockNumber', []);
      await rpc('eth_blockNumber', []);
    });
    const w24Ms = Date.now() - tW240;
    expect(w24Ms).toBeLessThan(85);

    // 3. Adaptive-paced background lane ({ priority: 'auto', paced: true }): 2 sequential calls wait ~120ms (4x of 30ms)!
    const tBg0 = Date.now();
    await runWithRpcPriority({ priority: 'auto', paced: true }, async () => {
      await rpc('eth_blockNumber', []);
      await rpc('eth_blockNumber', []);
    });
    const bgMs = Date.now() - tBg0;
    expect(bgMs).toBeGreaterThanOrEqual(95);

    // 4. Operator launch-reads lane respects getPacingFactor (at 2x factor, 2 calls at 60/min take 2s gap instead of 1s)
    const store = createMemoryStore();
    let opNow = fakeNow;
    const callTimes: number[] = [];
    const engine = createOperatorEngine({
      store,
      maxLaunchReadRpcPerMin: 60, // base gap = 1000ms; at 2x factor -> 2000ms
      getPacingFactor: () => 2,
      quietAfterUserMs: 0,
      yieldPollMs: 10,
      now: () => opNow,
      findFunderFn: async (wallet: string, opts): Promise<FirstFunderRecord> => {
        await opts?.beforeStep?.(1);
        callTimes.push(opNow);
        await opts?.beforeStep?.(1);
        callTimes.push(opNow);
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
          readAt: Math.floor(opNow / 1000),
        };
      },
    });
    engine.start();
    await engine.enqueueLaunchCreator({
      creator: '0x' + '1'.repeat(40),
      token: '0x' + '2'.repeat(40),
      block: 1000,
      timestamp: Math.floor(opNow / 1000),
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(callTimes.length).toBe(1);
    opNow += 1_500; // > base 1000ms, still < 2x (2000ms) -> must STILL wait!
    await new Promise((r) => setTimeout(r, 25));
    expect(callTimes.length).toBe(1);
    opNow += 600; // now 2100ms >= 2000ms -> 2nd call proceeds!
    await vi.waitFor(() => expect(callTimes.length).toBe(2));
    engine.stop();

    // 5. Radar backfill accepts getPacingFactor cleanly and scales chunk pause
    let factorRead = 0;
    const bf = createRadarBackfill({
      store,
      cache: createReportCache(),
      pauseMs: 10,
      chunkBlocks: 10_000,
      getPacingFactor: () => {
        factorRead++;
        return 2;
      },
      head: async () => ({ head: 20_000, ts: Math.floor(fakeNow / 1000) }),
      blockTs: async (b) => Math.floor(fakeNow / 1000) - (20_000 - b),
      launchesInRange: async () => [],
    });
    bf.start();
    await vi.waitFor(() => expect(factorRead).toBeGreaterThanOrEqual(1), { timeout: 2000 });
    bf.stop();
  });

  it('retries and counts per-item JSON-RPC -32017 rate limits inside HTTP 200 batch responses without re-running succeeded items', async () => {
    resetRpcPacing();
    rpcConfig.batchEnabled = true;
    rpcConfig.batchWindowMs = 10;
    rpcConfig.retryBaseMs = 5;

    const reqCountByMethod: Record<string, number> = {};
    let batchAttempt = 0;
    globalThis.fetch = vi.fn(async (_u: unknown, init: RequestInit) => {
      const parsed = JSON.parse(String(init.body));
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const it of items) reqCountByMethod[it.method] = (reqCountByMethod[it.method] ?? 0) + 1;
      batchAttempt++;
      if (batchAttempt === 1 && Array.isArray(parsed)) {
        // First 2 succeed; last 2 receive Conduit's HTTP 200 per-item -32017 rate limit error
        return new Response(
          JSON.stringify(
            parsed.map((it: { id: number }, idx: number) =>
              idx < 2
                ? { jsonrpc: '2.0', id: it.id, result: `ok-${idx}` }
                : { jsonrpc: '2.0', id: it.id, error: { code: -32017, message: 'Rate Limit Exceeded.' } },
            ),
          ),
          { status: 200 },
        );
      }
      const res = Array.isArray(parsed)
        ? parsed.map((it: { id: number }) => ({ jsonrpc: '2.0', id: it.id, result: `retry-${it.id}` }))
        : { jsonrpc: '2.0', id: parsed.id, result: `retry-${parsed.id}` };
      return new Response(JSON.stringify(res), { status: 200 });
    }) as typeof fetch;

    const r429Before = rpc429Count();
    const out = await runWithRpcPriority('auto', () =>
      Promise.all([
        rpc<string>('eth_getCode', ['0x1']),
        rpc<string>('eth_getBalance', ['0x2']),
        rpc<string>('eth_call', [{ to: '0x3', data: '0x01' }]),
        rpc<string>('eth_call', [{ to: '0x4', data: '0x02' }]),
      ]),
    );
    expect(out[0]).toBe('ok-0');
    expect(out[1]).toBe('ok-1');
    expect(out[2]).toMatch(/^retry-/);
    expect(out[3]).toMatch(/^retry-/);
    // Only the 2 rate-limited items counted as 429 and retried; succeeded items ran once
    expect(rpc429Count() - r429Before).toBe(2);
    expect(reqCountByMethod.eth_getCode).toBe(1);
    expect(reqCountByMethod.eth_getBalance).toBe(1);
    expect(reqCountByMethod.eth_call).toBe(4); // 2 initial + 2 retries
  });

  it('public CU smoother caps heavy eth_call batches to burst while packing 20 cheap calls, and serves user and watch24 ahead of auto', async () => {
    resetRpcPacing();
    rpcConfig.batchEnabled = true;
    rpcConfig.batchWindowMs = 15;
    rpcConfig.batchMaxSize = 20;
    rpcConfig.publicCuPerSec = 50; // fast enough for unit test (<100ms), deterministic ordering
    rpcConfig.publicCuBurst = 5;

    const batchSizes: Array<{ methods: string[]; size: number }> = [];
    const dispatchOrder: string[] = [];
    globalThis.fetch = vi.fn(async (_u: unknown, init: RequestInit) => {
      const parsed = JSON.parse(String(init.body));
      const items = Array.isArray(parsed) ? parsed : [parsed];
      batchSizes.push({ methods: items.map((x: { method: string }) => x.method), size: items.length });
      for (const it of items) {
        if (typeof it.params?.[0] === 'string' && it.params[0].startsWith('tag:')) {
          dispatchOrder.push(it.params[0]);
        }
      }
      const res = Array.isArray(parsed)
        ? parsed.map((it: { id: number }) => ({ jsonrpc: '2.0', id: it.id, result: '0x1' }))
        : { jsonrpc: '2.0', id: parsed.id, result: '0x1' };
      return new Response(JSON.stringify(res), { status: 200 });
    }) as typeof fetch;

    // 1. 20 cheap eth_blockNumber calls (20 * 0.15 = 3.0 CU) still fit in ONE batch of 20
    await runWithRpcPriority('auto', () =>
      Promise.all(Array.from({ length: 20 }, () => rpc<string>('eth_blockNumber', []))),
    );
    expect(batchSizes[0].size).toBe(20);

    // 2. 8 heavy eth_call calls (8 * 1.0 CU) split cleanly at maxBatchCu=3 -> 3 + 3 + 2 (never exceeding Conduit burst cliff)
    batchSizes.length = 0;
    resetRpcPacing();
    await runWithRpcPriority('auto', () =>
      Promise.all(Array.from({ length: 8 }, (_, i) => rpc<string>('eth_call', [{ data: `0x${i}` }]))),
    );
    expect(batchSizes.map((b) => b.size)).toEqual([3, 3, 2]);

    // 3. Priority order when bucket is drained: user (1) and watch24 (2) overtake queued auto (3) calls
    dispatchOrder.length = 0;
    rpcConfig.batchEnabled = false;
    rpcConfig.publicCuPerSec = 20; // 1 heavy token every 50ms
    rpcConfig.publicCuBurst = 1;
    resetRpcPacing();
    // Drain the 1 burst token first, then queue auto, then watch24, then user before the next refill
    const pDrain = runWithRpcPriority('auto', () => rpc<string>('eth_call', ['tag:drain']));
    const pAuto = runWithRpcPriority('auto', () => rpc<string>('eth_call', ['tag:auto']));
    const pWatch24 = runWithRpcPriority('watch24', () => rpc<string>('eth_call', ['tag:watch24']));
    const pUser = runWithRpcPriority('user', () => rpc<string>('eth_call', ['tag:user']));
    await Promise.all([pDrain, pAuto, pWatch24, pUser]);
    expect(dispatchOrder).toEqual(['tag:drain', 'tag:user', 'tag:watch24', 'tag:auto']);

    // 4. blockNumber() coalesces concurrent/sub-second reads on public RPC (saving redundant eth_blockNumber calls)
    resetRpcPacing();
    rpcConfig.publicCuPerSec = 50;
    rpcConfig.publicCuBurst = 5;
    let bnCalls = 0;
    globalThis.fetch = vi.fn(async (_u: unknown, init: RequestInit) => {
      const parsed = JSON.parse(String(init.body));
      const items = Array.isArray(parsed) ? parsed : [parsed];
      bnCalls += items.filter((x: { method: string }) => x.method === 'eth_blockNumber').length;
      const res = Array.isArray(parsed)
        ? parsed.map((it: { id: number }) => ({ jsonrpc: '2.0', id: it.id, result: '0x100' }))
        : { jsonrpc: '2.0', id: parsed.id, result: '0x100' };
      return new Response(JSON.stringify(res), { status: 200 });
    }) as typeof fetch;
    const heads = await Promise.all([blockNumber(), blockNumber(), blockNumber(), blockNumber()]);
    expect(heads).toEqual([256, 256, 256, 256]);
    expect(bnCalls).toBe(1);
    expect(await blockNumber()).toBe(256);
    expect(bnCalls).toBe(1);
  });
});
