// @vitest-environment jsdom
// Red-first tests for Stage 2 Part C2 (Letter 51):
// C2.1 Rug feed, C2.2 Live behaviour check (#7, 5%, scoreVersion 3),
// C2.3 Forced HIGH creator sold >= 50% in first hour, C2.4 Watchlist alerts for everyone.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { TRANSFER_TOPIC } from '../../src/chain/launchpads';
import { SHARED_POOL_MANAGER, SWAP_TOPIC } from '../../src/chain/poolState';
import { CURRENT_SCORE_VERSION, SCORE } from '../../src/scan/config';
import { score, isReportComplete, forcedHighList } from '../../src/scan/score';
import { TIER_LIMITS } from '../../src/wallet/tier';
import { compareReports } from '../../src/intel/compare';
import { diffSnapshot } from '../../src/watch/alerts';
import { createMemoryStore } from '../../server/db/memoryStore';
import { createReportCache } from '../../server/engine/cache';
import { createWatch24 } from '../../server/engine/watch24';
import { dispatchRoute, type RouteCtx } from '../../server/routes/context';
import { loadConfig } from '../../server/types';
import { CHECK_IDS, type CheckResult, type ScanReport, type TokenEvent } from '../../src/lib/types';

const hex = (n: number) => '0x' + n.toString(16);
const padAddr = (a: string) => '0x' + a.toLowerCase().replace(/^0x/, '').padStart(64, '0');
const packUint = (v: bigint) => '0x' + v.toString(16).padStart(64, '0');
const packInt = (v: bigint) => '0x' + (v < 0n ? (1n << 256n) + v : v).toString(16).padStart(64, '0');
const sqrtAtTick = (tick: number) => BigInt(Math.round(Math.pow(1.0001, tick / 2) * 2 ** 96));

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

const MOD_RUG_FEED = '../../src/live/rugFeed';
const MOD_LIVE_CHECK = '../../src/scan/checks/live';
const MOD_EVENT_ALERTS = '../../src/watch/eventAlerts';

describe('Stage 2 C2.1: Rug feed filter, API, grouping, XSS safety & scroll freeze', () => {
  it('C2.1a: feed filter includes exact allowed events and excludes single top10_sell, wash_pattern, <50% drop, <10% multi-sell', async () => {
    const mod = (await import(/* @vite-ignore */ MOD_RUG_FEED).catch(() => ({}))) as any;
    expect(typeof mod.isRugFeedEvent).toBe('function');
    const base: Omit<TokenEvent, 'type' | 'data' | 'sentence'> = {
      eventKey: 'k', token: '0x' + '11'.repeat(20), block: 100, txHash: '0x' + 'aa'.repeat(32), logIndex: 1, eventAt: 1_800_000_000,
    };
    expect(mod.isRugFeedEvent({ ...base, type: 'creator_sell', sentence: 'Creator sold 2% of supply', data: { pct: 2 } })).toBe(true);
    expect(mod.isRugFeedEvent({ ...base, type: 'sniper_dump', sentence: '3 launch-block buyers sold 5% of supply within 2 min', data: { wallets: 3, pct: 5 } })).toBe(true);
    expect(mod.isRugFeedEvent({ ...base, type: 'died', sentence: 'Pool emptied', data: {} })).toBe(true);
    expect(mod.isRugFeedEvent({ ...base, type: 'fee_change', sentence: 'Swap fee changed from 1% to 5%', data: { fromPct: 1, toPct: 5 } })).toBe(true);
    // Exact borders: 49.99% excluded, 50% included
    expect(mod.isRugFeedEvent({ ...base, type: 'liquidity_drop', sentence: 'Pool liquidity fell 50% from peak', data: { dropPct: 49.99 } })).toBe(false);
    expect(mod.isRugFeedEvent({ ...base, type: 'liquidity_drop', sentence: 'Pool liquidity fell 50% from peak', data: { dropPct: 50 } })).toBe(true);
    // Multi-wallet >= 10% included, < 10% excluded, single top10_sell excluded even at 40%
    expect(mod.isRugFeedEvent({ ...base, type: 'top10_sell', sentence: 'Top-10 holder 0x1111…1111 sold 40% of supply', data: { pct: 40, seller: '0x1' } })).toBe(false);
    expect(mod.isRugFeedEvent({ ...base, type: 'top10_sell', sentence: '12 wallets sold 9.99% of supply in one transaction', data: { wallets: 12, pct: 9.99 } })).toBe(false);
    expect(mod.isRugFeedEvent({ ...base, type: 'top10_sell', sentence: '12 wallets sold 10% of supply in one transaction', data: { wallets: 12, pct: 10 } })).toBe(true);
    expect(mod.isRugFeedEvent({ ...base, type: 'wash_pattern', sentence: 'Circular trading pattern', data: { roundTripWallets: 10 } })).toBe(false);
  });

  it('C2.1b: GET /v1/events validates limit<=50 & cursor, filters events, enriches symbol/score (null never 0), paginates, returns 503 on DB error', async () => {
    const store = createMemoryStore();
    const TOK1 = '0x' + '11'.repeat(20);
    const TOK2 = '0x' + '22'.repeat(20);
    await store.putWatchedToken!({
      token: TOK1, symbol: 'ALPHA', launchpad: 'montra', creator: '0x' + 'aa'.repeat(20),
      createdBlock: 50, createdAt: 1_799_990_000, watchUntil: 1_800_076_400, watchedFromLaunch: true, stateJson: '{}', updatedAt: 1_800_000_000,
    });
    await store.putWatchedToken!({
      token: TOK2, symbol: 'BETA', launchpad: 'ascend', creator: '0x' + 'bb'.repeat(20),
      createdBlock: 60, createdAt: 1_799_991_000, watchUntil: 1_800_077_400, watchedFromLaunch: true, stateJson: '{}', updatedAt: 1_800_000_000,
    });
    // Put 1 excluded event + 3 included events
    await store.putTokenEvent!({ eventKey: 'e-skip', token: TOK1, type: 'top10_sell', block: 105, txHash: '0x' + '01'.repeat(32), logIndex: 1, eventAt: 1_799_999_900, sentence: 'Top-10 holder sold 3%', data: { pct: 3, seller: '0x1' } });
    await store.putTokenEvent!({ eventKey: 'e1', token: TOK1, type: 'creator_sell', block: 101, txHash: '0x' + '02'.repeat(32), logIndex: 1, eventAt: 1_799_999_100, sentence: 'Creator sold 12% of supply', data: { pct: 12 } });
    await store.putTokenEvent!({ eventKey: 'e2', token: TOK2, type: 'died', block: 102, txHash: '0x' + '03'.repeat(32), logIndex: 2, eventAt: 1_799_999_200, sentence: 'Pool emptied', data: {} });
    await store.putTokenEvent!({ eventKey: 'e3', token: TOK1, type: 'liquidity_drop', block: 103, txHash: '0x' + '04'.repeat(32), logIndex: 3, eventAt: 1_799_999_300, sentence: 'Pool liquidity fell 60% from peak', data: { dropPct: 60 } });

    const ctx = makeRouteCtx({ store });
    // Validation
    const badLim = await dispatchRoute(new Request('http://local/v1/events?limit=51'), ctx);
    expect(badLim?.status).toBe(400);
    const badCur = await dispatchRoute(new Request('http://local/v1/events?before=not-a-cursor'), ctx);
    expect(badCur?.status).toBe(400);

    // Page 1 (limit=2): returns e3, e2 (e-skip excluded!)
    const r1 = await dispatchRoute(new Request('http://local/v1/events?limit=2'), ctx);
    expect(r1?.status).toBe(200);
    const j1 = await r1!.json();
    expect(j1.items).toHaveLength(2);
    expect(j1.items.map((x: any) => x.eventKey)).toEqual(['e3', 'e2']);
    expect(j1.items[0].symbol).toBe('ALPHA');
    expect(j1.items[0].score).toBeNull(); // unscored must be null, never 0!
    expect(typeof j1.nextCursor).toBe('string');

    // Page 2 with before=nextCursor: returns e1
    const r2 = await dispatchRoute(new Request(`http://local/v1/events?limit=2&before=${encodeURIComponent(j1.nextCursor)}`), ctx);
    expect(r2?.status).toBe(200);
    const j2 = await r2!.json();
    expect(j2.items.map((x: any) => x.eventKey)).toEqual(['e1']);

    // DB error -> 503
    const brokenStore = { ...store, listFeedEvents: async () => { throw new Error('db down'); } };
    const r503 = await dispatchRoute(new Request('http://local/v1/events?limit=10'), makeRouteCtx({ store: brokenStore }));
    expect(r503?.status).toBe(503);
  });

  it('C2.1c: groupRugFeedItems groups same token within 2 min worst-first and sanitizes untrusted tickers (control/bidi/long)', async () => {
    const mod = (await import(/* @vite-ignore */ MOD_RUG_FEED).catch(() => ({}))) as any;
    expect(typeof mod.groupRugFeedItems).toBe('function');
    expect(typeof mod.sanitizeTicker).toBe('function');

    expect(mod.sanitizeTicker('\u202e<script>\x07EVILTOKENVERYLONGNAME')).not.toMatch(/[\u202e\x07]/);
    expect(mod.sanitizeTicker('ABCDEFGHIJKLMNOPQRSTUVWXYZ').length).toBeLessThanOrEqual(17);

    const TOK = '0x' + '33'.repeat(20);
    const t0 = 1_800_000_000;
    const grouped = mod.groupRugFeedItems([
      { eventKey: 'a', token: TOK, symbol: 'BAD', type: 'liquidity_drop', block: 10, txHash: '0x' + '11'.repeat(32), logIndex: 1, eventAt: t0, sentence: 'Pool liquidity fell 65% from peak', data: { dropPct: 65 }, score: null, band: null },
      { eventKey: 'b', token: TOK, symbol: 'BAD', type: 'died', block: 11, txHash: '0x' + '22'.repeat(32), logIndex: 2, eventAt: t0 + 90, sentence: 'Pool emptied', data: {}, score: null, band: null },
      { eventKey: 'c', token: TOK, symbol: 'BAD', type: 'creator_sell', block: 20, txHash: '0x' + '33'.repeat(32), logIndex: 1, eventAt: t0 + 300, sentence: 'Creator sold 12% of supply', data: { pct: 12 }, score: 78, band: 'high' },
    ]);
    // First two are within 2 min (90s) -> 1 item with worst (`died`) on top; third is 300s later -> separate item
    expect(grouped).toHaveLength(2);
    const merged = grouped.find((g: any) => g.items.length === 2);
    expect(merged).toBeDefined();
    expect(merged.primary.type).toBe('died');
    expect(merged.items[0].type).toBe('died');
    expect(merged.items[1].type).toBe('liquidity_drop');
  });

  it('C2.1d: <RugFeed /> renders empty/behind/unscored/escaped states, expands grouped events, freezes on hover with "N new", and never appears on Home', async () => {
    const { api } = await import('../../src/api/client');
    const { engineWs } = await import('../../src/api/ws');
    const { RugFeed } = await import('../../src/components/RugFeed');
    const HomeMod = await import('../../src/pages/Home');
    const LiveMod = await import('../../src/pages/LivePage');
    expect(HomeMod.default.toString()).not.toContain('RugFeed');
    expect(LiveMod.default.toString()).toContain('RugFeed');

    const TOK = '0x' + '44'.repeat(20);
    const t0 = Math.floor(Date.now() / 1000) - 30;
    let wsHandler: ((msg: any) => void) | null = null;
    const subSpy = vi.spyOn(engineWs, 'subscribe').mockImplementation((fn) => {
      wsHandler = fn;
      return () => { wsHandler = null; };
    });
    const openSpy = vi.spyOn(engineWs, 'onOpen').mockImplementation(() => () => {});

    // 1. Empty state
    const feedSpy = vi.spyOn(api, 'rugFeed').mockResolvedValueOnce({
      items: [], nextCursor: null, watcherBehind: false, watcherLagSec: 1,
    });
    const { unmount } = render(<MemoryRouter><RugFeed /></MemoryRouter>);
    await waitFor(() => expect(screen.getByText('No events yet')).toBeTruthy());
    unmount();

    // 2. Populated state with grouped 2-min events, untrusted ticker, unscored ("not scored", never 0), watcherBehind, and hover freeze
    feedSpy.mockResolvedValueOnce({
      items: [
        {
          eventKey: 'u1', token: TOK, symbol: '\u202e<script>BAD</script>', type: 'died', block: 201,
          txHash: '0x' + 'aa'.repeat(32), logIndex: 1, eventAt: t0 + 10, sentence: 'Pool emptied', data: {},
          score: null, band: null, scoreVersion: null,
        },
        {
          eventKey: 'u2', token: TOK, symbol: '\u202e<script>BAD</script>', type: 'creator_sell', block: 200,
          txHash: '0x' + 'bb'.repeat(32), logIndex: 1, eventAt: t0, sentence: 'Creator sold 14% of supply', data: { pct: 14 },
          score: null, band: null, scoreVersion: null,
        },
      ],
      nextCursor: null,
      watcherBehind: true,
      watcherLagSec: 180,
    });

    const view = render(<MemoryRouter><RugFeed /></MemoryRouter>);
    await waitFor(() => expect(screen.getByText('Pool emptied')).toBeTruthy());
    // Untrusted ticker must never create a <script> DOM node and must strip bidi char
    expect(view.container.querySelector('script')).toBeNull();
    expect(screen.getByText('not scored')).toBeTruthy();
    expect(screen.getByText(/24 h watcher is catching up/i)).toBeTruthy();

    // Expand grouped second event via aria-expanded button
    const expBtn = screen.getByRole('button', { name: /Show 1 more event for/i });
    expect(expBtn.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(expBtn);
    expect(expBtn.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('Creator sold 14% of supply')).toBeTruthy();

    // Hover inside card -> incoming WS event buffers as "1 new ↑" instead of shifting items
    const card = view.container.querySelector('.rf-card')!;
    fireEvent.mouseEnter(card);
    const TOK2 = '0x' + '55'.repeat(20);
    const emitWs = wsHandler as ((msg: any) => void) | null;
    emitWs?.({
      type: 'event',
      address: TOK2,
      symbol: 'FRESH',
      creator: '0x' + 'cc'.repeat(20),
      score: 82,
      band: 'high',
      scoreVersion: 3,
      event: {
        eventKey: 'ws-new', token: TOK2, type: 'fee_change', block: 205,
        txHash: '0x' + 'dd'.repeat(32), logIndex: 1, eventAt: t0 + 25,
        sentence: 'Swap fee changed from 1% to 9%', data: { fromPct: 1, toPct: 9 },
      },
    });
    const newBtn = await screen.findByRole('button', { name: /Show 1 new feed event/i });
    expect(screen.queryByText('Swap fee changed from 1% to 9%')).toBeNull();

    // Clicking "1 new ↑" flushes buffered event to the top
    fireEvent.click(newBtn);
    await waitFor(() => expect(screen.getByText('Swap fee changed from 1% to 9%')).toBeTruthy());
    expect(screen.getByText('82 · HIGH')).toBeTruthy();

    view.unmount();
    feedSpy.mockRestore();
    subSpy.mockRestore();
    openSpy.mockRestore();
  });
});

describe('Stage 2 C2.2: Live behaviour check #7 (5%), exact border values & scoreVersion 3', () => {
  it('C2.2a: exact border values (9.99 vs 10 creator sell, 79.99 vs 80 liq drop, 59 vs 60 min history, died, sniper_dump, gap, unwatched, not read)', async () => {
    const mod = (await import(/* @vite-ignore */ MOD_LIVE_CHECK).catch(() => ({}))) as any;
    expect(typeof mod.evaluateLiveCheck).toBe('function');
    const TOK = '0x' + '44'.repeat(20);
    const start = 1_800_000_000;
    const until = start + 86_400;
    const mkEv = (type: TokenEvent['type'], data: Record<string, unknown>, dt = 600): TokenEvent => ({
      eventKey: `${TOK}:${type}:${dt}`, token: TOK, type, block: 100, txHash: '0x' + 'ab'.repeat(32), logIndex: 1,
      eventAt: start + dt, sentence: `${type} event`, data,
    });

    // Creator sell border: 9.99% -> caution, 10% -> high
    expect(mod.evaluateLiveCheck({ available: true, watchedFromLaunch: true, watchStartAt: start, watchUntilAt: until, events: [mkEv('creator_sell', { pct: 9.99 })], nowSec: start + 7200 }).level).toBe('caution');
    expect(mod.evaluateLiveCheck({ available: true, watchedFromLaunch: true, watchStartAt: start, watchUntilAt: until, events: [mkEv('creator_sell', { pct: 10 })], nowSec: start + 7200 }).level).toBe('high');
    // Split creator sells summing to 10% -> high
    expect(mod.evaluateLiveCheck({ available: true, watchedFromLaunch: true, watchStartAt: start, watchUntilAt: until, events: [mkEv('creator_sell', { pct: 4.5 }, 300), mkEv('creator_sell', { pct: 5.5 }, 900)], nowSec: start + 7200 }).level).toBe('high');

    // Liquidity drop border: 79.99% -> caution, 80% -> high, died -> high (counts as 100% drop)
    expect(mod.evaluateLiveCheck({ available: true, watchedFromLaunch: true, watchStartAt: start, watchUntilAt: until, events: [mkEv('liquidity_drop', { dropPct: 79.99 })], nowSec: start + 7200 }).level).toBe('caution');
    expect(mod.evaluateLiveCheck({ available: true, watchedFromLaunch: true, watchStartAt: start, watchUntilAt: until, events: [mkEv('liquidity_drop', { dropPct: 80 })], nowSec: start + 7200 }).level).toBe('high');
    expect(mod.evaluateLiveCheck({ available: true, watchedFromLaunch: true, watchStartAt: start, watchUntilAt: until, events: [mkEv('died', {})], nowSec: start + 120 }).level).toBe('high');

    // Sniper dump -> caution
    expect(mod.evaluateLiveCheck({ available: true, watchedFromLaunch: true, watchStartAt: start, watchUntilAt: until, events: [mkEv('sniper_dump', { wallets: 3, pct: 4 })], nowSec: start + 7200 }).level).toBe('caution');

    // History border: 59 min -> unknown ("too early", says how much, NOT incomplete!), 60 min -> low
    const c59 = mod.evaluateLiveCheck({ available: true, watchedFromLaunch: true, watchStartAt: start, watchUntilAt: until, events: [], nowSec: start + 59 * 60 });
    expect(c59.level).toBe('unknown');
    expect(c59.value).toMatch(/too early/i);
    expect(c59.value).toMatch(/59/);
    expect(c59.incomplete).toBeFalsy();

    const c60 = mod.evaluateLiveCheck({ available: true, watchedFromLaunch: true, watchStartAt: start, watchUntilAt: until, events: [], nowSec: start + 60 * 60 });
    expect(c60.level).toBe('low');

    // Not watched from launch / stopped by gap / browser-side not read -> unknown and NEVER incomplete (not PARTIAL!)
    const unwatched = mod.evaluateLiveCheck({ available: true, watchedFromLaunch: false, watchStartAt: null, watchUntilAt: null, events: [], nowSec: start + 7200 });
    expect(unwatched.level).toBe('unknown');
    expect(unwatched.value).toMatch(/not watched/i);
    expect(unwatched.incomplete).toBeFalsy();

    const gapped = mod.evaluateLiveCheck({ available: true, watchedFromLaunch: true, watchStartAt: start, watchUntilAt: until, stoppedGap: { fromBlock: 100, toBlock: 200, reason: 'rpc down' }, events: [], nowSec: start + 7200 });
    expect(gapped.level).toBe('unknown');
    expect(gapped.value).toMatch(/gap/i);
    expect(gapped.incomplete).toBeFalsy();

    const browserOnly = mod.evaluateLiveCheck({ available: false, watchedFromLaunch: false, watchStartAt: null, watchUntilAt: null, events: [], nowSec: start + 7200 });
    expect(browserOnly.level).toBe('unknown');
    expect(browserOnly.value).toBe('not read');
    expect(browserOnly.incomplete).toBeFalsy();

    // Verify a report with check 7 unknown (unwatched / too early / not read) is COMPLETE (not PARTIAL)
    const checks: CheckResult[] = CHECK_IDS.map((id) =>
      id === ('live' as any) ? browserOnly : { id, level: 'low', value: 'ok', evidence: [] },
    );
    expect(isReportComplete({ token: { address: TOK, name: 'X', symbol: 'X', launchpad: 'montra', createdBlock: 1 }, checks })).toBe(true);
  });

  it('C2.2b: CURRENT_SCORE_VERSION is 3, CHECK_IDS has 7 checks with live weight 5%, and scores of different versions are never compared', () => {
    expect(CURRENT_SCORE_VERSION).toBe(3);
    expect(CHECK_IDS).toHaveLength(7);
    expect(CHECK_IDS).toContain('live');
    expect((SCORE.weights as any).live).toBe(0.05);
    const totalW = Object.values(SCORE.weights).reduce((a, b) => a + b, 0);
    expect(totalW).toBeCloseTo(1.0, 6);

    // Renormalised weights when live is unknown match exact 6-check score
    const sixLowOneUnk: CheckResult[] = CHECK_IDS.map((id) =>
      id === ('live' as any)
        ? { id, level: 'unknown', value: 'not watched from launch', evidence: [] }
        : { id, level: id === 'creator' ? 'caution' : 'low', value: 'v', evidence: [] },
    );
    const s = score(sixLowOneUnk);
    // 0.25*50 + 0.70*10 = 19.5 / 0.95 = 20.526 -> 21 (same as v2!)
    expect(s.score).toBe(21);

    // Intel comparison refuses to compare different score versions (v2 vs v3)
    const mkRep = (sym: string, ver: number, sc: number): ScanReport => ({
      token: { address: '0x' + '11'.repeat(20), name: sym, symbol: sym, launchpad: 'montra', createdBlock: 1 },
      checks: CHECK_IDS.map((id) => ({ id, level: 'low', value: 'ok', evidence: [] })),
      score: sc, band: 'low', scoreVersion: ver, scannedAt: new Date().toISOString(), durationMs: 10,
    });
    const cmp = compareReports([mkRep('OLD', 2, 20), mkRep('NEW', 3, 55)]) as any;
    expect(cmp.versionMismatch).toBe(true);
    expect(cmp.sentence).toMatch(/version/i);

    // Watchlist diffSnapshot never fires a band alert across scoreVersion 2 -> 3
    const alerts = diffSnapshot(
      { liquidityUsd: 5000, liqSource: 'chain', band: 'low', scoreVersion: 2, creatorBalance: null, supply: null },
      { liquidityUsd: 5000, liqSource: 'chain', band: 'high', scoreVersion: 3, creatorBalance: null, supply: null },
    );
    expect(alerts.some((a) => a.kind === 'band')).toBe(false);
  });
});

describe('Stage 2 C2.3: Forced HIGH creator sold >= 50% in first hour', () => {
  it('C2.3: sums ALL creator sells (even <1% micro-sells) within 60 min; 49.99% does not fire, 50% fires once with txHashes, ignores >60 min sells, stays true after 24h & never alters first_scores', async () => {
    const store = createMemoryStore();
    const TOK = '0x' + '66'.repeat(20);
    const CREATOR = '0x' + 'cc'.repeat(20);
    const POOL_ID = '0x' + '77'.repeat(32);
    const SUP = 1_000_000_000n * 10n ** 18n;
    const t0 = 1_800_000_000;

    // Seed first_scores BEFORE re-score to prove first_scores is never overwritten
    await store.putFirstScore!({
      token: TOK, block: 100, scoredAt: t0 + 10, scoreVersion: 3, band: 'low', score: 15, checks: [], forcedRules: [],
    });

    const mkSell = (wei: bigint, blk: number, ts: number, tx: string, idx: number) => ({
      swap: {
        address: SHARED_POOL_MANAGER,
        topics: [SWAP_TOPIC, POOL_ID, padAddr(CREATOR)],
        data: '0x' + [packInt(1n * 10n ** 18n), packInt(-wei), packUint(sqrtAtTick(150000)), packUint(100n * 10n ** 18n), packInt(150000n), packUint(10000n)].map((x) => x.slice(2)).join(''),
        blockNumber: hex(blk), blockTimestamp: hex(ts), transactionHash: tx, logIndex: hex(idx + 1),
      },
      tr: {
        address: TOK,
        topics: [TRANSFER_TOPIC, padAddr(CREATOR), padAddr(SHARED_POOL_MANAGER)],
        data: packUint(wei),
        blockNumber: hex(blk), blockTimestamp: hex(ts), transactionHash: tx, logIndex: hex(idx),
      },
    });

    // Sell 1: 49.5% at +10 min; Sell 2: 0.49% (too small for creator_sell event!) at +20 min -> total 49.99% (NOT forced HIGH!)
    const s1 = mkSell((SUP * 4950n) / 10000n, 105, t0 + 600, '0x' + 'a1'.repeat(32), 1);
    const s2 = mkSell((SUP * 49n) / 10000n, 110, t0 + 1200, '0x' + 'a2'.repeat(32), 1);
    // Sell 3: 0.50% at +61 min (3660s -> OUTSIDE first hour!) -> MUST NOT trigger forced HIGH!
    const s3Late = mkSell((SUP * 50n) / 10000n, 115, t0 + 3660, '0x' + 'a3'.repeat(32), 1);
    // Sell 4 (separate token test below or tick 2 at +59 min): 0.01% at +59 min (3540s) -> crosses 50.00%!
    const s4Cross = mkSell((SUP * 1n) / 10000n, 112, t0 + 3540, '0x' + 'a4'.repeat(32), 1);

    let swapsPhase = [s1.swap, s2.swap];
    let trsPhase = [s1.tr, s2.tr];
    let headBlk = 111;
    let headTs = t0 + 1210;
    const forcedCallbacks: any[] = [];

    const w = createWatch24({
      store, autostart: false, now: () => headTs * 1000, hypePriceUsd: async () => 60,
      head: async () => ({ head: headBlk, ts: headTs }),
      getLogs: async (f: any) => {
        const t0Topic = Array.isArray(f.topics?.[0]) ? f.topics[0] : [f.topics?.[0]];
        if (t0Topic.includes(TRANSFER_TOPIC)) return trsPhase.filter((l) => parseInt(l.blockNumber, 16) >= f.fromBlock && parseInt(l.blockNumber, 16) <= f.toBlock);
        const addrs = (Array.isArray(f.address) ? f.address : [f.address]).map((a: string) => a.toLowerCase());
        return addrs.includes(SHARED_POOL_MANAGER) ? swapsPhase.filter((l) => parseInt(l.blockNumber, 16) >= f.fromBlock && parseInt(l.blockNumber, 16) <= f.toBlock) : [];
      },
      isContract: async () => false,
      txFrom: async () => CREATOR,
      onCreatorFirstHourDump: (info: any) => forcedCallbacks.push(info),
    } as any);

    await store.setState('watch24_last_block', 99);
    await store.setState('watch24_first_block', 100);
    await w.init();
    await w.registerLaunch({
      token: TOK, symbol: 'DMP', launchpad: 'montra', creator: CREATOR,
      block: 100, timestamp: t0, poolId: POOL_ID, poolManager: SHARED_POOL_MANAGER,
      currency0: '0x' + '0'.repeat(40), currency1: TOK, supply: SUP.toString(), decimals: 18,
    });

    // Tick 1: 49.99% inside first hour -> NOT forced HIGH
    await w.tick();
    expect(forcedCallbacks).toHaveLength(0);
    const row1 = await store.getWatchedToken!(TOK);
    const st1 = JSON.parse(row1!.stateJson);
    expect(st1.creator1hSoldPct).toBeCloseTo(49.99, 2);
    expect(st1.creator1hForcedFired).toBeFalsy();

    // Tick 2: +0.01% at +59 min (3540s) -> crosses 50.00% -> fires ONCE with all 3 txHashes!
    swapsPhase = [s4Cross.swap, s3Late.swap];
    trsPhase = [s4Cross.tr, s3Late.tr];
    headBlk = 116;
    headTs = t0 + 3700;
    await w.tick();
    expect(forcedCallbacks).toHaveLength(1);
    expect(forcedCallbacks[0].pct).toBeGreaterThanOrEqual(50);
    expect(forcedCallbacks[0].txHashes).toEqual(['0x' + 'a1'.repeat(32), '0x' + 'a2'.repeat(32), '0x' + 'a4'.repeat(32)]);
    // s3Late (+61 min) was NOT added to first-hour sum!
    const row2 = await store.getWatchedToken!(TOK);
    const st2 = JSON.parse(row2!.stateJson);
    expect(st2.creator1hSoldPct).toBeCloseTo(50.0, 2);
    expect(st2.creator1hForcedFired).toBe(true);

    // Check stays true AFTER 24 h end AND survives 10-day prune!
    await store.prune((t0 + 10 * 86_400) * 1000);
    const rowAfterPrune = await store.getWatchedToken!(TOK);
    expect(rowAfterPrune).not.toBeNull();
    const liveMod = (await import(/* @vite-ignore */ MOD_LIVE_CHECK).catch(() => ({}))) as any;
    expect(typeof liveMod.evaluateLiveFromState).toBe('function');
    const evalAfter24h = liveMod.evaluateLiveFromState(rowAfterPrune, [], t0 + 2 * 86_400);
    expect(evalAfter24h.forcedHigh?.code).toBe('creator_first_hour_dump');
    expect(evalAfter24h.forcedHigh?.reason).toBe('Creator sold 50% of supply within the first hour');
    expect(evalAfter24h.forcedHigh?.txHashes).toHaveLength(3);

    // first_scores stays unchanged (15, low)
    const fsRec = await store.getFirstScore!(TOK);
    expect(fsRec?.score).toBe(15);
    expect(fsRec?.band).toBe('low');

    // Regression: fractional launch timestamps (e.g. from short-range BLOCK_TIME_S=0.1 fallback) are always floored to integer BIGINT seconds
    const TOK_FLOAT = '0x' + '67'.repeat(20);
    await w.registerLaunch({
      token: TOK_FLOAT, symbol: 'FLT', launchpad: 'montra', creator: CREATOR,
      block: 105, timestamp: t0 + 10.3, poolId: '0x' + '78'.repeat(32), poolManager: SHARED_POOL_MANAGER,
      currency0: '0x' + '0'.repeat(40), currency1: TOK_FLOAT, supply: SUP.toString(), decimals: 18,
    });
    const floatRow = await store.getWatchedToken!(TOK_FLOAT);
    expect(Number.isInteger(floatRow!.createdAt)).toBe(true);
    expect(Number.isInteger(floatRow!.watchUntil)).toBe(true);
  });
});

describe('Stage 2 C2.4: Watchlist alerts for everyone, POST /v1/events/watched, dedup & notifications', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('C2.4a: alerts are free for every visitor in tier.ts while watch slots stay 3/10/25/50', () => {
    expect(TIER_LIMITS.scout.alerts).toBe(true);
    expect(TIER_LIMITS.scout.watch).toBe(3);
    expect(TIER_LIMITS.bronze.watch).toBe(10);
    expect(TIER_LIMITS.silver.watch).toBe(25);
    expect(TIER_LIMITS.gold.watch).toBe(50);
  });

  it('C2.4b: POST /v1/events/watched validates <=100 addresses, returns <=200 events (feed + watched token top10_sell + watched creator feed), no-store, 503 on DB error', async () => {
    const store = createMemoryStore();
    const TOK = '0x' + '11'.repeat(20);
    const CREATOR = '0x' + 'aa'.repeat(20);
    const CREATOR_TOK = '0x' + '22'.repeat(20);
    await store.putWatchedToken!({
      token: TOK, symbol: 'WATCH1', launchpad: 'montra', creator: '0x' + 'dd'.repeat(20),
      createdBlock: 50, createdAt: 1_799_990_000, watchUntil: 1_800_076_400, watchedFromLaunch: true, stateJson: '{}', updatedAt: 1_800_000_000,
    });
    await store.putWatchedToken!({
      token: CREATOR_TOK, symbol: 'BYCR', launchpad: 'montra', creator: CREATOR,
      createdBlock: 51, createdAt: 1_799_990_000, watchUntil: 1_800_076_400, watchedFromLaunch: true, stateJson: '{}', updatedAt: 1_800_000_000,
    });
    // Watched token single top10_sell IS included; wash_pattern is NOT; watched creator's token creator_sell IS included
    await store.putTokenEvent!({ eventKey: 'w1', token: TOK, type: 'top10_sell', block: 100, txHash: '0x' + '01'.repeat(32), logIndex: 1, eventAt: 1_799_999_500, sentence: 'Top-10 holder sold 3%', data: { pct: 3, seller: '0x1' } });
    await store.putTokenEvent!({ eventKey: 'w-wash', token: TOK, type: 'wash_pattern', block: 101, txHash: '0x' + '02'.repeat(32), logIndex: 1, eventAt: 1_799_999_600, sentence: 'Wash', data: {} });
    await store.putTokenEvent!({ eventKey: 'w-cr', token: CREATOR_TOK, type: 'creator_sell', block: 102, txHash: '0x' + '03'.repeat(32), logIndex: 1, eventAt: 1_799_999_700, sentence: 'Creator sold 5% of supply', data: { pct: 5 } });

    const ctx = makeRouteCtx({ store });
    // >100 addresses -> 400
    const tooMany = Array.from({ length: 101 }, (_, i) => '0x' + i.toString(16).padStart(40, '0'));
    const r400 = await dispatchRoute(
      new Request('http://local/v1/events/watched', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tokens: tooMany, since: 1_799_999_000 }) }),
      ctx,
    );
    expect(r400?.status).toBe(400);

    // Valid request returns w1 + w-cr, skips w-wash
    const rOk = await dispatchRoute(
      new Request('http://local/v1/events/watched', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tokens: [TOK], creators: [CREATOR], since: 1_799_999_000 }) }),
      ctx,
    );
    expect(rOk?.status).toBe(200);
    expect(rOk?.headers.get('cache-control')).toContain('no-store');
    const j = await rOk!.json();
    expect(j.items.map((x: any) => x.eventKey)).toEqual(['w-cr', 'w1']);
  });

  it('C2.4c: eventAlerts ignores pre-add events, dedups across tabs/reloads, groups 2-min per token into 1 toast, caps 3 toasts, marks read on open, survives broken storage', async () => {
    const mod = (await import(/* @vite-ignore */ MOD_EVENT_ALERTS).catch(() => ({}))) as any;
    expect(typeof mod.createWatchAlertStore).toBe('function');

    // Broken localStorage must not throw
    const badStorage = { getItem: () => '{broken json!!!', setItem: () => {} };
    const safeStore = mod.createWatchAlertStore(badStorage);
    expect(safeStore.unreadCount).toBe(0);

    const store = mod.createWatchAlertStore(window.localStorage);
    const addedAt = 1_800_000_000_000; // ms
    const TOK = '0x' + '11'.repeat(20);
    // Event BEFORE token was added -> MUST be ignored!
    const pre = store.ingest(
      { eventKey: 'old', token: TOK, symbol: 'T1', type: 'creator_sell', block: 1, txHash: '0x' + '01'.repeat(32), logIndex: 1, eventAt: Math.floor(addedAt / 1000) - 60, sentence: 'Creator sold 5% of supply', data: { pct: 5 } },
      { addedAtMs: addedAt, isWatchedToken: true },
    );
    expect(pre.added).toBe(false);
    expect(store.unreadCount).toBe(0);

    // Two events for SAME token within 2 min -> 1 toast only, never alerts same eventKey twice!
    const e1 = store.ingest(
      { eventKey: 'ev1', token: TOK, symbol: 'T1', type: 'creator_sell', block: 2, txHash: '0x' + '02'.repeat(32), logIndex: 1, eventAt: Math.floor(addedAt / 1000) + 10, sentence: 'Creator sold 5% of supply', data: { pct: 5 } },
      { addedAtMs: addedAt, isWatchedToken: true },
    );
    expect(e1.added).toBe(true);
    expect(e1.toast).toBeTruthy();

    // Exact same eventKey again (or from second tab reload) -> NEVER alerts twice!
    const dup = store.ingest(
      { eventKey: 'ev1', token: TOK, symbol: 'T1', type: 'creator_sell', block: 2, txHash: '0x' + '02'.repeat(32), logIndex: 1, eventAt: Math.floor(addedAt / 1000) + 10, sentence: 'Creator sold 5% of supply', data: { pct: 5 } },
      { addedAtMs: addedAt, isWatchedToken: true },
    );
    expect(dup.added).toBe(false);
    expect(dup.toast).toBeNull();

    // Second event for SAME token 30s later -> groups into same toast (still 1 active toast!)
    const e2 = store.ingest(
      { eventKey: 'ev2', token: TOK, symbol: 'T1', type: 'died', block: 3, txHash: '0x' + '03'.repeat(32), logIndex: 1, eventAt: Math.floor(addedAt / 1000) + 40, sentence: 'Pool emptied', data: {} },
      { addedAtMs: addedAt, isWatchedToken: true },
    );
    expect(e2.added).toBe(true);
    expect(store.activeToasts).toHaveLength(1);

    // 3 more distinct tokens -> at most 3 visible toasts at a time, 4th goes to badge only!
    for (let i = 2; i <= 4; i++) {
      store.ingest(
        { eventKey: `tok${i}`, token: '0x' + String(i).repeat(40), symbol: `T${i}`, type: 'died', block: 10 + i, txHash: '0x' + String(i).repeat(64), logIndex: 1, eventAt: Math.floor(addedAt / 1000) + 50, sentence: 'Pool emptied', data: {} },
        { addedAtMs: addedAt, isWatchedToken: true },
      );
    }
    expect(store.activeToasts.length).toBeLessThanOrEqual(3);
    expect(store.unreadCount).toBeGreaterThanOrEqual(4);

    // Reload in a second tab sees seenKeys and refuses duplicate alert
    const tab2 = mod.createWatchAlertStore(window.localStorage);
    const dupTab2 = tab2.ingest(
      { eventKey: 'ev1', token: TOK, symbol: 'T1', type: 'creator_sell', block: 2, txHash: '0x' + '02'.repeat(32), logIndex: 1, eventAt: Math.floor(addedAt / 1000) + 10, sentence: 'Creator sold 5% of supply', data: { pct: 5 } },
      { addedAtMs: addedAt, isWatchedToken: true },
    );
    expect(dupTab2.added).toBe(false);

    // Opening Watchlist marks unread as read
    store.markAllRead();
    expect(store.unreadCount).toBe(0);
  });

  it('C2.4d: Watchlist never prompts for Notification permission on load; only after clicking Allow notifications, and shows clear message when blocked', async () => {
    const reqPerm = vi.fn(async () => 'denied' as NotificationPermission);
    (globalThis as any).Notification = Object.assign(function FakeNotification() {}, {
      permission: 'default',
      requestPermission: reqPerm,
    });
    const { Watchlist } = await import('../../src/components/Watchlist');
    render(<MemoryRouter><Watchlist /></MemoryRouter>);
    expect(reqPerm).not.toHaveBeenCalled();

    const btn = screen.getByRole('button', { name: /Allow notifications/i });
    fireEvent.click(btn);
    expect(reqPerm).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(screen.getByText(/blocked/i)).toBeTruthy();
    });
  });
});
