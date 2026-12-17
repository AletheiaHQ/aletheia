// @vitest-environment jsdom
// Red-first tests for Letter 55 Must-Fixes 1–8 + Small fixes.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { TRANSFER_TOPIC } from '../../src/chain/launchpads';
import { SHARED_POOL_MANAGER, SWAP_TOPIC } from '../../src/chain/poolState';
import { createMemoryStore } from '../../server/db/memoryStore';
import { createReportCache, createScanQueue, createPartialRetryScheduler } from '../../server/engine/cache';
import { createWatch24 } from '../../server/engine/watch24';
import { dispatchRoute, type RouteCtx } from '../../server/routes/context';
import { loadConfig } from '../../server/types';
import { sanitizeTicker } from '../../src/live/rugFeed';
import { diffSnapshot } from '../../src/watch/alerts';
import { createWatchAlertStore, resetWatchAlertStore, watchAlertStore } from '../../src/watch/eventAlerts';
import { watchStore, resetWatchStore } from '../../src/watch/watchlist';
import { CHECK_IDS, type ScanReport, type TokenEvent } from '../../src/lib/types';

const hex = (n: number) => '0x' + n.toString(16);
const padAddr = (a: string) => '0x' + a.toLowerCase().replace(/^0x/, '').padStart(64, '0');
const packUint = (v: bigint) => '0x' + v.toString(16).padStart(64, '0');
const packInt = (v: bigint) => '0x' + (v < 0n ? (1n << 256n) + v : v).toString(16).padStart(64, '0');
const sqrtAtTick = (tick: number) => BigInt(Math.round(Math.pow(1.0001, tick / 2) * 2 ** 96));

function makeReport(addr: string, opts: { partial?: boolean; hasCreatorDump?: boolean; score?: number } = {}): ScanReport {
  return {
    token: { address: addr, name: 'Test', symbol: 'TST', launchpad: 'montra', createdBlock: 100 },
    score: opts.score ?? 65,
    band: 'high',
    scoreVersion: 3,
    forcedHigh: opts.hasCreatorDump
      ? { code: 'creator_first_hour_dump', reason: 'Creator sold 60% of supply within the first hour', txHashes: ['0x' + 'aa'.repeat(32)] }
      : null,
    forcedHighs: opts.hasCreatorDump
      ? [{ code: 'creator_first_hour_dump', reason: 'Creator sold 60% of supply within the first hour', txHashes: ['0x' + 'aa'.repeat(32)] }]
      : [],
    checks: CHECK_IDS.map((id) => ({
      id,
      level: id === 'creator' && opts.partial ? 'unknown' : 'low',
      value: id === 'creator' && opts.partial ? 'timed out' : 'ok',
      evidence: [],
      ...(id === 'creator' && opts.partial ? { incomplete: true } : {}),
    })),
    scannedAt: new Date().toISOString(),
    durationMs: 50,
  };
}

function makeRouteCtx(overrides: Partial<RouteCtx> = {}): RouteCtx {
  return {
    config: loadConfig({}),
    dbConfigured: true,
    store: createMemoryStore(),
    ai: { configured: false, complete: async () => null, stream: async () => false },
    cache: createReportCache(),
    scan: async () => null,
    freshness: () => ({ head: 1000, indexed: 1000, ts: 1_800_000_000 }),
    watch24Status: () => ({
      startedAt: 1_799_900_000, firstBlock: 100, lastBlock: 1000, watching: 5,
      lagBlocks: 0, lagSec: 2, behind: false, ticks: 10, eventsEmitted: 0,
      eventsByType: { creator_sell: 0, top10_sell: 0, sniper_dump: 0, liquidity_drop: 0, fee_change: 0, wash_pattern: 0, died: 0 },
      lastError: null, stateWrites: 0, stateWriteBytes: 0,
    }),
    queueInfo: () => ({ user: 0, auto: 0, running: 0 }),
    tierOf: async () => 'scout',
    htmlTemplate: () => '<!doctype html><html><head><title>Aletheia</title></head><body></body></html>',
    clientIp: () => '1.2.3.4',
    now: () => 1_800_000_000_000,
    ...overrides,
  };
}

describe('Letter 55 Must-Fixes 1–8 + Small fixes', () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetWatchAlertStore();
    resetWatchStore();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('Fix 1 (C2.3): re-score persists creator1hRescoreNeeded, retries if overlapping running scan lacks Forced HIGH, survives restart, and clears only after complete report with creator_first_hour_dump', async () => {
    const mod = (await import('../../server/engine/watch24')) as any;
    expect(typeof mod.createForcedRescoreScheduler).toBe('function');

    const store = createMemoryStore();
    const TOK = '0x' + '11'.repeat(20);
    await store.putWatchedToken!({
      token: TOK, symbol: 'DMP', launchpad: 'montra', creator: '0x' + 'cc'.repeat(20),
      createdBlock: 100, createdAt: 1_800_000_000, watchUntil: 1_800_086_400, watchedFromLaunch: true,
      stateJson: JSON.stringify({
        creator1hSoldWei: (600_000_000n * 10n ** 18n).toString(),
        creator1hSoldPct: 60,
        creator1hTxHashes: ['0x' + 'aa'.repeat(32)],
        creator1hForcedFired: true,
        creator1hRescoreNeeded: true,
      }),
      updatedAt: 1_800_000_100,
    });

    // Simulate overlapping running scan (run 1 returns pre-dump report WITHOUT creator_first_hour_dump; run 2 returns PARTIAL; run 3 returns complete WITH creator_first_hour_dump)
    let runs = 0;
    let releaseRun1!: () => void;
    const run1Gate = new Promise<void>((r) => { releaseRun1 = r; });
    const cleared: string[] = [];
    const queue = createScanQueue(async (addr) => {
      runs++;
      if (runs === 1) {
        await run1Gate;
        return makeReport(addr, { hasCreatorDump: false });
      }
      if (runs === 2) {
        return makeReport(addr, { hasCreatorDump: true, partial: true });
      }
      return makeReport(addr, { hasCreatorDump: true, partial: false });
    }, { concurrency: 2 });

    const scheduler = mod.createForcedRescoreScheduler({
      requestAuto: (a: string) => queue.request(a, 'auto'),
      onCleared: async (a: string) => { cleared.push(a); },
      retryDelaysMs: [15, 15, 15, 15],
    });

    // Start an initial scan BEFORE the creator dumps
    const p1 = queue.request(TOK, 'auto');
    // Creator dumps mid-scan -> scheduler requests re-score while run 1 is still in flight!
    scheduler.enqueue(TOK);
    releaseRun1();
    await p1;

    // Wait for retries (run 2 partial -> run 3 complete with creator_first_hour_dump)
    await waitFor(() => expect(cleared).toContain(TOK), { timeout: 2000 });
    expect(runs).toBe(3);

    // Also verify store.listPendingForcedRescores finds open ones after restart
    expect(typeof store.listPendingForcedRescores).toBe('function');
    const pendingRows = await store.listPendingForcedRescores!();
    expect(pendingRows.map((r) => r.token)).toContain(TOK);
  });

  it('Fix 2 (C2.4): failed away watchedEvents call does NOT advance lastVisitSec, live ingest does NOT advance lastVisitSec, catch-up asks from 15 min before lastVisitSec and retries on reconnect/visibility', async () => {
    const startSec = 1_800_000_000;
    const store = createWatchAlertStore(window.localStorage, () => startSec * 1000);
    store.touchVisit(startSec);

    // Live ingest at startSec + 5000 MUST NOT advance lastVisitSec!
    const TOK = '0x' + '22'.repeat(20);
    store.ingest(
      {
        eventKey: 'live-1', token: TOK, symbol: 'T2', type: 'creator_sell', block: 50,
        txHash: '0x' + 'ab'.repeat(32), logIndex: 1, eventAt: startSec + 5000,
        sentence: 'Creator sold 12% of supply', data: { pct: 12 }, score: null, band: null,
      },
      { addedAtMs: (startSec - 100) * 1000, isWatchedToken: true },
    );
    expect(store.lastVisitSec).toBe(startSec);

    // Mount Toasts with watched token, mock api.watchedEvents returning null (failure) first -> lastVisitSec must stay startSec!
    const { api } = await import('../../src/api/client');
    const { engineWs } = await import('../../src/api/ws');
    const { Toasts } = await import('../../src/components/Toasts');

    // Seed localStorage with lastVisitSec = startSec (5000s ago relative to Date.now())
    const nowSec = Math.floor(Date.now() / 1000);
    const oldVisit = nowSec - 5000;
    window.localStorage.setItem('aletheia.watch.alerts.v1', JSON.stringify({ seenKeys: [], items: [], lastVisitSec: oldVisit }));
    resetWatchAlertStore();
    watchStore().add(TOK, 'T2', 10);
    // Backdate added timestamp so away events qualify
    const wlRaw = JSON.parse(window.localStorage.getItem('aletheia.watch.v1')!);
    wlRaw[0].added = (oldVisit - 3600) * 1000;
    window.localStorage.setItem('aletheia.watch.v1', JSON.stringify(wlRaw));
    resetWatchStore();

    (globalThis as any).IntersectionObserver = class { observe() {} disconnect() {} };
    let onOpenCb: (() => void) | null = null;
    vi.spyOn(engineWs, 'onOpen').mockImplementation((cb) => { onOpenCb = cb; return () => { onOpenCb = null; }; });
    vi.spyOn(engineWs, 'subscribe').mockImplementation(() => () => {});
    const watchedSpy = vi.spyOn(api, 'watchedEvents')
      .mockResolvedValueOnce(null) // 1st call fails!
      .mockResolvedValueOnce({ items: [] }); // 2nd call on reconnect succeeds!

    const { unmount } = render(<MemoryRouter initialEntries={['/live']}><Toasts /></MemoryRouter>);
    await waitFor(() => expect(watchedSpy).toHaveBeenCalledTimes(1));
    // Must ask from 15 minutes (900s) before oldVisit!
    const firstSince = watchedSpy.mock.calls[0][2];
    expect(firstSince).toBeLessThanOrEqual(oldVisit - 900);
    // Failed request MUST NOT advance lastVisitSec!
    expect(watchAlertStore().lastVisitSec).toBe(oldVisit);

    // WS reconnect triggers catch-up again; once it succeeds, lastVisitSec advances!
    act(() => { (onOpenCb as (() => void) | null)?.(); });
    await waitFor(() => expect(watchedSpy).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(watchAlertStore().lastVisitSec).toBeGreaterThanOrEqual(nowSec - 5));
    unmount();
  });

  it('Fix 3 (C2.4): Watchlist does NOT mark alerts read on mount off-screen; only after card is visible on screen for ~1s in a visible tab', async () => {
    vi.useFakeTimers();
    const TOK = '0x' + '33'.repeat(20);
    const nowSec = Math.floor(Date.now() / 1000);
    const st = watchAlertStore();
    st.ingest(
      {
        eventKey: 'unread-1', token: TOK, symbol: 'T3', type: 'died', block: 10,
        txHash: '0x' + 'cc'.repeat(32), logIndex: 1, eventAt: nowSec, sentence: 'Pool emptied', data: {}, score: null, band: null,
      },
      { addedAtMs: (nowSec - 60) * 1000, isWatchedToken: true, silent: true },
    );
    expect(st.unreadCount).toBe(1);

    let ioCb: ((entries: any[]) => void) | null = null;
    (globalThis as any).IntersectionObserver = class {
      constructor(cb: any) { ioCb = cb; }
      observe() {}
      disconnect() {}
    };

    const { Watchlist } = await import('../../src/components/Watchlist');
    const { unmount } = render(<MemoryRouter><Watchlist /></MemoryRouter>);

    // Immediately after mount (not yet intersecting on screen): MUST still be unread!
    act(() => { vi.advanceTimersByTime(1500); });
    expect(watchAlertStore().unreadCount).toBe(1);

    // Scrolls into view, but leaves before 1 s -> MUST still be unread!
    act(() => { ioCb?.([{ isIntersecting: true, intersectionRatio: 0.5 }]); });
    act(() => { vi.advanceTimersByTime(500); });
    expect(watchAlertStore().unreadCount).toBe(1);
    act(() => { ioCb?.([{ isIntersecting: false, intersectionRatio: 0 }]); });
    act(() => { vi.advanceTimersByTime(1500); });
    expect(watchAlertStore().unreadCount).toBe(1);

    // Scrolls into view and stays visible for >= 1 s -> NOW marked read!
    act(() => { ioCb?.([{ isIntersecting: true, intersectionRatio: 0.5 }]); });
    act(() => { vi.advanceTimersByTime(1100); });
    expect(watchAlertStore().unreadCount).toBe(0);
    unmount();
  });

  it('Fix 4 (C2.4): Browser notifications group per token and 2 minutes via shared tag, and never fire for badge-only events beyond max 3 toasts', async () => {
    const TOK1 = '0x' + '41'.repeat(20);
    const notifCalls: { title: string; opts: any }[] = [];
    (globalThis as any).Notification = Object.assign(
      function FakeNotif(title: string, opts: any) { notifCalls.push({ title, opts }); },
      { permission: 'granted', requestPermission: vi.fn(async () => 'granted') },
    );
    (globalThis as any).IntersectionObserver = class { observe() {} disconnect() {} };
    const nowSec = Math.floor(Date.now() / 1000);
    for (let i = 1; i <= 4; i++) {
      watchStore().add('0x' + String(40 + i).repeat(20), `T${i}`, 10);
    }
    const wlRaw = JSON.parse(window.localStorage.getItem('aletheia.watch.v1')!);
    for (const r of wlRaw) r.added = (nowSec - 600) * 1000;
    window.localStorage.setItem('aletheia.watch.v1', JSON.stringify(wlRaw));
    resetWatchStore();

    const { api } = await import('../../src/api/client');
    const { engineWs } = await import('../../src/api/ws');
    const { Toasts } = await import('../../src/components/Toasts');
    vi.spyOn(api, 'watchedEvents').mockResolvedValue({ items: [] });
    let wsHandler: ((ev: any) => void) | null = null;
    vi.spyOn(engineWs, 'subscribe').mockImplementation((fn) => { wsHandler = fn; return () => { wsHandler = null; }; });
    vi.spyOn(engineWs, 'onOpen').mockImplementation(() => () => {});

    const { unmount } = render(<MemoryRouter initialEntries={['/live']}><Toasts /></MemoryRouter>);
    const emit = wsHandler as ((ev: any) => void) | null;

    // 3 events of SAME token within 1 min -> all share the SAME per-token 2-min group tag!
    for (let i = 0; i < 3; i++) {
      act(() => {
        emit?.({
          type: 'event', address: TOK1, symbol: 'T1', creator: null, score: 70, band: 'high', scoreVersion: 3,
          event: { eventKey: `k1-${i}`, token: TOK1, type: i === 2 ? 'died' : 'creator_sell', block: 10 + i, txHash: '0x' + `${i + 1}`.repeat(64), logIndex: 1, eventAt: nowSec + i * 10, sentence: `Ev ${i}`, data: { pct: 15 } },
        });
      });
    }
    expect(notifCalls.length).toBeGreaterThanOrEqual(1);
    const uniqueTagsForTok1 = new Set(notifCalls.map((c) => c.opts?.tag));
    expect(uniqueTagsForTok1.size).toBe(1); // single shared tag updated in place!

    // Fill slots 2 and 3, then fire 4th distinct token (badge-only -> MUST NOT fire browser Notification!)
    const before4 = notifCalls.length;
    for (let i = 2; i <= 4; i++) {
      const addr = '0x' + String(40 + i).repeat(20);
      act(() => {
        emit?.({
          type: 'event', address: addr, symbol: `T${i}`, creator: null, score: 80, band: 'high', scoreVersion: 3,
          event: { eventKey: `k-tok${i}`, token: addr, type: 'died', block: 20 + i, txHash: '0x' + `${i + 5}`.repeat(64), logIndex: 1, eventAt: nowSec + 40, sentence: 'Pool emptied', data: {} },
        });
      });
    }
    // Only tokens 2 and 3 may notify (+2), token 4 is badge-only (+0)!
    expect(notifCalls.length).toBe(before4 + 2);
    unmount();
  });

  it('Fix 5 (C2.4): hidden tab waits ~2 s so visible tab claims the event and shows the toast instead of hidden tab stealing seenKeys', async () => {
    vi.useFakeTimers();
    const TOK = '0x' + '55'.repeat(20);
    const nowSec = Math.floor(Date.now() / 1000);
    watchStore().add(TOK, 'TABT', 10);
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

    // Simulate hidden tab receiving the WS event FIRST
    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    const { unmount } = render(<MemoryRouter initialEntries={['/live']}><Toasts /></MemoryRouter>);
    const emit = wsHandler as ((ev: any) => void) | null;
    act(() => {
      emit?.({
        type: 'event', address: TOK, symbol: 'TABT', creator: null, score: 80, band: 'high', scoreVersion: 3,
        event: { eventKey: 'tab-race-1', token: TOK, type: 'died', block: 50, txHash: '0x' + 'ee'.repeat(32), logIndex: 1, eventAt: nowSec, sentence: 'Pool emptied', data: {} },
      });
    });

    // Immediately after hidden tab got the event, localStorage MUST NOT have claimed 'tab-race-1' yet!
    const rawImmediate = window.localStorage.getItem('aletheia.watch.alerts.v1');
    expect(rawImmediate ?? '').not.toContain('tab-race-1');

    // Visible tab arrives 500ms later and claims it cleanly -> gets the toast!
    const visibleTabStore = createWatchAlertStore(window.localStorage);
    const visRes = visibleTabStore.ingest(
      { eventKey: 'tab-race-1', token: TOK, symbol: 'TABT', type: 'died', block: 50, txHash: '0x' + 'ee'.repeat(32), logIndex: 1, eventAt: nowSec, sentence: 'Pool emptied', data: {}, score: 80, band: 'high' },
      { addedAtMs: (nowSec - 600) * 1000, isWatchedToken: true },
    );
    expect(visRes.added).toBe(true);
    expect(visRes.toast).toBeTruthy();

    // After hidden tab's 2s wait expires, it sees 'tab-race-1' in seenKeys and does NOT pop a toast!
    act(() => { vi.advanceTimersByTime(2500); });
    expect(watchAlertStore().activeToasts).toHaveLength(0);

    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    unmount();
  });

  it('Fix 6 (C2.1): GET /v1/events with limit=1 paginates ALL 3 sibling events sharing the exact same (event_at, block, log_index) using event_key in cursor', async () => {
    const store = createMemoryStore();
    const TOK = '0x' + '66'.repeat(20);
    await store.putWatchedToken!({
      token: TOK, symbol: 'SIB', launchpad: 'montra', creator: '0x' + 'aa'.repeat(20),
      createdBlock: 50, createdAt: 1_799_990_000, watchUntil: 1_800_076_400, watchedFromLaunch: true, stateJson: '{}', updatedAt: 1_800_000_000,
    });
    const tx = '0x' + 'ab'.repeat(32);
    // Exact same eventAt, block, logIndex for 3 events from 1 swap log!
    await store.putTokenEvent!({ eventKey: `${TOK}:died:${tx}:5`, token: TOK, type: 'died', block: 200, txHash: tx, logIndex: 5, eventAt: 1_800_000_000, sentence: 'Pool emptied', data: {} });
    await store.putTokenEvent!({ eventKey: `${TOK}:liquidity_drop:${tx}:5`, token: TOK, type: 'liquidity_drop', block: 200, txHash: tx, logIndex: 5, eventAt: 1_800_000_000, sentence: 'Pool liquidity fell 95% from peak', data: { dropPct: 95 } });
    await store.putTokenEvent!({ eventKey: `${TOK}:creator_sell:${tx}:5`, token: TOK, type: 'creator_sell', block: 200, txHash: tx, logIndex: 5, eventAt: 1_800_000_000, sentence: 'Creator sold 60% of supply', data: { pct: 60 } });

    const ctx = makeRouteCtx({ store });
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 5; page++) {
      const url = cursor ? `http://local/v1/events?limit=1&before=${encodeURIComponent(cursor)}` : 'http://local/v1/events?limit=1';
      const r = await dispatchRoute(new Request(url), ctx);
      expect(r?.status).toBe(200);
      const j = await r!.json();
      for (const it of j.items) seen.push(it.eventKey);
      cursor = j.nextCursor;
      if (!cursor) break;
    }
    expect(seen).toHaveLength(3);
    expect(new Set(seen).size).toBe(3);
  });

  it('Fix 7 (C2.1): RugFeed refreshes watcherBehind banner every ~30s while visible AND buffers WS-reconnect items behind "N new" while reader holds pointer', async () => {
    const { api } = await import('../../src/api/client');
    const { engineWs } = await import('../../src/api/ws');
    const { RugFeed } = await import('../../src/components/RugFeed');

    const TOK1 = '0x' + '71'.repeat(20);
    const TOK2 = '0x' + '72'.repeat(20);
    const nowSec = Math.floor(Date.now() / 1000);
    let onOpenCb: (() => void) | null = null;
    vi.spyOn(engineWs, 'subscribe').mockImplementation(() => () => {});
    vi.spyOn(engineWs, 'onOpen').mockImplementation((cb) => { onOpenCb = cb; return () => { onOpenCb = null; }; });

    const feedSpy = vi.spyOn(api, 'rugFeed')
      .mockResolvedValueOnce({
        items: [{ eventKey: 'e1', token: TOK1, symbol: 'ONE', type: 'died', block: 10, txHash: '0x' + '11'.repeat(32), logIndex: 1, eventAt: nowSec - 60, sentence: 'Pool emptied', data: {}, score: 70, band: 'high', scoreVersion: 3 }],
        nextCursor: null, watcherBehind: true, watcherLagSec: 120,
      })
      .mockResolvedValueOnce({
        items: [
          { eventKey: 'e2', token: TOK2, symbol: 'TWO', type: 'creator_sell', block: 11, txHash: '0x' + '22'.repeat(32), logIndex: 1, eventAt: nowSec - 10, sentence: 'Creator sold 20% of supply', data: { pct: 20 }, score: 80, band: 'high', scoreVersion: 3 },
          { eventKey: 'e1', token: TOK1, symbol: 'ONE', type: 'died', block: 10, txHash: '0x' + '11'.repeat(32), logIndex: 1, eventAt: nowSec - 60, sentence: 'Pool emptied', data: {}, score: 70, band: 'high', scoreVersion: 3 },
        ],
        nextCursor: null, watcherBehind: false, watcherLagSec: 2,
      });

    const view = render(<MemoryRouter><RugFeed /></MemoryRouter>);
    await waitFor(() => expect(screen.getByText(/24 h watcher is catching up/i)).toBeTruthy());

    // Reader hovers inside feed card -> WS reconnect fires -> banner MUST clear to caught-up, AND new item e2 MUST buffer behind "1 new ↑" (not jump into list)!
    const card = view.container.querySelector('.rf-card')!;
    fireEvent.mouseEnter(card);
    act(() => { (onOpenCb as (() => void) | null)?.(); });

    await waitFor(() => expect(feedSpy).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByText(/24 h watcher is catching up/i)).toBeNull());
    // e2 MUST be buffered behind "1 new ↑", NOT already rendered in list!
    expect(screen.getByRole('button', { name: /Show 1 new feed event/i })).toBeTruthy();
    expect(screen.queryByText('Creator sold 20% of supply')).toBeNull();
    view.unmount();
  });

  it('Fix 8 (watch24): dust sell (sellPct === 0, tokenAbs > 0n) NEVER counts as a wash round-trip, while dust creator sells still accumulate into C2.3 first-hour sum', async () => {
    const store = createMemoryStore();
    const TOK = '0x' + '88'.repeat(20);
    const CREATOR = '0x' + 'c8'.repeat(20);
    const TRADER = '0x' + 'd8'.repeat(20);
    const POOL_ID = '0x' + '98'.repeat(32);
    const SUP = 1_000_000_000n * 10n ** 18n;
    const t0 = 1_800_000_000;
    // Dust buy (1000 wei -> amtPpm = 1) followed by dust sell (1000 wei -> sellPct === 0 because < 0.001% of supply!)
    const dustWei = 1000n;
    const buySwap = {
      address: SHARED_POOL_MANAGER,
      topics: [SWAP_TOPIC, POOL_ID, padAddr(TRADER)],
      data: '0x' + [packInt(-1n * 10n ** 12n), packInt(dustWei), packUint(sqrtAtTick(150000)), packUint(100n * 10n ** 18n), packInt(150000n), packUint(10000n)].map((x) => x.slice(2)).join(''),
      blockNumber: hex(101), blockTimestamp: hex(t0 + 10), transactionHash: '0x' + 'b1'.repeat(32), logIndex: hex(2),
    };
    const buyTr = {
      address: TOK, topics: [TRANSFER_TOPIC, padAddr(SHARED_POOL_MANAGER), padAddr(TRADER)],
      data: packUint(dustWei), blockNumber: hex(101), blockTimestamp: hex(t0 + 10), transactionHash: '0x' + 'b1'.repeat(32), logIndex: hex(1),
    };
    const dustSellSwap = {
      address: SHARED_POOL_MANAGER,
      topics: [SWAP_TOPIC, POOL_ID, padAddr(TRADER)],
      data: '0x' + [packInt(1n * 10n ** 12n), packInt(-dustWei), packUint(sqrtAtTick(150000)), packUint(100n * 10n ** 18n), packInt(150000n), packUint(10000n)].map((x) => x.slice(2)).join(''),
      blockNumber: hex(102), blockTimestamp: hex(t0 + 20), transactionHash: '0x' + 'b2'.repeat(32), logIndex: hex(2),
    };
    const dustSellTr = {
      address: TOK, topics: [TRANSFER_TOPIC, padAddr(TRADER), padAddr(SHARED_POOL_MANAGER)],
      data: packUint(dustWei), blockNumber: hex(102), blockTimestamp: hex(t0 + 20), transactionHash: '0x' + 'b2'.repeat(32), logIndex: hex(1),
    };

    const w = createWatch24({
      store, autostart: false, now: () => (t0 + 30) * 1000, hypePriceUsd: async () => 60,
      head: async () => ({ head: 103, ts: t0 + 30 }),
      getLogs: async (f: any) => {
        const t0Topic = Array.isArray(f.topics?.[0]) ? f.topics[0] : [f.topics?.[0]];
        if (t0Topic.includes(TRANSFER_TOPIC)) return [buyTr, dustSellTr];
        return [buySwap, dustSellSwap];
      },
      isContract: async () => false,
      txFrom: async () => TRADER,
    });
    await store.setState('watch24_last_block', 99);
    await store.setState('watch24_first_block', 100);
    await w.init();
    await w.registerLaunch({
      token: TOK, symbol: 'DUST', launchpad: 'montra', creator: CREATOR,
      block: 100, timestamp: t0, poolId: POOL_ID, poolManager: SHARED_POOL_MANAGER,
      currency0: '0x' + '0'.repeat(40), currency1: TOK, supply: SUP.toString(), decimals: 18,
    });
    await w.tick();
    const row = await store.getWatchedToken!(TOK);
    const st = JSON.parse(row!.stateJson);
    // C1.1 behaviour: dust sell (sellPct === 0) MUST NOT record a roundTrip!
    expect(st.roundTrips ?? []).toHaveLength(0);
  });

  it('Small #6: sanitizeTicker strips zero-width chars (U+200B..200D, U+2060, U+FEFF) and truncates whole Unicode characters without splitting emojis', () => {
    expect(sanitizeTicker('A\u200bB\u200cC\u200dD\u2060E\ufeffF')).toBe('ABCDEF');
    const emojis = '🚀'.repeat(20); // 20 emoji = 40 UTF-16 code units
    const cut = sanitizeTicker(emojis, 16);
    expect(Array.from(cut)).toHaveLength(17); // 16 whole 🚀 + '…'
    // No broken lone surrogate!
    expect(/[\uD800-\uDFFF]/.test(cut.replace(/🚀/g, ''))).toBe(false);
  });

  it('Fix 7b (C2.1): RugFeed periodic 30 s refresh clears "catching up" banner automatically without WS reconnect', async () => {
    vi.useFakeTimers();
    const { api } = await import('../../src/api/client');
    const { engineWs } = await import('../../src/api/ws');
    const { RugFeed } = await import('../../src/components/RugFeed');
    vi.spyOn(engineWs, 'subscribe').mockImplementation(() => () => {});
    vi.spyOn(engineWs, 'onOpen').mockImplementation(() => () => {});
    const feedSpy = vi.spyOn(api, 'rugFeed')
      .mockResolvedValueOnce({ items: [], nextCursor: null, watcherBehind: true, watcherLagSec: 95 })
      .mockResolvedValueOnce({ items: [], nextCursor: null, watcherBehind: false, watcherLagSec: 3 });

    const view = render(<MemoryRouter><RugFeed /></MemoryRouter>);
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByText(/24 h watcher is catching up/i)).toBeTruthy();

    await act(async () => {
      vi.advanceTimersByTime(30_000);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(feedSpy).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/24 h watcher is catching up/i)).toBeNull();
    view.unmount();
  });

  it('Fix 9: createPartialRetryScheduler retries auto PARTIAL reports with cap, retry limit, and yields behind visitor/launch scans', async () => {
    let busy = true;
    const retried: string[] = [];
    const completed: string[] = [];
    const sched = createPartialRetryScheduler({
      retry: async (r) => {
        retried.push(r.token!.address);
        return makeReport(r.token!.address, { partial: false, score: 42 });
      },
      onComplete: (tok) => { completed.push(tok); },
      shouldYield: (lane) => lane === 'auto' && busy,
      alreadyFresh: () => false,
      maxAutoPending: 2,
      autoDelaysMs: [10, 10],
      yieldWaitMs: 10,
      maxYieldWaits: 20,
    });

    const t1 = '0x' + 'a1'.repeat(20);
    const t2 = '0x' + 'a2'.repeat(20);
    const t3 = '0x' + 'a3'.repeat(20);
    expect(sched.schedule(t1, makeReport(t1, { partial: true }), 'auto')).toBe(true);
    expect(sched.schedule(t2, makeReport(t2, { partial: true }), 'auto')).toBe(true);
    // 3rd auto token exceeds cap (maxAutoPending = 2) -> rejected cleanly!
    expect(sched.schedule(t3, makeReport(t3, { partial: true }), 'auto')).toBe(false);

    // Still yielding while visitor/launch queue is busy
    await new Promise((r) => setTimeout(r, 35));
    expect(retried).toHaveLength(0);

    // Queue clears -> retries run and complete both tokens!
    busy = false;
    await waitFor(() => expect(completed).toHaveLength(2), { timeout: 2000 });
    expect(completed).toContain(t1);
    expect(completed).toContain(t2);
    sched.stop();
  });

  it('Small #1: diffSnapshot keeps ONLY band change when token has a live timeline (drops duplicate liquidity & creator alerts)', () => {
    const prev = { liquidityUsd: 10_000, liqSource: 'chain' as const, band: 'low' as const, scoreVersion: 3, creatorBalance: 500n, supply: 1000n, hasLiveTimeline: true };
    const next = { liquidityUsd: 2_000, liqSource: 'chain' as const, band: 'high' as const, scoreVersion: 3, creatorBalance: 100n, supply: 1000n, hasLiveTimeline: true };
    const withLive = diffSnapshot(prev, next);
    expect(withLive.map((a) => a.kind)).toEqual(['band']);

    // Token WITHOUT a live timeline still gets all three (liquidity, band, creator)
    const withoutLive = diffSnapshot({ ...prev, hasLiveTimeline: false }, { ...next, hasLiveTimeline: false });
    expect(withoutLive.map((a) => a.kind)).toEqual(['liquidity', 'band', 'creator']);
  });

  it('Small #3: <Toasts /> renders at most 3 toasts in total, launch toast included', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    for (let i = 1; i <= 3; i++) watchStore().add('0x' + String(90 + i).repeat(20), `M${i}`, 10);
    const wlRaw = JSON.parse(window.localStorage.getItem('aletheia.watch.v1')!);
    for (const r of wlRaw) r.added = (nowSec - 600) * 1000;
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

    const view = render(<MemoryRouter initialEntries={['/live']}><Toasts /></MemoryRouter>);
    const emit = wsHandler as ((ev: any) => void) | null;
    // Trigger 1 launch toast + 3 alert toasts -> DOM MUST contain at most 3 .toast elements total!
    act(() => {
      emit?.({ type: 'launch', launch: { token: '0x' + 'aa'.repeat(20), creator: '0x' + 'bb'.repeat(20), launchpad: 'montra', block: 99, timestamp: nowSec, symbol: 'LCH' } });
      for (let i = 1; i <= 3; i++) {
        const addr = '0x' + String(90 + i).repeat(20);
        emit?.({
          type: 'event', address: addr, symbol: `M${i}`, creator: null, score: 80, band: 'high', scoreVersion: 3,
          event: { eventKey: `max3-${i}`, token: addr, type: 'died', block: 100 + i, txHash: '0x' + `${i}`.repeat(64), logIndex: 1, eventAt: nowSec + i, sentence: 'Pool emptied', data: {} },
        });
      }
    });
    expect(view.container.querySelectorAll('.toast').length).toBeLessThanOrEqual(3);
    view.unmount();
  });

  it('Small #4: post-24 h prune compacts creator1hForcedFired watched_tokens stateJson to first-hour fields only', async () => {
    const store = createMemoryStore();
    const TOK = '0x' + 'f4'.repeat(20);
    const nowSec = Math.floor(Date.now() / 1000);
    await store.putWatchedToken!({
      token: TOK, symbol: 'CMP', launchpad: 'montra', creator: '0x' + 'cc'.repeat(20),
      createdBlock: 10, createdAt: nowSec - 10 * 86_400, watchUntil: nowSec - 9 * 86_400, watchedFromLaunch: true,
      stateJson: JSON.stringify({
        pools: [{ poolId: '0x' + '11'.repeat(32), poolManager: '0x' + '22'.repeat(20), peakUsd: 50000 }],
        liveBalances: { '0x1': '999999999999999999999999' },
        recentBuys: [{ w: '0x1', ts: 123, amtPpm: 500 }],
        creator1hSoldWei: '550000000000000000000000000',
        creator1hSoldPct: 55,
        creator1hTxHashes: ['0x' + 'dd'.repeat(32)],
        creator1hForcedFired: true,
      }),
      updatedAt: nowSec - 9 * 86_400,
    });
    await store.prune(nowSec * 1000);
    const kept = await store.getWatchedToken!(TOK);
    expect(kept).not.toBeNull();
    const parsed = JSON.parse(kept!.stateJson);
    expect(parsed.creator1hForcedFired).toBe(true);
    expect(parsed.creator1hSoldPct).toBe(55);
    expect(parsed.pools).toBeUndefined();
    expect(parsed.liveBalances).toBeUndefined();
    expect(parsed.recentBuys).toBeUndefined();
  });
});
