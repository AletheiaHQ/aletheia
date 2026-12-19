import { describe, it, expect, vi, afterEach } from 'vitest';
import { rpc, RpcError, rpcConfig, rpcStats } from '../../src/chain/rpc';
import { createReportCache, createScanQueue } from '../../server/engine/cache';
import { startWatcher } from '../../server/engine/watcher';
import { handleEngine } from '../../server/routes/engine';
import { createMemoryStore } from '../../server/db/memoryStore';
import { loadConfig } from '../../server/types';
import { CHECK_IDS } from '../../src/lib/types';

afterEach(() => {
  vi.restoreAllMocks();
  rpcConfig.maxInFlight = 4;
  rpcConfig.retries = 5;
  rpcConfig.retryBaseMs = 400;
});

describe('7.0 step 0: engine hang protection', () => {
  it('releases RPC slots even when fetch or res.json() ignores abort and never settles', async () => {
    rpcConfig.maxInFlight = 2;
    rpcConfig.retries = 0;

    let callNum = 0;
    globalThis.fetch = vi.fn((_u: unknown, init: { body: string }) => {
      callNum++;
      if (callNum === 1) {
        // Fetch promise itself never settles even when signal aborts
        return new Promise<Response>(() => {});
      }
      if (callNum === 2) {
        // Fetch resolves, but body read res.json() never settles
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => new Promise(() => {}),
        } as unknown as Response);
      }
      const b = JSON.parse(init.body);
      return Promise.resolve(new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x2a' })));
    }) as typeof fetch;

    const p1 = rpc('eth_blockNumber', [], { timeoutMs: 40, retries: 0 }).catch((e) => e);
    await vi.waitFor(() => expect(callNum).toBe(1));
    const p2 = rpc('eth_blockNumber', [], { timeoutMs: 40, retries: 0 }).catch((e) => e);
    const [e1, e2] = await Promise.all([p1, p2]);
    expect(e1).toBeInstanceOf(RpcError);
    expect((e1 as RpcError).code).toBe('timeout');
    expect(e2).toBeInstanceOf(RpcError);
    expect((e2 as RpcError).code).toBe('timeout');

    // Slots must be fully freed so the next call succeeds immediately
    expect(rpcStats().inFlight).toBe(0);
    const res = await rpc<string>('eth_blockNumber', [], { timeoutMs: 100, retries: 0 });
    expect(res).toBe('0x2a');
  });

  it('recovers when head() hangs forever on one tick', async () => {
    let headCalls = 0;
    let recovered = false;
    const errors: unknown[] = [];

    const w = startWatcher({
      intervalMs: 15,
      tickTimeoutMs: 40,
      watchdogMs: 120,
      startBack: 5,
      head: () => {
        headCalls++;
        if (headCalls === 1) return new Promise(() => {});
        return Promise.resolve({ head: 100, ts: 1_800_000_000 });
      },
      range: async () => [],
      onLaunches: async () => { recovered = true; },
      onError: (e) => errors.push(e),
    });

    await vi.waitFor(() => expect(recovered).toBe(true), { timeout: 1000 });
    expect(errors.length).toBeGreaterThanOrEqual(1);
    w.stop();
  });

  it('recovers when range() (eth_getLogs) hangs forever on one tick', async () => {
    let rangeCalls = 0;
    let recovered = false;

    const w = startWatcher({
      intervalMs: 15,
      tickTimeoutMs: 40,
      watchdogMs: 120,
      startBack: 5,
      head: async () => ({ head: 100, ts: 1_800_000_000 }),
      range: () => {
        rangeCalls++;
        if (rangeCalls === 1) return new Promise(() => {});
        return Promise.resolve([]);
      },
      onLaunches: async () => { recovered = true; },
    });

    await vi.waitFor(() => expect(recovered).toBe(true), { timeout: 1000 });
    w.stop();
  });

  it('recovers when onLaunches() (database call) hangs forever on one tick', async () => {
    let dbCalls = 0;
    let recovered = false;

    const w = startWatcher({
      intervalMs: 15,
      tickTimeoutMs: 40,
      watchdogMs: 120,
      startBack: 5,
      head: async () => ({ head: 100, ts: 1_800_000_000 }),
      range: async () => [],
      onLaunches: () => {
        dbCalls++;
        if (dbCalls === 1) return new Promise(() => {});
        recovered = true;
        return Promise.resolve();
      },
    });

    await vi.waitFor(() => expect(recovered).toBe(true), { timeout: 1000 });
    w.stop();
  });

  it('frees scan queue concurrency slot when a scan hangs past jobTimeoutMs', async () => {
    let calls = 0;
    const q = createScanQueue(
      (addr) => {
        calls++;
        if (calls === 1) return new Promise(() => {});
        return Promise.resolve({
          token: { address: addr, name: 'Ok', symbol: 'OK', launchpad: 'montra', createdBlock: 1, creator: '0x' + 'c'.repeat(40) },
          score: 20,
          band: 'low',
          checks: [],
          scannedAt: new Date().toISOString(),
          durationMs: 5,
        });
      },
      { concurrency: 1, jobTimeoutMs: 40 },
    );

    const a1 = '0x' + '1'.repeat(40);
    const a2 = '0x' + '2'.repeat(40);
    const p1 = q.request(a1, 'user')!.catch((e) => e);
    const p2 = q.request(a2, 'user')!;

    const e1 = await p1;
    expect(e1).toBeInstanceOf(Error);
    const r2 = await p2;
    expect(r2.token?.symbol).toBe('OK');
    expect(q.waiting.running).toBe(0);
  });

  it('fires onFatal after 3 consecutive watchdog restarts when ticks never finish', async () => {
    const restarts: number[] = [];
    let fatalReason = '';
    const w = startWatcher({
      intervalMs: 20,
      tickTimeoutMs: 500,
      watchdogMs: 45,
      maxWatchdogRestarts: 3,
      head: () => new Promise(() => {}),
      range: async () => [],
      onLaunches: async () => {},
      onWatchdog: (n) => restarts.push(n),
      onFatal: (r) => { fatalReason = r; },
    });
    await vi.waitFor(() => expect(fatalReason).toContain('stalled'), { timeout: 1500 });
    expect(restarts).toEqual([1, 2, 3]);
    w.stop();
  });

  it('throws RpcError timeout when waiting for a busy slot exceeds slotWaitMs', async () => {
    rpcConfig.maxInFlight = 1;
    rpcConfig.retries = 0;
    let releaseFirst!: () => void;
    globalThis.fetch = vi.fn((_u: unknown, init: { body: string }) => {
      const b = JSON.parse(init.body);
      return new Promise<Response>((res) => {
        releaseFirst = () => res(new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x1' })));
      });
    }) as typeof fetch;

    const p1 = rpc('eth_blockNumber', [], { timeoutMs: 500, retries: 0 });
    await vi.waitFor(() => expect(releaseFirst).toBeTypeOf('function'));
    const err = await rpc('eth_blockNumber', [], { timeoutMs: 500, slotWaitMs: 30, retries: 0 }).catch((e) => e);
    expect(err).toBeInstanceOf(RpcError);
    expect((err as RpcError).code).toBe('timeout');
    releaseFirst();
    await p1;
  });

  it('/health reports lastTickAgeSec and ok=false (503) when stale > 120s', async () => {
    const req = new Request('https://aletheiascan.xyz/health');
    const res = await handleEngine(req, new URL(req.url), 'GET', '/health', {
      config: loadConfig({}),
      dbConfigured: false,
      store: createMemoryStore(),
      ai: { configured: false, complete: async () => null, stream: async () => false },
      cache: createReportCache(),
      scan: async () => null,
      freshness: () => ({ head: 100, indexed: 100, ts: 1000 }),
      lastTickAgeSec: () => 185,
      rpcLatencyMs: () => 42,
      queueInfo: () => ({ user: 0, auto: 0, running: 0 }),
      tierOf: async () => 'scout',
      htmlTemplate: () => '',
      clientIp: () => '127.0.0.1',
    });
    expect(res?.status).toBe(503);
    const body = await res!.json();
    expect(body.ok).toBe(false);
    expect(body.lastTickAgeSec).toBe(185);
    expect(body.rpcLatencyMs).toBe(42);
  });

  it('never caches a report whose checks timed out (B1)', () => {
    const cache = createReportCache();
    const addr = '0x' + 'a'.repeat(40);
    cache.put(addr, {
      token: { address: addr, name: 'T', symbol: 'T', launchpad: 'montra', createdBlock: 1, creator: '0x' + 'c'.repeat(40) },
      checks: CHECK_IDS.map((id) => ({ id, level: id === 'creator' ? 'unknown' : 'low', value: id === 'creator' ? 'timed out' : 'ok', evidence: [], ...(id === 'creator' ? { incomplete: true } : {}) })),
      score: 10,
      band: 'low',
      scannedAt: new Date().toISOString(),
      durationMs: 15000,
    });
    expect(cache.get(addr)).toBeUndefined();
  });
});
