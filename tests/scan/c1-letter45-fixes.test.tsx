// @vitest-environment jsdom
// Red-first tests for Letter 45 (points 1–6).
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor, act } from '@testing-library/react';
import { TRANSFER_TOPIC } from '../../src/chain/launchpads';
import { SHARED_POOL_MANAGER, SWAP_TOPIC } from '../../src/chain/poolState';
import { RpcError } from '../../src/chain/rpc';
import { createMemoryStore } from '../../server/db/memoryStore';
import { createReportCache } from '../../server/engine/cache';
import { createWatch24 } from '../../server/engine/watch24';
import { dispatchRoute, type RouteCtx } from '../../server/routes/context';
import { loadConfig } from '../../server/types';
import { CHECK_IDS, type ScanReport, type TokenEvent } from '../../src/lib/types';
import { CURRENT_SCORE_VERSION } from '../../src/scan/config';
import { groupTimelineEvents, TokenTimeline } from '../../src/components/TokenTimeline';
import { engineWs } from '../../src/api/ws';

const origFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = origFetch;
  vi.restoreAllMocks();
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
  liq: bigint;
  tick: number;
  fee?: number;
  block: number;
  ts: number;
  tx: string;
  logIndex?: number;
}) {
  return {
    address: opts.pm,
    topics: [SWAP_TOPIC, opts.poolId, padAddr(opts.sender)],
    data: '0x' + [
      packInt(opts.a0),
      packInt(opts.a1),
      packUint(sqrtAtTick(opts.tick)),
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

const ETH = 10n ** 18n;
const SUP = 1_000_000_000n * ETH;

describe('Letter 45 fixes (points 1–6)', () => {
  it('L45.1: balance cap keeps up to 200 wallets (same in memory & saved row), so wallet #15 stays ranked after top 10 exit and small wallet #25 is NOT misreported as top-10', async () => {
    const store = createMemoryStore();
    const TOK = '0x' + '51'.repeat(20);
    const CREATOR = '0x' + 'c1'.repeat(20);
    const POOL = '0x' + '61'.repeat(32);
    const baseTs = 1_800_000_000;
    const W = (i: number) => '0x' + (0x100 + i).toString(16).padStart(40, '0');

    const swaps1: any[] = [];
    const trs1: any[] = [];
    let blk = 1001;
    // 25 wallets buy decreasing amounts: W(1)..W(10) buy 3%..2.1%, W(11)..W(20) buy 2.0%..1.1%, W(21)..W(25) buy 0.9%..0.5%
    for (let i = 1; i <= 25; i++) {
      const pctBp = 310 - i * 10; // 3.0% down to 0.6%
      const amt = (SUP * BigInt(pctBp)) / 10_000n;
      const th = '0x' + (0x1000 + i).toString(16).padStart(64, '0');
      swaps1.push(mkSwapLog({ pm: SHARED_POOL_MANAGER, poolId: POOL, sender: W(i), a0: -2n * ETH, a1: amt, liq: 100n * ETH, tick: 150000, block: blk, ts: baseTs + i, tx: th }));
      trs1.push(mkTransferLog(TOK, SHARED_POOL_MANAGER, W(i), amt, blk, baseTs + i, th));
      blk++;
    }

    // Tick 1 saves state to store! Under old cap=12, wallets 13..25 were forgotten on save!
    let curSwaps = swaps1;
    let curTrs = trs1;
    let curHead = blk + 2;
    const w = createWatch24({
      store, autostart: false, now: () => (baseTs + 100) * 1000, hypePriceUsd: async () => 50,
      head: async () => ({ head: curHead, ts: baseTs + 100 }),
      getLogs: async (f) => {
        const t0 = Array.isArray(f.topics?.[0]) ? f.topics[0] : [f.topics?.[0]];
        const arr = t0.includes(TRANSFER_TOPIC) ? curTrs : curSwaps;
        const addrs = (Array.isArray(f.address) ? f.address : [f.address]).map((a) => a.toLowerCase());
        if (!t0.includes(TRANSFER_TOPIC) && !addrs.includes(SHARED_POOL_MANAGER)) return [];
        return arr.filter((l) => parseInt(l.blockNumber, 16) >= f.fromBlock && parseInt(l.blockNumber, 16) <= f.toBlock);
      },
      isContract: async () => false,
      txFrom: async () => CREATOR,
    });
    await w.registerLaunch({
      token: TOK, symbol: 'CAP', launchpad: 'montra', creator: CREATOR,
      block: 1000, timestamp: baseTs, poolId: POOL, poolManager: SHARED_POOL_MANAGER,
      currency0: '0x' + '0'.repeat(40), currency1: TOK, supply: SUP.toString(), decimals: 18,
    });
    await store.setState('watch24_last_block', 999);
    await w.init();
    await w.tick();

    // All 25 wallets MUST survive in the saved row (cap is 200, not 12!)
    const rowAfter1 = await store.getWatchedToken!(TOK);
    const saved1 = JSON.parse(rowAfter1!.stateJson);
    expect(Object.keys(saved1.liveBalances)).toHaveLength(25);

    // Tick 2: W(1)..W(10) sell 100% (exit), so W(11)..W(20) become the true top 10!
    // Then W(15) sells its 1.6% -> MUST emit top10_sell!
    const swaps2: any[] = [];
    const trs2: any[] = [];
    blk = curHead + 1;
    for (let i = 1; i <= 10; i++) {
      const pctBp = 310 - i * 10;
      const amt = (SUP * BigInt(pctBp)) / 10_000n;
      const th = '0x' + (0x2000 + i).toString(16).padStart(64, '0');
      swaps2.push(mkSwapLog({ pm: SHARED_POOL_MANAGER, poolId: POOL, sender: W(i), a0: ETH, a1: -amt, liq: 100n * ETH, tick: 150100, block: blk, ts: baseTs + 200 + i, tx: th }));
      trs2.push(mkTransferLog(TOK, W(i), SHARED_POOL_MANAGER, amt, blk, baseTs + 200 + i, th));
      blk++;
    }
    const amt15 = (SUP * BigInt(310 - 15 * 10)) / 10_000n; // 1.6%
    const th15 = '0x' + '2515'.repeat(16);
    swaps2.push(mkSwapLog({ pm: SHARED_POOL_MANAGER, poolId: POOL, sender: W(15), a0: ETH, a1: -amt15, liq: 100n * ETH, tick: 150200, block: blk, ts: baseTs + 250, tx: th15 }));
    trs2.push(mkTransferLog(TOK, W(15), SHARED_POOL_MANAGER, amt15, blk, baseTs + 250, th15));
    blk++;

    curSwaps = [...swaps1, ...swaps2];
    curTrs = [...trs1, ...trs2];
    curHead = blk;
    await w.tick();

    const evs = (await store.getTokenEvents!(TOK)).filter((e) => e.type === 'top10_sell');
    expect(evs.some((e) => e.data.seller === W(15))).toBe(true);
  });

  it('L45.2: node outage (head failing, or < 60 min) NEVER throws blocks away; gap recorded ONLY after >= 60 min failing while head works', async () => {
    const store = createMemoryStore();
    let curNow = 1_800_000_000_000;
    let headFails = true;
    await store.setState('watch24_last_block', 1000);
    await store.setState('watch24_first_block', 1000);

    const w = createWatch24({
      store, autostart: false,
      now: () => curNow,
      hypePriceUsd: async () => 50,
      head: async () => {
        if (headFails) throw new RpcError('node down', 'network');
        return { head: 2000, ts: Math.floor(curNow / 1000) };
      },
      getLogs: async () => { throw new RpcError('logs broken', 'network'); },
    });
    await w.init();

    // 1) Node completely down (head fails) for 25 tries across 2 hours -> MUST NOT record any gap or advance cursor!
    for (let i = 0; i < 25; i++) {
      curNow += 5 * 60_000;
      await expect(w.tick()).rejects.toThrow(/node down/);
    }
    expect(await store.getState('watch24_last_block')).toBe(1000);
    expect(await store.getWatchGaps!(0)).toHaveLength(0);

    // 2) Node comes back (head works!), but getLogs for [1001..2000] fails for 30 min (25 tries) -> STILL must NOT give up (< 60 min)!
    headFails = false;
    for (let i = 0; i < 25; i++) {
      curNow += 60_000;
      await expect(w.tick()).rejects.toThrow(/logs broken/);
    }
    expect(await store.getState('watch24_last_block')).toBe(1000);
    expect(await store.getWatchGaps!(0)).toHaveLength(0);

    // 3) Advance past 60 min while head still works -> NOW gives up [1001..2000], records gap, and recovers!
    curNow += 40 * 60_000;
    await w.tick();
    expect(await store.getState('watch24_last_block')).toBe(2000);
    const gaps = await store.getWatchGaps!(0);
    expect(gaps).toHaveLength(1);
    expect(gaps[0].fromBlock).toBe(1001);
    expect(gaps[0].toBlock).toBe(2000);
  });

  it('L45.3: after a gap, tokens alive in the gap stop receiving number-based events, end, and show "Stopped watching: blocks X to Y could not be read"', async () => {
    const store = createMemoryStore();
    const cache = createReportCache();
    const TOK = '0x' + '53'.repeat(20);
    const CREATOR = '0x' + 'c3'.repeat(20);
    const POOL = '0x' + '63'.repeat(32);
    const baseTs = 1_800_000_000;
    let curNow = (baseTs + 10) * 1000;
    let failLogs = true;

    const sellSwap = mkSwapLog({
      pm: SHARED_POOL_MANAGER, poolId: POOL, sender: CREATOR,
      a0: 20n * ETH, a1: -(SUP / 5n), liq: 100n * ETH, tick: 155000, block: 2500, ts: baseTs + 4000, tx: '0x' + '99'.repeat(32),
    });
    const sellTr = mkTransferLog(TOK, CREATOR, SHARED_POOL_MANAGER, SUP / 5n, 2500, baseTs + 4000, '0x' + '99'.repeat(32));

    let curHead = 2000;
    const w = createWatch24({
      store, autostart: false,
      now: () => curNow,
      hypePriceUsd: async () => 50,
      head: async () => ({ head: curHead, ts: Math.floor(curNow / 1000) }),
      getLogs: async (f) => {
        if (failLogs) throw new RpcError('bad range', 'network');
        const t0 = Array.isArray(f.topics?.[0]) ? f.topics[0] : [f.topics?.[0]];
        if (t0.includes(TRANSFER_TOPIC)) return [sellTr];
        const addrs = (Array.isArray(f.address) ? f.address : [f.address]).map((a) => a.toLowerCase());
        return addrs.includes(SHARED_POOL_MANAGER) ? [sellSwap] : [];
      },
      isContract: async () => false,
      txFrom: async () => CREATOR,
    });
    await store.setState('watch24_last_block', 1000);
    await store.setState('watch24_first_block', 1000);
    await w.init();
    await w.registerLaunch({
      token: TOK, symbol: 'GAPTOK', launchpad: 'montra', creator: CREATOR,
      block: 1000, timestamp: baseTs, poolId: POOL, poolManager: SHARED_POOL_MANAGER,
      currency0: '0x' + '0'.repeat(40), currency1: TOK, supply: SUP.toString(), decimals: 18,
    });

    // Fail for >= 60 min while head works -> gap [1001..2000] recorded, TOK stopped & ended!
    await expect(w.tick()).rejects.toThrow();
    curNow += 61 * 60_000;
    await w.tick();

    // Logs work again at block 2500 with a 20% creator sell -> TOK MUST NOT emit events anymore!
    failLogs = false;
    curHead = 2600;
    curNow += 60_000;
    await w.tick();
    expect(await store.getTokenEvents!(TOK)).toHaveLength(0);

    // /v1/events/:TOK returns ended + stoppedGap and TokenTimeline shows "Stopped watching: blocks 1001 to 2000 could not be read"
    const ctx: RouteCtx = {
      config: loadConfig({ SITE_DOMAIN: 'aletheiascan.xyz' }),
      dbConfigured: false, store, cache,
      ai: { configured: false, complete: async () => null, stream: async () => false },
      scan: async () => null,
      freshness: () => ({ head: 2600, indexed: 2600, ts: Math.floor(curNow / 1000) }),
      queueInfo: () => ({ user: 0, auto: 0, running: 0 }),
      tierOf: async () => 'scout',
      htmlTemplate: () => '',
      clientIp: () => '127.0.0.1',
      now: () => curNow,
      watch24Status: () => w.status(),
    };
    const res = await dispatchRoute(new Request(`https://aletheiascan.xyz/v1/events/${TOK}`), ctx);
    expect(res?.status).toBe(200);
    const j = (await res!.json()) as any;
    expect(j.status).toBe('ended');
    expect(j.stoppedGap).toMatchObject({ fromBlock: 1001, toBlock: 2000 });

    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify(j), { status: 200 })) as any;
    vi.spyOn(engineWs, 'subscribe').mockImplementation(() => () => {});
    render(<TokenTimeline address={TOK} createdAtTs={baseTs} />);
    await screen.findByText(/Stopped watching: blocks 1001 to 2000 could not be read/i);
  });

  it('L45.4: DB error on /v1/events returns 503 (never 200 empty or not_watched_from_launch), and TokenTimeline keeps existing events when a later refresh fails', async () => {
    const TOK = '0x' + '54'.repeat(20);
    const baseStore = createMemoryStore();
    const cache = createReportCache();
    const mkCtx = (store: any): RouteCtx => ({
      config: loadConfig({ SITE_DOMAIN: 'aletheiascan.xyz' }),
      dbConfigured: true, store, cache,
      ai: { configured: false, complete: async () => null, stream: async () => false },
      scan: async () => null,
      freshness: () => ({ head: 1000, indexed: 1000, ts: 1_800_000_000 }),
      queueInfo: () => ({ user: 0, auto: 0, running: 0 }),
      tierOf: async () => 'scout',
      htmlTemplate: () => '',
      clientIp: () => '127.0.0.1',
    });

    // 1) Event read fails -> 503!
    const storeEvFail = { ...baseStore, getTokenEventsPage: async () => { throw new Error('pg timeout'); } };
    const r1 = await dispatchRoute(new Request(`https://aletheiascan.xyz/v1/events/${TOK}`), mkCtx(storeEvFail));
    expect(r1?.status).toBe(503);

    // 2) Watched row read fails -> 503!
    const storeRowFail = { ...baseStore, getWatchedToken: async () => { throw new Error('pg timeout'); } };
    const r2 = await dispatchRoute(new Request(`https://aletheiascan.xyz/v1/events/${TOK}`), mkCtx(storeRowFail));
    expect(r2?.status).toBe(503);

    // 3) Card keeps existing events when a later refresh fails with 503!
    const nowSec = Math.floor(Date.now() / 1000);
    let callNum = 0;
    let onOpenCb: (() => void) | null = null;
    vi.spyOn(engineWs, 'subscribe').mockImplementation(() => () => {});
    vi.spyOn(engineWs, 'onOpen').mockImplementation((fn) => { onOpenCb = fn; return () => {}; });
    globalThis.fetch = vi.fn(async () => {
      callNum++;
      if (callNum === 1) {
        return new Response(JSON.stringify({
          token: TOK, status: 'watching', watchedFromLaunch: true,
          watchStartAt: nowSec - 600, watchUntilAt: nowSec + 85_800,
          watcherStartedAt: nowSec - 1000, watcherBehind: false, watcherLagSec: 1,
          gaps: [], total: 1,
          events: [{
            eventKey: `${TOK}:creator_sell:0x11:1`, token: TOK, type: 'creator_sell',
            block: 500, txHash: '0x' + '11'.repeat(32), logIndex: 1, eventAt: nowSec - 300,
            sentence: 'Creator sold 15% of supply', data: { pct: 15 },
          }],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: 'unavailable' }), { status: 503 });
    }) as any;

    render(<TokenTimeline address={TOK} createdAtTs={nowSec - 600} />);
    await waitFor(() => expect(screen.getAllByText('Creator sold 15% of supply').length).toBeGreaterThanOrEqual(1));
    // Trigger refresh -> 503 -> existing event MUST stay visible!
    act(() => { onOpenCb!(); });
    await waitFor(() => expect(callNum).toBe(2));
    expect(screen.getAllByText('Creator sold 15% of supply').length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText(/Not read/i)).toBeNull();
  });

  it('L45.5: concurrent enrichFromReport during log processing is NOT lost (supply & second pool preserved), and failed initial registerLaunch stays dirty for retry', async () => {
    const baseStore = createMemoryStore();
    let releasePutEvent!: () => void;
    let putEventHit!: () => void;
    const putEventReached = new Promise<void>((r) => { putEventHit = r; });
    const putEventGate = new Promise<void>((r) => { releasePutEvent = r; });

    let failFirstWatchedSave = true;
    const store = {
      ...baseStore,
      putTokenEvent: async (ev: TokenEvent) => {
        putEventHit();
        await putEventGate;
        return baseStore.putTokenEvent!(ev);
      },
      putWatchedToken: async (row: any) => {
        if (failFirstWatchedSave) {
          failFirstWatchedSave = false;
          throw new Error('transient save err');
        }
        return baseStore.putWatchedToken!(row);
      },
    };
    const TOK = '0x' + '55'.repeat(20);
    const CREATOR = '0x' + 'c5'.repeat(20);
    const POOL = '0x' + '65'.repeat(32);
    const POOL2 = '0x' + '66'.repeat(32);
    const baseTs = 1_800_000_000;
    const NEW_SUP = (2_000_000_000n * ETH).toString();

    const sellSwap = mkSwapLog({
      pm: SHARED_POOL_MANAGER, poolId: POOL, sender: CREATOR,
      a0: 10n * ETH, a1: -(SUP / 10n), liq: 100n * ETH, tick: 151000, block: 3001, ts: baseTs + 5, tx: '0x' + 'aa'.repeat(32),
    });
    const sellTr = mkTransferLog(TOK, CREATOR, SHARED_POOL_MANAGER, SUP / 10n, 3001, baseTs + 5, '0x' + 'aa'.repeat(32));

    const w = createWatch24({
      store, autostart: false, now: () => (baseTs + 10) * 1000, hypePriceUsd: async () => 50,
      head: async () => ({ head: 3005, ts: baseTs + 10 }),
      getLogs: async (f) => {
        const t0 = Array.isArray(f.topics?.[0]) ? f.topics[0] : [f.topics?.[0]];
        if (t0.includes(TRANSFER_TOPIC)) return [sellTr];
        const addrs = (Array.isArray(f.address) ? f.address : [f.address]).map((a) => a.toLowerCase());
        return addrs.includes(SHARED_POOL_MANAGER) ? [sellSwap] : [];
      },
      isContract: async () => false,
      txFrom: async () => CREATOR,
    });
    await store.setState('watch24_last_block', 3000);
    await store.setState('watch24_first_block', 3000);
    await w.init();

    // First registerLaunch fails to save -> token MUST remain dirty so subsequent tick saves it!
    await expect(
      w.registerLaunch({
        token: TOK, symbol: 'CONC', launchpad: 'montra', creator: CREATOR,
        block: 3000, timestamp: baseTs, poolId: POOL, poolManager: SHARED_POOL_MANAGER,
        currency0: '0x' + '0'.repeat(40), currency1: TOK, supply: SUP.toString(), decimals: 18,
      }),
    ).rejects.toThrow(/transient save err/);
    expect(await baseStore.getWatchedToken!(TOK)).toBeNull();

    // Start tick() which pauses inside putTokenEvent, then fire enrichFromReport concurrently with corrected supply + second pool!
    const tickP = w.tick();
    await putEventReached;
    const enrichRep: ScanReport = {
      token: {
        address: TOK, name: 'CONC', symbol: 'CONC', launchpad: 'montra', createdBlock: 3000,
        supply: NEW_SUP, decimals: 18,
        otherPools: [{ poolId: POOL2, poolManager: SHARED_POOL_MANAGER, currency0: '0x' + '0'.repeat(40), currency1: TOK, createdBlock: 3001, hook: '0x' + '0'.repeat(40), initTxHash: '0x' + '11'.repeat(32) }],
      },
      score: 30, band: 'low', scoreVersion: CURRENT_SCORE_VERSION, reportHash: 'hc',
      checks: CHECK_IDS.map((id) => ({ id, level: 'low', value: 'ok', evidence: [] })),
      scannedAt: new Date().toISOString(), durationMs: 100,
    };
    const enrichP = w.enrichFromReport(enrichRep);
    releasePutEvent();
    await Promise.all([tickP, enrichP]);

    const saved = await baseStore.getWatchedToken!(TOK);
    expect(saved).not.toBeNull();
    const st = JSON.parse(saved!.stateJson);
    // Corrected supply AND second pool MUST survive (not overwritten by w.state = draft!)
    expect(st.supply).toBe(NEW_SUP);
    expect(st.pools.some((p: any) => p.poolId === POOL2)).toBe(true);
  });

  it('L45.6: groupTimelineEvents sums real sell counts (not row counts) when split-sell rows have data.sells > 1', () => {
    const TOK = '0x' + '56'.repeat(20);
    const t0 = 1_800_000_000;
    // 5 rows, of which 2 rows were "across 2 sells" -> 7 real sells total!
    const evs: TokenEvent[] = [
      { eventKey: 'k1', token: TOK, type: 'top10_sell', block: 1, txHash: '0x' + '01'.repeat(32), logIndex: 1, eventAt: t0, sentence: 'Top-10 holder 0x1111…1111 sold 1.2% of supply across 2 sells', data: { pct: 1.2, sells: 2, seller: '0x1' } },
      { eventKey: 'k2', token: TOK, type: 'top10_sell', block: 2, txHash: '0x' + '02'.repeat(32), logIndex: 1, eventAt: t0 + 30, sentence: 'Top-10 holder 0x2222…2222 sold 1.1% of supply', data: { pct: 1.1, sells: 1, seller: '0x2' } },
      { eventKey: 'k3', token: TOK, type: 'top10_sell', block: 3, txHash: '0x' + '03'.repeat(32), logIndex: 1, eventAt: t0 + 60, sentence: 'Top-10 holder 0x3333…3333 sold 1.5% of supply across 2 sells', data: { pct: 1.5, sells: 2, seller: '0x3' } },
      { eventKey: 'k4', token: TOK, type: 'top10_sell', block: 4, txHash: '0x' + '04'.repeat(32), logIndex: 1, eventAt: t0 + 90, sentence: 'Top-10 holder 0x4444…4444 sold 1.3% of supply', data: { pct: 1.3, sells: 1, seller: '0x4' } },
      { eventKey: 'k5', token: TOK, type: 'top10_sell', block: 5, txHash: '0x' + '05'.repeat(32), logIndex: 1, eventAt: t0 + 180, sentence: 'Top-10 holder 0x5555…5555 sold 1.3% of supply', data: { pct: 1.3, sells: 1, seller: '0x5' } },
    ];
    const groups = groupTimelineEvents(evs);
    expect(groups).toHaveLength(1);
    // Must say 7 sells (2 + 1 + 2 + 1 + 1), NOT "5 sells"!
    expect(groups[0].sentence).toContain('7 sells by top-10 holders');
    expect(groups[0].sentence).toContain('6.4% of supply');
  });
});
