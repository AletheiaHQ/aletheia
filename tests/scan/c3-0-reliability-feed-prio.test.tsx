// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { launchesInRange } from '../../src/chain/launches';
import { LAUNCHPADS, TRANSFER_TOPIC, type RpcLog } from '../../src/chain/launchpads';
import { SHARED_POOL_MANAGER, SWAP_TOPIC } from '../../src/chain/poolState';
import { bucketLaunches } from '../../server/pulse';
import { createMemoryStore } from '../../server/db/memoryStore';
import { createReportCache, createScanQueue, createFeedAutoScanRequester } from '../../server/engine/cache';
import { createWatch24 } from '../../server/engine/watch24';
import { handleEngine } from '../../server/routes/engine';
import type { RouteCtx } from '../../server/routes/context';
import { loadConfig } from '../../server/types';
import { createAiClient } from '../../server/ai';
import { TokenTimeline } from '../../src/components/TokenTimeline';
import { api } from '../../src/api/client';
import type { ScanReport } from '../../src/lib/types';

const pad = (a: string) => '0x' + a.toLowerCase().replace(/^0x/, '').padStart(64, '0');
const hex = (n: number) => '0x' + n.toString(16);
const addr = (n: number) => ('0x' + n.toString(16).padStart(40, '0')).toLowerCase();
const word = (n: bigint) => {
  const v = n < 0n ? (1n << 256n) + n : n;
  return v.toString(16).padStart(64, '0');
};

function makeSwapLog(poolId: string, block: number, logIndex: number, txHash: string, amount0: bigint, amount1: bigint, sqrtP: bigint, liq: bigint, tick: number, fee = 10000): RpcLog {
  return {
    address: SHARED_POOL_MANAGER,
    topics: [SWAP_TOPIC, poolId, pad(addr(999))],
    data: '0x' + word(amount0) + word(amount1) + word(sqrtP) + word(liq) + word(BigInt(tick)) + word(BigInt(fee)),
    blockNumber: hex(block),
    transactionHash: txHash,
    logIndex: hex(logIndex),
  };
}

function makeTransferLog(token: string, from: string, to: string, value: bigint, block: number, logIndex: number, txHash: string): RpcLog {
  return {
    address: token,
    topics: [TRANSFER_TOPIC, pad(from), pad(to)],
    data: '0x' + word(value),
    blockNumber: hex(block),
    transactionHash: txHash,
    logIndex: hex(logIndex),
  };
}

function makeRouteCtx(overrides: Partial<RouteCtx> = {}): RouteCtx {
  return {
    config: loadConfig({}),
    dbConfigured: true,
    store: createMemoryStore(),
    ai: createAiClient({ apiKey: '', baseUrl: '', models: [] }),
    cache: createReportCache(),
    scan: async () => null,
    freshness: () => ({ head: 1000, indexed: 1000, ts: 1_800_000_000 }),
    lastTickAgeSec: () => 5,
    rpcLatencyMs: () => 40,
    watch24Status: () => null,
    queueInfo: () => ({ user: 0, auto: 0, running: 0 }),
    tierOf: async () => 'scout',
    htmlTemplate: () => '',
    clientIp: () => '1.2.3.4',
    ...overrides,
  };
}

const okReport = (a: string): ScanReport => ({
  token: { address: a, name: 'T', symbol: 'T', launchpad: 'montra', createdBlock: 10, creator: addr(500) },
  checks: [],
  score: 25,
  band: 'low',
  scannedAt: new Date().toISOString(),
  durationMs: 10,
});

afterEach(() => vi.restoreAllMocks());

describe('C3.0 reliability fixes', () => {
  it('C3.0 #1: launchesInRange returns whole-second integer timestamps even on short-range fallback', async () => {
    const HEAD = 10_000;
    const HEAD_TS = 1_800_000_000;
    const ev = {
      address: LAUNCHPADS.montra.launcher,
      topics: [LAUNCHPADS.montra.launchTopic, pad(addr(1)), pad(addr(2))],
      data: '0x',
      blockNumber: hex(HEAD - 3), // 3 * 0.1 = 0.3s fractional offset!
      transactionHash: '0x' + 'a'.repeat(64),
      logIndex: '0x0',
    };
    globalThis.fetch = vi.fn(async (_u: any, init: any) => {
      const b = JSON.parse(init.body);
      if (b.method === 'eth_getLogs') {
        const logs = b.params[0].address === LAUNCHPADS.montra.launcher ? [ev] : [];
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: logs }));
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: [] }));
    }) as any;

    const ls = await launchesInRange(HEAD - 5, HEAD, HEAD, HEAD_TS);
    expect(ls).toHaveLength(1);
    expect(Number.isInteger(ls[0].timestamp)).toBe(true);
    expect(ls[0].timestamp).toBe(Math.floor(HEAD_TS - 3 * 0.1));
  });

  it('C3.0 #1: pulse.ts bucketLaunches computes whole seconds cleanly when timestamp is omitted', () => {
    const { counts } = bucketLaunches(
      [{ launchpad: 'montra', block: 9997, creator: addr(2), token: addr(1) }],
      10_000,
      1_800_000_000,
    );
    expect(counts).toHaveLength(1);
    expect(Number.isInteger(counts[0].hour)).toBe(true);
  });

  it('C3.0 #2: one token throwing PG class 22/23 error is isolated while the other 9 tokens keep working', async () => {
    const mem = createMemoryStore();
    const badTok = addr(1);
    const badErr = Object.assign(new Error('invalid input syntax for type bigint: "1797538598.2"'), {
      code: '22P02',
      column: 'created_at',
    });
    let badWrites = 0;
    let shouldFailBad = false;
    const store = {
      ...mem,
      async putWatchedToken(row: Parameters<NonNullable<typeof mem.putWatchedToken>>[0]) {
        if (shouldFailBad && row.token.toLowerCase() === badTok && !row.stateJson.includes('"dataStopped"')) {
          badWrites++;
          throw badErr;
        }
        return mem.putWatchedToken!(row);
      },
    };

    const supply = 1_000_000n * 10n ** 18n;
    const sellAmt = 50_000n * 10n ** 18n; // 5% creator sell
    const creator = addr(900);
    const pools = Array.from({ length: 10 }, (_, i) => ({
      token: addr(i + 1),
      poolId: '0x' + (i + 1).toString(16).padStart(64, '0'),
      txHash: '0x' + (i + 100).toString(16).padStart(64, '0'),
    }));

    const dataErrors: any[] = [];
    const emitted: string[] = [];
    let nowMs = 1_800_000_000_000;
    const w24 = createWatch24({
      store,
      autostart: false,
      now: () => nowMs,
      head: async () => ({ head: 1010, ts: 1_800_000_100 }),
      blockTs: async () => 1_800_000_050,
      hypePriceUsd: async () => 40,
      isContract: async () => false,
      getLogs: async (f) => {
        if (f.address === SHARED_POOL_MANAGER) {
          return pools.map((p, i) =>
            makeSwapLog(p.poolId, 1005, i * 2, p.txHash, 10n ** 18n, -sellAmt, 1n << 96n, 10n ** 21n, 0),
          );
        }
        if (Array.isArray(f.address)) {
          return pools.map((p, i) =>
            makeTransferLog(p.token, creator, SHARED_POOL_MANAGER, sellAmt, 1005, i * 2 + 1, p.txHash),
          );
        }
        return [];
      },
      onEvent: (ev) => emitted.push(ev.token),
      onTokenDataError: (info) => dataErrors.push(info),
    });

    await w24.init();
    await store.setState('watch24_last_block', 1000);
    await store.setState('watch24_first_block', 900);
    // Re-init to load block cursor
    const w24b = createWatch24({
      store,
      autostart: false,
      now: () => nowMs,
      head: async () => ({ head: 1010, ts: 1_800_000_100 }),
      blockTs: async () => 1_800_000_050,
      hypePriceUsd: async () => 40,
      isContract: async () => false,
      getLogs: async (f) => {
        if (f.address === SHARED_POOL_MANAGER) {
          return pools.map((p, i) =>
            makeSwapLog(p.poolId, 1005, i * 2, p.txHash, 10n ** 18n, -sellAmt, 1n << 96n, 10n ** 21n, 0),
          );
        }
        if (Array.isArray(f.address)) {
          return pools.map((p, i) =>
            makeTransferLog(p.token, creator, SHARED_POOL_MANAGER, sellAmt, 1005, i * 2 + 1, p.txHash),
          );
        }
        return [];
      },
      onEvent: (ev) => emitted.push(ev.token),
      onTokenDataError: (info) => dataErrors.push(info),
    });
    await w24b.init();

    for (const p of pools) {
      await w24b.registerLaunch({
        token: p.token,
        symbol: 'T' + p.token.slice(-2),
        launchpad: 'montra',
        creator,
        block: 950,
        timestamp: 1_800_000_000,
        poolId: p.poolId,
        poolManager: SHARED_POOL_MANAGER,
        currency0: '0x0000000000000000000000000000000000000000',
        currency1: p.token,
        supply: supply.toString(),
        watchedFromLaunch: true,
      });
    }

    // Now trigger class 22 error on badTok during range processing
    shouldFailBad = true;
    await expect(w24b.tick()).resolves.toBe(false);

    expect(badWrites).toBeGreaterThan(0);
    expect(dataErrors).toHaveLength(1);
    expect(dataErrors[0].token).toBe(badTok);
    expect(dataErrors[0].code).toBe('22P02');
    expect(dataErrors[0].field).toBe('created_at');
    // The other 9 tokens emitted their creator_sell events and cursor advanced to 1010!
    for (let i = 1; i < 10; i++) {
      expect(emitted).toContain(pools[i].token);
    }
    expect(w24b.status().lastBlock).toBe(1010);
    expect(w24b.status().watching).toBe(9);

    // /v1/events/:badTok must report watch stopped (status: 'ended' + stoppedData)
    const ctx = makeRouteCtx({ store, watch24Status: () => w24b.status(), watch24StoppedToken: (a) => w24b.stoppedToken(a) });
    const res = await handleEngine(new Request(`http://localhost/v1/events/${badTok}`), new URL(`http://localhost/v1/events/${badTok}`), 'GET', `/v1/events/${badTok}`, ctx);
    const body = await res!.json();
    expect(body.status).toBe('ended');
    expect(body.stoppedData).toBeTruthy();
    expect(body.stoppedData.field).toBe('created_at');

    // TokenTimeline shows "Watch stopped"
    vi.spyOn(api, 'events').mockResolvedValueOnce(body);
    render(<TokenTimeline address={badTok} createdAtTs={1_800_000_000} />);
    await waitFor(() => {
      expect(screen.getAllByText(/Watch stopped/i).length).toBeGreaterThanOrEqual(2);
    });
  });

  it('C3.0 #2: connection / timeout DB errors still fail the range and keep pendingRange for retry', async () => {
    const mem = createMemoryStore();
    const connErr = Object.assign(new Error('Connection terminated due to connection timeout'), { code: '08006' });
    let failWrites = false;
    const store = {
      ...mem,
      async putWatchedToken(row: Parameters<NonNullable<typeof mem.putWatchedToken>>[0]) {
        if (failWrites) throw connErr;
        return mem.putWatchedToken!(row);
      },
    };
    const tok = addr(77);
    const pid = '0x' + '77'.repeat(32);
    const supply = 1_000_000n * 10n ** 18n;
    const w24 = createWatch24({
      store,
      autostart: false,
      now: () => 1_800_000_000_000,
      head: async () => ({ head: 1010, ts: 1_800_000_100 }),
      blockTs: async () => 1_800_000_050,
      hypePriceUsd: async () => 40,
      isContract: async () => false,
      txFrom: async () => addr(99),
      getLogs: async (f) => {
        if (f.address === SHARED_POOL_MANAGER) {
          return [makeSwapLog(pid, 1005, 0, '0x' + 'e'.repeat(64), 10n ** 18n, -(10_000n * 10n ** 18n), 1n << 96n, 10n ** 21n, 0)];
        }
        if (Array.isArray(f.address)) {
          return [makeTransferLog(tok, addr(99), SHARED_POOL_MANAGER, 10_000n * 10n ** 18n, 1005, 1, '0x' + 'e'.repeat(64))];
        }
        return [];
      },
    });
    await store.setState('watch24_last_block', 1000);
    await store.setState('watch24_first_block', 900);
    await w24.init();
    await w24.registerLaunch({
      token: tok,
      symbol: 'CONN',
      launchpad: 'montra',
      creator: addr(99),
      block: 950,
      timestamp: 1_800_000_000,
      poolId: pid,
      poolManager: SHARED_POOL_MANAGER,
      currency0: '0x0000000000000000000000000000000000000000',
      currency1: tok,
      supply: supply.toString(),
      watchedFromLaunch: true,
    });
    failWrites = true;
    await expect(w24.tick()).rejects.toThrow(/timeout/i);
    // Token is NOT quarantined and cursor did NOT advance
    expect(w24.status().lastBlock).toBe(1000);
    expect(w24.status().watching).toBe(1);
  });

  it('C3.0 #3: /health returns HTTP 200 with degraded: true when watch24 is >5 min behind or fails 5x, logging once on start & once on end', async () => {
    const store = createMemoryStore();
    await store.setState('watch24_last_block', 1000);
    await store.setState('watch24_first_block', 900);
    let nowMs = 1_800_000_000_000;
    let shouldFail = true;
    const transitions: { degraded: boolean; reason: string | null }[] = [];
    const w24 = createWatch24({
      store,
      autostart: false,
      now: () => nowMs,
      head: async () => {
        if (shouldFail) throw new Error('rpc down');
        return { head: 1005, ts: Math.floor(nowMs / 1000) };
      },
      getLogs: async () => [],
      onDegradedChange: (ev) => transitions.push({ degraded: ev.degraded, reason: ev.reason }),
    });
    await w24.init();

    // Fail 4 times -> not degraded yet
    for (let i = 0; i < 4; i++) {
      await expect(w24.tick()).rejects.toThrow('rpc down');
    }
    expect((w24.status() as any).degraded).toBe(false);
    expect(transitions).toHaveLength(0);

    // 5th consecutive failure -> degraded starts, EXACTLY 1 transition log
    await expect(w24.tick()).rejects.toThrow('rpc down');
    // 6th & 7th failure -> still only 1 transition log!
    await expect(w24.tick()).rejects.toThrow('rpc down');
    await expect(w24.tick()).rejects.toThrow('rpc down');
    expect((w24.status() as any).degraded).toBe(true);
    expect((w24.status() as any).degradedReason).toMatch(/5|7|failed/i);
    expect(transitions).toHaveLength(1);
    expect(transitions[0].degraded).toBe(true);

    // /health returns HTTP 200 with degraded: true + degradedReason
    const ctx = makeRouteCtx({ store, watch24Status: () => w24.status() });
    const hRes = await handleEngine(new Request('http://localhost/health'), new URL('http://localhost/health'), 'GET', '/health', ctx);
    expect(hRes!.status).toBe(200);
    const hJson = await hRes!.json();
    expect(hJson.ok).toBe(true);
    expect(hJson.degraded).toBe(true);
    expect(typeof hJson.degradedReason).toBe('string');

    // Recover -> degraded ends, EXACTLY 1 end log
    shouldFail = false;
    await w24.tick();
    expect((w24.status() as any).degraded).toBe(false);
    expect(transitions).toHaveLength(2);
    expect(transitions[1].degraded).toBe(false);

    // Also triggers degraded when > 5 minutes (301 s) behind even with 0 failures
    nowMs += 305_000;
    const stLag = w24.status() as any;
    expect(stLag.degraded).toBe(true);
    expect(stLag.degradedReason).toMatch(/behind/i);
    expect(transitions).toHaveLength(3);
    expect(transitions[2].degraded).toBe(true);
  });
});

describe('C3.0b Rug feed priority auto lane & bounded queue', () => {
  it('places urgent feed auto scans ahead of routine launches, behind visitors, and evicts oldest routine scans first when full', async () => {
    const started: string[] = [];
    const resolvers = new Map<string, () => void>();
    const q = createScanQueue(
      (a) =>
        new Promise<ScanReport>((res) => {
          started.push(a);
          resolvers.set(a, () => res(okReport(a)));
        }),
      { concurrency: 1, maxUser: 5, maxAuto: 3 },
    );

    const r0 = addr(10); // running
    const a1 = addr(11); // routine 1 (oldest)
    const a2 = addr(12); // routine 2
    const a3 = addr(13); // routine 3
    const f1 = addr(14); // urgent feed scan
    const u1 = addr(15); // visitor scan

    const p0 = q.request(r0, 'auto')!;
    const p1 = q.request(a1, 'auto')!;
    const p2 = q.request(a2, 'auto')!;
    const p3 = q.request(a3, 'auto')!;
    // Queue auto lane is full (3: a1, a2, a3). Requesting urgent feed f1 must evict oldest routine a1!
    p1.catch(() => {});
    const pf1 = (q.request as any)(f1, 'auto', { urgent: true }) as Promise<ScanReport> | null;
    expect(pf1).not.toBeNull();
    await expect(p1).rejects.toThrow(/evicted/i);
    expect(q.waiting.auto).toBe(3); // [f1, a2, a3]

    // Visitor u1 arrives -> must run BEFORE f1!
    const pu1 = q.request(u1, 'user')!;

    resolvers.get(r0)!();
    await p0;
    expect(started[1]).toBe(u1); // visitor first

    resolvers.get(u1)!();
    await pu1;
    expect(started[2]).toBe(f1); // feed-priority second (ahead of routine a2 & a3!)

    resolvers.get(f1)!();
    await pf1!;
    expect(started[3]).toBe(a2);

    resolvers.get(a2)!();
    await p2;
    expect(started[4]).toBe(a3);

    resolvers.get(a3)!();
    await p3;
  });

  it('promotes an already-queued routine launch to urgent when it gets a feed event without duplicating', async () => {
    const started: string[] = [];
    const resolvers = new Map<string, () => void>();
    const q = createScanQueue(
      (a) =>
        new Promise<ScanReport>((res) => {
          started.push(a);
          resolvers.set(a, () => res(okReport(a)));
        }),
      { concurrency: 1, maxAuto: 5 },
    );
    const r0 = addr(20);
    const a1 = addr(21);
    const a2 = addr(22);

    const p0 = q.request(r0, 'auto')!;
    const p1 = q.request(a1, 'auto')!;
    const p2 = q.request(a2, 'auto')!;
    const p2Promoted = (q.request as any)(a2, 'auto', { urgent: true });
    expect(p2Promoted).toBe(p2);

    resolvers.get(r0)!();
    await p0;
    expect(started[1]).toBe(a2); // promoted ahead of a1

    resolvers.get(a2)!();
    await p2;
    expect(started[2]).toBe(a1);
    resolvers.get(a1)!();
    await p1;
  });

  it('requests at most ONE urgent auto-scan per unscored feed token, skips already-scored and non-feed events', async () => {
    const requested: string[] = [];
    const scoredTok = addr(31);
    const farmFeedTok = addr(32);
    const requester = createFeedAutoScanRequester({
      autoScanEnabled: true,
      isOwnToken: () => false,
      hasCachedScore: (a) => a === scoredTok,
      hasStoredScore: async () => false,
      requestUrgentAuto: (a) => {
        requested.push(a);
        return Promise.resolve(okReport(a));
      },
    });

    const mkEv = (token: string, type: 'creator_sell' | 'wash_pattern' | 'died') => ({
      eventKey: `${token}:${type}:1`,
      token,
      type,
      block: 100,
      txHash: '0x' + '1'.repeat(64),
      logIndex: 0,
      eventAt: 1_800_000_000,
      sentence: 'test',
      data: { pct: 5 },
    });

    // Already scored -> skipped
    expect(await requester.onEvent(mkEv(scoredTok, 'creator_sell'))).toBe(false);
    // Non-feed event (wash_pattern) -> skipped
    expect(await requester.onEvent(mkEv(farmFeedTok, 'wash_pattern'))).toBe(false);
    // Unscored feed event -> queued once (even if token is from a launch farm!)
    expect(await requester.onEvent(mkEv(farmFeedTok, 'creator_sell'))).toBe(true);
    // Second feed event for same token -> deduplicated (at most 1 request per token)
    expect(await requester.onEvent(mkEv(farmFeedTok, 'died'))).toBe(false);
    expect(requested).toEqual([farmFeedTok]);
  });
});
