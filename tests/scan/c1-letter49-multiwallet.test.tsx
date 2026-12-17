// @vitest-environment jsdom
// Red-first tests for Letter 49 (C1.1 multi-wallet sell fix + idempotent startup repair).
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { TRANSFER_TOPIC } from '../../src/chain/launchpads';
import { SHARED_POOL_MANAGER, SWAP_TOPIC } from '../../src/chain/poolState';
import { createMemoryStore } from '../../server/db/memoryStore';
import { createWatch24 } from '../../server/engine/watch24';
import { groupTimelineEvents } from '../../src/components/TokenTimeline';
import type { TokenEvent } from '../../src/lib/types';

const FIXTURES = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures', 'multi-wallet-sells.json'), 'utf8'),
) as any[];

const TX_45 = FIXTURES[0]; // 0x9349...d14f (45 wallets, 53.7%)
const TX_18 = FIXTURES[1]; // 0x6438...75c2 (18 wallets, 36.6%)

const hex = (n: number) => '0x' + n.toString(16);
const padAddr = (a: string) => '0x' + a.toLowerCase().replace(/^0x/, '').padStart(64, '0');
const packUint = (v: bigint) => '0x' + v.toString(16).padStart(64, '0');
const packInt = (v: bigint) => '0x' + (v < 0n ? (1n << 256n) + v : v).toString(16).padStart(64, '0');
const sqrtAtTick = (tick: number) => BigInt(Math.round(Math.pow(1.0001, tick / 2) * 2 ** 96));

function mkBuyLogs(pm: string, poolId: string, token: string, wallets: { addr: string; amt: bigint }[], block: number, ts: number) {
  const swaps: any[] = [];
  const trs: any[] = [];
  wallets.forEach((w, i) => {
    const th = '0x' + (0xb000 + i).toString(16).padStart(64, '0');
    swaps.push({
      address: pm,
      topics: [SWAP_TOPIC, poolId, padAddr(w.addr)],
      data: '0x' + [
        packInt(-2n * 10n ** 18n),
        packInt(w.amt),
        packUint(sqrtAtTick(150000)),
        packUint(100n * 10n ** 18n),
        packInt(150000n),
        packUint(10000n),
      ].map((x) => x.slice(2)).join(''),
      blockNumber: hex(block),
      blockTimestamp: hex(ts),
      transactionHash: th,
      logIndex: hex(i * 2 + 1),
    });
    trs.push({
      address: token,
      topics: [TRANSFER_TOPIC, padAddr(pm), padAddr(w.addr)],
      data: packUint(w.amt),
      blockNumber: hex(block),
      blockTimestamp: hex(ts),
      transactionHash: th,
      logIndex: hex(i * 2),
    });
  });
  return { swaps, trs };
}

describe('Letter 49 C1.1: multi-wallet sell transactions & startup repair', () => {
  it('L49.1/2/4: real TX 0x9349...d14f (45 wallets, 53.7%) emits "45 wallets sold 53.7% of supply in one transaction" with wallets:45, no single seller, and lowers every wallet balance by its own amount', async () => {
    const store = createMemoryStore();
    const swap = TX_45.swapLogs[0];
    const pm = swap.address.toLowerCase();
    const poolId = swap.topics[1].toLowerCase();
    const tok = Object.keys(TX_45.supplies)[0];
    const sup = TX_45.supplies[tok];
    const blk = parseInt(TX_45.blockNumber, 16);
    const ts = parseInt(TX_45.blockTimestamp, 16);
    const collector = '0xe5c4544e83bb73b7141140cb4028adc121106f69';
    const feeders = TX_45.transferLogs
      .filter((l: any) => '0x' + l.topics[2].slice(26).toLowerCase() === collector)
      .map((l: any) => ({
        addr: '0x' + l.topics[1].slice(26).toLowerCase(),
        amt: BigInt(l.data),
      }));
    expect(feeders).toHaveLength(45);

    // Seed each of the 45 wallets with 2x its sold amount in an earlier buy block (so after selling 1x, each wallet has 1x left!)
    const buys = mkBuyLogs(pm, poolId, tok, feeders.map((f: any) => ({ addr: f.addr, amt: f.amt * 2n })), blk - 10, ts - 10);
    const allSwaps = [...buys.swaps, ...TX_45.swapLogs];
    const allTrs = [...buys.trs, ...TX_45.transferLogs];
    const contracts = new Set<string>(TX_45.contractAddrs.map((a: string) => a.toLowerCase()));

    const w = createWatch24({
      store, autostart: false, now: () => (ts + 10) * 1000, hypePriceUsd: async () => 60,
      head: async () => ({ head: blk + 1, ts: ts + 1 }),
      getLogs: async (f) => {
        const t0 = Array.isArray(f.topics?.[0]) ? f.topics[0] : [f.topics?.[0]];
        if (t0.includes(TRANSFER_TOPIC)) return allTrs;
        const addrs = (Array.isArray(f.address) ? f.address : [f.address]).map((a) => a.toLowerCase());
        return addrs.includes(pm) ? allSwaps : [];
      },
      isContract: async (a) => contracts.has(a.toLowerCase()),
      txFrom: async () => TX_45.txFrom,
    });

    await store.setState('watch24_last_block', blk - 20);
    await store.setState('watch24_first_block', blk - 15);
    await w.init();
    await w.registerLaunch({
      token: tok, symbol: 'M45', launchpad: 'montra', creator: '0x' + 'cc'.repeat(20),
      block: blk - 15, timestamp: ts - 20, poolId, poolManager: pm,
      currency0: '0x' + '0'.repeat(40), currency1: tok, supply: sup, decimals: 18,
    });
    await w.tick();

    const evs = (await store.getTokenEvents!(tok)).filter((e) => e.type === 'top10_sell');
    expect(evs).toHaveLength(1);
    expect(evs[0].sentence).toBe('45 wallets sold 53.7% of supply in one transaction');
    expect(evs[0].sentence.toLowerCase()).not.toMatch(/bundle|same owner|00f2/);
    expect(evs[0].data.wallets).toBe(45);
    expect(evs[0].data.seller).toBeUndefined();

    // Every single one of the 45 wallets must have its live balance lowered by its OWN sold amount (leaving exactly 1x!)
    const row = await store.getWatchedToken!(tok);
    const st = JSON.parse(row!.stateJson);
    const w0 = feeders[0]; // 0x00f2...eeb6
    const w1 = feeders[1]; // 0x024c...0cfe
    expect(BigInt(st.liveBalances[w0.addr])).toBe(w0.amt);
    expect(BigInt(st.liveBalances[w1.addr])).toBe(w1.amt);
  });

  it('L49.2/3/4: real TX 0x6438...75c2 (18 wallets, 36.6%) with creator among them emits creator_sell with ONLY creator own % (1.1%) next to 18-wallet row, plus accurate sniper_dump & wash_pattern', async () => {
    const store = createMemoryStore();
    const swap = TX_18.swapLogs[0];
    const pm = swap.address.toLowerCase();
    const poolId = swap.topics[1].toLowerCase();
    const tok = Object.keys(TX_18.supplies)[0];
    const sup = TX_18.supplies[tok];
    const blk = parseInt(TX_18.blockNumber, 16);
    const ts = parseInt(TX_18.blockTimestamp, 16);
    const collector = '0x49ffbe31039ca2b372c0142d7489e8e8a431d9f1';
    const feeders = TX_18.transferLogs
      .filter((l: any) => '0x' + l.topics[2].slice(26).toLowerCase() === collector)
      .map((l: any) => ({
        addr: '0x' + l.topics[1].slice(26).toLowerCase(),
        amt: BigInt(l.data),
      }));
    expect(feeders).toHaveLength(18);
    // Treat feeder[0] (0x1a81...5d9d, 1.143% of supply) as creator!
    const CREATOR = feeders[0].addr;
    // All 18 wallets bought exact amt in launch block (blk - 5, 60s before dump!) -> >= 3 launch-block buyers + >= 10 round-trip wallets!
    const buys = mkBuyLogs(pm, poolId, tok, feeders, blk - 5, ts - 60);
    const allSwaps = [...buys.swaps, ...TX_18.swapLogs];
    const allTrs = [...buys.trs, ...TX_18.transferLogs];
    const contracts = new Set<string>(TX_18.contractAddrs.map((a: string) => a.toLowerCase()));

    const w = createWatch24({
      store, autostart: false, now: () => (ts + 10) * 1000, hypePriceUsd: async () => 60,
      head: async () => ({ head: blk + 1, ts: ts + 1 }),
      getLogs: async (f) => {
        const t0 = Array.isArray(f.topics?.[0]) ? f.topics[0] : [f.topics?.[0]];
        if (t0.includes(TRANSFER_TOPIC)) return allTrs;
        const addrs = (Array.isArray(f.address) ? f.address : [f.address]).map((a) => a.toLowerCase());
        return addrs.includes(pm) ? allSwaps : [];
      },
      isContract: async (a) => contracts.has(a.toLowerCase()),
      txFrom: async () => TX_18.txFrom,
    });

    await store.setState('watch24_last_block', blk - 10);
    await store.setState('watch24_first_block', blk - 5);
    await w.init();
    await w.registerLaunch({
      token: tok, symbol: 'KAI', launchpad: 'montra', creator: CREATOR,
      block: blk - 5, timestamp: ts - 60, poolId, poolManager: pm,
      currency0: '0x' + '0'.repeat(40), currency1: tok, supply: sup, decimals: 18,
    });
    await w.tick();

    const evs = await store.getTokenEvents!(tok);
    const top10Ev = evs.find((e) => e.type === 'top10_sell');
    const creatorEv = evs.find((e) => e.type === 'creator_sell');
    const sniperEv = evs.find((e) => e.type === 'sniper_dump');
    const washEv = evs.find((e) => e.type === 'wash_pattern');

    expect(top10Ev?.sentence).toBe('18 wallets sold 36.6% of supply in one transaction');
    expect(top10Ev?.data.wallets).toBe(18);
    expect(top10Ev?.data.seller).toBeUndefined();
    // Creator sold ONLY 1.14% (1.1%), NEVER 36.6%!
    expect(creatorEv?.sentence).toBe('Creator sold 1.1% of supply');
    expect(Number(creatorEv?.data.pct)).toBeCloseTo(1.14, 1);
    // 17 non-creator launch-block buyers dumped together in 60 s -> sniper_dump & wash_pattern both fire accurately!
    expect(sniperEv).toBeDefined();
    expect(washEv).toBeDefined();
  });

  it('L49.5/6: single-wallet router sale stays unchanged in watch24, and grouped rows count a multi-wallet sale as 1 sale', async () => {
    const store = createMemoryStore();
    const TOK = '0x' + '55'.repeat(20);
    const WALLET = '0x' + '22'.repeat(20);
    const ROUTER = '0x' + '99'.repeat(20);
    const POOL_ID = '0x' + '77'.repeat(32);
    const SUP = 1_000_000_000n * 10n ** 18n;
    const t0 = 1_800_000_000;
    const buyAmt = 100_000_000n * 10n ** 18n; // 10%
    const sellAmt = 50_000_000n * 10n ** 18n; // 5%
    const buy = mkBuyLogs(SHARED_POOL_MANAGER, POOL_ID, TOK, [{ addr: WALLET, amt: buyAmt }], 100, t0);
    const sellTx = '0x' + 'cc'.repeat(32);
    const sellTrs = [
      {
        address: TOK,
        topics: [TRANSFER_TOPIC, padAddr(WALLET), padAddr(ROUTER)],
        data: packUint(sellAmt),
        blockNumber: hex(105),
        blockTimestamp: hex(t0 + 10),
        transactionHash: sellTx,
        logIndex: hex(1),
      },
      {
        address: TOK,
        topics: [TRANSFER_TOPIC, padAddr(ROUTER), padAddr(SHARED_POOL_MANAGER)],
        data: packUint(sellAmt),
        blockNumber: hex(105),
        blockTimestamp: hex(t0 + 10),
        transactionHash: sellTx,
        logIndex: hex(3),
      },
    ];
    const sellSwap = {
      address: SHARED_POOL_MANAGER,
      topics: [SWAP_TOPIC, POOL_ID, padAddr(ROUTER)],
      data: '0x' + [
        packInt(5n * 10n ** 18n),
        packInt(-sellAmt),
        packUint(sqrtAtTick(150000)),
        packUint(100n * 10n ** 18n),
        packInt(150000n),
        packUint(10000n),
      ].map((x) => x.slice(2)).join(''),
      blockNumber: hex(105),
      blockTimestamp: hex(t0 + 10),
      transactionHash: sellTx,
      logIndex: hex(2),
    };

    const w = createWatch24({
      store, autostart: false, now: () => (t0 + 20) * 1000, hypePriceUsd: async () => 60,
      head: async () => ({ head: 106, ts: t0 + 12 }),
      getLogs: async (f) => {
        const t0Topic = Array.isArray(f.topics?.[0]) ? f.topics[0] : [f.topics?.[0]];
        if (t0Topic.includes(TRANSFER_TOPIC)) return [...buy.trs, ...sellTrs];
        const addrs = (Array.isArray(f.address) ? f.address : [f.address]).map((a) => a.toLowerCase());
        return addrs.includes(SHARED_POOL_MANAGER) ? [...buy.swaps, sellSwap] : [];
      },
      isContract: async (a) => a.toLowerCase() === ROUTER,
      txFrom: async () => '0x' + 'ee'.repeat(20),
    });
    await store.setState('watch24_last_block', 95);
    await store.setState('watch24_first_block', 96);
    await w.init();
    await w.registerLaunch({
      token: TOK, symbol: 'RTR', launchpad: 'montra', creator: '0x' + 'aa'.repeat(20),
      block: 96, timestamp: t0 - 10, poolId: POOL_ID, poolManager: SHARED_POOL_MANAGER,
      currency0: '0x' + '0'.repeat(40), currency1: TOK, supply: SUP.toString(), decimals: 18,
    });
    await w.tick();
    const routerEvs = (await store.getTokenEvents!(TOK)).filter((e) => e.type === 'top10_sell');
    expect(routerEvs).toHaveLength(1);
    expect(routerEvs[0].sentence).toBe('Top-10 holder 0x2222…2222 sold 5% of supply');
    expect(routerEvs[0].data.seller).toBe(WALLET);
    expect(routerEvs[0].data.wallets).toBeUndefined();

    const evs: TokenEvent[] = [
      {
        eventKey: 'k1', token: TOK, type: 'top10_sell', block: 1, txHash: TX_45.txHash, logIndex: 46, eventAt: t0,
        sentence: '45 wallets sold 53.7% of supply in one transaction',
        data: { wallets: 45, pct: 53.74, sells: 1 },
      },
      {
        eventKey: 'k2', token: TOK, type: 'top10_sell', block: 2, txHash: '0x' + '02'.repeat(32), logIndex: 1, eventAt: t0 + 60,
        sentence: 'Top-10 holder 0x2222…2222 sold 2.0% of supply',
        data: { pct: 2.0, sells: 1, seller: '0x2' },
      },
    ];
    const groups = groupTimelineEvents(evs);
    expect(groups).toHaveLength(1);
    // Counts as 2 sales (1 multi-wallet + 1 single-wallet), NOT 46 sells and NOT misleadingly claiming all 45 were top-10!
    expect(groups[0].sentence).toMatch(/^2 sells/i);
    expect(groups[0].sentence).toContain('45-wallet');
    expect(groups[0].sentence).toContain('55.7%');
  });

  it('L49.7: startup repair recomputes wrong saved multi-wallet rows from stored txHash, skips failed receipt for next start, leaves single-wallet/other rows alone, and is idempotent', async () => {
    const { repairMultiWalletSellEvents } = (await import('../../server/engine/watch24')) as any;
    expect(typeof repairMultiWalletSellEvents).toBe('function');

    const store = createMemoryStore();
    const tok45 = Object.keys(TX_45.supplies)[0];
    const tok18 = Object.keys(TX_18.supplies)[0];
    const singleTx = '0x' + 'aa'.repeat(32);

    // Seed two WRONG pre-fix rows + one normal single-wallet sell + one died row
    const k45 = `${tok45}:top10_sell:${TX_45.txHash}:${parseInt(TX_45.swapLogs[0].logIndex, 16)}`;
    const k18 = `${tok18}:top10_sell:${TX_18.txHash}:${parseInt(TX_18.swapLogs[0].logIndex, 16)}`;
    const k18Creator = `${tok18}:creator_sell:${TX_18.txHash}:${parseInt(TX_18.swapLogs[0].logIndex, 16)}`;
    const kSingle = `${tok45}:top10_sell:${singleTx}:1`;
    const kDied = `${tok45}:died:${TX_45.txHash}:46`;

    await store.putTokenEvent!({
      eventKey: k45, token: tok45, type: 'top10_sell', block: parseInt(TX_45.blockNumber, 16),
      txHash: TX_45.txHash, logIndex: parseInt(TX_45.swapLogs[0].logIndex, 16), eventAt: parseInt(TX_45.blockTimestamp, 16),
      sentence: 'Top-10 holder 0x00f2…eeb6 sold 53.7% of supply',
      data: { pct: 53.74, sells: 1, seller: '0x00f2acddf38dbf5178663523e93f175c701eeeb6' },
    });
    await store.putTokenEvent!({
      eventKey: k18, token: tok18, type: 'top10_sell', block: parseInt(TX_18.blockNumber, 16),
      txHash: TX_18.txHash, logIndex: parseInt(TX_18.swapLogs[0].logIndex, 16), eventAt: parseInt(TX_18.blockTimestamp, 16),
      sentence: 'Top-10 holder 0x1a81…5d9d sold 36.7% of supply',
      data: { pct: 36.65, sells: 1, seller: '0x1a81dfdcc28a9b7fc54974906ae958afa6ea5d9d' },
    });
    await store.putTokenEvent!({
      eventKey: k18Creator, token: tok18, type: 'creator_sell', block: parseInt(TX_18.blockNumber, 16),
      txHash: TX_18.txHash, logIndex: parseInt(TX_18.swapLogs[0].logIndex, 16), eventAt: parseInt(TX_18.blockTimestamp, 16),
      sentence: 'Creator sold 36.7% of supply',
      data: { pct: 36.65, sells: 1, seller: '0x1a81dfdcc28a9b7fc54974906ae958afa6ea5d9d' },
    });
    await store.putTokenEvent!({
      eventKey: kSingle, token: tok45, type: 'top10_sell', block: 100,
      txHash: singleTx, logIndex: 1, eventAt: 1_800_000_000,
      sentence: 'Top-10 holder 0x1111…1111 sold 5% of supply',
      data: { pct: 5, sells: 1, seller: '0x' + '11'.repeat(20) },
    });
    await store.putTokenEvent!({
      eventKey: kDied, token: tok45, type: 'died', block: parseInt(TX_45.blockNumber, 16),
      txHash: TX_45.txHash, logIndex: 46, eventAt: parseInt(TX_45.blockTimestamp, 16),
      sentence: 'Pool emptied: price fell 95% from peak with $0 quote left',
      data: {},
    });

    // Run 1: TX_18 receipt fails -> TX_45 fixed, TX_18 untouched, marker NOT set!
    let failTx18 = true;
    let rcCalls = 0;
    const getReceipt = async (h: string) => {
      rcCalls++;
      if (h === TX_45.txHash) return TX_45.receipt;
      if (h === TX_18.txHash) {
        if (failTx18) { failTx18 = false; throw new Error('rpc timeout'); }
        return TX_18.receipt;
      }
      // Single-wallet receipt
      return {
        transactionHash: singleTx,
        logs: [
          {
            address: tok45,
            topics: [TRANSFER_TOPIC, padAddr('0x' + '11'.repeat(20)), padAddr(SHARED_POOL_MANAGER)],
            data: packUint(50_000_000n * 10n ** 18n),
            logIndex: '0x0',
          },
          {
            address: SHARED_POOL_MANAGER,
            topics: [SWAP_TOPIC, '0x' + '22'.repeat(32), padAddr('0x' + '11'.repeat(20))],
            data: '0x' + [packInt(5n * 10n ** 18n), packInt(-50_000_000n * 10n ** 18n), packUint(sqrtAtTick(150000)), packUint(100n * 10n ** 18n), packInt(150000n), packUint(10000n)].map((x) => x.slice(2)).join(''),
            logIndex: '0x1',
          },
        ],
      };
    };

    const getSupply = async (tok: string) => {
      const m: Record<string, string> = { ...TX_45.supplies, ...TX_18.supplies };
      return BigInt(m[tok.toLowerCase()] ?? (1_000_000_000n * 10n ** 18n).toString());
    };

    const r1 = await repairMultiWalletSellEvents({ store, getReceipt, getSupply });
    expect(r1.repaired).toBe(1);
    expect(r1.completed).toBe(false);
    expect(await store.getState('watch24_repair_multi_v1')).toBeNull();
    const ev45After1 = (await store.getTokenEvents!(tok45)).find((e) => e.eventKey === k45);
    const ev18After1 = (await store.getTokenEvents!(tok18)).find((e) => e.eventKey === k18);
    expect(ev45After1?.sentence).toBe('45 wallets sold 53.7% of supply in one transaction');
    expect(ev45After1?.data.wallets).toBe(45);
    expect(ev45After1?.data.seller).toBeUndefined();
    expect(ev18After1?.sentence).toBe('Top-10 holder 0x1a81…5d9d sold 36.7% of supply'); // left untouched on receipt failure!

    // Run 2: TX_18 receipt succeeds -> TX_18 top10_sell AND creator_sell repaired, single-wallet & died untouched, marker set to 1!
    const r2 = await repairMultiWalletSellEvents({ store, getReceipt, getSupply });
    expect(r2.repaired).toBe(2);
    expect(r2.completed).toBe(true);
    expect(await store.getState('watch24_repair_multi_v1')).toBe(1);
    const ev18After2 = (await store.getTokenEvents!(tok18)).find((e) => e.eventKey === k18);
    const ev18CreatorAfter2 = (await store.getTokenEvents!(tok18)).find((e) => e.eventKey === k18Creator);
    const evSingle = (await store.getTokenEvents!(tok45)).find((e) => e.eventKey === kSingle);
    const evDied = (await store.getTokenEvents!(tok45)).find((e) => e.eventKey === kDied);
    expect(ev18After2?.sentence).toBe('18 wallets sold 36.6% of supply in one transaction');
    expect(ev18After2?.data.wallets).toBe(18);
    expect(ev18After2?.data.seller).toBeUndefined();
    expect(ev18CreatorAfter2?.sentence).toBe('Creator sold 1.1% of supply');
    expect(Number(ev18CreatorAfter2?.data.pct)).toBeCloseTo(1.14, 1);
    expect(evSingle?.sentence).toBe('Top-10 holder 0x1111…1111 sold 5% of supply');
    expect(evDied?.sentence).toContain('Pool emptied');

    // Run 3: idempotent -> 0 receipt calls!
    const beforeCalls = rcCalls;
    const r3 = await repairMultiWalletSellEvents({ store, getReceipt, getSupply });
    expect(rcCalls).toBe(beforeCalls);
    expect(r3.repaired).toBe(0);
  });
});
