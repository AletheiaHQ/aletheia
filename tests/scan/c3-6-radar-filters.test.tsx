// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { createMemoryStore } from '../../server/db/memoryStore';
import { createReportCache } from '../../server/engine/cache';
import { handleEngine, resetScanDedup } from '../../server/routes/engine';
import type { RouteCtx } from '../../server/routes/context';
import { loadConfig } from '../../server/types';
import { createAiClient } from '../../server/ai';
import {
  parseRadarFilters,
  serializeRadarFilters,
  evaluateRadarFilter,
  matchesRadarFilter,
  countActiveRadarFilters,
  type RadarLaunchItem,
} from '../../src/live/radarFilter';
import { LiveRadar } from '../../src/components/LiveRadar';
import { api } from '../../src/api/client';
import { engineWs, type WsEvent } from '../../src/api/ws';

const addr = (n: number) => ('0x' + n.toString(16).padStart(40, '0')).toLowerCase();

function makeItem(overrides: Partial<RadarLaunchItem> & { token: string }): RadarLaunchItem {
  return {
    symbol: 'TOK',
    launchpad: 'montra',
    creator: addr(900),
    block: 10_000,
    timestamp: 1_800_000_000,
    launchFarm: false,
    creatorLaunches24h: 1,
    score: 25,
    band: 'low',
    forcedHigh: null,
    forcedHighs: [],
    scanned: true,
    liquidityUsd: 5_000,
    quoteLiquidityUsd: 2_500,
    creatorHoldingPct: 2,
    top10Pct: 18,
    firstBlockBuyPct: 12,
    ...overrides,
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
    freshness: () => ({ head: 20_000, indexed: 20_000, ts: 1_800_003_600 }),
    lastTickAgeSec: () => 5,
    rpcLatencyMs: () => 25,
    watch24Status: () => null,
    queueInfo: () => ({ user: 0, auto: 0, running: 0 }),
    tierOf: async () => 'scout',
    htmlTemplate: () => '',
    clientIp: () => '1.2.3.4',
    now: () => 1_800_003_600_000,
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  resetScanDedup();
});

describe('C3.6: Shared radar filter parsing & evaluation', () => {
  it('validates all query params, ignores broken values and lists them, and round-trips cleanly', () => {
    const { filters, ignored } = parseRadarFilters(
      new URLSearchParams('launchpad=ELEOS&maxCreator=10&maxTop10=abc&maxLaunchBuy=150&minLiq=500&minAge=-5&band=low&hideFarms=0&wallet=0x123'),
    );
    expect(filters).toEqual({
      launchpad: 'eleos',
      maxCreatorPct: 10,
      maxTop10Pct: null,
      maxFirstBlockPct: null,
      minLiquidityUsd: 500,
      minAgeMin: null,
      band: 'low',
      hideFarms: false,
    });
    expect(ignored).toEqual(expect.arrayContaining(['maxTop10=abc', 'maxLaunchBuy=150', 'minAge=-5']));
    expect(countActiveRadarFilters(filters)).toBe(4);

    const qs = serializeRadarFilters(filters, new URLSearchParams('wallet=0x123'));
    expect(qs.get('wallet')).toBe('0x123');
    expect(qs.get('launchpad')).toBe('eleos');
    expect(qs.get('maxCreator')).toBe('10');
    expect(qs.get('minLiq')).toBe('500');
    expect(qs.get('band')).toBe('low');
    expect(qs.get('hideFarms')).toBe('0');
  });

  it('rejects missing values on active filters and counts them as missingData ONLY when other active filters pass', () => {
    const nowSec = 1_800_003_600;
    const { filters } = parseRadarFilters(new URLSearchParams('launchpad=montra&maxCreator=10&minLiq=1000'));

    // Matches everything
    const ok = makeItem({ token: addr(1), launchpad: 'montra', creatorHoldingPct: 5, liquidityUsd: 2000 });
    expect(evaluateRadarFilter(ok, filters, nowSec)).toEqual({ match: true, missingData: false, hiddenByFarm: false });

    // Missing creatorHoldingPct -> does NOT match, counted as missingData
    const missingCreator = makeItem({ token: addr(2), launchpad: 'montra', creatorHoldingPct: null, liquidityUsd: 2000 });
    expect(evaluateRadarFilter(missingCreator, filters, nowSec)).toEqual({ match: false, missingData: true, hiddenByFarm: false });

    // Missing creatorHoldingPct BUT wrong launchpad -> NOT counted as missingData
    const wrongPad = makeItem({ token: addr(3), launchpad: 'eleos', creatorHoldingPct: null, liquidityUsd: 2000 });
    expect(evaluateRadarFilter(wrongPad, filters, nowSec)).toEqual({ match: false, missingData: false, hiddenByFarm: false });

    // Launch farm with hideFarms=true -> hiddenByFarm
    const farm = makeItem({ token: addr(4), launchFarm: true });
    expect(evaluateRadarFilter(farm, filters, nowSec)).toEqual({ match: false, missingData: false, hiddenByFarm: true });
  });
});

describe('C3.6: Server GET /v1/launches filtering over full 24h & tie-break cursor paging', () => {
  it('filters over all 24h launches, pages across same-block ties without skipping/duplicating, and reports hiddenFarmsCount, missingDataCount & ignoredFilters', async () => {
    const store = createMemoryStore();
    const nowSec = 1_800_003_600;

    // Insert 6 tokens into radar_launches (24h store), including 2 sharing exact same block 10_050!
    const items: RadarLaunchItem[] = [
      makeItem({ token: addr(10), symbol: 'A10', block: 10_050, timestamp: nowSec - 600, launchpad: 'montra', creatorHoldingPct: 3, top10Pct: 20, liquidityUsd: 4000, band: 'low' }),
      makeItem({ token: addr(11), symbol: 'A11', block: 10_050, timestamp: nowSec - 600, launchpad: 'montra', creatorHoldingPct: 8, top10Pct: 25, liquidityUsd: 3000, band: 'low' }),
      makeItem({ token: addr(12), symbol: 'A12', block: 10_040, timestamp: nowSec - 1200, launchpad: 'montra', creatorHoldingPct: 4, top10Pct: 15, liquidityUsd: 2000, band: 'low' }),
      // Missing creatorHoldingPct -> must be excluded from matches and counted in missingDataCount
      makeItem({ token: addr(13), symbol: 'MISS', block: 10_060, timestamp: nowSec - 300, launchpad: 'montra', creatorHoldingPct: null, liquidityUsd: 5000, band: 'low', scanned: false }),
      // Launch farm -> excluded by default hideFarms=true and counted in hiddenFarmsCount
      makeItem({ token: addr(14), symbol: 'FARM', block: 10_070, timestamp: nowSec - 200, launchpad: 'montra', launchFarm: true, creatorLaunches24h: 25, creatorHoldingPct: 1, liquidityUsd: 5000, band: 'low' }),
      // Older than 24h -> must NOT appear in 24h radar!
      makeItem({ token: addr(15), symbol: 'OLD', block: 10_001, timestamp: nowSec - 90_000, launchpad: 'montra', creatorHoldingPct: 1, liquidityUsd: 5000, band: 'low' }),
    ];

    await store.upsertRadarLaunches!(items);
    const ctx = makeRouteCtx({ store, now: () => nowSec * 1000 });

    // Page 1 (limit=2) with one valid filter + one broken query param
    const u1 = new URL('http://localhost/v1/launches?limit=2&launchpad=montra&maxCreator=10&band=bogus');
    const r1 = await handleEngine(new Request(u1), u1, 'GET', '/v1/launches', ctx);
    expect(r1!.status).toBe(200);
    const j1 = await r1!.json();
    expect(j1.ignoredFilters).toContain('band=bogus');
    expect(j1.totalMatching).toBe(3);
    expect(j1.hiddenFarmsCount).toBe(1);
    expect(j1.missingDataCount).toBe(1);
    expect(j1.launches.map((x: any) => x.token)).toEqual([addr(11), addr(10)]); // block 10_050 tie broken by token DESC!
    expect(typeof j1.nextCursor).toBe('string');

    // Page 2 using nextCursor -> gets remaining token A12 (zero overlap, zero skips!)
    const u2 = new URL(`http://localhost/v1/launches?limit=2&launchpad=montra&maxCreator=10&before=${encodeURIComponent(j1.nextCursor)}`);
    const r2 = await handleEngine(new Request(u2), u2, 'GET', '/v1/launches', ctx);
    const j2 = await r2!.json();
    expect(j2.launches.map((x: any) => x.token)).toEqual([addr(12)]);
    expect(j2.nextCursor).toBeNull();
  });
});

describe('C3.6: LiveRadar UI component', () => {
  it('syncs URL filters, shows ignored query warning, missing-data notice, dynamic columns, empty state reset, and buffers WS rows when reader holds pointer', async () => {
    let wsHandler: ((ev: WsEvent) => void) | null = null;
    vi.spyOn(engineWs, 'subscribe').mockImplementation((fn) => {
      wsHandler = fn;
      return () => { wsHandler = null; };
    });

    const row1 = makeItem({ token: addr(1), symbol: 'ALPHA', launchpad: 'montra', creatorHoldingPct: 5, top10Pct: null, firstBlockBuyPct: 14 });
    const launchesSpy = vi.spyOn(api as any, 'radarLaunches').mockResolvedValue({
      launches: [row1],
      freshness: { head: 20_000, indexed: 20_000, ts: Math.floor(Date.now() / 1000) },
      nextCursor: null,
      totalMatching: 1,
      hiddenFarmsCount: 3,
      missingDataCount: 12,
      ignoredFilters: ['maxTop10=oops'],
    });

    const { container } = render(
      <MemoryRouter initialEntries={['/live?launchpad=montra&maxCreator=10&maxTop10=oops']}>
        <LiveRadar />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText('$ALPHA')).toBeTruthy();
    });
    expect(launchesSpy).toHaveBeenCalled();

    // Ignored invalid URL filter notice shown (not error page)
    expect(screen.getByText(/maxTop10=oops/i)).toBeTruthy();
    // Missing-data notice shown
    expect(screen.getByText(/12 launches have no data for this filter yet/i)).toBeTruthy();
    // Hide launch farms toggle shows hidden count next to it
    expect(screen.getByRole('button', { name: /Hide launch farms.*3 hidden/i })).toBeTruthy();
    // Active filters count & Clear filters button
    expect(screen.getByRole('button', { name: /Clear filters/i })).toBeTruthy();
    // Dynamic columns: Creator & Launch-block exist on row1, Top 10 is null so Top 10 column is omitted!
    expect(container.textContent).toContain('Creator 5%');
    expect(container.textContent).toContain('Block 0 14%');
    expect(container.textContent).not.toContain('Top 10');

    // Reader hovers card -> matching WS launch buffers behind "1 new ↑" (non-matching eleos launch ignored!)
    const card = container.querySelector('#radarCard')!;
    fireEvent.mouseEnter(card);
    const nonMatch = makeItem({ token: addr(2), symbol: 'SKIP', launchpad: 'eleos', block: 20_001, timestamp: Math.floor(Date.now() / 1000) });
    const matchWs = makeItem({ token: addr(3), symbol: 'FRESH', launchpad: 'montra', creatorHoldingPct: 2, block: 20_002, timestamp: Math.floor(Date.now() / 1000) });
    wsHandler!({ type: 'launch', launch: nonMatch as any });
    wsHandler!({ type: 'launch', launch: matchWs as any });
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /1 new/i })).toBeTruthy();
    });
    expect(screen.queryByText('$FRESH')).toBeNull();
    expect(screen.queryByText('$SKIP')).toBeNull();

    // Flush "1 new ↑" reveals $FRESH
    fireEvent.click(screen.getByRole('button', { name: /1 new/i }));
    await waitFor(() => {
      expect(screen.getByText('$FRESH')).toBeTruthy();
    });

    // Empty state message + reset button
    launchesSpy.mockResolvedValueOnce({
      launches: [],
      freshness: { head: 20_000, indexed: 20_000, ts: Math.floor(Date.now() / 1000) },
      nextCursor: null,
      totalMatching: 0,
      hiddenFarmsCount: 0,
      missingDataCount: 0,
      ignoredFilters: [],
    });
    fireEvent.change(screen.getByLabelText(/Band/i), { target: { value: 'high' } });
    await waitFor(() => {
      expect(screen.getByText(/No launch passes these filters\. Loosen one\./i)).toBeTruthy();
    });
  });
});
