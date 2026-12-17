// @vitest-environment jsdom
// Red-first tests for Letter 43 (points 1–17, 19–20).
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor, act, fireEvent } from '@testing-library/react';
import fs from 'node:fs';
import path from 'node:path';
import { CHECK_IDS, type ScanReport, type TokenEvent } from '../../src/lib/types';
import { CURRENT_SCORE_VERSION } from '../../src/scan/config';
import { INITIALIZE_TOPIC, TRANSFER_TOPIC } from '../../src/chain/launchpads';
import { MODIFY_LIQUIDITY_TOPIC, SHARED_POOL_MANAGER, ELEOS_POOL_MANAGER, SWAP_TOPIC } from '../../src/chain/poolState';
import { RpcError, rpcConfig } from '../../src/chain/rpc';
import { createMemoryStore } from '../../server/db/memoryStore';
import { createReportCache } from '../../server/engine/cache';
import { createWatch24, firstScoreFromReport } from '../../server/engine/watch24';
import { dispatchRoute, type RouteCtx } from '../../server/routes/context';
import { loadConfig } from '../../server/types';
import { TokenTimeline } from '../../src/components/TokenTimeline';
import { engineWs } from '../../src/api/ws';

const origFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = origFetch;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const hex = (n: number) => '0x' + n.toString(16);
const padAddr = (a: string) => '0x' + a.toLowerCase().replace(/^0x/, '').padStart(64, '0');
const packUint = (v: bigint) => '0x' + v.toString(16).padStart(64, '0');
const packInt = (v: bigint) => '0x' + (v < 0n ? (1n << 256n) + v : v).toString(16).padStart(64, '0');
const sqrtAtTick = (tick: number) => BigInt(Math.round(Math.pow(1.0001, tick / 2) * 2 ** 96));

function mkSwapLog(opts: {
  pm: string;
  poolId: string;
  sender: string;
  a0: bigint;
  a1: bigint;
  sqrtPriceX96?: bigint;
  liq: bigint;
  tick: number;
  fee?: number;
  block: number;
  ts: number;
  tx: string;
  logIndex?: number;
}) {
  const sp = opts.sqrtPriceX96 ?? sqrtAtTick(opts.tick);
  return {
    address: opts.pm,
    topics: [SWAP_TOPIC, opts.poolId, padAddr(opts.sender)],
    data: '0x' + [
      packInt(opts.a0),
      packInt(opts.a1),
      packUint(sp),
      packUint(opts.liq),
      packInt(BigInt(opts.tick)),
      packUint(BigInt(opts.fee ?? 10000)),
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
    data: '0x' + [
      packUint(BigInt(fee)),
      packInt(BigInt(ts)),
      padAddr(hook),
      packUint(sqrtAtTick(initTick)),
      packInt(BigInt(initTick)),
    ].map((x) => x.slice(2)).join(''),
    blockNumber: hex(block),
    blockTimestamp: hex(blockTs),
    transactionHash: tx,
    logIndex: '0x0',
  };
}

const ETH = 10n ** 18n;
const SUP = 1_000_000_000n * ETH;

describe('Letter 43 fixes (points 1–17, 19–20)', () => {
  it('P1: retry after a DB error in putTokenEvent must NOT double sell % or pool quote', async () => {
    const baseStore = createMemoryStore();
    let failsLeft = 2;
    const store = {
      ...baseStore,
      putTokenEvent: async (ev: TokenEvent) => {
        if (failsLeft > 0) {
          failsLeft--;
          throw new Error('db connection reset');
        }
        return baseStore.putTokenEvent!(ev);
      },
    };
    const TOK = '0x' + '11'.repeat(20);
    const CREATOR = '0x' + 'c1'.repeat(20);
    const BUYER = '0x' + 'b1'.repeat(20);
    const POOL = '0x' + '21'.repeat(32);
    const baseTs = 1_800_000_000;
    const sellAmt = (SUP * 18n) / 100n;

    // Block 1001: buy puts 100 HYPE in pool (no event emitted). Block 1002: creator sells 18% taking 20 HYPE out -> 80 HYPE left.
    const buySwap = mkSwapLog({
      pm: SHARED_POOL_MANAGER, poolId: POOL, sender: BUYER,
      a0: -100n * ETH, a1: SUP / 5n, liq: 100n * ETH, tick: 150000, block: 1001, ts: baseTs + 1, tx: '0x' + 'a1'.repeat(32),
    });
    const buyTr = mkTransferLog(TOK, SHARED_POOL_MANAGER, BUYER, SUP / 5n, 1001, baseTs + 1, '0x' + 'a1'.repeat(32));
    const sellSwap = mkSwapLog({
      pm: SHARED_POOL_MANAGER, poolId: POOL, sender: CREATOR,
      a0: 20n * ETH, a1: -sellAmt, liq: 100n * ETH, tick: 152000, block: 1002, ts: baseTs + 2, tx: '0x' + 'a2'.repeat(32),
    });
    const sellTr = mkTransferLog(TOK, CREATOR, SHARED_POOL_MANAGER, sellAmt, 1002, baseTs + 2, '0x' + 'a2'.repeat(32));

    const w = createWatch24({
      store, autostart: false, hypePriceUsd: async () => 50,
      head: async () => ({ head: 1005, ts: baseTs + 5 }),
      getLogs: async (f) => {
        const t0 = Array.isArray(f.topics?.[0]) ? f.topics[0] : [f.topics?.[0]];
        if (t0.includes(TRANSFER_TOPIC)) return [buyTr, sellTr];
        const addrs = (Array.isArray(f.address) ? f.address : [f.address]).map((a) => a.toLowerCase());
        return addrs.includes(SHARED_POOL_MANAGER) ? [buySwap, sellSwap] : [];
      },
      isContract: async () => false,
      txFrom: async () => CREATOR,
    });
    await w.registerLaunch({
      token: TOK, symbol: 'P1', launchpad: 'montra', creator: CREATOR,
      block: 1000, timestamp: baseTs, poolId: POOL, poolManager: SHARED_POOL_MANAGER,
      currency0: '0x' + '0'.repeat(40), currency1: TOK, supply: SUP.toString(), decimals: 18,
    });
    await store.setState('watch24_last_block', 999);
    await w.init();

    // Two DB failures, then 3rd attempt succeeds
    await expect(w.tick()).rejects.toThrow(/db connection reset/);
    await expect(w.tick()).rejects.toThrow(/db connection reset/);
    await w.tick();

    const evs = (await baseStore.getTokenEvents!(TOK)).filter((e) => e.type === 'creator_sell');
    expect(evs).toHaveLength(1);
    expect(evs[0].sentence).toBe('Creator sold 18% of supply');
    expect(evs[0].data.pct).toBe(18);
    expect(evs[0].data.sells).toBe(1);
    const row = await baseStore.getWatchedToken!(TOK);
    const st = JSON.parse(row!.stateJson);
    expect(Math.round(st.pools[0].quoteHuman)).toBe(80);
  });

  it('P2: failed eth_getCode or eth_getTransactionByHash must fail the range (never cache false/null)', async () => {
    const store = createMemoryStore();
    const TOK = '0x' + '12'.repeat(20);
    const CREATOR = '0x' + 'c2'.repeat(20);
    const ROUTER = '0x0000000000000000000000000000000000007777';
    const REAL_SELLER = '0x' + 'd2'.repeat(20);
    const POOL = '0x' + '22'.repeat(32);
    const baseTs = 1_800_000_000;
    const buyAmt = (SUP * 6n) / 100n;
    const sellAmt = (SUP * 5n) / 100n;
    const txBuy = '0x' + 'b1'.repeat(32);
    const txSell = '0x' + 'b2'.repeat(32);

    const buySwap = mkSwapLog({
      pm: SHARED_POOL_MANAGER, poolId: POOL, sender: ROUTER,
      a0: -50n * ETH, a1: buyAmt, liq: 100n * ETH, tick: 150000, block: 2001, ts: baseTs + 1, tx: txBuy,
    });
    const buyTr = mkTransferLog(TOK, SHARED_POOL_MANAGER, REAL_SELLER, buyAmt, 2001, baseTs + 1, txBuy);
    // Router holds tokens directly -> single transfer ROUTER -> PM
    const sellSwap = mkSwapLog({
      pm: SHARED_POOL_MANAGER, poolId: POOL, sender: ROUTER,
      a0: 25n * ETH, a1: -sellAmt, liq: 100n * ETH, tick: 151000, block: 2002, ts: baseTs + 2, tx: txSell,
    });
    const sellTr = mkTransferLog(TOK, ROUTER, SHARED_POOL_MANAGER, sellAmt, 2002, baseTs + 2, txSell);

    // Exercise the REAL default getCode + eth_getTransactionByHash RPC paths (not injected stubs!)
    rpcConfig.retries = 0;
    let failCodeOnce = true;
    let failTxCount = 2; // exceeds txFrom's internal retries: 1 so tick #2 fails completely!
    globalThis.fetch = vi.fn(async (_u: any, init: any) => {
      const b = JSON.parse(init.body);
      if (b.method === 'eth_getCode') {
        const addr = String(b.params[0]).toLowerCase();
        if (addr === ROUTER) {
          if (failCodeOnce) { failCodeOnce = false; return new Response('rate limited', { status: 429 }); }
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x60806040' }));
        }
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x' }));
      }
      if (b.method === 'eth_getTransactionByHash') {
        if (failTxCount > 0) { failTxCount--; return new Response('rate limited', { status: 429 }); }
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: { from: REAL_SELLER } }));
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x' }));
    }) as any;

    const w = createWatch24({
      store, autostart: false, hypePriceUsd: async () => 50,
      head: async () => ({ head: 2005, ts: baseTs + 5 }),
      getLogs: async (f) => {
        const t0 = Array.isArray(f.topics?.[0]) ? f.topics[0] : [f.topics?.[0]];
        if (t0.includes(TRANSFER_TOPIC)) return [buyTr, sellTr];
        const addrs = (Array.isArray(f.address) ? f.address : [f.address]).map((a) => a.toLowerCase());
        return addrs.includes(SHARED_POOL_MANAGER) ? [buySwap, sellSwap] : [];
      },
    });
    await w.registerLaunch({
      token: TOK, symbol: 'P2', launchpad: 'montra', creator: CREATOR,
      block: 2000, timestamp: baseTs, poolId: POOL, poolManager: SHARED_POOL_MANAGER,
      currency0: '0x' + '0'.repeat(40), currency1: TOK, supply: SUP.toString(), decimals: 18,
    });
    await store.setState('watch24_last_block', 1999);
    await w.init();

    // Tick 1 fails on eth_getCode -> must reject & NOT cache ROUTER as EOA!
    await expect(w.tick()).rejects.toThrow();
    expect(await store.getState('watch24_last_block')).toBe(1999);
    // Tick 2 succeeds on eth_getCode, fails on eth_getTransactionByHash -> must reject & NOT cache null!
    await expect(w.tick()).rejects.toThrow();
    expect(await store.getState('watch24_last_block')).toBe(1999);
    // Tick 3 succeeds cleanly -> credits REAL_SELLER, NEVER ROUTER!
    await w.tick();
    const evs = (await store.getTokenEvents!(TOK)).filter((e) => e.type === 'top10_sell');
    expect(evs).toHaveLength(1);
    expect(evs[0].data.seller).toBe(REAL_SELLER);
    expect(evs[0].sentence).not.toContain('7777');
    rpcConfig.retries = 5;
  });

  it('P3: no invented HYPE price 60; peak/drop measured in quote currency so price drop on buys-only pool emits 0 liquidity_drop', async () => {
    const store = createMemoryStore();
    const TOK = '0x' + '13'.repeat(20);
    const CREATOR = '0x' + 'c3'.repeat(20);
    const BUYER = '0x' + 'b3'.repeat(20);
    const POOL = '0x' + '23'.repeat(32);
    const baseTs = 1_800_000_000;

    let price: number | null = null;
    let curHead = 3002;
    let curNow = baseTs * 1000;
    const swap1 = mkSwapLog({
      pm: SHARED_POOL_MANAGER, poolId: POOL, sender: BUYER,
      a0: -10n * ETH, a1: SUP / 100n, liq: 100n * ETH, tick: 150000, block: 3001, ts: baseTs + 1, tx: '0x' + 'c1'.repeat(32),
    });
    const swap2 = mkSwapLog({
      pm: SHARED_POOL_MANAGER, poolId: POOL, sender: BUYER,
      a0: -1n * ETH, a1: SUP / 1000n, liq: 100n * ETH, tick: 149900, block: 3003, ts: baseTs + 120, tx: '0x' + 'c2'.repeat(32),
    });
    const tr1 = mkTransferLog(TOK, SHARED_POOL_MANAGER, BUYER, SUP / 100n, 3001, baseTs + 1, '0x' + 'c1'.repeat(32));
    const tr2 = mkTransferLog(TOK, SHARED_POOL_MANAGER, BUYER, SUP / 1000n, 3003, baseTs + 120, '0x' + 'c2'.repeat(32));

    const w = createWatch24({
      store, autostart: false,
      now: () => curNow,
      hypePriceUsd: async () => price,
      head: async () => ({ head: curHead, ts: Math.floor(curNow / 1000) }),
      getLogs: async (f) => {
        const t0 = Array.isArray(f.topics?.[0]) ? f.topics[0] : [f.topics?.[0]];
        const all = t0.includes(TRANSFER_TOPIC) ? [tr1, tr2] : [swap1, swap2];
        const addrs = (Array.isArray(f.address) ? f.address : [f.address]).map((a) => a.toLowerCase());
        if (!t0.includes(TRANSFER_TOPIC) && !addrs.includes(SHARED_POOL_MANAGER)) return [];
        return all.filter((l) => parseInt(l.blockNumber, 16) >= f.fromBlock && parseInt(l.blockNumber, 16) <= f.toBlock);
      },
      isContract: async () => false,
      txFrom: async () => BUYER,
    });
    await w.registerLaunch({
      token: TOK, symbol: 'P3', launchpad: 'montra', creator: CREATOR,
      block: 3000, timestamp: baseTs, poolId: POOL, poolManager: SHARED_POOL_MANAGER,
      currency0: '0x' + '0'.repeat(40), currency1: TOK, supply: SUP.toString(), decimals: 18,
    });
    await store.setState('watch24_last_block', 2999);
    await w.init();

    // 1) No real HYPE price yet -> MUST NOT invent 60; tick rejects so it retries later!
    await expect(w.tick()).rejects.toThrow(/price/i);

    // 2) Real price $60 arrives -> swap1 buys 10 HYPE ($600)
    price = 60;
    await w.tick();

    // 3) HYPE price falls 50% to $30, swap2 BUYS +1 HYPE (now 11 HYPE in pool) -> ZERO liquidity_drop!
    curHead = 3004;
    curNow += 120_000;
    price = 30;
    await w.tick();

    const drops = (await store.getTokenEvents!(TOK)).filter((e) => e.type === 'liquidity_drop');
    expect(drops).toHaveLength(0);
  });

  it('P4: out-of-range ModifyLiquidity removal does NOT count as drop; Initialize sqrtPriceX96/tick lets pre-swap liquidity count; unknown prior liquidity does NOT claim 100%', async () => {
    const store = createMemoryStore();
    const TOK = '0x' + '14'.repeat(20);
    const CREATOR = '0x' + 'c4'.repeat(20);
    const POOL = '0x' + '24'.repeat(32);
    const POOL_UNKNOWN = '0x' + '25'.repeat(32);
    const baseTs = 1_800_000_000;
    const initTick = 150000;
    // Initialize with real sqrtPriceX96 at tick 150000 (tokenIs1 = true => c0=HYPE, c1=TOKEN)
    // In Uniswap v4 (tokenIs1=true): ticks BELOW 150000 (e.g. [0, 100000]) have sqrtP > sb => amount0 (HYPE) = 0, 100% TOKEN!
    // Ticks ABOVE 150000 (e.g. [150000, 170000]) have sqrtP <= sa => 100% HYPE (real quote money)!
    const initLog = mkInitLog(SHARED_POOL_MANAGER, POOL, '0x' + '0'.repeat(40), TOK, 10000, 200, '0x6b1216a40b65c83e9c9e18a562c446697b8cf8ec', initTick, 4001, baseTs + 1, '0x' + 'd0'.repeat(32));
    // Add real quote-bearing liquidity BEFORE any swap (range [150000, 170000] holds HYPE)
    const addReal = mkModLiqLog(SHARED_POOL_MANAGER, POOL, CREATOR, 150000, 170000, 5_000_000n * ETH, 4002, baseTs + 2, '0x' + 'd1'.repeat(32), 1);
    // Add huge out-of-range token-only position far above token price (ticks [0, 100000] => 0 HYPE!)
    const addOor = mkModLiqLog(SHARED_POOL_MANAGER, POOL, CREATOR, 0, 100000, 50_000_000n * ETH, 4003, baseTs + 3, '0x' + 'd2'.repeat(32), 1);
    // Remove that entire out-of-range token-only position -> 0 HYPE removed, activeLiq unchanged -> MUST emit 0 liquidity_drop!
    const remOor = mkModLiqLog(SHARED_POOL_MANAGER, POOL, CREATOR, 0, 100000, -50_000_000n * ETH, 4004, baseTs + 4, '0x' + 'd3'.repeat(32), 1);
    // Separate second pool initialized with NO prior add, then a negative ModifyLiquidity -> must NOT invent "100% pulled"!
    const initUnk = mkInitLog(SHARED_POOL_MANAGER, POOL_UNKNOWN, '0x' + '0'.repeat(40), TOK, 3000, 60, '0x' + '0'.repeat(40), initTick, 4005, baseTs + 5, '0x' + 'd4'.repeat(32));
    const remUnk = mkModLiqLog(SHARED_POOL_MANAGER, POOL_UNKNOWN, CREATOR, 0, 100000, -1000n * ETH, 4006, baseTs + 6, '0x' + 'd5'.repeat(32), 1);

    const w = createWatch24({
      store, autostart: false, hypePriceUsd: async () => 50,
      head: async () => ({ head: 4010, ts: baseTs + 10 }),
      getLogs: async (f) => {
        const addrs = (Array.isArray(f.address) ? f.address : [f.address]).map((a) => a.toLowerCase());
        if (!addrs.includes(SHARED_POOL_MANAGER)) return [];
        return [initLog, addReal, addOor, remOor, initUnk, remUnk];
      },
      isContract: async () => false,
      txFrom: async () => CREATOR,
    });
    await store.setState('watch24_last_block', 4000);
    await w.init();
    await w.tick();

    const row = await store.getWatchedToken!(TOK);
    expect(row).not.toBeNull();
    const st = JSON.parse(row!.stateJson);
    // Real pre-swap HYPE liquidity was counted!
    expect(st.pools[0].quoteHuman).toBeGreaterThan(1);
    // Removing out-of-range token-only position + unknown-prior-liquidity removal emitted ZERO liquidity_drop!
    const drops = (await store.getTokenEvents!(TOK)).filter((e) => e.type === 'liquidity_drop');
    expect(drops).toHaveLength(0);
  });

  it('P5 & P6: non-launchpad token never returns watching; starting only for <=2m launchpad token; block-based watch24_first_block rejects pre-start tokens without -120s fudge', async () => {
    const store = createMemoryStore();
    const cache = createReportCache();
    const nowSec = 1_800_000_000;
    const nowMs = nowSec * 1000;
    await store.setState('watch24_since', nowSec - 600);
    await store.setState('watch24_first_block', 5001);
    await store.setState('watch24_last_block', 5010);

    // P6: Watcher started at block 5001. Token created at block 4995 (0.6s before start!) MUST NOT be watched!
    const w = createWatch24({
      store, autostart: false, now: () => nowMs, hypePriceUsd: async () => 50,
      head: async () => ({ head: 5010, ts: nowSec }),
      getLogs: async () => [],
    });
    await w.init();
    const PRE = '0x' + '15'.repeat(20);
    await w.registerLaunch({
      token: PRE, symbol: 'PRE', launchpad: 'montra', creator: '0x' + 'c5'.repeat(20),
      block: 4995, timestamp: nowSec - 601, // within old -120s fudge, but block 4995 < firstBlock 5001!
    });
    expect(await store.getWatchedToken!(PRE)).toBeNull();

    // P5: Non-launchpad token launched 30s ago (no watched_tokens row) -> MUST be not_watched_from_launch, NOT watching!
    const NON_LP = '0x' + '16'.repeat(20);
    const repNonLp: ScanReport = {
      token: { address: NON_LP, name: 'EXT', symbol: 'EXT', launchpad: null, createdBlock: 5005, createdAtTs: nowSec - 30 },
      score: 40, band: 'caution', scoreVersion: CURRENT_SCORE_VERSION, reportHash: 'h1',
      checks: CHECK_IDS.map((id) => ({ id, level: 'low', value: 'ok', evidence: [] })),
      scannedAt: new Date(nowMs).toISOString(), durationMs: 100,
    };
    cache.put(NON_LP, repNonLp);

    // Launchpad token launched 30s ago at block 5008 with no watched_tokens row yet -> 'starting'!
    const FRESH_LP = '0x' + '17'.repeat(20);
    const repFreshLp: ScanReport = {
      token: { address: FRESH_LP, name: 'NEW', symbol: 'NEW', launchpad: 'eleos', createdBlock: 5008, createdAtTs: nowSec - 30 },
      score: 40, band: 'caution', scoreVersion: CURRENT_SCORE_VERSION, reportHash: 'h2',
      checks: CHECK_IDS.map((id) => ({ id, level: 'low', value: 'ok', evidence: [] })),
      scannedAt: new Date(nowMs).toISOString(), durationMs: 100,
    };
    cache.put(FRESH_LP, repFreshLp);

    const ctx: RouteCtx = {
      config: loadConfig({ SITE_DOMAIN: 'aletheiascan.xyz' }),
      dbConfigured: false, store, cache,
      ai: { configured: false, complete: async () => null, stream: async () => false },
      scan: async () => null,
      freshness: () => ({ head: 5010, indexed: 5010, ts: nowSec }),
      queueInfo: () => ({ user: 0, auto: 0, running: 0 }),
      tierOf: async () => 'scout',
      htmlTemplate: () => '',
      clientIp: () => '127.0.0.1',
      now: () => nowMs,
      watch24Status: () => w.status(),
    };

    const rNon = await dispatchRoute(new Request(`https://aletheiascan.xyz/v1/events/${NON_LP}`), ctx);
    const jNon = (await rNon!.json()) as any;
    expect(jNon.status).toBe('not_watched_from_launch');

    const rFresh = await dispatchRoute(new Request(`https://aletheiascan.xyz/v1/events/${FRESH_LP}`), ctx);
    const jFresh = (await rFresh!.json()) as any;
    expect(jFresh.status).toBe('starting');
  });

  it('P7: wash_pattern requires all 10 buys & sells inside ONE 5-minute window AND each wallet sells >= 50% of what it bought', async () => {
    const store = createMemoryStore();
    const TOK = '0x' + '18'.repeat(20);
    const CREATOR = '0x' + 'c8'.repeat(20);
    const POOL = '0x' + '28'.repeat(32);
    const baseTs = 1_800_000_000;
    const W = (i: number) => '0x' + (0x20 + i).toString(16).padStart(40, '0');
    const swaps: any[] = [];
    const trs: any[] = [];
    let blk = 6010;

    // Scenario A: 10 wallets buy & sell 100%, spaced 1 hour apart (10 hours total) -> MUST NOT trigger wash_pattern!
    for (let i = 1; i <= 10; i++) {
      const ts = baseTs + i * 3600;
      const thB = '0x' + (0x100 + i).toString(16).padStart(64, '0');
      const thS = '0x' + (0x200 + i).toString(16).padStart(64, '0');
      const amt = SUP / 2000n;
      swaps.push(mkSwapLog({ pm: SHARED_POOL_MANAGER, poolId: POOL, sender: W(i), a0: -ETH, a1: amt, liq: 100n * ETH, tick: 150000, block: blk, ts, tx: thB }));
      trs.push(mkTransferLog(TOK, SHARED_POOL_MANAGER, W(i), amt, blk, ts, thB));
      blk += 2;
      swaps.push(mkSwapLog({ pm: SHARED_POOL_MANAGER, poolId: POOL, sender: W(i), a0: ETH, a1: -amt, liq: 100n * ETH, tick: 150000, block: blk, ts: ts + 30, tx: thS }));
      trs.push(mkTransferLog(TOK, W(i), SHARED_POOL_MANAGER, amt, blk, ts + 30, thS));
      blk += 2;
    }

    // Scenario B: 10 wallets buy 1% and sell only 0.001% (< 50%) within 1 minute -> MUST NOT trigger wash_pattern!
    const tsB = baseTs + 45_000;
    for (let i = 11; i <= 20; i++) {
      const thB = '0x' + (0x300 + i).toString(16).padStart(64, '0');
      const thS = '0x' + (0x400 + i).toString(16).padStart(64, '0');
      const buyAmt = SUP / 100n;
      const tinySell = SUP / 100_000n; // 0.001%
      swaps.push(mkSwapLog({ pm: SHARED_POOL_MANAGER, poolId: POOL, sender: W(i), a0: -ETH, a1: buyAmt, liq: 100n * ETH, tick: 150000, block: blk, ts: tsB + i, tx: thB }));
      trs.push(mkTransferLog(TOK, SHARED_POOL_MANAGER, W(i), buyAmt, blk, tsB + i, thB));
      blk += 2;
      swaps.push(mkSwapLog({ pm: SHARED_POOL_MANAGER, poolId: POOL, sender: W(i), a0: ETH / 1000n, a1: -tinySell, liq: 100n * ETH, tick: 150000, block: blk, ts: tsB + i + 5, tx: thS }));
      trs.push(mkTransferLog(TOK, W(i), SHARED_POOL_MANAGER, tinySell, blk, tsB + i + 5, thS));
      blk += 2;
    }

    const w = createWatch24({
      store, autostart: false, now: () => (baseTs + 50_000) * 1000, hypePriceUsd: async () => 50,
      head: async () => ({ head: blk + 5, ts: baseTs + 50_000 }),
      getLogs: async (f) => {
        const t0 = Array.isArray(f.topics?.[0]) ? f.topics[0] : [f.topics?.[0]];
        if (t0.includes(TRANSFER_TOPIC)) return trs;
        const addrs = (Array.isArray(f.address) ? f.address : [f.address]).map((a) => a.toLowerCase());
        return addrs.includes(SHARED_POOL_MANAGER) ? swaps : [];
      },
      isContract: async () => false,
      txFrom: async () => CREATOR,
    });
    await w.registerLaunch({
      token: TOK, symbol: 'P7', launchpad: 'montra', creator: CREATOR,
      block: 6000, timestamp: baseTs, poolId: POOL, poolManager: SHARED_POOL_MANAGER,
      currency0: '0x' + '0'.repeat(40), currency1: TOK, supply: SUP.toString(), decimals: 18,
    });
    await store.setState('watch24_last_block', 5999);
    await w.init();
    await w.tick();

    const washEvents = (await store.getTokenEvents!(TOK)).filter((e) => e.type === 'wash_pattern');
    expect(washEvents).toHaveLength(0);
  });

  it('P8: top10_sell uses ONE live ranking at moment of sell (rank #16 wallet from stale scan top10 must NOT emit top10_sell)', async () => {
    const store = createMemoryStore();
    const TOK = '0x' + '19'.repeat(20);
    const CREATOR = '0x' + 'c9'.repeat(20);
    const STALE_W = '0x' + '99'.repeat(20);
    const POOL = '0x' + '29'.repeat(32);
    const baseTs = 1_800_000_000;
    const W = (i: number) => '0x' + (0x50 + i).toString(16).padStart(40, '0');
    const swaps: any[] = [];
    const trs: any[] = [];
    let blk = 7010;

    // STALE_W buys 1.1%
    const thStaleBuy = '0x' + 'e0'.repeat(32);
    const amtStale = (SUP * 11n) / 1000n;
    swaps.push(mkSwapLog({ pm: SHARED_POOL_MANAGER, poolId: POOL, sender: STALE_W, a0: -2n * ETH, a1: amtStale, liq: 100n * ETH, tick: 150000, block: blk, ts: baseTs + 10, tx: thStaleBuy }));
    trs.push(mkTransferLog(TOK, SHARED_POOL_MANAGER, STALE_W, amtStale, blk, baseTs + 10, thStaleBuy));

    // 15 bigger wallets each buy 2% -> STALE_W is now rank #16!
    for (let i = 1; i <= 15; i++) {
      blk += 2;
      const th = '0x' + (0x500 + i).toString(16).padStart(64, '0');
      const amtBig = (SUP * 2n) / 100n;
      swaps.push(mkSwapLog({ pm: SHARED_POOL_MANAGER, poolId: POOL, sender: W(i), a0: -4n * ETH, a1: amtBig, liq: 100n * ETH, tick: 149500, block: blk, ts: baseTs + 10 + i, tx: th }));
      trs.push(mkTransferLog(TOK, SHARED_POOL_MANAGER, W(i), amtBig, blk, baseTs + 10 + i, th));
    }

    // STALE_W sells its 1.1% while ranked #16!
    blk += 2;
    const thStaleSell = '0x' + 'e1'.repeat(32);
    swaps.push(mkSwapLog({ pm: SHARED_POOL_MANAGER, poolId: POOL, sender: STALE_W, a0: 2n * ETH, a1: -amtStale, liq: 100n * ETH, tick: 149600, block: blk, ts: baseTs + 100, tx: thStaleSell }));
    trs.push(mkTransferLog(TOK, STALE_W, SHARED_POOL_MANAGER, amtStale, blk, baseTs + 100, thStaleSell));

    const w = createWatch24({
      store, autostart: false, now: () => (baseTs + 200) * 1000, hypePriceUsd: async () => 50,
      head: async () => ({ head: blk + 5, ts: baseTs + 200 }),
      getLogs: async (f) => {
        const t0 = Array.isArray(f.topics?.[0]) ? f.topics[0] : [f.topics?.[0]];
        if (t0.includes(TRANSFER_TOPIC)) return trs;
        const addrs = (Array.isArray(f.address) ? f.address : [f.address]).map((a) => a.toLowerCase());
        return addrs.includes(SHARED_POOL_MANAGER) ? swaps : [];
      },
      isContract: async () => false,
      txFrom: async () => STALE_W,
    });
    // Even if an earlier scan listed STALE_W in top10, live ranking puts STALE_W at #16!
    await w.registerLaunch({
      token: TOK, symbol: 'P8', launchpad: 'montra', creator: CREATOR,
      block: 7000, timestamp: baseTs, poolId: POOL, poolManager: SHARED_POOL_MANAGER,
      currency0: '0x' + '0'.repeat(40), currency1: TOK, supply: SUP.toString(), decimals: 18,
      top10: [STALE_W],
    });
    await store.setState('watch24_last_block', 6999);
    await w.init();
    await w.tick();

    const top10Evs = (await store.getTokenEvents!(TOK)).filter((e) => e.type === 'top10_sell');
    expect(top10Evs).toHaveLength(0);
  });

  it('P9: lagSec grows against wall clock when watcher stops, and loop forces a tick after <= 30s even while user scans stay busy', async () => {
    const store = createMemoryStore();
    let curNow = 1_800_000_000_000;
    const headSpy = vi.fn(async () => ({ head: 8010, ts: Math.floor(curNow / 1000) }));
    const w = createWatch24({
      store, autostart: false,
      now: () => curNow,
      isUserBusy: () => true,
      head: headSpy,
      getLogs: async () => [],
      hypePriceUsd: async () => 50,
    });
    await store.setState('watch24_last_block', 8000);
    await w.init();
    await w.tick();
    expect(w.status().lagSec).toBe(0);
    expect(w.status().behind).toBe(false);

    // Advance wall clock by 2 hours with NO ticks -> lagSec must be 7200 and behind === true!
    curNow += 2 * 3600 * 1000;
    expect(w.status().lagSec).toBeGreaterThanOrEqual(7200);
    expect(w.status().behind).toBe(true);

    // Force-tick test: even when isUserBusy() stays true forever, loop() stops yielding once >= 30 s elapsed!
    vi.useFakeTimers();
    const ticksBefore = headSpy.mock.calls.length;
    w.start();
    await act(async () => {
      await Promise.resolve();
      vi.advanceTimersByTime(5_000);
      await Promise.resolve();
      await Promise.resolve();
    });
    w.stop();
    expect(headSpy.mock.calls.length).toBeGreaterThan(ticksBefore);
  });

  it('P10, P11, P12: putWatchedToken & listActiveWatchedTokens failures are never hidden; recordGap runs on abandoned range; top10Sells prunes after 60 min', async () => {
    const baseStore = createMemoryStore();
    let failLoad = true;
    let failSave = true;
    const store = {
      ...baseStore,
      listActiveWatchedTokens: async (nowSec: number) => {
        if (failLoad) { failLoad = false; throw new Error('pg load down'); }
        return baseStore.listActiveWatchedTokens!(nowSec);
      },
      putWatchedToken: async (row: any) => {
        if (failSave) { failSave = false; throw new Error('pg save down'); }
        return baseStore.putWatchedToken!(row);
      },
    };
    const TOK = '0x' + '1a'.repeat(20);
    const CREATOR = '0x' + 'ca'.repeat(20);
    const POOL = '0x' + '2a'.repeat(32);
    const baseTs = 1_800_000_000;
    // Pre-seed one watched token directly in baseStore so we verify load retry restores it!
    await baseStore.putWatchedToken!({
      token: TOK, symbol: 'P10', launchpad: 'montra', creator: CREATOR,
      createdBlock: 9000, createdAt: baseTs, watchUntil: baseTs + 86400, watchedFromLaunch: true,
      stateJson: JSON.stringify({
        supply: SUP.toString(), decimals: 18,
        pools: [{ poolId: POOL, poolManager: SHARED_POOL_MANAGER, currency0: '0x' + '0'.repeat(40), currency1: TOK, tokenIs1: true, quoteDecimals: 18, quoteIsUsdStable: false, quoteHuman: 10, activeLiq: (100n * ETH).toString(), sqrtPriceX96: sqrtAtTick(150000).toString(), lastTick: 150000, lastFeePpm: 10000, isPrimary: true }],
        firstBlockBuyers: [], liveBalances: { [CREATOR]: (SUP / 2n).toString() },
        peakQuote: 10, lowAlertQuote: null, rearmSinceTs: null, peakTick: 150000, hadTrades: true, diedFired: false,
        creatorSells: [], top10Sells: { ['0x' + 'aa'.repeat(20)]: [{ ts: baseTs, pct: 0.4 }] }, sniperSells: [], lastSniperDumpAt: null,
        recentBuys: {}, roundTrips: [], washWinStartTs: null, washWinStartPrice: null, washWinSwaps: 0, washWinBuyers: [], lastWashAt: null,
      }),
      updatedAt: baseTs,
    });
    await baseStore.setState('watch24_last_block', 9000);
    await baseStore.setState('watch24_first_block', 9000);

    const buySwap = mkSwapLog({
      pm: SHARED_POOL_MANAGER, poolId: POOL, sender: '0x' + 'bb'.repeat(20),
      a0: -1n * ETH, a1: SUP / 1000n, liq: 100n * ETH, tick: 150000, block: 9010, ts: baseTs + 4000, tx: '0x' + 'f1'.repeat(32),
    });
    const buyTr = mkTransferLog(TOK, SHARED_POOL_MANAGER, '0x' + 'bb'.repeat(20), SUP / 1000n, 9010, baseTs + 4000, '0x' + 'f1'.repeat(32));

    let curNow = (baseTs + 4000) * 1000;
    const w = createWatch24({
      store, autostart: false, now: () => curNow, hypePriceUsd: async () => 50,
      head: async () => ({ head: 9020, ts: baseTs + 4000 }),
      getLogs: async (f) => {
        const t0 = Array.isArray(f.topics?.[0]) ? f.topics[0] : [f.topics?.[0]];
        if (t0.includes(TRANSFER_TOPIC)) return [buyTr];
        const addrs = (Array.isArray(f.address) ? f.address : [f.address]).map((a) => a.toLowerCase());
        return addrs.includes(SHARED_POOL_MANAGER) ? [buySwap] : [];
      },
      isContract: async () => false,
      txFrom: async () => '0x' + 'bb'.repeat(20),
    });

    // P10a: init fails when listActiveWatchedTokens throws (never hides empty list!)
    await expect(w.init()).rejects.toThrow(/pg load down/);
    // Retry init succeeds and restores TOK!
    await w.init();
    expect(w.status().watching).toBe(1);

    // P10b: putWatchedToken fails -> cursor MUST NOT move past 9000!
    await expect(w.tick()).rejects.toThrow(/pg save down/);
    expect(await baseStore.getState('watch24_last_block')).toBe(9000);

    // Next tick saves state, advances cursor to 9020, AND prunes stale top10Sells (> 60 min old — P12)!
    await w.tick();
    expect(await baseStore.getState('watch24_last_block')).toBe(9020);
    const saved = JSON.parse((await baseStore.getWatchedToken!(TOK))!.stateJson);
    expect(Object.keys(saved.top10Sells ?? {})).toHaveLength(0);

    // P11: Unrecoverable range failing for >= 60 min while head works records a watch24_gap!
    const wGap = createWatch24({
      store: baseStore, autostart: false, now: () => curNow, hypePriceUsd: async () => 50,
      head: async () => ({ head: 9050, ts: Math.floor(curNow / 1000) }),
      getLogs: async () => { throw new RpcError('bad block', 'network'); },
    });
    await wGap.init();
    await expect(wGap.tick()).rejects.toThrow();
    curNow += 61 * 60_000;
    await wGap.tick(); // >= 60 min with working head -> records gap & recovers!
    const gaps = await baseStore.getWatchGaps!(9000);
    expect(gaps.length).toBeGreaterThanOrEqual(1);
    expect(gaps[0].fromBlock).toBe(9021);
    expect(gaps[0].toBlock).toBe(9050);
  });

  it('P13 & P19: recorded aa64-volatile.json produces <= 3 liquidity_drop rows (not 14!), keeps compact state_json (< 3 KB), and re-arms only after 10 min >= 80% of peak', async () => {
    const fixture = JSON.parse(
      fs.readFileSync(path.join(__dirname, 'fixtures', 'aa64-volatile.json'), 'utf8'),
    );
    const store = createMemoryStore();
    const contracts = new Set<string>(fixture.contractAddrs.map((a: string) => a.toLowerCase()));
    const initTs = parseInt(fixture.initLog.blockTimestamp, 16);
    const lastSwapBlock = parseInt(fixture.swapLogs[fixture.swapLogs.length - 1].blockNumber, 16);
    const lastSwapTs = parseInt(fixture.swapLogs[fixture.swapLogs.length - 1].blockTimestamp, 16);

    const w = createWatch24({
      store, autostart: false, now: () => (lastSwapTs + 10) * 1000,
      hypePriceUsd: async () => 62,
      head: async () => ({ head: lastSwapBlock, ts: lastSwapTs }),
      maxSpan: 10_000,
      getLogs: async (f) => {
        const from = f.fromBlock, to = f.toBlock;
        const addrs = (Array.isArray(f.address) ? f.address : [f.address]).map((a) => a.toLowerCase());
        const t0 = Array.isArray(f.topics?.[0]) ? f.topics[0] : [f.topics?.[0]];
        const out: any[] = [];
        if (addrs.includes(fixture.poolManager)) {
          if (t0.includes(INITIALIZE_TOPIC)) {
            const b = parseInt(fixture.initLog.blockNumber, 16);
            if (b >= from && b <= to) out.push(fixture.initLog);
          }
          if (t0.includes(MODIFY_LIQUIDITY_TOPIC)) {
            for (const l of fixture.modLiqLogs) { const b = parseInt(l.blockNumber, 16); if (b >= from && b <= to) out.push(l); }
          }
          if (t0.includes(SWAP_TOPIC)) {
            for (const l of fixture.swapLogs) { const b = parseInt(l.blockNumber, 16); if (b >= from && b <= to) out.push(l); }
          }
        }
        if (addrs.includes(fixture.token) && t0.includes(TRANSFER_TOPIC)) {
          for (const l of fixture.transferLogs) { const b = parseInt(l.blockNumber, 16); if (b >= from && b <= to) out.push(l); }
        }
        return out;
      },
      isContract: async (a) => contracts.has(a.toLowerCase()),
      txFrom: async (h) => fixture.txFrom[h.toLowerCase()] ?? fixture.creator,
    });
    await store.setState('watch24_since', initTs);
    await store.setState('watch24_last_block', fixture.createdBlock - 1);
    await store.setState('watch24_first_block', fixture.createdBlock);
    await w.init();
    await w.tick();

    const evs = await store.getTokenEvents!(fixture.token, 500);
    const drops = evs.filter((e) => e.type === 'liquidity_drop');
    // Old code emitted 14 liquidity_drop rows; new rule (30 pts below lowest reported, 10m >=80% re-arm) emits <= 3!
    expect(drops.length).toBeGreaterThanOrEqual(1);
    expect(drops.length).toBeLessThanOrEqual(3);

    // P19: persisted state_json must stay compact (3,154 B with C2.3 first-hour fields & full C1.1 pool rollback compatibility; old was 8.8 KB)
    const row = await store.getWatchedToken!(fixture.token);
    expect(row).not.toBeNull();
    expect(Buffer.byteLength(row!.stateJson, 'utf8')).toBeLessThan(3_300);
  });

  it('P15 & P20: /v1/events returns ALL non-top10_sell events + newest 100 top10_sell + real total; first_scores.scoredAt uses scannedAt', async () => {
    const store = createMemoryStore();
    const cache = createReportCache();
    const TOK = '0x' + '1b'.repeat(20);
    const nowSec = 1_800_000_000;
    await store.putWatchedToken!({
      token: TOK, symbol: 'P15', launchpad: 'montra', creator: '0x' + 'cb'.repeat(20),
      createdBlock: 100, createdAt: nowSec - 3600, watchUntil: nowSec + 82_800, watchedFromLaunch: true,
      stateJson: '{}', updatedAt: nowSec,
    });
    // Older creator_sell at block 105
    await store.putTokenEvent!({
      eventKey: `${TOK}:creator_sell:0x0001:1`, token: TOK, type: 'creator_sell',
      block: 105, txHash: '0x' + '01'.repeat(32), logIndex: 1, eventAt: nowSec - 3500,
      sentence: 'Creator sold 12% of supply', data: { pct: 12 },
    });
    // 120 newer top10_sell events at blocks 110..229
    for (let i = 0; i < 120; i++) {
      await store.putTokenEvent!({
        eventKey: `${TOK}:top10_sell:0x${(1000 + i).toString(16)}:1`, token: TOK, type: 'top10_sell',
        block: 110 + i, txHash: '0x' + (1000 + i).toString(16).padStart(64, '0'), logIndex: 1,
        eventAt: nowSec - 3000 + i * 10, sentence: `Top-10 holder sold 1.2% of supply`, data: { pct: 1.2 },
      });
    }

    const ctx: RouteCtx = {
      config: loadConfig({ SITE_DOMAIN: 'aletheiascan.xyz' }),
      dbConfigured: false, store, cache,
      ai: { configured: false, complete: async () => null, stream: async () => false },
      scan: async () => null,
      freshness: () => ({ head: 300, indexed: 300, ts: nowSec }),
      queueInfo: () => ({ user: 0, auto: 0, running: 0 }),
      tierOf: async () => 'scout',
      htmlTemplate: () => '',
      clientIp: () => '127.0.0.1',
      now: () => nowSec * 1000,
    };
    const res = await dispatchRoute(new Request(`https://aletheiascan.xyz/v1/events/${TOK}`), ctx);
    const j = (await res!.json()) as any;
    expect(j.total).toBe(121);
    expect(j.events.some((e: any) => e.type === 'creator_sell')).toBe(true);
    expect(j.events.filter((e: any) => e.type === 'top10_sell')).toHaveLength(100);

    // P20: firstScoreFromReport uses report.scannedAt (not save time!)
    const scanTimeIso = new Date((nowSec - 600) * 1000).toISOString();
    const rep: ScanReport = {
      token: { address: TOK, name: 'P20', symbol: 'P20', launchpad: 'montra', createdBlock: 100 },
      score: 30, band: 'low', scoreVersion: CURRENT_SCORE_VERSION, reportHash: 'h20',
      checks: CHECK_IDS.map((id) => ({ id, level: 'low', value: 'ok', evidence: [] })),
      scannedAt: scanTimeIso, durationMs: 100, readAtBlock: 250,
    };
    const fsRec = firstScoreFromReport(rep, nowSec);
    expect(fsRec?.scoredAt).toBe(nowSec - 600);
  });

  it('P14, P16, P17: TokenTimeline groups neighbouring top10_sell (expandable by keyboard/click), caps to 8 serious rows with Show all N, anchors Now label to dot, and refreshes on WS reconnect, visibilitychange, and 60s timer', async () => {
    const TOK = '0x' + '1c'.repeat(20);
    const nowSec = Math.floor(Date.now() / 1000);
    const startSec = nowSec - 3600; // 1h in -> nowPct ~ 4.17% (far left, near Launch!)

    // Build 12 neighbouring top10_sell + 9 distinct serious/other events = 10 grouped rows (> 8 cap!)
    const events: TokenEvent[] = [];
    // Newest: died
    events.push({
      eventKey: `${TOK}:died:0xd1:1`, token: TOK, type: 'died', block: 500,
      txHash: '0x' + 'd1'.repeat(32), logIndex: 1, eventAt: nowSec - 60,
      sentence: 'Pool emptied: price fell 95% from peak with $0 quote left', data: {},
    });
    // 12 neighbouring top10_sell over 3 min (should collapse into ONE group row!)
    for (let i = 0; i < 12; i++) {
      events.push({
        eventKey: `${TOK}:top10_sell:0x${(200 + i).toString(16)}:1`, token: TOK, type: 'top10_sell',
        block: 400 - i, txHash: '0x' + (200 + i).toString(16).padStart(64, '0'), logIndex: 1,
        eventAt: nowSec - 120 - i * 15, sentence: `Top-10 holder 0x000${i}…1111 sold 1.3% of supply`, data: { pct: 1.3 },
      });
    }
    // 8 more distinct non-adjacent events (so total groups = 1 + 1 + 8 = 10 > 8!)
    events.push({
      eventKey: `${TOK}:creator_sell:0xc1:1`, token: TOK, type: 'creator_sell', block: 350,
      txHash: '0x' + 'c1'.repeat(32), logIndex: 1, eventAt: nowSec - 600,
      sentence: 'Creator sold 25% of supply', data: { pct: 25 },
    });
    events.push({
      eventKey: `${TOK}:liquidity_drop:0xaa:1`, token: TOK, type: 'liquidity_drop', block: 340,
      txHash: '0x' + 'aa'.repeat(32), logIndex: 1, eventAt: nowSec - 700,
      sentence: 'Pool liquidity fell 40% from peak', data: { dropPct: 40 },
    });
    for (let j = 0; j < 6; j++) {
      events.push({
        eventKey: `${TOK}:wash_pattern:0x${(300 + j).toString(16)}:1`, token: TOK, type: 'wash_pattern',
        block: 300 - j * 10, txHash: '0x' + (300 + j).toString(16).padStart(64, '0'), logIndex: 1,
        eventAt: nowSec - 1000 - j * 200, sentence: `Circular trading pattern #${j + 1}`, data: {},
      });
    }

    let fetchCount = 0;
    let onOpenCb: (() => void) | null = null;
    if (typeof (engineWs as any).onOpen === 'function') {
      vi.spyOn(engineWs as any, 'onOpen').mockImplementation((fn: any) => {
        onOpenCb = fn;
        return () => { onOpenCb = null; };
      });
    }
    vi.spyOn(engineWs, 'subscribe').mockImplementation(() => () => {});

    globalThis.fetch = vi.fn(async () => {
      fetchCount++;
      return new Response(JSON.stringify({
        token: TOK, status: 'watching', watchedFromLaunch: true,
        watchStartAt: startSec, watchUntilAt: startSec + 86_400,
        watcherStartedAt: startSec - 100, watcherBehind: false, watcherLagSec: 2,
        gaps: [], events, total: events.length,
      }), { status: 200 });
    }) as any;

    const { container } = render(<TokenTimeline address={TOK} createdAtTs={startSec} />);
    await waitFor(() => expect(fetchCount).toBe(1));

    // P14: Show all N button appears because 10 groups > 8 cap, and only 8 list items render initially!
    const showAllBtn = await screen.findByRole('button', { name: /Show all 10/i });
    expect(container.querySelectorAll('.tl-item')).toHaveLength(8);

    // Click "Show all 10" -> expands to all 10 groups, including the grouped "12 sells by top-10 holders" row!
    fireEvent.click(showAllBtn);
    expect(container.querySelectorAll('.tl-item')).toHaveLength(10);
    const groupBtn = screen.getByRole('button', { name: /12 sells by top-10 holders/i });
    fireEvent.click(groupBtn);
    // Expanded group shows all 12 individual sells with explorer tx links!
    expect(container.querySelectorAll('.tl-sub-item')).toHaveLength(12);

    // P16: "Now" label is positioned at the dot (inline style.left matches .tl-now style.left, NOT flex-centered!)
    const nowDot = container.querySelector('.tl-now') as HTMLElement;
    const nowLbl = container.querySelector('.tl-now-lbl') as HTMLElement;
    expect(nowDot).not.toBeNull();
    expect(nowLbl).not.toBeNull();
    expect(nowLbl.style.left).toBe(nowDot.style.left);

    // P17: Refresh on WS reconnect, visibilitychange, and 60 s timer!
    expect(onOpenCb).not.toBeNull();
    act(() => { onOpenCb!(); });
    await waitFor(() => expect(fetchCount).toBe(2));

    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await waitFor(() => expect(fetchCount).toBe(3));
  });

  it('P17b: TokenTimeline polls every 60 s while watching (and P13b: liquidity_drop re-arms only after 10 min >= 80% of peak)', async () => {
    // P13b synthetic re-arm test
    const store = createMemoryStore();
    const TOK = '0x' + '1d'.repeat(20);
    const CREATOR = '0x' + 'cd'.repeat(20);
    const BUYER = '0x' + 'bd'.repeat(20);
    const POOL = '0x' + '2d'.repeat(32);
    const baseTs = 1_800_000_000;
    const swaps = [
      // t=10: Buy 100 HYPE (peak = 100)
      mkSwapLog({ pm: SHARED_POOL_MANAGER, poolId: POOL, sender: BUYER, a0: -100n * ETH, a1: SUP / 10n, liq: 100n * ETH, tick: 150000, block: 1001, ts: baseTs + 10, tx: '0x' + '10'.repeat(32) }),
      // t=20: Sell 35 HYPE -> 65 HYPE (-35%) => DROP #1 (lowAlertQuote = 65)
      mkSwapLog({ pm: SHARED_POOL_MANAGER, poolId: POOL, sender: BUYER, a0: 35n * ETH, a1: -(SUP / 50n), liq: 100n * ETH, tick: 151000, block: 1002, ts: baseTs + 20, tx: '0x' + '11'.repeat(32) }),
      // t=30: Bounce to 85 HYPE (>= 80% starts rearm timer at t=30)
      mkSwapLog({ pm: SHARED_POOL_MANAGER, poolId: POOL, sender: BUYER, a0: -20n * ETH, a1: SUP / 50n, liq: 100n * ETH, tick: 150500, block: 1003, ts: baseTs + 30, tx: '0x' + '12'.repeat(32) }),
      // t=330 (only 5 min later!): Drop back to 55 HYPE (not 30 pts below 65, AND only 5 min at >=80% -> NOT re-armed -> NO 2nd drop!)
      mkSwapLog({ pm: SHARED_POOL_MANAGER, poolId: POOL, sender: BUYER, a0: 30n * ETH, a1: -(SUP / 50n), liq: 100n * ETH, tick: 151200, block: 1004, ts: baseTs + 330, tx: '0x' + '13'.repeat(32) }),
      // t=400: Bounce back to 85 HYPE (rearm timer starts at t=400)
      mkSwapLog({ pm: SHARED_POOL_MANAGER, poolId: POOL, sender: BUYER, a0: -30n * ETH, a1: SUP / 50n, liq: 100n * ETH, tick: 150500, block: 1005, ts: baseTs + 400, tx: '0x' + '14'.repeat(32) }),
      // t=1050 (10m 50s later, still at >=80% via tiny buy -> RE-ARMED!)
      mkSwapLog({ pm: SHARED_POOL_MANAGER, poolId: POOL, sender: BUYER, a0: -1n * ETH, a1: SUP / 1000n, liq: 100n * ETH, tick: 150480, block: 1006, ts: baseTs + 1050, tx: '0x' + '15'.repeat(32) }),
      // t=1060: Drop 35 HYPE to 51 HYPE (-49% from peak 100) => RE-ARMED DROP #2!
      mkSwapLog({ pm: SHARED_POOL_MANAGER, poolId: POOL, sender: BUYER, a0: 35n * ETH, a1: -(SUP / 50n), liq: 100n * ETH, tick: 151300, block: 1007, ts: baseTs + 1060, tx: '0x' + '16'.repeat(32) }),
    ];
    const w = createWatch24({
      store, autostart: false, now: () => (baseTs + 1100) * 1000, hypePriceUsd: async () => 50,
      head: async () => ({ head: 1010, ts: baseTs + 1100 }),
      getLogs: async (f) => {
        const t0 = Array.isArray(f.topics?.[0]) ? f.topics[0] : [f.topics?.[0]];
        if (t0.includes(TRANSFER_TOPIC)) return [];
        const addrs = (Array.isArray(f.address) ? f.address : [f.address]).map((a) => a.toLowerCase());
        return addrs.includes(SHARED_POOL_MANAGER) ? swaps : [];
      },
      isContract: async () => false,
      txFrom: async () => BUYER,
    });
    await w.registerLaunch({
      token: TOK, symbol: 'RARM', launchpad: 'montra', creator: CREATOR,
      block: 1000, timestamp: baseTs, poolId: POOL, poolManager: SHARED_POOL_MANAGER,
      currency0: '0x' + '0'.repeat(40), currency1: TOK, supply: SUP.toString(), decimals: 18,
    });
    await store.setState('watch24_last_block', 999);
    await w.init();
    await w.tick();
    const drops = (await store.getTokenEvents!(TOK)).filter((e) => e.type === 'liquidity_drop');
    expect(drops).toHaveLength(2);
    expect(drops.map((d) => d.block).sort()).toEqual([1002, 1007]);

    // P17b: 60s periodic refresh while watching
    vi.useFakeTimers();
    let polls = 0;
    vi.spyOn(engineWs, 'subscribe').mockImplementation(() => () => {});
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    globalThis.fetch = vi.fn(async () => {
      polls++;
      return new Response(JSON.stringify({
        token: TOK, status: 'watching', watchedFromLaunch: true,
        watchStartAt: baseTs, watchUntilAt: baseTs + 86_400,
        watcherStartedAt: baseTs - 10, watcherBehind: false, watcherLagSec: 1,
        gaps: [], events: [], total: 0,
      }), { status: 200 });
    }) as any;
    render(<TokenTimeline address={TOK} createdAtTs={baseTs} />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(polls).toBe(1);
    await act(async () => { vi.advanceTimersByTime(60_500); await Promise.resolve(); await Promise.resolve(); });
    expect(polls).toBeGreaterThanOrEqual(2);
  });
});
