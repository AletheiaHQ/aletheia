// @vitest-environment jsdom
// Red-first tests for Stage 2 Part C1 (Letter 41): C1.1–C1.5.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor, act } from '@testing-library/react';
import fs from 'node:fs';
import path from 'node:path';
import { CHECK_IDS, type ScanReport } from '../../src/lib/types';
import { CURRENT_SCORE_VERSION } from '../../src/scan/config';
import { INITIALIZE_TOPIC, LAUNCHPADS, TRANSFER_TOPIC } from '../../src/chain/launchpads';
import { MODIFY_LIQUIDITY_TOPIC, SHARED_POOL_MANAGER, ELEOS_POOL_MANAGER, SWAP_TOPIC } from '../../src/chain/poolState';
import { rpc, rpcConfig, RpcError } from '../../src/chain/rpc';
import { runWithRpcPriority } from '../../server/engine/rpcPriority';
import { SCHEMA_SQL } from '../../server/db/schema';
import { createMemoryStore } from '../../server/db/memoryStore';
import { createReportCache } from '../../server/engine/cache';
import { dispatchRoute, type RouteCtx } from '../../server/routes/context';
import { handleAsk } from '../../server/routes/ask';
import { loadConfig } from '../../server/types';
import { engineWs } from '../../src/api/ws';

const origFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = origFetch;
  vi.restoreAllMocks();
  rpcConfig.maxInFlight = 4;
  rpcConfig.retries = 5;
  rpcConfig.retryBaseMs = 400;
});

const hex = (n: number) => '0x' + n.toString(16);
const padAddr = (a: string) => '0x' + a.toLowerCase().replace(/^0x/, '').padStart(64, '0');
const packUint = (v: bigint) => '0x' + v.toString(16).padStart(64, '0');
const packInt = (v: bigint) => '0x' + (v < 0n ? (1n << 256n) + v : v).toString(16).padStart(64, '0');

function mkSwapLog(opts: {
  pm: string;
  poolId: string;
  sender: string;
  a0: bigint;
  a1: bigint;
  sqrtPriceX96?: bigint;
  liq: bigint;
  tick: number;
  fee: number;
  block: number;
  ts: number;
  tx: string;
  logIndex?: number;
}) {
  const sp = opts.sqrtPriceX96 ?? BigInt(Math.round(Math.pow(1.0001, opts.tick / 2) * 2 ** 96));
  return {
    address: opts.pm,
    topics: [SWAP_TOPIC, opts.poolId, padAddr(opts.sender)],
    data: '0x' + [
      packInt(opts.a0),
      packInt(opts.a1),
      packUint(sp),
      packUint(opts.liq),
      packInt(BigInt(opts.tick)),
      packUint(BigInt(opts.fee)),
    ].map((x) => x.slice(2)).join(''),
    blockNumber: hex(opts.block),
    blockTimestamp: hex(opts.ts),
    transactionHash: opts.tx,
    logIndex: hex(opts.logIndex ?? 1),
  };
}

function mkTransferLog(token: string, from: string, to: string, val: bigint, block: number, ts: number, tx: string, logIndex = 0) {
  return {
    address: token,
    topics: [TRANSFER_TOPIC, padAddr(from), padAddr(to)],
    data: packUint(val),
    blockNumber: hex(block),
    blockTimestamp: hex(ts),
    transactionHash: tx,
    logIndex: hex(logIndex),
  };
}

function mkModLiqLog(pm: string, poolId: string, sender: string, tl: number, tu: number, delta: bigint, block: number, ts: number, tx: string, logIndex = 2) {
  return {
    address: pm,
    topics: [MODIFY_LIQUIDITY_TOPIC, poolId, padAddr(sender)],
    data: '0x' + [packInt(BigInt(tl)), packInt(BigInt(tu)), packInt(delta), packUint(0n)].map((x) => x.slice(2)).join(''),
    blockNumber: hex(block),
    blockTimestamp: hex(ts),
    transactionHash: tx,
    logIndex: hex(logIndex),
  };
}

function mkInitLog(pm: string, poolId: string, c0: string, c1: string, fee: number, ts: number, hook: string, initTick: number, block: number, blockTs: number, tx: string) {
  return {
    address: pm,
    topics: [INITIALIZE_TOPIC, poolId, padAddr(c0), padAddr(c1)],
    data: '0x' + [packUint(BigInt(fee)), packInt(BigInt(ts)), padAddr(hook), packUint(1n), packInt(BigInt(initTick))].map((x) => x.slice(2)).join(''),
    blockNumber: hex(block),
    blockTimestamp: hex(blockTs),
    transactionHash: tx,
    logIndex: '0x0',
  };
}

const watch24ModPath = ['..', '..', 'server', 'engine', 'watch24'].join('/');
const timelineModPath = ['..', '..', 'src', 'components', 'TokenTimeline'].join('/');

describe('Stage 2 Part C1: 24h watcher, stored events, first_scores, timeline, Ask fix', () => {
  it('C1.1/C1.2 Replay: real emptied Elysium token $VESPER (0x3ad3...3305) produces ordered events with exact tx hashes and router->tx.from resolution', async () => {
    const fixture = JSON.parse(
      fs.readFileSync(path.join(__dirname, 'fixtures', 'vesper-emptied.json'), 'utf8'),
    );
    const { createWatch24 } = await import(/* @vite-ignore */ watch24ModPath);
    const store = createMemoryStore();
    const contracts = new Set<string>(fixture.contractAddrs.map((a: string) => a.toLowerCase()));
    const initTs = parseInt(fixture.initLog.blockTimestamp, 16);
    const firstBlock = fixture.createdBlock;
    const lastSwapBlock = parseInt(fixture.swapLogs[fixture.swapLogs.length - 1].blockNumber, 16);
    const lastSwapTs = parseInt(fixture.swapLogs[fixture.swapLogs.length - 1].blockTimestamp, 16);

    const emitted: any[] = [];
    const watcher = createWatch24({
      store,
      autostart: false,
      now: () => lastSwapTs * 1000,
      hypePriceUsd: async () => 62,
      head: async () => ({ head: lastSwapBlock, ts: lastSwapTs }),
      getLogs: async (filter: any) => {
        const from = filter.fromBlock;
        const to = filter.toBlock;
        const addrList = (Array.isArray(filter.address) ? filter.address : [filter.address]).map((a: string) => a.toLowerCase());
        const t0 = Array.isArray(filter.topics?.[0]) ? filter.topics[0] : [filter.topics?.[0]];
        const out: any[] = [];
        if (addrList.includes(fixture.poolManager)) {
          if (t0.includes(INITIALIZE_TOPIC)) {
            const b = parseInt(fixture.initLog.blockNumber, 16);
            if (b >= from && b <= to) out.push(fixture.initLog);
          }
          if (t0.includes(MODIFY_LIQUIDITY_TOPIC)) {
            for (const l of fixture.modLiqLogs) {
              const b = parseInt(l.blockNumber, 16);
              if (b >= from && b <= to) out.push(l);
            }
          }
          if (t0.includes(SWAP_TOPIC)) {
            for (const l of fixture.swapLogs) {
              const b = parseInt(l.blockNumber, 16);
              if (b >= from && b <= to) out.push(l);
            }
          }
        }
        if (addrList.includes(fixture.token) && t0.includes(TRANSFER_TOPIC)) {
          for (const l of fixture.transferLogs) {
            const b = parseInt(l.blockNumber, 16);
            if (b >= from && b <= to) out.push(l);
          }
        }
        return out;
      },
      isContract: async (a: string) => contracts.has(a.toLowerCase()),
      txFrom: async (txHash: string) => fixture.txFrom[txHash.toLowerCase()] ?? null,
      onEvent: (ev: any) => emitted.push(ev),
    });

    await watcher.registerLaunch({
      token: fixture.token,
      symbol: 'VESPER',
      launchpad: 'eleos',
      creator: fixture.creator,
      block: fixture.createdBlock,
      timestamp: initTs,
      poolId: fixture.poolId,
      poolManager: fixture.poolManager,
      currency0: fixture.currency0,
      currency1: fixture.currency1,
      supply: fixture.supply,
      decimals: 18,
    });
    await store.setState('watch24_last_block', firstBlock - 1);
    await watcher.init();
    await watcher.tick();

    const stored = await (store as any).getTokenEvents(fixture.token);
    expect(stored.length).toBeGreaterThanOrEqual(4);
    // Chronological order (oldest first for assertion)
    const chrono = [...stored].reverse();
    const types = chrono.map((e: any) => e.type);
    expect(types).toContain('top10_sell');
    expect(types).toContain('liquidity_drop');
    expect(types).toContain('creator_sell');
    expect(types).toContain('died');

    const top10Ev = chrono.find((e: any) => e.type === 'top10_sell');
    const creatorEv = chrono.find((e: any) => e.type === 'creator_sell');
    const diedEv = chrono.find((e: any) => e.type === 'died');

    // Exact verifiable on-chain tx hashes for $VESPER
    expect(top10Ev.txHash).toBe('0x338d3ecd3936b3b1a0c0a034390a3144dd0a6b4ca09b7b665084004aea7a062f');
    expect(creatorEv.txHash).toBe('0x966ec8c0f0bc8b601f9713ee7342ae0b01a7260137fbacb81576ff4f720bd044');
    expect(diedEv.txHash).toBe('0x966ec8c0f0bc8b601f9713ee7342ae0b01a7260137fbacb81576ff4f720bd044');
    // Chronological ordering: top10 sell (block 26513198) BEFORE creator dump & died (block 26513206)
    expect(top10Ev.block).toBe(26513198);
    expect(creatorEv.block).toBe(26513206);
    expect(chrono.indexOf(top10Ev)).toBeLessThan(chrono.indexOf(creatorEv));
    expect(chrono.indexOf(creatorEv)).toBeLessThan(chrono.indexOf(diedEv));
    // Real block timestamp (not Date.now())
    expect(creatorEv.eventAt).toBe(parseInt(fixture.swapLogs[65].blockTimestamp, 16));
    // Factual wording only (never "scam" or "rug")
    for (const ev of chrono) {
      expect(ev.sentence.toLowerCase()).not.toMatch(/\b(scam|rug|rugged)\b/);
    }
    expect(emitted.length).toBe(stored.length);
  });

  it('C1.2 Plain transfer: creator or top-10 holder moving 20% to another wallet without a Swap emits ZERO sell events', async () => {
    const { createWatch24 } = await import(/* @vite-ignore */ watch24ModPath);
    const store = createMemoryStore();
    const TOK = '0x' + '1'.repeat(40);
    const CREATOR = '0x' + 'c'.repeat(40);
    const BOB = '0x' + 'b'.repeat(40);
    const POOL = '0x' + '2'.repeat(64);
    const SUP = 1_000_000_000n * 10n ** 18n;
    const baseTs = 1_800_000_000;

    const watcher = createWatch24({
      store,
      autostart: false,
      hypePriceUsd: async () => 60,
      head: async () => ({ head: 1050, ts: baseTs + 50 }),
      getLogs: async (filter: any) => {
        const t0 = Array.isArray(filter.topics?.[0]) ? filter.topics[0] : [filter.topics?.[0]];
        if (t0.includes(TRANSFER_TOPIC)) {
          return [
            mkTransferLog(TOK, CREATOR, BOB, SUP / 5n, 1020, baseTs + 20, '0x' + 'a'.repeat(64)),
          ];
        }
        return [];
      },
      isContract: async () => false,
      txFrom: async () => CREATOR,
    });

    await watcher.registerLaunch({
      token: TOK, symbol: 'PLAIN', launchpad: 'montra', creator: CREATOR,
      block: 1000, timestamp: baseTs, poolId: POOL, poolManager: SHARED_POOL_MANAGER,
      currency0: '0x' + '0'.repeat(40), currency1: TOK, supply: SUP.toString(), decimals: 18,
    });
    await store.setState('watch24_last_block', 1000);
    await watcher.init();
    await watcher.tick();

    const evs = await (store as any).getTokenEvents(TOK);
    expect(evs).toEqual([]);
  });

  it('C1.2 Split sells: four 0.35% creator sells within 15 min cross 1% and emit one creator_sell event', async () => {
    const { createWatch24 } = await import(/* @vite-ignore */ watch24ModPath);
    const store = createMemoryStore();
    const TOK = '0x' + '3'.repeat(40);
    const CREATOR = '0x' + 'c'.repeat(40);
    const POOL = '0x' + '4'.repeat(64);
    const SUP = 1_000_000_000n * 10n ** 18n;
    const chunk = (SUP * 35n) / 10_000n; // 0.35% each -> 4 * 0.35% = 1.40% > 1%
    const baseTs = 1_800_000_000;
    const swaps = [1, 2, 3, 4].map((i) =>
      mkSwapLog({
        pm: SHARED_POOL_MANAGER, poolId: POOL, sender: CREATOR,
        a0: 10n ** 17n, a1: -chunk, liq: 243697214427893426913638n, tick: 150000 + i * 10, fee: 10000,
        block: 2000 + i * 100, ts: baseTs + i * 180, tx: '0x' + String(i).repeat(64),
      }),
    );
    const transfers = [1, 2, 3, 4].map((i) =>
      mkTransferLog(TOK, CREATOR, SHARED_POOL_MANAGER, chunk, 2000 + i * 100, baseTs + i * 180, '0x' + String(i).repeat(64)),
    );

    const watcher = createWatch24({
      store, autostart: false, hypePriceUsd: async () => 60,
      head: async () => ({ head: 2500, ts: baseTs + 900 }),
      getLogs: async (filter: any) => {
        const addrList = (Array.isArray(filter.address) ? filter.address : [filter.address]).map((a: string) => a.toLowerCase());
        const t0 = Array.isArray(filter.topics?.[0]) ? filter.topics[0] : [filter.topics?.[0]];
        if (addrList.includes(SHARED_POOL_MANAGER) && t0.includes(SWAP_TOPIC)) return swaps;
        if (addrList.includes(TOK) && t0.includes(TRANSFER_TOPIC)) return transfers;
        return [];
      },
      isContract: async () => false,
      txFrom: async () => CREATOR,
    });
    await watcher.registerLaunch({
      token: TOK, symbol: 'SPLIT', launchpad: 'montra', creator: CREATOR,
      block: 2000, timestamp: baseTs, poolId: POOL, poolManager: SHARED_POOL_MANAGER,
      currency0: '0x' + '0'.repeat(40), currency1: TOK, supply: SUP.toString(), decimals: 18,
    });
    await store.setState('watch24_last_block', 2000);
    await watcher.init();
    await watcher.tick();

    const evs = (await (store as any).getTokenEvents(TOK)).filter((e: any) => e.type === 'creator_sell');
    expect(evs).toHaveLength(1);
    expect(evs[0].txHash).toBe('0x' + '3'.repeat(64)); // 3rd sell crosses 1.05% > 1%
    expect(evs[0].sentence).toMatch(/Creator sold .* of supply/i);
  });

  it('C1.1/C1.2 Duplicate read, mid-range restart, failed range retry, 10k-log split, slow liquidity drop hysteresis, ModifyLiquidity + Eleos second pool, sniper_dump, fee_change, wash_pattern', async () => {
    const { createWatch24 } = await import(/* @vite-ignore */ watch24ModPath);
    const store = createMemoryStore();
    const TOK = '0x' + '5'.repeat(40);
    const CREATOR = '0x' + 'c'.repeat(40);
    const POOL = '0x' + '6'.repeat(64);
    const POOL2 = '0x' + '7'.repeat(64);
    const SUP = 1_000_000_000n * 10n ** 18n;
    const baseTs = 1_800_000_000;
    const S1 = '0x' + 'a1'.repeat(20);
    const S2 = '0x' + 'a2'.repeat(20);
    const S3 = '0x' + 'a3'.repeat(20);

    // 1) Test 10,000-log split + failed range retry + duplicate read + mid-range restart
    let failFirstRange = true;
    const splitCalls: [number, number][] = [];
    const swapBig = mkSwapLog({
      pm: ELEOS_POOL_MANAGER, poolId: POOL, sender: CREATOR,
      a0: 5n * 10n ** 18n, a1: -(SUP * 2n) / 100n, liq: 173459393557747126646573n, tick: 155000, fee: 10000,
      block: 3050, ts: baseTs + 50, tx: '0x' + 'e'.repeat(64),
    });
    const trBig = mkTransferLog(TOK, CREATOR, ELEOS_POOL_MANAGER, (SUP * 2n) / 100n, 3050, baseTs + 50, '0x' + 'e'.repeat(64));
    // Fee jump on block 3060 (1% -> 15%)
    const swapFee = mkSwapLog({
      pm: ELEOS_POOL_MANAGER, poolId: POOL, sender: S1,
      a0: 10n ** 17n, a1: -(SUP * 2n) / 1000n, liq: 173459393557747126646573n, tick: 155020, fee: 150000,
      block: 3060, ts: baseTs + 60, tx: '0x' + 'f'.repeat(64),
    });
    const trS1 = mkTransferLog(TOK, S1, ELEOS_POOL_MANAGER, (SUP * 2n) / 1000n, 3060, baseTs + 60, '0x' + 'f'.repeat(64));
    // Sniper 2 & 3 sell within 2 min
    const swapS2 = mkSwapLog({
      pm: ELEOS_POOL_MANAGER, poolId: POOL, sender: S2,
      a0: 10n ** 17n, a1: -(SUP * 2n) / 1000n, liq: 173459393557747126646573n, tick: 155040, fee: 150000,
      block: 3070, ts: baseTs + 70, tx: '0x' + 'b'.repeat(64),
    });
    const trS2 = mkTransferLog(TOK, S2, ELEOS_POOL_MANAGER, (SUP * 2n) / 1000n, 3070, baseTs + 70, '0x' + 'b'.repeat(64));
    const swapS3 = mkSwapLog({
      pm: ELEOS_POOL_MANAGER, poolId: POOL, sender: S3,
      a0: 10n ** 17n, a1: -(SUP * 2n) / 1000n, liq: 173459393557747126646573n, tick: 155060, fee: 150000,
      block: 3080, ts: baseTs + 80, tx: '0x' + 'd'.repeat(64),
    });
    const trS3 = mkTransferLog(TOK, S3, ELEOS_POOL_MANAGER, (SUP * 2n) / 1000n, 3080, baseTs + 80, '0x' + 'd'.repeat(64));
    // Second pool initialized on SHARED_POOL_MANAGER for this Eleos token + ModifyLiquidity pull!
    const initSecond = mkInitLog(SHARED_POOL_MANAGER, POOL2, '0x' + '0'.repeat(40), TOK, 3000, 60, '0x' + '0'.repeat(40), 150000, 3110, baseTs + 110, '0x' + '9'.repeat(64));
    const modAdd = mkModLiqLog(SHARED_POOL_MANAGER, POOL2, CREATOR, -887200, 166400, 100000000000000000000000n, 3112, baseTs + 112, '0x' + '8'.repeat(64));
    const modPull = mkModLiqLog(SHARED_POOL_MANAGER, POOL2, CREATOR, -887200, 166400, -100000000000000000000000n, 3120, baseTs + 120, '0x' + '7'.repeat(64));

    const allPmLogs = [swapBig, swapFee, swapS2, swapS3, initSecond, modAdd, modPull];
    const allTrLogs = [trBig, trS1, trS2, trS3];
    let curHead = 3100;

    const mkGetLogs = () => async (filter: any) => {
      const from = filter.fromBlock;
      const to = filter.toBlock;
      const addrList = (Array.isArray(filter.address) ? filter.address : [filter.address]).map((a: string) => a.toLowerCase());
      const t0 = Array.isArray(filter.topics?.[0]) ? filter.topics[0] : [filter.topics?.[0]];
      if (addrList.includes(ELEOS_POOL_MANAGER)) {
        splitCalls.push([from, to]);
        if (failFirstRange) {
          failFirstRange = false;
          throw new RpcError('upstream error', 'network');
        }
        // Trigger -32005 10,000-log split when span > 60 blocks!
        if (to - from + 1 > 60) {
          throw new RpcError('query returned more than 10000 results', -32005);
        }
      }
      if (t0.includes(TRANSFER_TOPIC)) {
        return allTrLogs.filter((l) => {
          const b = parseInt(l.blockNumber, 16);
          return b >= from && b <= to;
        });
      }
      return allPmLogs.filter((l) => {
        const b = parseInt(l.blockNumber, 16);
        return addrList.includes(l.address.toLowerCase()) && b >= from && b <= to && t0.includes(l.topics[0]);
      });
    };

    const w1 = createWatch24({
      store, autostart: false, hypePriceUsd: async () => 60,
      head: async () => ({ head: curHead, ts: baseTs + (curHead - 3000) }),
      getLogs: mkGetLogs(),
      isContract: async () => false,
      txFrom: async () => CREATOR,
    });
    await w1.registerLaunch({
      token: TOK, symbol: 'MULTI', launchpad: 'eleos', creator: CREATOR,
      block: 3000, timestamp: baseTs, poolId: POOL, poolManager: ELEOS_POOL_MANAGER,
      currency0: '0x' + '0'.repeat(40), currency1: TOK, supply: SUP.toString(), decimals: 18,
      firstBlockBuyers: [S1, S2, S3],
    });
    await store.setState('watch24_last_block', 3000);
    await w1.init();

    // Tick 1 fails -> cursor MUST NOT advance; watcher reports behind!
    await expect(w1.tick()).rejects.toThrow();
    expect(await store.getState('watch24_last_block')).toBe(3000);
    expect(w1.status().behind).toBe(true);

    // Tick 2 retries exact [3001, 3100], splits on -32005 into <=60 block chunks, succeeds!
    await w1.tick();
    expect(await store.getState('watch24_last_block')).toBe(3100);
    expect(splitCalls.some(([a, b]) => b - a + 1 <= 60)).toBe(true);

    const afterT2 = await (store as any).getTokenEvents(TOK);
    const typesT2 = afterT2.map((e: any) => e.type);
    expect(typesT2).toContain('creator_sell');
    expect(typesT2).toContain('fee_change');
    expect(typesT2).toContain('sniper_dump');

    // Duplicate read: rewind cursor to 3000 and re-read -> NO duplicate events!
    await store.setState('watch24_last_block', 3000);
    const w2 = createWatch24({
      store, autostart: false, hypePriceUsd: async () => 60,
      head: async () => ({ head: 3130, ts: baseTs + 130 }),
      getLogs: mkGetLogs(),
      isContract: async () => false,
      txFrom: async () => CREATOR,
    });
    curHead = 3130;
    await w2.init();
    await w2.tick();

    const afterRestart = await (store as any).getTokenEvents(TOK);
    // Exact 1 creator_sell, 1 fee_change, 1 sniper_dump (zero duplicates from re-reading 3001..3100!),
    // PLUS liquidity_drop from ModifyLiquidity pull on Eleos token's second pool on SHARED_POOL_MANAGER!
    expect(afterRestart.filter((e: any) => e.type === 'creator_sell')).toHaveLength(1);
    expect(afterRestart.filter((e: any) => e.type === 'fee_change')).toHaveLength(1);
    expect(afterRestart.filter((e: any) => e.type === 'sniper_dump')).toHaveLength(1);
    expect(afterRestart.filter((e: any) => e.type === 'liquidity_drop').length).toBeGreaterThanOrEqual(1);
  });

  it('C1.1/C1.3 Lowest RPC priority (watch24 < auto < user < watcher), first_scores write-once, and new-tables-only SCHEMA_SQL', async () => {
    // New tables present with CREATE TABLE IF NOT EXISTS, zero ALTER/DROP on existing tables for C1
    expect(SCHEMA_SQL).toContain('CREATE TABLE IF NOT EXISTS token_events');
    expect(SCHEMA_SQL).toContain('CREATE TABLE IF NOT EXISTS watched_tokens');
    expect(SCHEMA_SQL).toContain('CREATE TABLE IF NOT EXISTS first_scores');
    expect(SCHEMA_SQL).toContain('CREATE TABLE IF NOT EXISTS watch24_gaps');

    // first_scores write-once in memory store
    const store = createMemoryStore();
    const ADDR = '0x' + '9'.repeat(40);
    expect(typeof (store as any).putFirstScore).toBe('function');
    await (store as any).putFirstScore({
      token: ADDR, block: 1000, scoredAt: 1_800_000_000, scoreVersion: CURRENT_SCORE_VERSION,
      band: 'low', score: 21, checks: [{ id: 'creator', level: 'low', value: '0 died' }], forcedRules: [],
    });
    // Attempt overwrite with different score -> must be ignored!
    await (store as any).putFirstScore({
      token: ADDR, block: 2000, scoredAt: 1_800_001_000, scoreVersion: CURRENT_SCORE_VERSION,
      band: 'high', score: 88, checks: [{ id: 'creator', level: 'high', value: '5 died' }], forcedRules: [{ code: 'cannot_sell', reason: 'cannot sell' }],
    });
    const saved = await (store as any).getFirstScore(ADDR);
    expect(saved.score).toBe(21);
    expect(saved.block).toBe(1000);

    // RPC priority: watcher > user > auto > watch24
    rpcConfig.maxInFlight = 1;
    rpcConfig.retries = 0;
    const order: string[] = [];
    let releaseFirst!: () => void;
    const hold = new Promise<void>((res) => { releaseFirst = res; });
    let idx = 0;
    globalThis.fetch = vi.fn(async (_u: any, init: any) => {
      const b = JSON.parse(init.body);
      const tag = String(b.params?.[0] ?? 'first');
      idx++;
      if (idx === 1) await hold;
      order.push(tag);
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x1' }));
    }) as any;

    const pHold = rpc('eth_blockNumber', ['hold']);
    await new Promise((r) => setTimeout(r, 10));
    const pW24 = runWithRpcPriority('watch24' as any, () => rpc('eth_blockNumber', ['watch24']));
    const pAuto = runWithRpcPriority('auto', () => rpc('eth_blockNumber', ['auto']));
    const pUser = runWithRpcPriority('user', () => rpc('eth_blockNumber', ['user']));
    const pWatch = runWithRpcPriority('watcher', () => rpc('eth_blockNumber', ['watcher']));
    await new Promise((r) => setTimeout(r, 10));
    releaseFirst();
    await Promise.all([pHold, pW24, pAuto, pUser, pWatch]);
    expect(order).toEqual(['hold', 'watcher', 'user', 'auto', 'watch24']);
  });

  it('C1.4 GET /v1/events/:addr handles unknown-from-launch tokens, and TokenTimeline renders all states + live WS updates', async () => {
    const store = createMemoryStore();
    const cache = createReportCache();
    const OLD = '0x' + 'a'.repeat(40);
    const nowMs = 1_800_000_000_000;
    const nowSec = Math.floor(nowMs / 1000);
    await store.setState('watch24_since', nowSec - 3600); // watcher started 1h ago

    // Older token launched 5 days before watcher started
    const oldRep: ScanReport = {
      token: { address: OLD, name: 'AGI', symbol: 'AGI', launchpad: 'montra', createdBlock: 100, createdAtTs: nowSec - 5 * 86_400 },
      score: 45, band: 'caution', scoreVersion: CURRENT_SCORE_VERSION, reportHash: 'h1',
      checks: CHECK_IDS.map((id) => ({ id, level: 'low', value: 'ok', evidence: [] })),
      scannedAt: new Date(nowMs).toISOString(), durationMs: 100,
    };
    cache.put(OLD, oldRep);

    const ctx: RouteCtx = {
      config: loadConfig({ SITE_DOMAIN: 'aletheiascan.xyz' }),
      dbConfigured: false, store, cache,
      ai: { configured: false, complete: async () => null, stream: async () => false },
      scan: async () => null,
      freshness: () => ({ head: 10000, indexed: 10000, ts: nowSec }),
      queueInfo: () => ({ user: 0, auto: 0, running: 0 }),
      tierOf: async () => 'scout',
      htmlTemplate: () => '',
      clientIp: () => '127.0.0.1',
      now: () => nowMs,
    };

    const res = await dispatchRoute(new Request(`https://aletheiascan.xyz/v1/events/${OLD}`), ctx);
    expect(res?.status).toBe(200);
    const j = (await res!.json()) as any;
    expect(j.status).toBe('not_watched_from_launch');
    expect(j.watchedFromLaunch).toBe(false);

    // Component states check
    const { TokenTimeline } = await import(/* @vite-ignore */ timelineModPath);
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify(j), { status: 200 })) as any;
    const { unmount } = render(<TokenTimeline address={OLD} createdAtTs={oldRep.token!.createdAtTs!} />);
    await screen.findByText(/Not watched from launch —/i);
    unmount();

    // Ended 24h watch with events + gap warning + live WS event arrival without reload
    const NEW = '0x' + 'b'.repeat(40);
    let wsCb: ((ev: any) => void) | null = null;
    vi.spyOn(engineWs, 'subscribe').mockImplementation((fn) => {
      wsCb = fn;
      return () => { wsCb = null; };
    });
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({
      token: NEW,
      status: 'ended',
      watchedFromLaunch: true,
      watchStartAt: nowSec - 90_000,
      watchUntilAt: nowSec - 3_600,
      watcherStartedAt: nowSec - 100_000,
      watcherBehind: false,
      watcherLagSec: 2,
      gaps: [{ fromBlock: 500, toBlock: 600, reason: 'rpc outage', recordedAt: nowSec - 50_000 }],
      events: [{
        eventKey: `${NEW}:creator_sell:0x11:1`,
        token: NEW,
        type: 'creator_sell',
        block: 700,
        txHash: '0x' + '1'.repeat(64),
        logIndex: 1,
        eventAt: nowSec - 80_000,
        sentence: 'Creator sold 18% of supply',
        data: { pct: 18 },
      }],
    }), { status: 200 })) as any;
    const { unmount: unmountNew } = render(<TokenTimeline address={NEW} createdAtTs={nowSec - 90_000} />);
    await screen.findByText('Watched for the first 24 h');
    expect(screen.getAllByText('Creator sold 18% of supply').length).toBeGreaterThanOrEqual(1);
    expect(document.body.textContent).toContain('missed blocks');

    // Live WebSocket event arrives without reload and appears immediately
    expect(wsCb).not.toBeNull();
    act(() => {
      wsCb!({
        type: 'event',
        address: NEW,
        event: {
          eventKey: `${NEW}:liquidity_drop:0x22:2`,
          token: NEW,
          type: 'liquidity_drop',
          block: 750,
          txHash: '0x' + '2'.repeat(64),
          logIndex: 2,
          eventAt: nowSec - 70_000,
          sentence: 'Pool liquidity fell 45% from peak',
          data: { dropPct: 45 },
        },
      });
    });
    await waitFor(() => {
      expect(screen.getAllByText('Pool liquidity fell 45% from peak').length).toBeGreaterThanOrEqual(1);
    });
    unmountNew();
  });

  it('C1.2 Slow liquidity fall hysteresis (no stream of rows) + wash_pattern detection + crash-before-state-save dedupe', async () => {
    const { createWatch24 } = await import(/* @vite-ignore */ watch24ModPath);
    const store = createMemoryStore();
    const TOK = '0x' + '8'.repeat(40);
    const CREATOR = '0x' + 'c'.repeat(40);
    const POOL = '0x' + 'd'.repeat(64);
    const SUP = 1_000_000_000n * 10n ** 18n;
    const baseTs = 1_800_000_000;
    const eth = 10n ** 18n;

    // 1) Initial buy brings pool quote to 100 HYPE, then 5 small sells slowly bleed quote: 68 -> 64 -> 58 -> 50 -> 45 HYPE
    // Drops from peak (100): 32% (emits #1 at 68), 36%, 42%, 50%, 55% (never drops another 30% of peak below 68 -> stays 1 row!)
    const W = (i: number) => '0x' + (0x10 + i).toString(16).padStart(40, '0');
    const swaps: any[] = [];
    const transfers: any[] = [];
    let blk = 4010;
    let ts = baseTs + 10;
    // Buy 100 HYPE into pool (a0 = -100 HYPE means pool receives 100 HYPE)
    swaps.push(mkSwapLog({
      pm: SHARED_POOL_MANAGER, poolId: POOL, sender: W(0),
      a0: -100n * eth, a1: SUP / 100n, liq: 100n * eth, tick: 150000, fee: 10000,
      block: blk, ts, tx: '0x' + '01'.repeat(32), logIndex: 1,
    }));
    transfers.push(mkTransferLog(TOK, SHARED_POOL_MANAGER, W(0), SUP / 100n, blk, ts, '0x' + '01'.repeat(32), 0));

    // Five gradual sells: out 32, 4, 6, 8, 5 HYPE -> reserves: 68, 64, 58, 50, 45 HYPE
    const outs = [32n, 4n, 6n, 8n, 5n];
    for (let i = 0; i < outs.length; i++) {
      blk += 10;
      ts += 30;
      const th = '0x' + (0x10 + i).toString(16).padStart(64, '0');
      const amtTok = SUP / 2000n;
      swaps.push(mkSwapLog({
        pm: SHARED_POOL_MANAGER, poolId: POOL, sender: W(0),
        a0: outs[i] * eth, a1: -amtTok, liq: 100n * eth, tick: 150100 + i * 50, fee: 10000,
        block: blk, ts, tx: th, logIndex: 1,
      }));
      transfers.push(mkTransferLog(TOK, W(0), SHARED_POOL_MANAGER, amtTok, blk, ts, th, 0));
    }

    // 2) Ten distinct wallets each buy then sell back within 2 min -> triggers wash_pattern once!
    for (let i = 1; i <= 10; i++) {
      const w = W(i);
      blk += 2;
      ts += 5;
      const thB = '0x' + (0x40 + i).toString(16).padStart(64, '0');
      const thS = '0x' + (0x60 + i).toString(16).padStart(64, '0');
      const amtTok = SUP / 5000n;
      swaps.push(mkSwapLog({
        pm: SHARED_POOL_MANAGER, poolId: POOL, sender: w,
        a0: -(eth / 10n), a1: amtTok, liq: 100n * eth, tick: 150350, fee: 10000,
        block: blk, ts, tx: thB, logIndex: 1,
      }));
      transfers.push(mkTransferLog(TOK, SHARED_POOL_MANAGER, w, amtTok, blk, ts, thB, 0));
      blk += 2;
      ts += 5;
      swaps.push(mkSwapLog({
        pm: SHARED_POOL_MANAGER, poolId: POOL, sender: w,
        a0: eth / 10n, a1: -amtTok, liq: 100n * eth, tick: 150350, fee: 10000,
        block: blk, ts, tx: thS, logIndex: 1,
      }));
      transfers.push(mkTransferLog(TOK, w, SHARED_POOL_MANAGER, amtTok, blk, ts, thS, 0));
    }

    const mkLogs = async (filter: any) => {
      const t0 = Array.isArray(filter.topics?.[0]) ? filter.topics[0] : [filter.topics?.[0]];
      const from = filter.fromBlock;
      const to = filter.toBlock;
      if (t0.includes(TRANSFER_TOPIC)) return transfers.filter((l) => parseInt(l.blockNumber, 16) >= from && parseInt(l.blockNumber, 16) <= to);
      const addrList = (Array.isArray(filter.address) ? filter.address : [filter.address]).map((a: string) => a.toLowerCase());
      if (!addrList.includes(SHARED_POOL_MANAGER)) return [];
      return swaps.filter((l) => parseInt(l.blockNumber, 16) >= from && parseInt(l.blockNumber, 16) <= to);
    };

    const watcher = createWatch24({
      store, autostart: false, hypePriceUsd: async () => 60,
      head: async () => ({ head: blk + 5, ts: ts + 5 }),
      getLogs: mkLogs,
      isContract: async () => false,
      txFrom: async () => W(0),
    });
    await watcher.registerLaunch({
      token: TOK, symbol: 'HYST', launchpad: 'montra', creator: CREATOR,
      block: 4000, timestamp: baseTs, poolId: POOL, poolManager: SHARED_POOL_MANAGER,
      currency0: '0x' + '0'.repeat(40), currency1: TOK, supply: SUP.toString(), decimals: 18,
    });
    const initialRow = await (store as any).getWatchedToken(TOK);
    await store.setState('watch24_last_block', 4000);
    await watcher.init();
    await watcher.tick();

    const evs = await (store as any).getTokenEvents(TOK);
    expect(evs.filter((e: any) => e.type === 'liquidity_drop')).toHaveLength(1);
    expect(evs.filter((e: any) => e.type === 'wash_pattern')).toHaveLength(1);

    // 3) Simulate crash BEFORE watched_tokens state was saved: restore initialRow & rewind cursor -> event_key dedupe prevents any duplicates!
    await (store as any).putWatchedToken(initialRow);
    await store.setState('watch24_last_block', 4000);
    const watcherAfterCrash = createWatch24({
      store, autostart: false, hypePriceUsd: async () => 60,
      head: async () => ({ head: blk + 5, ts: ts + 5 }),
      getLogs: mkLogs,
      isContract: async () => false,
      txFrom: async () => W(0),
    });
    await watcherAfterCrash.init();
    await watcherAfterCrash.tick();

    const evsAfterCrash = await (store as any).getTokenEvents(TOK);
    expect(evsAfterCrash.filter((e: any) => e.type === 'liquidity_drop')).toHaveLength(1);
    expect(evsAfterCrash.filter((e: any) => e.type === 'wash_pattern')).toHaveLength(1);
  });

  it('C1.5 Ask after an old report answers immediately from server complete report without rescanning and spends only 1 quota', async () => {
    const addr = '0x' + 'f'.repeat(40);
    const store = createMemoryStore();
    const cache = createReportCache();
    const cachedRep: ScanReport = {
      token: { address: addr, name: 'AGI', symbol: 'AGI', launchpad: 'montra', createdBlock: 1000 },
      score: 45, band: 'caution', scoreVersion: CURRENT_SCORE_VERSION, reportHash: 'aaaa1111bbbb2222',
      checks: CHECK_IDS.map((id) => ({ id, level: 'caution', value: id + ' ok', evidence: [] })),
      scannedAt: new Date().toISOString(), durationMs: 100,
    };
    cache.put(addr, cachedRep);
    const scanSpy = vi.fn(async () => cachedRep);
    const aiStream = vi.fn(async (_s: string, _u: string, onDelta: (d: string) => void) => {
      onDelta('Creator check shows caution.\nSOURCES: creator');
      return true;
    });

    const ctx: RouteCtx = {
      config: loadConfig({ SITE_DOMAIN: 'aletheiascan.xyz' }),
      dbConfigured: false, store, cache,
      ai: { configured: true, complete: async () => null, stream: aiStream },
      scan: scanSpy,
      freshness: () => null,
      queueInfo: () => ({ user: 0, auto: 0, running: 0 }),
      tierOf: async () => 'scout',
      htmlTemplate: () => '',
      clientIp: () => '203.0.113.55',
    };

    // 1) Client sends stale reportHash while server already holds a complete report -> returns 409 IMMEDIATELY with ZERO scan calls & 0 quota spent
    const res409 = await handleAsk(
      new Request('https://aletheiascan.xyz/api/ask', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ address: addr, question: 'What are the risks?', reportHash: '0000000011111111' }),
      }),
      'POST',
      '/api/ask',
      ctx,
    );
    expect(res409?.status).toBe(409);
    expect(scanSpy).not.toHaveBeenCalled();

    // 2) Client resends with updated hash -> answers from cached complete report with ZERO scan calls & 1 quota spent
    const resOk = await handleAsk(
      new Request('https://aletheiascan.xyz/api/ask', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ address: addr, question: 'What are the risks?', reportHash: 'aaaa1111bbbb2222' }),
      }),
      'POST',
      '/api/ask',
      ctx,
    );
    expect(resOk?.status).toBe(200);
    const sseText = await resOk!.text();
    expect(sseText).toContain('"left":4'); // 5 - 1 = 4 -> strictly 1 quota spent!
    expect(scanSpy).not.toHaveBeenCalled();
  });
});
