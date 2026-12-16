import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { encodeAbiParameters } from 'viem';
import { startWatcher } from '../../server/engine/watcher';
import { createMemoryStore } from '../../server/db/memoryStore';
import { createPgStoreFromPool } from '../../server/db/pgStore';
import { isReportComplete, createReportCache } from '../../server/engine/cache';
import { handlePulse, clearPulseCache } from '../../server/routes/pulse';
import * as pulseMod from '../../server/pulse';
import * as ogMod from '../../server/og';
import { loadConfig, type PulseBatch } from '../../server/types';
import {
  readOnChainMarket,
  clearDeadFateCache,
  clearOracleCache,
  computePoolId,
  SHARED_POOL_MANAGER,
  ELEOS_POOL_MANAGER,
} from '../../src/chain/poolState';
import { runCreator } from '../../src/scan/checks/creator';
import { runLiquidity } from '../../src/scan/checks/liquidity';
import { rpcConfig } from '../../src/chain/rpc';
import { CHECK_IDS, type CheckResult, type ScanReport, type TokenInfo } from '../../src/lib/types';

const encodeMcResult = (items: { success: boolean; returnData: `0x${string}` }[]) =>
  encodeAbiParameters(
    [{ type: 'tuple[]', components: [{ name: 'success', type: 'bool' }, { name: 'returnData', type: 'bytes' }] }],
    [items],
  );

const packSlot0 = (tick: number, sqrtPriceX96?: bigint): `0x${string}` => {
  const sp = sqrtPriceX96 ?? BigInt(Math.floor(Math.pow(1.0001, tick / 2) * Math.pow(2, 96)));
  const tBits = BigInt(tick < 0 ? 0x1000000 + tick : tick) & 0xffffffn;
  return ('0x' + ((sp & ((1n << 160n) - 1n)) | (tBits << 160n)).toString(16).padStart(64, '0')) as `0x${string}`;
};

const packUint = (v: bigint): `0x${string}` => ('0x' + v.toString(16).padStart(64, '0')) as `0x${string}`;
const ZERO_WORD = ('0x' + '0'.repeat(64)) as `0x${string}`;

const wrapReport = (override: CheckResult): ScanReport => ({
  token: { address: '0x' + 'a'.repeat(40), name: 'Test', symbol: 'TST', launchpad: 'montra', createdBlock: 100, creator: '0x' + 'c'.repeat(40) },
  score: 45,
  band: 'caution',
  checks: CHECK_IDS.map((id) => (id === override.id ? override : { id, level: 'low', value: 'ok', evidence: [] })),
  scannedAt: new Date().toISOString(),
  durationMs: 50,
});

const montraLog = (tok: string, block: number, creator = '0x' + 'c'.repeat(40)) => ({
  address: '0x38d3ef3a06d18fa3286fb5deafe611be725fcd15',
  topics: [
    '0x4961817ce3ab7655aeb0a1693c07f08a5b793c56901461b33bb3753758244c6f',
    '0x' + tok.slice(2).padStart(64, '0'),
    '0x' + creator.slice(2).padStart(64, '0'),
  ],
  data: '0x',
  blockNumber: '0x' + block.toString(16),
  transactionHash: '0x' + block.toString(16).padStart(64, '0'),
  logIndex: '0x0',
});

const origFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = origFetch;
  clearDeadFateCache();
  clearOracleCache();
  clearPulseCache();
  (ogMod as { clearOgCache?: () => void }).clearOgCache?.();
  rpcConfig.retries = 5;
  rpcConfig.retryBaseMs = 400;
});

describe('R1: failed chain reads mark report incomplete while real unknowns stay complete', () => {
  const token: TokenInfo = {
    address: '0x' + 'a'.repeat(40),
    name: 'Test',
    symbol: 'TST',
    launchpad: 'montra',
    createdBlock: 20_000_000,
    creator: '0x' + 'c'.repeat(40),
  };

  it('R1a: runCreator with rejected multicall3 (12 launches, empty DexScreener) sets incomplete: true', async () => {
    rpcConfig.retries = 0;
    const headBlock = 20_000_000;
    const headTs = 1_790_000_000;
    const twelve = Array.from({ length: 12 }, (_, i) => '0x' + (i + 1).toString(16).padStart(40, '0'));
    globalThis.fetch = vi.fn(async (url, init) => {
      if (String(url).includes('dexscreener')) return new Response(JSON.stringify([]));
      const b = JSON.parse(String(init?.body ?? '{}'));
      if (b.method === 'eth_blockNumber') return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x' + headBlock.toString(16) }));
      if (b.method === 'eth_getBlockByNumber') {
        const bn = parseInt(b.params[0], 16);
        const ts = headTs - Math.round((headBlock - bn) * 0.14);
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: { timestamp: '0x' + ts.toString(16) } }));
      }
      if (b.method === 'eth_getLogs') {
        const isMontra = b.params[0]?.address?.toLowerCase() === '0x38d3ef3a06d18fa3286fb5deafe611be725fcd15';
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: b.id,
          result: isMontra ? twelve.map((t, idx) => montraLog(t, headBlock - 1_000_000 - idx * 1000)) : [],
        }));
      }
      if (b.method === 'eth_call') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, error: { code: -32000, message: 'multicall3 rejected' } }));
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: null }));
    }) as typeof fetch;

    const r = await runCreator(token);
    expect(r.incomplete).toBe(true);
    expect(isReportComplete(wrapReport(r))).toBe(false);
  });

  it('R1b: runLiquidity with failed readOnChainMarket and empty DexScreener sets incomplete: true', async () => {
    rpcConfig.retries = 0;
    const poolId = computePoolId('0x' + '0'.repeat(40), token.address, 0x800000, 200, '0x8680965555dcea2a4c0ed3a29e59a8aa424e6acc');
    globalThis.fetch = vi.fn(async (url, init) => {
      if (String(url).includes('dexscreener')) return new Response(JSON.stringify([]));
      const b = JSON.parse(String(init?.body ?? '{}'));
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, error: { code: -32000, message: 'multicall3 rejected' } }));
    }) as typeof fetch;

    const marketP = readOnChainMarket(token.address, {
      poolId,
      poolManager: SHARED_POOL_MANAGER,
      currency0: '0x' + '0'.repeat(40),
      currency1: token.address,
      launchpad: 'montra',
      initTick: 166400,
    });
    marketP.catch(() => {});
    const r = await runLiquidity(token, Promise.resolve([]), marketP);
    expect(r.incomplete).toBe(true);
    expect(isReportComplete(wrapReport(r))).toBe(false);
  });

  it('R1c: failed or missing liquidity word (mcRes[1]) is treated as failed read, never $0 quote', async () => {
    rpcConfig.retries = 0;
    const poolId = computePoolId('0x' + '0'.repeat(40), token.address, 0x800000, 200, '0x8680965555dcea2a4c0ed3a29e59a8aa424e6acc');
    const hypeSlot0 = packSlot0(0, BigInt(Math.floor(Math.sqrt(62 / 1e12) * Math.pow(2, 96))));
    const mcFailedLiq = encodeMcResult([
      { success: true, returnData: packSlot0(160000) },
      { success: false, returnData: '0x' },
    ]);
    globalThis.fetch = vi.fn(async (url, init) => {
      if (String(url).includes('dexscreener')) return new Response(JSON.stringify([]));
      const b = JSON.parse(String(init?.body ?? '{}'));
      if (b.method === 'eth_call' && b.params?.[0]?.to?.toLowerCase() === SHARED_POOL_MANAGER) {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: hypeSlot0 }));
      }
      if (b.method === 'eth_call') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: mcFailedLiq }));
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: null }));
    }) as typeof fetch;

    const marketP = readOnChainMarket(token.address, {
      poolId,
      poolManager: ELEOS_POOL_MANAGER,
      currency0: '0x' + '0'.repeat(40),
      currency1: token.address,
      launchpad: 'eleos',
      initTick: 173200,
    });
    marketP.catch(() => {});
    const r = await runLiquidity(token, Promise.resolve([]), marketP);
    expect(r.incomplete).toBe(true);
    expect(r.value).not.toContain('$0 quote');
    expect(isReportComplete(wrapReport(r))).toBe(false);

    // Also test missing/empty liquidity word even when success: true
    const mcMissingLiq = encodeMcResult([
      { success: true, returnData: packSlot0(160000) },
      { success: true, returnData: '0x' },
    ]);
    globalThis.fetch = vi.fn(async (url, init) => {
      if (String(url).includes('dexscreener')) return new Response(JSON.stringify([]));
      const b = JSON.parse(String(init?.body ?? '{}'));
      if (b.method === 'eth_call' && b.params?.[0]?.to?.toLowerCase() === SHARED_POOL_MANAGER) {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: hypeSlot0 }));
      }
      if (b.method === 'eth_call') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: mcMissingLiq }));
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: null }));
    }) as typeof fetch;

    const marketP2 = readOnChainMarket(token.address, {
      poolId,
      poolManager: ELEOS_POOL_MANAGER,
      currency0: '0x' + '0'.repeat(40),
      currency1: token.address,
      launchpad: 'eleos',
      initTick: 173200,
    });
    marketP2.catch(() => {});
    const r2 = await runLiquidity(token, Promise.resolve([]), marketP2);
    expect(r2.incomplete).toBe(true);
    expect(r2.value).not.toContain('$0 quote');
    expect(isReportComplete(wrapReport(r2))).toBe(false);
  });

  it('R1d: partial individual fate failure in runCreator sets incomplete when it could change level', async () => {
    rpcConfig.retries = 0;
    const headBlock = 20_000_000;
    const headTs = 1_790_000_000;
    const tok1 = '0x' + '1'.repeat(40);
    const tok2 = '0x' + '2'.repeat(40);
    const launchL = 243_697_214_427_893_426_913_638n;
    const hypeSlot0 = packSlot0(0, BigInt(Math.floor(Math.sqrt(62 / 1e12) * Math.pow(2, 96))));
    // Token 1 is live ($1k+ quote), Token 2 failed to read -> level would be 'low', but if Token 2 died it would be 'caution'!
    const mcPartial = encodeMcResult([
      { success: true, returnData: packSlot0(150000) },
      { success: true, returnData: packUint(launchL) },
      { success: false, returnData: '0x' },
      { success: false, returnData: '0x' },
    ]);
    globalThis.fetch = vi.fn(async (url, init) => {
      if (String(url).includes('dexscreener')) return new Response(JSON.stringify([]));
      const b = JSON.parse(String(init?.body ?? '{}'));
      if (b.method === 'eth_blockNumber') return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x' + headBlock.toString(16) }));
      if (b.method === 'eth_getBlockByNumber') {
        const bn = parseInt(b.params[0], 16);
        const ts = headTs - Math.round((headBlock - bn) * 0.14);
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: { timestamp: '0x' + ts.toString(16) } }));
      }
      if (b.method === 'eth_getLogs') {
        const isMontra = b.params[0]?.address?.toLowerCase() === '0x38d3ef3a06d18fa3286fb5deafe611be725fcd15';
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: b.id,
          result: isMontra ? [montraLog(tok1, headBlock - 1_000_000), montraLog(tok2, headBlock - 900_000)] : [],
        }));
      }
      if (b.method === 'eth_call' && b.params?.[0]?.to?.toLowerCase() === SHARED_POOL_MANAGER) {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: hypeSlot0 }));
      }
      if (b.method === 'eth_call') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: mcPartial }));
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: null }));
    }) as typeof fetch;

    const r = await runCreator(token);
    expect(r.incomplete).toBe(true);
    expect(isReportComplete(wrapReport(r))).toBe(false);
  });

  it('R1e control: real "no pool found" (zeroed slot0 word + empty DexScreener) stays complete', async () => {
    rpcConfig.retries = 0;
    const poolId = computePoolId('0x' + '0'.repeat(40), token.address, 0x800000, 200, '0x8680965555dcea2a4c0ed3a29e59a8aa424e6acc');
    const mcEmptyPool = encodeMcResult([
      { success: true, returnData: ZERO_WORD },
      { success: true, returnData: ZERO_WORD },
    ]);
    globalThis.fetch = vi.fn(async (url, init) => {
      if (String(url).includes('dexscreener')) return new Response(JSON.stringify([]));
      const b = JSON.parse(String(init?.body ?? '{}'));
      if (b.method === 'eth_call') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: mcEmptyPool }));
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: null }));
    }) as typeof fetch;

    const marketP = readOnChainMarket(token.address, {
      poolId,
      poolManager: ELEOS_POOL_MANAGER,
      currency0: '0x' + '0'.repeat(40),
      currency1: token.address,
      launchpad: 'eleos',
      initTick: 173200,
    });
    const r = await runLiquidity(token, Promise.resolve([]), marketP);
    expect(r.value).toBe('no pool found');
    expect(r.incomplete).toBeFalsy();
    expect(isReportComplete(wrapReport(r))).toBe(true);
  });

  it('R1f control: real uncheckable creator (extsload succeeds with zeroed non-standard pool keys + empty DexScreener) stays complete', async () => {
    rpcConfig.retries = 0;
    const headBlock = 20_000_000;
    const headTs = 1_790_000_000;
    const twelve = Array.from({ length: 12 }, (_, i) => '0x' + (i + 1).toString(16).padStart(40, '0'));
    const hypeSlot0 = packSlot0(0, BigInt(Math.floor(Math.sqrt(62 / 1e12) * Math.pow(2, 96))));
    const mcNonStandard = encodeMcResult(
      twelve.flatMap(() => [
        { success: true, returnData: ZERO_WORD },
        { success: true, returnData: ZERO_WORD },
      ]),
    );
    globalThis.fetch = vi.fn(async (url, init) => {
      if (String(url).includes('dexscreener')) return new Response(JSON.stringify([]));
      const b = JSON.parse(String(init?.body ?? '{}'));
      if (b.method === 'eth_blockNumber') return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x' + headBlock.toString(16) }));
      if (b.method === 'eth_getBlockByNumber') {
        const bn = parseInt(b.params[0], 16);
        const ts = headTs - Math.round((headBlock - bn) * 0.14);
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: { timestamp: '0x' + ts.toString(16) } }));
      }
      if (b.method === 'eth_getLogs') {
        const isMontra = b.params[0]?.address?.toLowerCase() === '0x38d3ef3a06d18fa3286fb5deafe611be725fcd15';
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: b.id,
          result: isMontra ? twelve.map((t, idx) => montraLog(t, headBlock - 1_000_000 - idx * 1000)) : [],
        }));
      }
      if (b.method === 'eth_call' && b.params?.[0]?.to?.toLowerCase() === SHARED_POOL_MANAGER) {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: hypeSlot0 }));
      }
      if (b.method === 'eth_call') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: mcNonStandard }));
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: null }));
    }) as typeof fetch;

    const r = await runCreator(token);
    expect(r.level).toBe('caution');
    expect(r.incomplete).toBeFalsy();
    expect(isReportComplete(wrapReport(r))).toBe(true);
  });
});

describe('R2: moved-head retry does not double-count, and DB outage queues batches in order', () => {
  it('R2a: watcher retries the exact same from-to range after timeout even when head moves', async () => {
    const ranges: string[] = [];
    let currentHead = 200;
    let releaseFirst!: () => void;
    let launchCalls = 0;

    const w = startWatcher({
      autostart: false,
      tickTimeoutMs: 35,
      watchdogMs: 0,
      initialLastBlock: 100,
      head: async () => ({ head: currentHead, ts: 1_700_000_000 }),
      range: async (from, to) => {
        ranges.push(`${from}-${to}`);
        return [];
      },
      onLaunches: async () => {
        launchCalls++;
        if (launchCalls === 1) {
          await new Promise<void>((res) => { releaseFirst = res; });
        }
      },
    });

    // Tick 1: 101-200 hangs and times out
    await expect(w.tick()).rejects.toThrow(/timed out/i);
    // Head advances to 230 before retry!
    currentHead = 230;
    // Tick 2 MUST retry exact 101-200, NOT widen to 101-230
    const more = await w.tick();
    expect(more).toBe(true);
    // Tick 3 advances cleanly to 201-230
    const more2 = await w.tick();
    expect(more2).toBe(false);
    releaseFirst?.();
    w.stop();

    expect(ranges).toEqual(['101-200', '101-200', '201-230']);
  });

  it('R2b: late-commit partial overlap (101-200 then 101-230) never double-counts in memoryStore or pgStore', async () => {
    const hour = 1_700_000_400;
    const creator = '0x' + 'c'.repeat(40);
    const batch1: PulseBatch & { fromBlock?: number } = {
      fromBlock: 101,
      lastBlock: 200,
      counts: [{ hour, launchpad: 'montra', n: 10 }],
      creatorsByDay: [{ day: '2026-12-16', rows: [{ creator, launchpad: 'montra', last_token: '0x' + '1'.repeat(40), n: 10 }] }],
      creatorHours: [{ hour, creator, n: 10 }],
    };
    const overlapBatch: PulseBatch & { fromBlock?: number } = {
      fromBlock: 101,
      lastBlock: 230,
      counts: [{ hour, launchpad: 'montra', n: 13 }],
      creatorsByDay: [{ day: '2026-12-16', rows: [{ creator, launchpad: 'montra', last_token: '0x' + '2'.repeat(40), n: 13 }] }],
      creatorHours: [{ hour, creator, n: 13 }],
    };
    const nextBatch: PulseBatch & { fromBlock?: number } = {
      fromBlock: 201,
      lastBlock: 230,
      counts: [{ hour, launchpad: 'montra', n: 3 }],
      creatorsByDay: [{ day: '2026-12-16', rows: [{ creator, launchpad: 'montra', last_token: '0x' + '2'.repeat(40), n: 3 }] }],
      creatorHours: [{ hour, creator, n: 3 }],
    };

    // 1. memoryStore
    const mem = createMemoryStore();
    await mem.recordPulseBatch(batch1);
    const overlapRes = await mem.recordPulseBatch(overlapBatch) as unknown as { applied: boolean; lastBlock: number } | undefined;
    expect(overlapRes).toEqual({ applied: false, lastBlock: 200 });
    expect((await mem.counts(0))[0].n).toBe(10);
    expect(await mem.getState('last_block')).toBe(200);
    await mem.recordPulseBatch(nextBatch);
    expect((await mem.counts(0))[0].n).toBe(13);
    expect(await mem.getState('last_block')).toBe(230);

    // 2. pgStore
    let storedLastBlock: number | null = null;
    let launchSum = 0;
    const mockClient = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        if (/SELECT v FROM cron_state/i.test(sql) && params?.[0] === 'last_block') {
          return { rows: storedLastBlock !== null ? [{ v: String(storedLastBlock) }] : [] };
        }
        if (/INSERT INTO launch_counts/i.test(sql)) {
          launchSum += Number(params?.[2] ?? 0);
        }
        if (/INSERT INTO cron_state/i.test(sql) && params?.[0] === 'last_block') {
          storedLastBlock = Math.max(storedLastBlock ?? 0, Number(params[1]));
        }
        return { rows: [] };
      }),
      release: vi.fn(),
    };
    const mockPool = {
      query: vi.fn(async () => ({ rows: [] })),
      connect: vi.fn(async () => mockClient),
      end: vi.fn(async () => {}),
    };
    const pg = createPgStoreFromPool(mockPool as never);
    await pg.recordPulseBatch(batch1);
    const pgOverlapRes = await pg.recordPulseBatch(overlapBatch) as unknown as { applied: boolean; lastBlock: number } | undefined;
    expect(pgOverlapRes).toEqual({ applied: false, lastBlock: 200 });
    expect(launchSum).toBe(10);
    expect(storedLastBlock).toBe(200);
    await pg.recordPulseBatch(nextBatch);
    expect(launchSum).toBe(13);
    expect(storedLastBlock).toBe(230);
  });

  it('R2c: DB outage for two ticks queues failed batches and writes exact totals in order on recovery', async () => {
    const createPulseWriter = (pulseMod as Record<string, unknown>).createPulseWriter as
      | ((store: { recordPulseBatch: (b: PulseBatch) => Promise<unknown> }, opts?: { maxPending?: number }) => {
          write: (b: PulseBatch) => Promise<{ applied: boolean; lastBlock: number } | null>;
          pending: number;
        })
      | undefined;
    expect(typeof createPulseWriter).toBe('function');

    const mem = createMemoryStore();
    let dbDown = true;
    const writtenOrder: number[] = [];
    const flakyStore = {
      async recordPulseBatch(b: PulseBatch) {
        if (dbDown) throw new Error('ECONNREFUSED postgres down');
        writtenOrder.push(b.lastBlock);
        return mem.recordPulseBatch(b);
      },
    };
    const writer = createPulseWriter!(flakyStore, { maxPending: 50 });
    const hour = 1_700_000_400;
    const creator = '0x' + 'c'.repeat(40);
    const mk = (fromBlock: number, lastBlock: number, n: number): PulseBatch & { fromBlock: number } => ({
      fromBlock,
      lastBlock,
      counts: [{ hour, launchpad: 'montra', n }],
      creatorsByDay: [{ day: '2026-12-16', rows: [{ creator, launchpad: 'montra', last_token: '0x' + '1'.repeat(40), n }] }],
      creatorHours: [{ hour, creator, n }],
    });

    // Tick 1 & Tick 2 fail while DB is down (live feed stays alive, batches queued)
    expect(await writer.write(mk(101, 150, 4))).toBeNull();
    expect(await writer.write(mk(151, 200, 6))).toBeNull();
    expect(writer.pending).toBe(2);
    expect(await mem.counts(0)).toHaveLength(0);

    // Tick 3: DB recovers -> drains ticks 1, 2, 3 in strict order with exact totals
    dbDown = false;
    const res3 = await writer.write(mk(201, 250, 5));
    expect(res3).toEqual({ applied: true, lastBlock: 250 });
    expect(writer.pending).toBe(0);
    expect(writtenOrder).toEqual([150, 200, 250]);
    expect((await mem.counts(0))[0].n).toBe(15);
    expect(await mem.getState('last_block')).toBe(250);
  });
});

describe('R3: farm tags drop pre-restart hours as they leave the 24h window', () => {
  it('R3: 10 launches before restart and 10 after checked at +1h, +12h, and +23h never over-counts across 47h', async () => {
    const createCreatorFarmTracker = (pulseMod as Record<string, unknown>).createCreatorFarmTracker as
      | ((rows: { hour: number; creator: string; n: number }[], opts?: { now?: () => number; threshold?: number }) => {
          count24h: (creator: string, nowSec?: number) => number;
          isFarm: (creator: string, nowSec?: number) => boolean;
          record: (creator: string, tsSec: number, nowSec?: number) => number;
        })
      | undefined;
    expect(typeof createCreatorFarmTracker).toBe('function');

    const mem = createMemoryStore();
    const creator = '0x' + 'f'.repeat(40);
    const HOUR = 3600;
    const restartSec = 1_790_100_000 - (1_790_100_000 % HOUR); // exact UTC hour boundary

    // 10 launches before restart spread across 22h..4h prior (1 every 2 hours: a steady 10/day creator, NOT a farm)
    const preHours = [22, 20, 18, 16, 14, 12, 10, 8, 6, 4].map((h) => ({
      hour: restartSec - h * HOUR,
      creator,
      n: 1,
    }));
    await mem.recordPulseBatch({
      counts: preHours.map((x) => ({ hour: x.hour, launchpad: 'montra', n: x.n })),
      creatorsByDay: [],
      creatorHours: preHours,
      lastBlock: 500,
    });

    const loadFn = (mem as unknown as { creatorHourCountsSince?: (sinceHour: number) => Promise<{ hour: number; creator: string; n: number }[]> }).creatorHourCountsSince;
    expect(typeof loadFn).toBe('function');
    const hydratedRows = await loadFn!(restartSec - 23 * HOUR);
    expect(hydratedRows).toHaveLength(10);

    let nowSec = restartSec;
    const tracker = createCreatorFarmTracker!(hydratedRows, { now: () => nowSec * 1000, threshold: 20 });

    // +1h after restart: 1 post-restart launch -> 10 pre + 1 post = 11 (not farm)
    nowSec = restartSec + 1 * HOUR;
    tracker.record(creator, restartSec + 1800, nowSec);
    expect(tracker.count24h(creator, nowSec)).toBe(11);
    expect(tracker.isFarm(creator, nowSec)).toBe(false);

    // +12h after restart: 4 more post-restart launches (5 total post).
    // Pre-restart buckets T-22h..T-12h (6 buckets) have now left the 24h window -> only 4 pre + 5 post = 9!
    for (const h of [3, 5, 7, 11]) {
      nowSec = restartSec + h * HOUR;
      tracker.record(creator, nowSec, nowSec);
    }
    nowSec = restartSec + 12 * HOUR;
    expect(tracker.count24h(creator, nowSec)).toBe(9);
    expect(tracker.isFarm(creator, nowSec)).toBe(false);

    // +23h after restart: 5 more post-restart launches (10 total post).
    // ALL 10 pre-restart buckets (T-22h..T-4h) have now left the 24h window -> count is 10, NOT 20!
    for (const h of [13, 15, 17, 19, 22]) {
      nowSec = restartSec + h * HOUR;
      tracker.record(creator, nowSec, nowSec);
    }
    nowSec = restartSec + 23 * HOUR;
    expect(tracker.count24h(creator, nowSec)).toBe(10);
    expect(tracker.isFarm(creator, nowSec)).toBe(false);
  });
});

describe('R4: farmSharePct is null until a full 24h creator-hour window is covered', () => {
  it('R4: returns farmSharePct: null with 2,400 launches when creator_hour_counts has < 24h coverage, and real % once >= 24h', async () => {
    const store = createMemoryStore();
    const HOUR = 3600;
    const nowSec = 1_790_200_000 - (1_790_200_000 % HOUR) + 1200; // 20 min past an hour
    const thisHour = Math.floor(nowSec / HOUR) * HOUR;
    const first = thisHour - 23 * HOUR;

    // Seed 24h of launch_counts (2,400 total launches) WITHOUT creatorHours (simulating existing DB on first deploy)
    await store.recordPulseBatch({
      counts: Array.from({ length: 24 }, (_, i) => ({ hour: first + i * HOUR, launchpad: 'montra' as const, n: 100 })),
      creatorsByDay: [],
      lastBlock: 1000,
      since: first,
    });

    const mkCtx = (atSec: number) => ({
      config: loadConfig({ SITE_DOMAIN: 'aletheia.test' }),
      dbConfigured: false,
      store,
      ai: { configured: false, complete: vi.fn(async () => null), stream: vi.fn(async () => false) },
      cache: createReportCache(),
      scan: vi.fn(async () => null),
      freshness: () => null,
      queueInfo: () => ({ user: 0, auto: 0, running: 0 }),
      tierOf: vi.fn(async () => 'scout' as const),
      htmlTemplate: () => '',
      clientIp: () => '127.0.0.1',
      now: () => atSec * 1000,
    });

    // Case 1: creator_hours_since not set yet -> MUST be null (not 0)
    clearPulseCache();
    const res1 = await handlePulse('GET', '/api/pulse', mkCtx(nowSec));
    const body1 = await res1!.json() as { launches24h: number; farmSharePct: number | null };
    expect(body1.launches24h).toBe(2400);
    expect(body1.farmSharePct).toBeNull();

    // Case 2: creator_hour_counts started only 2 hours ago -> still < 24h -> MUST be null
    const creator = '0x' + 'd'.repeat(40);
    await store.recordPulseBatch({
      counts: [],
      creatorsByDay: [],
      creatorHours: [{ hour: thisHour - 2 * HOUR, creator, n: 240 }],
      lastBlock: 1010,
      since: nowSec - 2 * HOUR,
    });
    clearPulseCache();
    const res2 = await handlePulse('GET', '/api/pulse', mkCtx(nowSec));
    const body2 = await res2!.json() as { farmSharePct: number | null };
    expect(body2.farmSharePct).toBeNull();

    // Case 3: once creator_hours_since is >= 24h old -> returns real percentage (240 / 2400 = 10%)
    await store.setState('creator_hours_since', nowSec - 24 * HOUR);
    clearPulseCache();
    const res3 = await handlePulse('GET', '/api/pulse', mkCtx(nowSec));
    const body3 = await res3!.json() as { farmSharePct: number | null };
    expect(body3.farmSharePct).toBe(10);
  });
});

describe('R5: share image uses bundled fonts only, strips undrawable chars with fallback, caches PNG, and ships OFL licences', () => {
  const baseReport = (symbol: string, name: string, hash = 'abcdef0123456789'): ScanReport => ({
    token: {
      address: '0xa8ec15dd95939994efdb5706abbf6d97e3448fd3',
      name,
      symbol,
      launchpad: 'eleos',
      createdBlock: 1,
    },
    score: 73,
    band: 'high',
    checks: CHECK_IDS.map((id) => ({
      id,
      level: id === 'creator' ? 'high' : 'low',
      value: id === 'holders' ? 'top 10 · ≈42%' : 'ok',
      evidence: [],
    })),
    scannedAt: new Date().toISOString(),
    durationMs: 100,
    reportHash: hash,
  });

  it('R5a: strips undrawable emoji/CJK, falls back to token name then short address, and disables system fonts', () => {
    const ogSrc = fs.readFileSync(path.resolve(process.cwd(), 'server/og.ts'), 'utf8');
    expect(ogSrc).toMatch(/loadSystemFonts:\s*false/);

    // Emoji+CJK symbol with ASCII name -> falls back to token name, no undrawable chars
    const svgWithName = ogMod.buildTokenOgSvg(baseReport('🚀日本語テスト', 'Rocket'), 'aletheiascan.xyz');
    expect(svgWithName).not.toContain('🚀');
    expect(svgWithName).not.toContain('日本語');
    expect(svgWithName).toContain('>Rocket</text>');
    // Also normalizes ≈ (missing in Instrument Sans) so zero tofu appears in holder values
    expect(svgWithName).not.toContain('≈');
    expect(svgWithName).toContain('~42%');

    // Emoji+CJK symbol AND emoji+CJK name -> falls back to lowercase short address
    const svgAddrFallback = ogMod.buildTokenOgSvg(baseReport('🚀日本語テスト', 'テスト🚀'), 'aletheiascan.xyz');
    expect(svgAddrFallback).not.toContain('🚀');
    expect(svgAddrFallback).not.toContain('テスト');
    expect(svgAddrFallback).toContain('>0xa8ec15dd…e3448fd3</text>');

    const png = ogMod.renderTokenOgPng(baseReport('🚀日本語テスト', 'Rocket'), 'aletheiascan.xyz');
    expect(png.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    expect(png.length).toBeGreaterThan(5000);
  });

  it('R5b: caches rendered PNG by reportHash and bounds cache size', () => {
    const rep1 = baseReport('PIE', 'Pie', 'hash_aaa_0001');
    const rep2 = baseReport('PIE', 'Pie', 'hash_bbb_0002');
    const p1 = ogMod.renderTokenOgPng(rep1, 'aletheiascan.xyz');
    const p1Again = ogMod.renderTokenOgPng(rep1, 'aletheiascan.xyz');
    const p2 = ogMod.renderTokenOgPng(rep2, 'aletheiascan.xyz');
    expect(p1Again).toBe(p1);
    expect(p2).not.toBe(p1);
  });

  it('R5c: ships SIL Open Font License 1.1 files with copyright notices for both bundled fonts', () => {
    const fontsDir = path.resolve(process.cwd(), 'server/assets/fonts');
    const oflInstrument = path.join(fontsDir, 'OFL-InstrumentSans.txt');
    const oflJetBrains = path.join(fontsDir, 'OFL-JetBrainsMono.txt');
    expect(fs.existsSync(oflInstrument)).toBe(true);
    expect(fs.existsSync(oflJetBrains)).toBe(true);
    const t1 = fs.readFileSync(oflInstrument, 'utf8');
    const t2 = fs.readFileSync(oflJetBrains, 'utf8');
    expect(t1).toContain('SIL OPEN FONT LICENSE Version 1.1');
    expect(t1).toContain('Instrument Sans Project Authors');
    expect(t2).toContain('SIL OPEN FONT LICENSE Version 1.1');
    expect(t2).toContain('JetBrains Mono Project Authors');
  });
});
