// @vitest-environment jsdom
// Red-first tests for Letter 57 (4 Must-Fixes + 3 Small fixes).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act, waitFor } from '@testing-library/react';
import { MemoryRouter, useNavigate } from 'react-router-dom';
import { TRANSFER_TOPIC } from '../../src/chain/launchpads';
import { SHARED_POOL_MANAGER, SWAP_TOPIC } from '../../src/chain/poolState';
import { createMemoryStore } from '../../server/db/memoryStore';
import { createWatch24, createForcedRescoreScheduler } from '../../server/engine/watch24';
import { evaluateLiveFromState } from '../../src/scan/checks/live';
import { resetWatchAlertStore, watchAlertStore } from '../../src/watch/eventAlerts';
import { watchStore, resetWatchStore } from '../../src/watch/watchlist';
import { CHECK_IDS, type ScanReport } from '../../src/lib/types';

const hex = (n: number) => '0x' + n.toString(16);
const padAddr = (a: string) => '0x' + a.toLowerCase().replace(/^0x/, '').padStart(64, '0');
const packUint = (v: bigint) => '0x' + v.toString(16).padStart(64, '0');
const packInt = (v: bigint) => '0x' + (v < 0n ? (1n << 256n) + v : v).toString(16).padStart(64, '0');
const sqrtAtTick = (tick: number) => BigInt(Math.round(Math.pow(1.0001, tick / 2) * 2 ** 96));

function makeReport(addr: string, opts: { hasCreatorDump?: boolean; liveCheck?: any } = {}): ScanReport {
  return {
    token: { address: addr, name: 'Test', symbol: 'TST', launchpad: 'montra', createdBlock: 100 },
    score: 65,
    band: 'high',
    scoreVersion: 3,
    forcedHigh: opts.hasCreatorDump
      ? { code: 'creator_first_hour_dump', reason: 'Creator sold 60% of supply within the first hour', txHashes: ['0x' + 'aa'.repeat(32)] }
      : null,
    forcedHighs: opts.hasCreatorDump
      ? [{ code: 'creator_first_hour_dump', reason: 'Creator sold 60% of supply within the first hour', txHashes: ['0x' + 'aa'.repeat(32)] }]
      : [],
    checks: CHECK_IDS.map((id) =>
      id === 'live' && opts.liveCheck
        ? opts.liveCheck
        : { id, level: 'low', value: 'ok', evidence: [] },
    ),
    scannedAt: new Date().toISOString(),
    durationMs: 40,
  };
}

describe('Letter 57 Must-Fixes 1–4 + Small fixes', () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetWatchAlertStore();
    resetWatchStore();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
  });

  it('Fix 1 (rollback safety): saved watched_tokens.state_json keeps ALL 13 C1.1 pool fields including defaults & nulls so fe515d6 reads buys/sells identically', async () => {
    const store = createMemoryStore();
    const TOK = '0x' + '1a'.repeat(20);
    const CREATOR = '0x' + '1b'.repeat(20);
    const POOL_ID = '0x' + '1c'.repeat(32);
    const t0 = 1_800_000_000;

    const w = createWatch24({
      store, autostart: false, now: () => (t0 + 10) * 1000, hypePriceUsd: async () => 60,
      head: async () => ({ head: 100, ts: t0 + 10 }),
      getLogs: async () => [],
      isContract: async () => false,
      txFrom: async () => CREATOR,
    });
    await store.setState('watch24_last_block', 99);
    await store.setState('watch24_first_block', 100);
    await w.init();
    await w.registerLaunch({
      token: TOK, symbol: 'RB1', launchpad: 'montra', creator: CREATOR,
      block: 100, timestamp: t0, poolId: POOL_ID, poolManager: SHARED_POOL_MANAGER,
      currency0: '0x' + '0'.repeat(40), currency1: TOK,
      supply: (1_000_000_000n * 10n ** 18n).toString(), decimals: 18,
    });

    const row = await store.getWatchedToken!(TOK);
    expect(row).not.toBeNull();
    const parsed = JSON.parse(row!.stateJson);
    expect(parsed.pools).toHaveLength(1);
    const p = parsed.pools[0];
    // Every single one of the 13 C1.1 WatchedPoolState keys MUST be present in the persisted JSON!
    const requiredKeys = [
      'poolId', 'poolManager', 'currency0', 'currency1', 'tokenIs1',
      'quoteDecimals', 'quoteIsUsdStable', 'quoteHuman', 'activeLiq',
      'sqrtPriceX96', 'lastTick', 'lastFeePpm', 'isPrimary',
    ];
    for (const k of requiredKeys) {
      expect(Object.prototype.hasOwnProperty.call(p, k), `missing C1.1 pool field "${k}"`).toBe(true);
    }
    expect(p.tokenIs1).toBe(true);
    expect(p.quoteDecimals).toBe(18);
    expect(p.quoteIsUsdStable).toBe(false);
    expect(p.currency0).toBe('0x' + '0'.repeat(40));
    expect(p.currency1).toBe(TOK);
    expect(p.isPrimary).toBe(true);
    expect(p.lastTick).toBeNull();
    expect(p.lastFeePpm).toBeNull();
    expect(/^\d+$/.test(p.activeLiq)).toBe(true);
    expect(/^\d+$/.test(p.sqrtPriceX96)).toBe(true);
  });

  it('Fix 2 (Toasts): alert toast auto-dismiss timer and hidden-tab waiting event survive a route change (/live -> /docs)', async () => {
    vi.useFakeTimers();
    const TOK = '0x' + '2a'.repeat(20);
    const nowSec = Math.floor(Date.now() / 1000);
    watchStore().add(TOK, 'NAV', 10);
    const wlRaw = JSON.parse(window.localStorage.getItem('aletheia.watch.v1')!);
    wlRaw[0].added = (nowSec - 600) * 1000;
    window.localStorage.setItem('aletheia.watch.v1', JSON.stringify(wlRaw));
    resetWatchStore();

    (globalThis as any).IntersectionObserver = class { observe() {} disconnect() {} };
    const { api } = await import('../../src/api/client');
    const { engineWs } = await import('../../src/api/ws');
    const { Toasts } = await import('../../src/components/Toasts');
    vi.spyOn(api, 'watchedEvents').mockResolvedValue({ items: [] });
    let wsHandler: ((ev: any) => void) | null = null;
    vi.spyOn(engineWs, 'subscribe').mockImplementation((fn) => { wsHandler = fn; return () => { wsHandler = null; }; });
    vi.spyOn(engineWs, 'onOpen').mockImplementation(() => () => {});

    let navFn!: (to: string) => void;
    function NavHelper() {
      navFn = useNavigate();
      return null;
    }

    const view = render(
      <MemoryRouter initialEntries={['/live']}>
        <NavHelper />
        <Toasts />
      </MemoryRouter>,
    );

    // 1) Visible tab receives toast on /live, then navigates to /docs -> toast MUST still auto-dismiss!
    act(() => {
      wsHandler?.({
        type: 'event', address: TOK, symbol: 'NAV', creator: null, score: 80, band: 'high', scoreVersion: 3,
        event: { eventKey: 'nav-toast-1', token: TOK, type: 'died', block: 50, txHash: '0x' + '11'.repeat(32), logIndex: 1, eventAt: nowSec, sentence: 'Pool emptied', data: {} },
      });
    });
    expect(watchAlertStore().activeToasts).toHaveLength(1);

    act(() => { navFn('/docs'); });
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(watchAlertStore().activeToasts).toHaveLength(0);

    // 2) Hidden tab receives event on /docs, then navigates back to /live before 2s defer fires -> event MUST NOT be lost!
    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    act(() => {
      wsHandler?.({
        type: 'event', address: TOK, symbol: 'NAV', creator: null, score: 80, band: 'high', scoreVersion: 3,
        event: { eventKey: 'nav-hidden-2', token: TOK, type: 'creator_sell', block: 51, txHash: '0x' + '22'.repeat(32), logIndex: 1, eventAt: nowSec + 200, sentence: 'Creator sold 12% of supply', data: { pct: 12 } },
      });
    });
    act(() => { vi.advanceTimersByTime(500); });
    act(() => { navFn('/live'); });
    act(() => { vi.advanceTimersByTime(2500); });
    expect(watchAlertStore().items.some((x) => x.eventKey === 'nav-hidden-2')).toBe(true);

    view.unmount();
  });

  it('Fix 3 (Watchlist after 24 h): old snapshot liquidity/creator alerts are suppressed ONLY while 24 h watch is actively running (via watchUntil, not check text)', async () => {
    const TOK = '0x' + '3a'.repeat(20);
    const t0 = 1_800_000_000;
    const watchUntil = t0 + 86_400;

    // 1) Active watch (2 h after launch): watchUntil MUST be present on live check and > nowSec
    const activeRes = evaluateLiveFromState(
      { watchedFromLaunch: true, createdAt: t0, watchUntil, stateJson: '{}' },
      [],
      t0 + 7_200,
    );
    expect((activeRes.check as any).watchUntil).toBe(watchUntil);

    // 2) Finished 24 h watch (25 h after launch) WITH events on day 1 AND clean:
    const finishedClean = evaluateLiveFromState(
      { watchedFromLaunch: true, createdAt: t0, watchUntil, stateJson: '{}' },
      [],
      t0 + 90_000,
    );
    const finishedEvent = evaluateLiveFromState(
      { watchedFromLaunch: true, createdAt: t0, watchUntil, stateJson: '{}' },
      [{ eventKey: 'k1', token: TOK, type: 'creator_sell', block: 120, txHash: '0x' + '33'.repeat(32), logIndex: 1, eventAt: t0 + 500, sentence: 'Creator sold 15% of supply', data: { pct: 15 } }],
      t0 + 90_000,
    );
    // 3) Gap-stopped during 24 h window: watch is NOT running (watchUntil must be undefined/null)
    const gapStopped = evaluateLiveFromState(
      { watchedFromLaunch: true, createdAt: t0, watchUntil, stateJson: JSON.stringify({ gapStopped: { fromBlock: 10, toBlock: 20, reason: 'gap' } }) },
      [],
      t0 + 7_200,
    );
    expect((gapStopped.check as any).watchUntil).toBeUndefined();

    // Verify helper isLiveWatchRunning from alerts/Watchlist uses watchUntil vs current time (NOT check text!)
    const { isLiveWatchRunning } = (await import('../../src/watch/alerts')) as any;
    expect(typeof isLiveWatchRunning).toBe('function');
    expect(isLiveWatchRunning(makeReport(TOK, { liveCheck: activeRes.check }), t0 + 7_200)).toBe(true);
    expect(isLiveWatchRunning(makeReport(TOK, { liveCheck: finishedClean.check }), t0 + 90_000)).toBe(false);
    expect(isLiveWatchRunning(makeReport(TOK, { liveCheck: finishedEvent.check }), t0 + 90_000)).toBe(false);
    expect(isLiveWatchRunning(makeReport(TOK, { liveCheck: gapStopped.check }), t0 + 7_200)).toBe(false);
  });

  it('Fix 4 (catch-up pruning): catching up old blocks after a 2 h outage MUST NOT wipe creator1hSoldWei, 60-min top10Sells, or 5-min wash recentBuys between ranges or on enrichFromReport', async () => {
    const store = createMemoryStore();
    const TOK = '0x' + '4a'.repeat(20);
    const CREATOR = '0x' + '4c'.repeat(20);
    const TOP10 = '0x' + '4d'.repeat(20);
    const TRADER = '0x' + '4e'.repeat(20);
    const POOL_ID = '0x' + '4f'.repeat(32);
    const SUP = 1_000_000_000n * 10n ** 18n;
    const t0 = 1_800_000_000;
    const wallClockSec = t0 + 7_200; // 2 hours AFTER launch!

    const sell30Wei = (300_000_000n * 10n ** 18n); // 30% of supply
    const top10Wei = (6_000_000n * 10n ** 18n);    // 0.6% of supply (2 sells = 1.2% > 1%)
    const washWei = (5_000_000n * 10n ** 18n);     // 0.5% of supply

    const mkSwap = (blk: number, ts: number, tx: string, logIdx: number, sender: string, tokDelta: bigint, qDelta: bigint) => ({
      address: SHARED_POOL_MANAGER,
      topics: [SWAP_TOPIC, POOL_ID, padAddr(sender)],
      data: '0x' + [packInt(qDelta), packInt(tokDelta), packUint(sqrtAtTick(150000)), packUint(100n * 10n ** 18n), packInt(150000n), packUint(10000n)].map((x) => x.slice(2)).join(''),
      blockNumber: hex(blk), blockTimestamp: hex(ts), transactionHash: tx, logIndex: hex(logIdx),
    });
    const mkTr = (blk: number, ts: number, tx: string, logIdx: number, from: string, to: string, val: bigint) => ({
      address: TOK, topics: [TRANSFER_TOPIC, padAddr(from), padAddr(to)],
      data: packUint(val), blockNumber: hex(blk), blockTimestamp: hex(ts), transactionHash: tx, logIndex: hex(logIdx),
    });

    const txTopBuy = '0x' + 'a0'.repeat(32);
    const txCr1 = '0x' + 'a1'.repeat(32);
    const txT1 = '0x' + 'a2'.repeat(32);
    const txBuy = '0x' + 'a3'.repeat(32);
    const txCr2 = '0x' + 'b1'.repeat(32);
    const txT2 = '0x' + 'b2'.repeat(32);
    const txSell = '0x' + 'b3'.repeat(32);
    const top10BuyWei = 50_000_000n * 10n ** 18n; // 5% of supply -> real live top-10 holder!

    // Range 1 (blocks 100..199, ts = t0 + 50..600): TOP10 buys 5%, creator sells 30%, top10 sells 0.6%, trader buys 0.5%
    // Range 2 (blocks 200..299, ts = t0 + 700..800): trader sells back 0.5% (+100s), top10 sells 0.6%, creator sells 30%
    const swaps = [
      mkSwap(105, t0 + 50, txTopBuy, 2, TOP10, top10BuyWei, -5n * 10n ** 18n),
      mkSwap(110, t0 + 600, txCr1, 2, CREATOR, -sell30Wei, 10n * 10n ** 18n),
      mkSwap(115, t0 + 600, txT1, 2, TOP10, -top10Wei, 1n * 10n ** 18n),
      mkSwap(120, t0 + 600, txBuy, 2, TRADER, washWei, -1n * 10n ** 18n),
      mkSwap(210, t0 + 700, txSell, 2, TRADER, -washWei, 1n * 10n ** 18n),
      mkSwap(215, t0 + 800, txT2, 2, TOP10, -top10Wei, 1n * 10n ** 18n),
      mkSwap(220, t0 + 800, txCr2, 2, CREATOR, -sell30Wei, 10n * 10n ** 18n),
    ];
    const transfers = [
      mkTr(105, t0 + 50, txTopBuy, 1, SHARED_POOL_MANAGER, TOP10, top10BuyWei),
      mkTr(110, t0 + 600, txCr1, 1, CREATOR, SHARED_POOL_MANAGER, sell30Wei),
      mkTr(115, t0 + 600, txT1, 1, TOP10, SHARED_POOL_MANAGER, top10Wei),
      mkTr(120, t0 + 600, txBuy, 1, SHARED_POOL_MANAGER, TRADER, washWei),
      mkTr(210, t0 + 700, txSell, 1, TRADER, SHARED_POOL_MANAGER, washWei),
      mkTr(215, t0 + 800, txT2, 1, TOP10, SHARED_POOL_MANAGER, top10Wei),
      mkTr(220, t0 + 800, txCr2, 1, CREATOR, SHARED_POOL_MANAGER, sell30Wei),
    ];
    const txFromMap: Record<string, string> = {
      [txTopBuy]: TOP10, [txCr1]: CREATOR, [txT1]: TOP10, [txBuy]: TRADER,
      [txSell]: TRADER, [txT2]: TOP10, [txCr2]: CREATOR,
    };

    const forcedFired: any[] = [];
    const w = createWatch24({
      store, autostart: false, maxSpan: 100,
      now: () => wallClockSec * 1000,
      hypePriceUsd: async () => 60,
      head: async () => ({ head: 5000, ts: wallClockSec }),
      getLogs: async (f: any) => {
        const t0Topic = Array.isArray(f.topics?.[0]) ? f.topics[0] : [f.topics?.[0]];
        const src = t0Topic.includes(TRANSFER_TOPIC) ? transfers : swaps;
        return src.filter((l) => {
          const b = parseInt(l.blockNumber, 16);
          return b >= f.fromBlock && b <= f.toBlock;
        });
      },
      isContract: async () => false,
      txFrom: async (h) => txFromMap[h.toLowerCase()] ?? CREATOR,
      onCreatorFirstHourDump: (info) => { forcedFired.push(info); },
    });
    await store.setState('watch24_last_block', 99);
    await store.setState('watch24_first_block', 100);
    await w.init();
    await w.registerLaunch({
      token: TOK, symbol: 'CATCH', launchpad: 'montra', creator: CREATOR,
      block: 100, timestamp: t0, poolId: POOL_ID, poolManager: SHARED_POOL_MANAGER,
      currency0: '0x' + '0'.repeat(40), currency1: TOK, supply: SUP.toString(), decimals: 18,
    });
    // Tick 1: processes Range 1 (blocks 100..199, ts = t0 + 50..600) while wall clock is t0 + 7200!
    await w.tick();
    // Simulate a visitor scan calling enrichFromReport (dirtying symbol -> triggers persistWatchedToken!) between catch-up ranges!
    const enrichRep = makeReport(TOK);
    enrichRep.token!.symbol = 'CATCH2';
    await w.enrichFromReport(enrichRep);
    // Tick 2: processes Range 2 (blocks 200..299, ts = t0 + 700..1200)
    await w.tick();

    const row = await store.getWatchedToken!(TOK);
    const st = JSON.parse(row!.stateJson);
    const evs = await store.getTokenEvents!(TOK, 50);

    // 1) First-hour creator sum MUST survive Range 1 -> Range 2 (30% + 30% = 60% -> Forced HIGH!)
    expect(st.creator1hSoldPct).toBeCloseTo(60, 1);
    expect(st.creator1hForcedFired).toBe(true);
    expect(forcedFired).toHaveLength(1);
    // 2) 60-min top10_sell split window MUST survive (0.6% + 0.6% = 1.2% > 1% -> top10_sell event!)
    expect(evs.some((e) => e.type === 'top10_sell')).toBe(true);
    // 3) 5-min wash round-trip MUST survive (buy at t0+600 -> sell at t0+700 -> recorded in roundTrips!)
    expect((st.roundTrips ?? []).length).toBeGreaterThanOrEqual(1);
  });

  it('Small #1 (Watchlist tall card): card taller than 4x viewport marks alerts read when >= 150 px is visible even though intersectionRatio < 0.25', async () => {
    vi.useFakeTimers();
    const TOK = '0x' + '5a'.repeat(20);
    const nowSec = Math.floor(Date.now() / 1000);
    watchAlertStore().ingest(
      { eventKey: 'tall-1', token: TOK, symbol: 'TALL', type: 'died', block: 10, txHash: '0x' + '55'.repeat(32), logIndex: 1, eventAt: nowSec, sentence: 'Pool emptied', data: {}, score: null, band: null },
      { addedAtMs: (nowSec - 60) * 1000, isWatchedToken: true, silent: true },
    );

    let ioCb: ((entries: any[]) => void) | null = null;
    let ioOpts: any = null;
    (globalThis as any).IntersectionObserver = class {
      constructor(cb: any, opts: any) { ioCb = cb; ioOpts = opts; }
      observe() {}
      disconnect() {}
    };

    const { Watchlist } = await import('../../src/components/Watchlist');
    const { unmount } = render(<MemoryRouter><Watchlist /></MemoryRouter>);

    // Threshold must not be a single 0.25 scalar (must include small thresholds so tall cards trigger!)
    expect(Array.isArray(ioOpts?.threshold)).toBe(true);

    // Only 40 px visible on a 1500 px card -> still NOT read!
    act(() => { ioCb?.([{ isIntersecting: true, intersectionRatio: 0.03, intersectionRect: { height: 40 }, boundingClientRect: { height: 1500 } }]); });
    act(() => { vi.advanceTimersByTime(1200); });
    expect(watchAlertStore().unreadCount).toBe(1);

    // 180 px visible on a 1500 px tall card (ratio = 0.12 < 0.25!) -> MUST mark read after 1 s!
    act(() => { ioCb?.([{ isIntersecting: true, intersectionRatio: 0.12, intersectionRect: { height: 180 }, boundingClientRect: { height: 1500 } }]); });
    act(() => { vi.advanceTimersByTime(1100); });
    expect(watchAlertStore().unreadCount).toBe(0);
    unmount();
  });

  it('Small #2 & #3: forced re-score scheduler retries after sweep re-enqueue AND onCleared returns false when DB snapshot save fails (keeps retrying)', async () => {
    const TOK = '0x' + '6a'.repeat(20);
    let mode: 'fail' | 'dbFail' | 'ok' = 'fail';
    let clearedCount = 0;
    const sched = createForcedRescoreScheduler({
      requestAuto: async (a) => {
        if (mode === 'fail') throw new Error('rpc down');
        return makeReport(a, { hasCreatorDump: true });
      },
      onCleared: async () => {
        if (mode === 'dbFail') throw new Error('db write failed');
        clearedCount++;
      },
      retryDelaysMs: [10],
    });

    // 1) All attempts fail during outage -> scheduler records failed and drops from active pending
    sched.enqueue(TOK);
    await waitFor(() => expect(sched.stats().failed).toBe(1), { timeout: 1000 });
    expect(clearedCount).toBe(0);

    // 2) Periodic 10-min sweep re-enqueues open token from DB; scan works, but DB snapshot save fails -> MUST NOT mark done!
    mode = 'dbFail';
    sched.enqueue(TOK);
    await waitFor(() => expect(sched.stats().failed).toBe(2), { timeout: 1000 });
    expect(clearedCount).toBe(0);

    // 3) Next sweep succeeds on both scan and DB snapshot save -> clears flag!
    mode = 'ok';
    sched.enqueue(TOK);
    await waitFor(() => expect(clearedCount).toBe(1), { timeout: 1000 });
    sched.stop();
  });
});
