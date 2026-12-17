// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { LAUNCHPADS, TRANSFER_TOPIC, type RpcLog } from '../../src/chain/launchpads';
import { SHARED_POOL_MANAGER, SWAP_TOPIC } from '../../src/chain/poolState';
import { RpcError } from '../../src/chain/rpc';
import { CURRENT_SCORE_VERSION, SCORE } from '../../src/scan/config';
import { scoreHolders } from '../../src/scan/checks/holders';
import { createMemoryStore } from '../../server/db/memoryStore';
import { createReportCache } from '../../server/engine/cache';
import { handleEngine, resetScanDedup } from '../../server/routes/engine';
import type { RouteCtx } from '../../server/routes/context';
import { loadConfig } from '../../server/types';
import { createAiClient } from '../../server/ai';
import type { FirstBuyersResponse, TokenInfo } from '../../src/lib/types';
import { readFirstBuyers, refreshFirstBuyerStatuses, computeSniperAndBundleFromLogs } from '../../src/scan/firstBuyers';
import { FirstBuyers } from '../../src/components/FirstBuyers';
import { api } from '../../src/api/client';

const pad = (a: string) => '0x' + a.toLowerCase().replace(/^0x/, '').padStart(64, '0');
const hex = (n: number) => '0x' + n.toString(16);
const addr = (n: number) => ('0x' + n.toString(16).padStart(40, '0')).toLowerCase();
const txH = (n: number) => ('0x' + n.toString(16).padStart(64, '0')).toLowerCase();
const word = (n: bigint) => {
  const v = n < 0n ? (1n << 256n) + n : n;
  return v.toString(16).padStart(64, '0');
};

const POOL_ID = '0x' + 'aa'.repeat(32);
const TOKEN = addr(1000);
const CREATOR = addr(1001);
const ROUTER = addr(1002);
const SUPPLY = 1_000_000n * 10n ** 18n;
const ONE_PCT = 10_000n * 10n ** 18n;

const BASE_TOKEN: TokenInfo = {
  address: TOKEN,
  name: 'Test',
  symbol: 'TST',
  launchpad: 'montra',
  createdBlock: 10_000,
  createdAtTs: 1_800_000_000,
  creator: CREATOR,
  poolId: POOL_ID,
  poolManager: SHARED_POOL_MANAGER,
  currency0: '0x0000000000000000000000000000000000000000',
  currency1: TOKEN,
  supply: SUPPLY.toString(),
  decimals: 18,
};

function makeSwap(block: number, logIndex: number, txHash: string, tokenDelta: bigint, ts?: number): RpcLog {
  // tokenIs1 = true -> amount1 = tokenDelta; positive = buy (pool sends tokens out), negative = sell (pool receives tokens)
  return {
    address: SHARED_POOL_MANAGER,
    topics: [SWAP_TOPIC, POOL_ID, pad(ROUTER)],
    data: '0x' + word(-(10n ** 17n)) + word(tokenDelta) + word(1n << 96n) + word(10n ** 21n) + word(0n) + word(10000n),
    blockNumber: hex(block),
    transactionHash: txHash,
    logIndex: hex(logIndex),
    ...(ts ? { blockTimestamp: hex(ts) } : {}),
  };
}

function makeTr(from: string, to: string, value: bigint, block: number, logIndex: number, txHash: string): RpcLog {
  return {
    address: TOKEN,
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
    freshness: () => ({ head: 20_000, indexed: 20_000, ts: 1_800_001_000 }),
    lastTickAgeSec: () => 5,
    rpcLatencyMs: () => 30,
    watch24Status: () => null,
    queueInfo: () => ({ user: 0, auto: 0, running: 0 }),
    tierOf: async () => 'scout',
    htmlTemplate: () => '',
    clientIp: () => '1.2.3.4',
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  resetScanDedup();
});

describe('C3.1 & C3.2: First 70 buyers reader, tags & statuses', () => {
  it('ranks buyers in chain order, resolves routers via tx.from, excludes protocol/burn, counts creator, dedups repeat buys, and tags creator/sniper/bundle/from_creator', async () => {
    const w1 = addr(1); // creator buys at block 0 -> creator + sniper
    const w2 = addr(2); // buys via contract router at block 0 (2 buys -> summed, 1 buyer) -> sniper
    const b1 = addr(3); // 3-buyer bundle in same tx at block 5 -> bundle + sniper
    const b2 = addr(4);
    const b3 = addr(5);
    const wLate = addr(6); // buys at block +50 (>10) AND receives tokens straight from creator -> from_creator (not sniper)
    const burn = '0x000000000000000000000000000000000000dead';

    const swaps: RpcLog[] = [
      // Block 0 (10_000): creator buys 2%
      makeSwap(10_000, 0, txH(1), 2n * ONE_PCT, 1_800_000_000),
      // Block 0: burn address excluded (should NOT count as buyer)
      makeSwap(10_000, 2, txH(2), ONE_PCT, 1_800_000_000),
      // Block 0: router receives tokens, tx.from = w2 (1%)
      makeSwap(10_000, 4, txH(3), ONE_PCT, 1_800_000_000),
      // Block 5: 3 wallets buy in ONE tx (bundle: 1% each)
      makeSwap(10_005, 0, txH(4), 3n * ONE_PCT, 1_800_000_001),
      // Block 10: w2 buys AGAIN (2% -> total 3%, still rank 2!)
      makeSwap(10_010, 0, txH(5), 2n * ONE_PCT, 1_800_000_002),
      // Block 50: wLate buys 4% (> 10 blocks -> not sniper)
      makeSwap(10_050, 0, txH(6), 4n * ONE_PCT, 1_800_000_010),
      // Block 100: w1 sells all (2%) into PM in a Swap tx -> proven sold_all
      makeSwap(10_100, 0, txH(10), -2n * ONE_PCT, 1_800_000_020),
      // Block 105: w2 sells 1% into PM (out of 3% bought) -> sold_part (66.7% left)
      makeSwap(10_105, 0, txH(11), -ONE_PCT, 1_800_000_021),
      // Block 110: b2 sells 0.2% AND moves 0.6% plain transfer (both happened -> moved_out larger!)
      makeSwap(10_110, 0, txH(12), ONE_PCT / 5n * -1n, 1_800_000_022),
    ];

    const transfers: RpcLog[] = [
      makeTr(SHARED_POOL_MANAGER, CREATOR, 2n * ONE_PCT, 10_000, 1, txH(1)),
      makeTr(SHARED_POOL_MANAGER, burn, ONE_PCT, 10_000, 3, txH(2)),
      // Router keeps tokens (no onward transfer) -> must resolve to tx.from = w2
      makeTr(SHARED_POOL_MANAGER, ROUTER, ONE_PCT, 10_000, 5, txH(3)),
      // Bundle fanout in txH(4): pm -> ROUTER -> b1, b2, b3
      makeTr(SHARED_POOL_MANAGER, ROUTER, 3n * ONE_PCT, 10_005, 1, txH(4)),
      makeTr(ROUTER, b1, ONE_PCT, 10_005, 2, txH(4)),
      makeTr(ROUTER, b2, ONE_PCT, 10_005, 3, txH(4)),
      makeTr(ROUTER, b3, ONE_PCT, 10_005, 4, txH(4)),
      // Repeat buy by w2
      makeTr(SHARED_POOL_MANAGER, w2, 2n * ONE_PCT, 10_010, 1, txH(5)),
      // wLate buy + direct transfer from creator
      makeTr(SHARED_POOL_MANAGER, wLate, 4n * ONE_PCT, 10_050, 1, txH(6)),
      makeTr(CREATOR, wLate, ONE_PCT / 2n, 10_060, 0, txH(7)),
      // Sells & moves
      makeTr(CREATOR, SHARED_POOL_MANAGER, 2n * ONE_PCT, 10_100, 1, txH(10)), // creator sold all
      makeTr(w2, SHARED_POOL_MANAGER, ONE_PCT, 10_105, 1, txH(11)), // w2 sold part
      makeTr(b1, addr(999), ONE_PCT, 10_108, 0, txH(13)), // b1 plain transfer out (no swap -> moved_out, NOT sold!)
      makeTr(b2, SHARED_POOL_MANAGER, ONE_PCT / 5n, 10_110, 1, txH(12)), // b2 sold 20%
      makeTr(b2, addr(998), (ONE_PCT * 3n) / 5n, 10_111, 0, txH(14)), // b2 moved 60%
    ];

    const balances = new Map<string, bigint>([
      [CREATOR, 0n], // 0% left -> sold_all
      [w2, 2n * ONE_PCT], // 66.7% left -> sold_part
      [b1, 0n], // 0% left, only plain transfer -> moved_out
      [b2, ONE_PCT / 5n], // 20% left, 20% sold & 60% moved -> moved_out (with both soldPct=20 & movedPct=60)
      [b3, ONE_PCT], // 100% left -> holding
      // wLate omitted -> simulates failed balanceOf -> not_read!
    ]);

    const res = await readFirstBuyers(BASE_TOKEN, {
      head: async () => ({ head: 1_000_000, ts: 1_800_100_000 }), // > 24h old token
      blockTs: async (blk) => 1_800_000_000 + Math.floor((blk - 10_000) * 0.1),
      launchSupply: async () => SUPPLY,
      isContract: async (a) => a === ROUTER || a === SHARED_POOL_MANAGER,
      txFrom: async (h) => (h === txH(3) ? w2 : h === txH(2) ? burn : addr(888)),
      getLogs: async (f) => {
        const from = f.fromBlock;
        const to = f.toBlock;
        const fAddr = typeof f.address === 'string' ? f.address.toLowerCase() : '';
        if (fAddr === SHARED_POOL_MANAGER.toLowerCase()) {
          return swaps.filter((l) => {
            const b = parseInt(l.blockNumber, 16);
            return b >= from && b <= to;
          });
        }
        if (fAddr === TOKEN) {
          const fromTopic = f.topics[1];
          const toTopic = f.topics[2];
          return transfers.filter((l) => {
            const b = parseInt(l.blockNumber, 16);
            if (b < from || b > to) return false;
            if (fromTopic) {
              if (Array.isArray(fromTopic) ? !fromTopic.includes(l.topics[1]) : l.topics[1] !== fromTopic) return false;
            }
            if (toTopic) {
              if (Array.isArray(toTopic) ? !toTopic.includes(l.topics[2]) : l.topics[2] !== toTopic) return false;
            }
            return true;
          });
        }
        return [];
      },
      balancesOf: async (_tok, wallets, _blk) => {
        const m = new Map<string, bigint>();
        for (const w of wallets) {
          if (balances.has(w)) m.set(w, balances.get(w)!);
        }
        return m;
      },
    });

    expect(res.readStatus).toBe('complete_24h');
    expect(res.complete).toBe(true);
    expect(res.balancesBlock).toBe(1_000_000);
    expect(res.buyers.map((b) => b.wallet)).toEqual([CREATOR, w2, b1, b2, b3, wLate]);
    expect(res.buyers.map((b) => b.rank)).toEqual([1, 2, 3, 4, 5, 6]);

    // Rank 1: creator + sniper, sold_all
    expect(res.buyers[0].tags).toEqual(expect.arrayContaining(['creator', 'sniper']));
    expect(res.buyers[0].status).toBe('sold_all');
    expect(res.buyers[0].pctSupply).toBe(2);

    // Rank 2: w2 via router + repeat buy summed to 3% (2 buys), sold_part
    expect(res.buyers[1].pctSupply).toBe(3);
    expect(res.buyers[1].buyCount).toBe(2);
    expect(res.buyers[1].tags).toContain('sniper');
    expect(res.buyers[1].status).toBe('sold_part');

    // Rank 3: b1 bundle + sniper, plain transfer -> moved_out (NEVER sold!)
    expect(res.buyers[2].tags).toEqual(expect.arrayContaining(['bundle', 'sniper']));
    expect(res.buyers[2].status).toBe('moved_out');
    expect(res.buyers[2].movedPct).toBe(100);
    expect(res.buyers[2].soldPct).toBe(0);

    // Rank 4: b2 both sold (20%) & moved (60%) -> moved_out named (larger), BOTH numbers present
    expect(res.buyers[3].status).toBe('moved_out');
    expect(res.buyers[3].soldPct).toBe(20);
    expect(res.buyers[3].movedPct).toBe(60);

    // Rank 5: b3 holding (100% left)
    expect(res.buyers[4].status).toBe('holding');

    // Rank 6: wLate not sniper, tagged from_creator, missing balance -> not_read
    expect(res.buyers[5].tags).toEqual(['from_creator']);
    expect(res.buyers[5].status).toBe('not_read');
  });

  it('stops at 70 distinct buyers on a busy token and splits on -32005 without reading 24 h', async () => {
    const swaps: RpcLog[] = [];
    const transfers: RpcLog[] = [];
    for (let i = 1; i <= 85; i++) {
      const blk = 10_000 + Math.floor((i - 1) / 20); // blocks 10000..10004
      const w = addr(i + 100);
      const h = txH(i);
      swaps.push(makeSwap(blk, i * 2, h, ONE_PCT / 2n, 1_800_000_000 + blk - 10_000));
      transfers.push(makeTr(SHARED_POOL_MANAGER, w, ONE_PCT / 2n, blk, i * 2 + 1, h));
    }
    let maxQueriedBlock = 0;
    let splitTriggered = false;
    const res = await readFirstBuyers(BASE_TOKEN, {
      head: async () => ({ head: 1_000_000, ts: 1_800_100_000 }),
      blockTs: async (blk) => 1_800_000_000 + Math.floor((blk - 10_000) * 0.1),
      launchSupply: async () => SUPPLY,
      isContract: async () => false,
      txFrom: async () => addr(999),
      getLogs: async (f) => {
        if (f.address === SHARED_POOL_MANAGER) {
          maxQueriedBlock = Math.max(maxQueriedBlock, f.toBlock);
          if (f.toBlock - f.fromBlock >= 5 && !splitTriggered) {
            splitTriggered = true;
            throw new RpcError('query returned more than 10000 results', -32005);
          }
          return swaps.filter((l) => parseInt(l.blockNumber, 16) >= f.fromBlock && parseInt(l.blockNumber, 16) <= f.toBlock);
        }
        return transfers.filter((l) => parseInt(l.blockNumber, 16) >= f.fromBlock && parseInt(l.blockNumber, 16) <= f.toBlock);
      },
      balancesOf: async (_t, ws) => new Map(ws.map((w) => [w, ONE_PCT / 2n])),
    });

    expect(splitTriggered).toBe(true);
    expect(res.readStatus).toBe('complete_70');
    expect(res.complete).toBe(true);
    expect(res.buyers).toHaveLength(70);
    // Stopped fast right after finding 70 buyers — never scanned hundreds of thousands of blocks!
    expect(maxQueriedBlock).toBeLessThan(10_050);
  });

  it('marks partial honestly when a later range cannot be read (never shows fewer buyers as complete)', async () => {
    const swaps = [makeSwap(10_000, 0, txH(1), ONE_PCT, 1_800_000_000)];
    const transfers = [makeTr(SHARED_POOL_MANAGER, addr(101), ONE_PCT, 10_000, 1, txH(1))];
    const res = await readFirstBuyers(BASE_TOKEN, {
      head: async () => ({ head: 20_000, ts: 1_800_001_000 }),
      blockTs: async (blk) => 1_800_000_000 + Math.floor((blk - 10_000) * 0.1),
      launchSupply: async () => SUPPLY,
      isContract: async () => false,
      txFrom: async () => addr(999),
      getLogs: async (f) => {
        const fAddr = typeof f.address === 'string' ? f.address.toLowerCase() : '';
        if (fAddr === SHARED_POOL_MANAGER.toLowerCase() && f.fromBlock > 10_000) {
          throw new RpcError('network blip', 'network');
        }
        return fAddr === SHARED_POOL_MANAGER.toLowerCase() ? swaps : transfers;
      },
      balancesOf: async (_t, ws) => new Map(ws.map((w) => [w, ONE_PCT])),
    });

    expect(res.readStatus).toBe('partial');
    expect(res.complete).toBe(false);
    expect(res.buyers).toHaveLength(1);
    expect(res.unreadableFromBlock).toBe(10_001);
  });
});

describe('C3.3: GET /v1/buyers/:address endpoint, dedup, rate limit & DB persistence', () => {
  it('validates address, rate limits, deduplicates concurrent visitors, caches balances 60s, and reuses stored complete buyer list', async () => {
    const store = createMemoryStore();
    let nowMs = 1_800_000_000_000;
    let fullReads = 0;
    let balanceRefreshes = 0;

    const sampleRes: FirstBuyersResponse = {
      token: TOKEN,
      symbol: 'TST',
      launchpad: 'montra',
      createdBlock: 10_000,
      createdAtTs: 1_800_000_000,
      launchSupply: SUPPLY.toString(),
      readStatus: 'complete_70',
      complete: true,
      windowEndBlock: 10_005,
      windowEndTs: 1_800_000_001,
      balancesBlock: 20_000,
      balancesBlockTs: 1_800_001_000,
      summary: {
        buyerCount: 1,
        totalPctSupply: 5,
        sniperCount: 1,
        sniperPctSupply: 5,
        bundleCount: 0,
        bundlePctSupply: 0,
        launchBlockBuyerCount: 1,
        launchBlockBuyPct: 5,
        holding: 1,
        soldPart: 0,
        soldAll: 0,
        movedOut: 0,
        notRead: 0,
      },
      buyers: [
        {
          rank: 1,
          wallet: addr(1),
          blocksAfterLaunch: 0,
          firstBuyBlock: 10_000,
          firstBuyTx: txH(1),
          amountBoughtWei: (5n * ONE_PCT).toString(),
          pctSupply: 5,
          buyCount: 1,
          tags: ['sniper'],
          status: 'holding',
          pctLeft: 100,
          soldPct: 0,
          movedPct: 0,
        },
      ],
    };

    const ctx = makeRouteCtx({
      store,
      now: () => nowMs,
      resolveTokenForBuyers: async (a: string) => ({ ...BASE_TOKEN, address: a }),
      readFirstBuyers: async (t: TokenInfo) => {
        expect(t.poolId).toBe(BASE_TOKEN.poolId);
        fullReads++;
        await new Promise((r) => setTimeout(r, 20));
        return structuredClone(sampleRes);
      },
      refreshFirstBuyers: async (stored: FirstBuyersResponse) => {
        balanceRefreshes++;
        return { ...stored, balancesBlock: 20_500, balancesBlockTs: 1_800_001_050 };
      },
    } as any);

    // Invalid address -> 400
    const bad = await handleEngine(new Request('http://localhost/v1/buyers/notaddr'), new URL('http://localhost/v1/buyers/notaddr'), 'GET', '/v1/buyers/notaddr', ctx);
    expect(bad!.status).toBe(400);

    // 2 concurrent visitors -> ONLY 1 in-flight full read!
    const [r1, r2] = await Promise.all([
      handleEngine(new Request(`http://localhost/v1/buyers/${TOKEN}`), new URL(`http://localhost/v1/buyers/${TOKEN}`), 'GET', `/v1/buyers/${TOKEN}`, ctx),
      handleEngine(new Request(`http://localhost/v1/buyers/${TOKEN}`), new URL(`http://localhost/v1/buyers/${TOKEN}`), 'GET', `/v1/buyers/${TOKEN}`, ctx),
    ]);
    expect(r1!.status).toBe(200);
    expect(r2!.status).toBe(200);
    expect(fullReads).toBe(1);

    // Within 60 s -> served from RAM balance cache (0 extra reads, 0 balance refreshes)
    nowMs += 30_000;
    const r3 = await handleEngine(new Request(`http://localhost/v1/buyers/${TOKEN}`), new URL(`http://localhost/v1/buyers/${TOKEN}`), 'GET', `/v1/buyers/${TOKEN}`, ctx);
    const j3 = await r3!.json();
    expect(j3.cached).toBe(true);
    expect(fullReads).toBe(1);
    expect(balanceRefreshes).toBe(0);

    // After 61 s -> complete buyer list reused from DB; ONLY balance refresh runs (fullReads STILL 1!)
    nowMs += 35_000;
    const r4 = await handleEngine(new Request(`http://localhost/v1/buyers/${TOKEN}`), new URL(`http://localhost/v1/buyers/${TOKEN}`), 'GET', `/v1/buyers/${TOKEN}`, ctx);
    const j4 = await r4!.json();
    expect(j4.balancesBlock).toBe(20_500);
    expect(fullReads).toBe(1);
    expect(balanceRefreshes).toBe(1);

    // Regression: when token is in watched_tokens (not in scan cache), resolveTokenMeta populates poolId/poolManager/createdBlock even with readFirstBuyers set
    const tok2 = addr(777);
    await store.putWatchedToken!({
      token: tok2,
      symbol: 'WCH',
      launchpad: 'eleos',
      creator: CREATOR,
      createdBlock: 25_000,
      createdAt: 1_800_000_000,
      watchUntil: 1_800_086_400,
      watchedFromLaunch: true,
      stateJson: JSON.stringify({
        supply: SUPPLY.toString(),
        decimals: 18,
        pools: [{ poolId: POOL_ID, poolManager: SHARED_POOL_MANAGER, currency0: '0x0000000000000000000000000000000000000000', currency1: tok2, isPrimary: true }],
      }),
      updatedAt: 1_800_000_010,
    });
    let seenMeta: TokenInfo | null = null;
    const ctx2 = makeRouteCtx({
      store,
      now: () => nowMs,
      readFirstBuyers: async (t: TokenInfo) => {
        seenMeta = t;
        return { ...sampleRes, token: t.address, symbol: t.symbol };
      },
    } as any);
    const r5 = await handleEngine(new Request(`http://localhost/v1/buyers/${tok2}`), new URL(`http://localhost/v1/buyers/${tok2}`), 'GET', `/v1/buyers/${tok2}`, ctx2);
    expect(r5!.status).toBe(200);
    expect(seenMeta).not.toBeNull();
    expect(seenMeta!.poolId).toBe(POOL_ID);
    expect(seenMeta!.poolManager).toBe(SHARED_POOL_MANAGER);
    expect(seenMeta!.createdBlock).toBe(25_000);
  });
});

describe('C3.4: FirstBuyers UI panel', () => {
  it('lazy-loads only near screen, renders 70-cell strip with letter indicators, legend filters strip & table, show-all expands >10 rows, factual words only', async () => {
    let ioCallback: ((entries: any[]) => void) | null = null;
    (globalThis as any).IntersectionObserver = class {
      constructor(cb: any) { ioCallback = cb; }
      observe() {}
      disconnect() {}
    };

    const buyers: FirstBuyersResponse['buyers'] = Array.from({ length: 15 }, (_, i) => ({
      rank: i + 1,
      wallet: addr(i + 1),
      blocksAfterLaunch: i < 5 ? 0 : 25,
      firstBuyBlock: 10_000 + (i < 5 ? 0 : 25),
      firstBuyTx: txH(i + 1),
      amountBoughtWei: ONE_PCT.toString(),
      pctSupply: 2,
      buyCount: 1,
      tags: i === 0 ? ['creator', 'sniper'] : i < 3 ? ['sniper', 'bundle'] : [],
      status: i < 8 ? 'sold_all' : i < 12 ? 'holding' : i < 14 ? 'sold_part' : 'moved_out',
      pctLeft: i < 8 ? 0 : i < 12 ? 100 : i < 14 ? 40 : 0,
      soldPct: i < 8 ? 100 : i < 12 ? 0 : i < 14 ? 60 : 0,
      movedPct: i === 14 ? 100 : 0,
    }));

    const mockData: FirstBuyersResponse = {
      token: TOKEN,
      symbol: 'TST',
      launchpad: 'montra',
      createdBlock: 10_000,
      createdAtTs: 1_800_000_000,
      launchSupply: SUPPLY.toString(),
      readStatus: 'young',
      complete: false,
      windowEndBlock: 10_500,
      windowEndTs: 1_800_000_050,
      balancesBlock: 10_500,
      balancesBlockTs: 1_800_000_050,
      summary: {
        buyerCount: 15,
        totalPctSupply: 30,
        sniperCount: 5,
        sniperPctSupply: 10,
        bundleCount: 3,
        bundlePctSupply: 6,
        launchBlockBuyerCount: 5,
        launchBlockBuyPct: 10,
        holding: 4,
        soldPart: 2,
        soldAll: 8,
        movedOut: 1,
        notRead: 0,
      },
      buyers,
    };

    const fetchSpy = vi.spyOn(api as any, 'firstBuyers').mockResolvedValue(mockData);
    const { container } = render(<FirstBuyers address={TOKEN} />);

    // Before intersecting -> must NOT fetch!
    expect(fetchSpy).not.toHaveBeenCalled();

    // Trigger intersection -> loads now
    ioCallback!([{ isIntersecting: true }]);
    await waitFor(() => {
      expect(screen.getAllByText(/15 buyers so far/i).length).toBeGreaterThanOrEqual(1);
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Strip cells carry letter/shape indicator (not colour alone)
    expect(container.querySelectorAll('.fb-cell').length).toBe(15);
    expect(container.querySelector('.fb-cell')?.textContent).toMatch(/[HSPMQ?]/);

    // Table shows 10 rows first + "Show all 15"
    expect(container.querySelectorAll('tbody tr').length).toBe(10);
    fireEvent.click(screen.getByRole('button', { name: /Show all 15/i }));
    expect(container.querySelectorAll('tbody tr').length).toBe(15);

    // Clicking "Moved out" legend filters BOTH strip & table to 1 buyer
    fireEvent.click(screen.getByRole('button', { name: /Moved out \(1\)/i }));
    expect(container.querySelectorAll('.fb-cell.is-match').length).toBe(1);
    expect(container.querySelectorAll('tbody tr').length).toBe(1);

    // Factual wording only: never insider / scammer / rug about any wallet
    expect(container.textContent ?? '').not.toMatch(/\binsider\b|\bscammer\b|\brug\b/i);
  });

  it('renders partial state honestly as "First N buyers read; the rest could not be read"', async () => {
    (globalThis as any).IntersectionObserver = class {
      constructor(cb: any) { setTimeout(() => cb([{ isIntersecting: true }]), 0); }
      observe() {}
      disconnect() {}
    };
    vi.spyOn(api as any, 'firstBuyers').mockResolvedValue({
      token: TOKEN,
      symbol: 'TST',
      launchpad: 'montra',
      createdBlock: 10_000,
      createdAtTs: 1_800_000_000,
      launchSupply: SUPPLY.toString(),
      readStatus: 'partial',
      complete: false,
      windowEndBlock: 10_001,
      windowEndTs: 1_800_000_000,
      unreadableFromBlock: 10_002,
      unreadableReason: 'RPC timeout',
      balancesBlock: 10_500,
      balancesBlockTs: 1_800_000_050,
      summary: {
        buyerCount: 1,
        totalPctSupply: 2,
        sniperCount: 1,
        sniperPctSupply: 2,
        bundleCount: 0,
        bundlePctSupply: 0,
        launchBlockBuyerCount: 1,
        launchBlockBuyPct: 2,
        holding: 1,
        soldPart: 0,
        soldAll: 0,
        movedOut: 0,
        notRead: 0,
      },
      buyers: [
        {
          rank: 1,
          wallet: addr(1),
          blocksAfterLaunch: 0,
          firstBuyBlock: 10_000,
          firstBuyTx: txH(1),
          amountBoughtWei: (2n * ONE_PCT).toString(),
          pctSupply: 2,
          buyCount: 1,
          tags: ['sniper'],
          status: 'holding',
          pctLeft: 100,
          soldPct: 0,
          movedPct: 0,
        },
      ],
    });
    render(<FirstBuyers address={TOKEN} />);
    await waitFor(() => {
      expect(screen.getAllByText(/First 1 buyer.*could not be read/i).length).toBeGreaterThanOrEqual(1);
    });
  });
});

describe('C3.5: Sniper & bundle share in Holders evidence without changing score/weights/version', () => {
  it('adds sniper & bundle share facts to Holders evidence while keeping scoreVersion=3, weights, and Holders level unchanged', () => {
    expect(CURRENT_SCORE_VERSION).toBe(3);
    expect(SCORE.weights.holders).toBe(0.2);
    expect(SCORE.points).toEqual({ low: 10, caution: 50, high: 90 });

    const transfers = Array.from({ length: 12 }, (_, i) => ({
      from: SHARED_POOL_MANAGER,
      to: addr(i + 10),
      value: 2n * ONE_PCT,
      block: 10_000 + i,
    }));
    const res = scoreHolders({
      transfers,
      truncated: false,
      createdBlock: 10_000,
      exclude: [SHARED_POOL_MANAGER],
      supply: SUPPLY,
      sniperStats: {
        sniperBuyers: 6,
        sniperPct: 35.4,
        bundleBuyers: 4,
        bundlePct: 22.1,
        bundleTxs: 1,
      },
    } as any);
    // Level is STILL 'low' (top 10 = 20% <= 25%) — sniper/bundle facts do NOT alter level or score in C3!
    expect(res.level).toBe('low');
    expect(res.evidence.some((e) => /35\.4%/.test(e) && /first 10 blocks/i.test(e))).toBe(true);
    expect(res.evidence.some((e) => /22\.1%/.test(e) && /bundle/i.test(e))).toBe(true);
    // Launch-block Transfer count wording distinguishes wallets receiving tokens from swap buyers (C3.1)
    expect(res.evidence.some((e) => /wallet.*received tokens in the launch block/i.test(e))).toBe(true);
  });

  it('computeSniperAndBundleFromLogs extracts exact sniper share & bundle share from blocks 0..10 logs', () => {
    const swaps = [
      makeSwap(10_000, 0, txH(1), 3n * ONE_PCT), // 3-buyer bundle in block 0
      makeSwap(10_005, 0, txH(2), 2n * ONE_PCT), // single sniper in block +5
      makeSwap(10_020, 0, txH(3), 5n * ONE_PCT), // block +20 -> outside sniper window
    ];
    const trs = [
      makeTr(SHARED_POOL_MANAGER, ROUTER, 3n * ONE_PCT, 10_000, 1, txH(1)),
      makeTr(ROUTER, addr(1), ONE_PCT, 10_000, 2, txH(1)),
      makeTr(ROUTER, addr(2), ONE_PCT, 10_000, 3, txH(1)),
      makeTr(ROUTER, addr(3), ONE_PCT, 10_000, 4, txH(1)),
      makeTr(SHARED_POOL_MANAGER, addr(4), 2n * ONE_PCT, 10_005, 1, txH(2)),
    ];
    const stats = computeSniperAndBundleFromLogs({
      swaps,
      transfers: trs,
      createdBlock: 10_000,
      poolManager: SHARED_POOL_MANAGER,
      tokenIs1: true,
      launchSupply: SUPPLY,
    });
    expect(stats.sniperBuyers).toBe(4);
    expect(stats.sniperPct).toBe(5);
    expect(stats.bundleBuyers).toBe(3);
    expect(stats.bundlePct).toBe(3);
    expect(stats.bundleTxs).toBe(1);
  });
});
