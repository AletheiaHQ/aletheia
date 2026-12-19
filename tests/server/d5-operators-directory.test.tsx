// @vitest-environment jsdom
// Stage 3 D5: Operators directory API (/v1/operators), 60 s cache, /health operatorsDirectory,
// SSR /operators + /sitemap.xml, OperatorsPage UI, and ways in (OperatorPage, LiveRadar, Docs).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { createMemoryStore } from '../../server/db/memoryStore';
import { createReportCache } from '../../server/engine/cache';
import { createAiClient } from '../../server/ai';
import { handleEngine, OPERATOR_PER_MINUTE } from '../../server/routes/engine';
import { handleApi } from '../../server/routes/api';
import { dispatchRoute, type RouteCtx } from '../../server/routes/context';
import { loadConfig } from '../../server/types';
import {
  OPERATORS_DIRECTORY_TTL_MS,
  resetOperatorsDirectoryCache,
} from '../../server/engine/operatorDirectory';
import OperatorsPage from '../../src/pages/OperatorsPage';
import OperatorPage from '../../src/pages/OperatorPage';
import { LiveRadar } from '../../src/components/LiveRadar';
import { Methodology } from '../../src/components/Methodology';
import { Shell } from '../../src/components/Shell';
import { api } from '../../src/api/client';
import type {
  Launchpad,
  OperatorGroup,
  OperatorLink,
  OperatorsDirectoryResponse,
  OperatorTokenSummary,
} from '../../src/lib/types';

const w = (n: number) => ('0x' + n.toString(16).padStart(40, '1')).toLowerCase();
const tok = (n: number) => ('0x' + n.toString(16).padStart(40, 'a')).toLowerCase();
const tx = (n: number) => ('0x' + n.toString(16).padStart(64, 'c')).toLowerCase();

function makeToken(
  idx: number,
  creator: string,
  timestamp: number,
  opts: { launchpad?: Launchpad; outcome?: OperatorTokenSummary['outcome'] } = {},
): OperatorTokenSummary {
  return {
    token: tok(idx),
    symbol: `T${idx}`,
    launchpad: opts.launchpad ?? 'eleos',
    creator,
    block: 27_000_000 + idx,
    timestamp,
    score: 70,
    band: 'high',
    liquidityUsd: opts.outcome === 'alive' ? 12_000 : 0,
    quoteLiquidityUsd: opts.outcome === 'alive' ? 6_000 : 0,
    outcome: opts.outcome ?? 'dead',
  };
}

function makeLink(
  idx: number,
  from: string,
  to: string,
  rule: 'money_chain' | 'shared_funder' = 'money_chain',
  secondSignal: string | null = rule === 'shared_funder' ? 'same_minute_funding' : null,
): OperatorLink {
  return {
    linkKey: `${rule}:${idx}:${from}:${to}`,
    fromWallet: from,
    toWallet: to,
    rule,
    txHash: tx(idx),
    block: 27_000_000 + idx,
    blockTs: 1_970_000_000,
    valueHype: 5,
    pctMoved: rule === 'money_chain' ? 92 : 20,
    secondSignal,
    createdAt: 1_970_000_000,
  };
}

function makeCtx(
  store = createMemoryStore(),
  nowFn: () => number = () => 1_970_000_000_000,
): RouteCtx {
  return {
    config: loadConfig({ SITE_DOMAIN: 'aletheia.test' }),
    dbConfigured: false,
    store,
    ai: createAiClient({ apiKey: '', baseUrl: '', models: [] }),
    cache: createReportCache(),
    scan: async () => null,
    freshness: () => ({ head: 27_600_000, indexed: 27_600_000, ts: Math.floor(nowFn() / 1000) }),
    lastTickAgeSec: () => 1,
    queueInfo: () => ({ user: 0, auto: 0, running: 0 }),
    tierOf: async () => 'scout',
    htmlTemplate: () => '<!doctype html><html><head><title>Aletheia</title></head><body></body></html>',
    clientIp: () => '127.0.0.1',
    now: nowFn,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  resetOperatorsDirectoryCache();
});

describe('Stage 3 D5: Operators directory API (/v1/operators)', () => {
  it('enforces the 2-wallet accepted-link rule, sorts by active/tokens/wallets/recent, pages with cursor, and validates params', async () => {
    const nowMs = 1_970_000_000_000;
    const nowSec = Math.floor(nowMs / 1000);
    const store = createMemoryStore();

    // Group A: 2 wallets, 3 tokens (2 in last 60m, 1 older), money_chain + shared_funder
    const gA: OperatorGroup = {
      id: 'Operator #AAAA',
      aliases: [],
      anchorWallet: w(1),
      wallets: [w(1), w(2)],
      links: [
        makeLink(1, w(1), w(2), 'money_chain'),
        makeLink(2, w(2), w(1), 'shared_funder', 'same_symbol:fox'),
      ],
      tokens: [
        makeToken(1, w(1), nowSec - 10 * 60, { launchpad: 'eleos', outcome: 'dead' }),
        makeToken(2, w(2), nowSec - 30 * 60, { launchpad: 'montra', outcome: 'emptied' }),
        makeToken(3, w(2), nowSec - 3 * 3600, { launchpad: 'eleos', outcome: 'alive' }),
      ],
      totalTokens: 3,
      deadTokens: 1,
      emptiedTokens: 1,
      aliveTokens: 1,
      unknownTokens: 0,
      updatedAt: nowSec,
    };

    // Group B: 5 wallets, 10 tokens (0 in 60m, 4 in 24h), capped trace -> "5+"
    const bWallets = [w(10), w(11), w(12), w(13), w(14)];
    const bTokens: OperatorTokenSummary[] = [];
    for (let i = 0; i < 10; i++) {
      bTokens.push(
        makeToken(100 + i, bWallets[i % 5], i < 4 ? nowSec - 2 * 3600 - i * 60 : nowSec - 3 * 86_400 - i * 60, {
          launchpad: i % 3 === 0 ? 'ascend' : 'eleos',
          outcome: i < 9 ? 'dead' : 'alive',
        }),
      );
    }
    const gB: OperatorGroup = {
      id: 'Operator #BBBB',
      aliases: [],
      anchorWallet: w(10),
      wallets: bWallets,
      links: [
        makeLink(10, w(10), w(11), 'money_chain'),
        makeLink(11, w(11), w(12), 'money_chain'),
        makeLink(12, w(12), w(13), 'money_chain'),
        makeLink(13, w(13), w(14), 'money_chain'),
      ],
      tokens: bTokens,
      totalTokens: 10,
      deadTokens: 9,
      emptiedTokens: 0,
      aliveTokens: 1,
      unknownTokens: 0,
      updatedAt: nowSec,
      traceStopReason: 'max_hops_200',
      traceTruncated: true,
    };

    // Group C: 3 wallets, 2 tokens, 1 launched 1 minute ago (most recent!), still tracing
    const gC: OperatorGroup = {
      id: 'Operator #CCCC',
      aliases: [],
      anchorWallet: w(20),
      wallets: [w(20), w(21), w(22)],
      links: [
        makeLink(20, w(20), w(21), 'money_chain'),
        makeLink(21, w(21), w(22), 'money_chain'),
      ],
      tokens: [
        makeToken(200, w(20), nowSec - 60, { launchpad: 'montra', outcome: 'dead' }),
        makeToken(201, w(21), nowSec - 2 * 86_400, { launchpad: 'montra', outcome: 'dead' }),
      ],
      totalTokens: 2,
      deadTokens: 2,
      emptiedTokens: 0,
      aliveTokens: 0,
      unknownTokens: 0,
      updatedAt: nowSec,
    };

    // Invalid group 1: only 1 wallet (must be excluded)
    const gOneWallet: OperatorGroup = {
      id: 'Operator #1111',
      aliases: [],
      anchorWallet: w(90),
      wallets: [w(90)],
      links: [makeLink(90, w(90), w(90), 'money_chain')],
      tokens: [makeToken(900, w(90), nowSec - 120)],
      totalTokens: 1,
      deadTokens: 1,
      emptiedTokens: 0,
      aliveTokens: 0,
      unknownTokens: 0,
      updatedAt: nowSec,
    };

    // Invalid group 2: 2 wallets, but ONLY unaccepted shared_funder link (missing secondSignal -> must be excluded)
    const gUnaccepted: OperatorGroup = {
      id: 'Operator #2222',
      aliases: [],
      anchorWallet: w(91),
      wallets: [w(91), w(92)],
      links: [makeLink(91, w(91), w(92), 'shared_funder', null)],
      tokens: [makeToken(901, w(91), nowSec - 120)],
      totalTokens: 1,
      deadTokens: 1,
      emptiedTokens: 0,
      aliveTokens: 0,
      unknownTokens: 0,
      updatedAt: nowSec,
    };

    await store.saveOperatorGroups!([gA, gB, gC, gOneWallet, gUnaccepted], new Map());
    await store.upsertOperatorTraceJob!({
      rootWallet: w(20),
      nextWallet: w(22),
      hintBlock: 27_000_200,
      hopsDone: 15,
      maxHops: 200,
      status: 'running',
      stopReason: null,
      updatedAt: nowSec,
    });

    const ctx = makeCtx(store, () => nowMs);

    // Default sort = active: A (2 in 60m) -> C (1 in 60m) -> B (0 in 60m, 4 in 24h); invalid groups excluded!
    const rActive = await handleEngine(
      new Request('http://test/v1/operators'),
      new URL('http://test/v1/operators'),
      'GET',
      '/v1/operators',
      ctx,
    );
    expect(rActive?.status).toBe(200);
    const body = (await rActive!.json()) as OperatorsDirectoryResponse;
    expect(body.sort).toBe('active');
    expect(body.cached).toBe(false);
    expect(body.operators.map((o) => o.id)).toEqual(['Operator #AAAA', 'Operator #CCCC', 'Operator #BBBB']);
    expect(body.activeNow.map((o) => o.id)).toEqual(['Operator #AAAA', 'Operator #CCCC']);
    expect(body.totals).toEqual({
      operators: 3,
      wallets: 10,
      walletsHasCapped: true,
      tokens: 15,
      died: 13,
      alive: 2,
      unknown: 0,
      checked: 15,
      activeLast60m: 2,
    });

    // Verify per-row details: "+", trace states, launchpad counts, link rules, died share
    const rowA = body.operators[0];
    expect(rowA.walletsDisplay).toBe('2');
    expect(rowA.walletsCapped).toBe(false);
    expect(rowA.died).toBe(2);
    expect(rowA.alive).toBe(1);
    expect(rowA.checked).toBe(3);
    expect(rowA.diedShare).toBe(66.7);
    expect(rowA.launchpads).toEqual({ eleos: 2, montra: 1 });
    expect(rowA.launchesLast60m).toBe(2);
    expect(rowA.launchesLast24h).toBe(3);
    expect(rowA.linkRules).toEqual({ money_chain: 1, shared_funder: 1 });
    expect(rowA.traceState).toBe('done');

    const rowC = body.operators[1];
    expect(rowC.traceState).toBe('still_tracing');
    expect(rowC.walletsDisplay).toBe('3');

    const rowB = body.operators[2];
    expect(rowB.traceState).toBe('capped');
    expect(rowB.walletsCapped).toBe(true);
    expect(rowB.walletsDisplay).toBe('5+');
    expect(rowB.diedShare).toBe(90);

    // Sort = tokens: B (10) -> A (3) -> C (2)
    const rTok = await handleEngine(
      new Request('http://test/v1/operators?sort=tokens'),
      new URL('http://test/v1/operators?sort=tokens'),
      'GET',
      '/v1/operators',
      ctx,
    );
    const bodyTok = (await rTok!.json()) as OperatorsDirectoryResponse;
    expect(bodyTok.cached).toBe(true);
    expect(bodyTok.operators.map((o) => o.id)).toEqual(['Operator #BBBB', 'Operator #AAAA', 'Operator #CCCC']);

    // Sort = wallets: B (5) -> C (3) -> A (2)
    const rWal = await handleEngine(
      new Request('http://test/v1/operators?sort=wallets'),
      new URL('http://test/v1/operators?sort=wallets'),
      'GET',
      '/v1/operators',
      ctx,
    );
    expect(((await rWal!.json()) as OperatorsDirectoryResponse).operators.map((o) => o.id)).toEqual([
      'Operator #BBBB',
      'Operator #CCCC',
      'Operator #AAAA',
    ]);

    // Sort = recent: C (60s ago) -> A (10m ago) -> B (2h ago)
    const rRec = await handleEngine(
      new Request('http://test/v1/operators?sort=recent'),
      new URL('http://test/v1/operators?sort=recent'),
      'GET',
      '/v1/operators',
      ctx,
    );
    expect(((await rRec!.json()) as OperatorsDirectoryResponse).operators.map((o) => o.id)).toEqual([
      'Operator #CCCC',
      'Operator #AAAA',
      'Operator #BBBB',
    ]);

    // Cursor paging: limit=2 page 1 -> nextCursor="2", page 2 -> 1 row, hasMore=false
    const rP1 = await handleEngine(
      new Request('http://test/v1/operators?sort=tokens&limit=2'),
      new URL('http://test/v1/operators?sort=tokens&limit=2'),
      'GET',
      '/v1/operators',
      ctx,
    );
    const p1 = (await rP1!.json()) as OperatorsDirectoryResponse;
    expect(p1.operators.map((o) => o.id)).toEqual(['Operator #BBBB', 'Operator #AAAA']);
    expect(p1.hasMore).toBe(true);
    expect(p1.nextCursor).toBe('2');

    const rP2 = await handleEngine(
      new Request('http://test/v1/operators?sort=tokens&limit=2&cursor=2'),
      new URL('http://test/v1/operators?sort=tokens&limit=2&cursor=2'),
      'GET',
      '/v1/operators',
      ctx,
    );
    const p2 = (await rP2!.json()) as OperatorsDirectoryResponse;
    expect(p2.operators.map((o) => o.id)).toEqual(['Operator #CCCC']);
    expect(p2.hasMore).toBe(false);
    expect(p2.nextCursor).toBeNull();

    // Validation errors -> 400
    const badSort = await handleEngine(
      new Request('http://test/v1/operators?sort=bogus'),
      new URL('http://test/v1/operators?sort=bogus'),
      'GET',
      '/v1/operators',
      ctx,
    );
    expect(badSort?.status).toBe(400);

    const badCursor = await handleEngine(
      new Request('http://test/v1/operators?cursor=abc'),
      new URL('http://test/v1/operators?cursor=abc'),
      'GET',
      '/v1/operators',
      ctx,
    );
    expect(badCursor?.status).toBe(400);
  });

  it('distinguishes the 60-minute active-now window cleanly (59 min IN vs 61 min OUT)', async () => {
    const nowMs = 1_970_010_000_000;
    const nowSec = Math.floor(nowMs / 1000);
    const store = createMemoryStore();

    const g59: OperatorGroup = {
      id: 'Operator #5959',
      aliases: [],
      anchorWallet: w(59),
      wallets: [w(59), w(60)],
      links: [makeLink(59, w(59), w(60), 'money_chain')],
      tokens: [makeToken(59, w(59), nowSec - 59 * 60)],
      totalTokens: 1,
      deadTokens: 1,
      emptiedTokens: 0,
      aliveTokens: 0,
      unknownTokens: 0,
      updatedAt: nowSec,
    };

    const g61: OperatorGroup = {
      id: 'Operator #6161',
      aliases: [],
      anchorWallet: w(61),
      wallets: [w(61), w(62)],
      links: [makeLink(61, w(61), w(62), 'money_chain')],
      tokens: [makeToken(61, w(61), nowSec - 61 * 60)],
      totalTokens: 1,
      deadTokens: 1,
      emptiedTokens: 0,
      aliveTokens: 0,
      unknownTokens: 0,
      updatedAt: nowSec,
    };

    await store.saveOperatorGroups!([g59, g61], new Map());
    const ctx = makeCtx(store, () => nowMs);
    const res = await handleEngine(
      new Request('http://test/v1/operators'),
      new URL('http://test/v1/operators'),
      'GET',
      '/v1/operators',
      ctx,
    );
    const body = (await res!.json()) as OperatorsDirectoryResponse;
    expect(body.activeNow.map((x) => x.id)).toEqual(['Operator #5959']);
    const r59 = body.operators.find((x) => x.id === 'Operator #5959')!;
    const r61 = body.operators.find((x) => x.id === 'Operator #6161')!;
    expect(r59.launchesLast60m).toBe(1);
    expect(r59.launchesLast24h).toBe(1);
    expect(r61.launchesLast60m).toBe(0);
    expect(r61.launchesLast24h).toBe(1);
  });

  it('caches for 60 s in memory with zero RPC calls, rebuilds after TTL, exposes operatorsDirectory on /health, and handles empty store & rate limit', async () => {
    let fakeNow = 1_970_020_000_000;
    const store = createMemoryStore();
    const listSpy = vi.spyOn(store, 'listOperatorGroups');
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const ctx = makeCtx(store, () => fakeNow);

    // 1. Empty store returns zero rows and zero fake entries
    const rEmpty = await handleEngine(
      new Request('http://test/v1/operators'),
      new URL('http://test/v1/operators'),
      'GET',
      '/v1/operators',
      ctx,
    );
    expect(rEmpty?.status).toBe(200);
    const emptyBody = (await rEmpty!.json()) as OperatorsDirectoryResponse;
    expect(emptyBody.operators).toEqual([]);
    expect(emptyBody.activeNow).toEqual([]);
    expect(emptyBody.totals.operators).toBe(0);
    expect(emptyBody.cached).toBe(false);
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).not.toHaveBeenCalled();

    // /health reports operatorsDirectory = { rows, builtAtMs, buildMs }
    const rHealth1 = await handleEngine(
      new Request('http://test/health'),
      new URL('http://test/health'),
      'GET',
      '/health',
      ctx,
    );
    const h1 = (await rHealth1!.json()) as {
      operatorsDirectory: { rows: number; builtAtMs: number | null; buildMs: number | null };
    };
    expect(h1.operatorsDirectory.rows).toBe(0);
    expect(h1.operatorsDirectory.builtAtMs).toBe(fakeNow);
    expect(typeof h1.operatorsDirectory.buildMs).toBe('number');

    // Add a real group while cache is warm -> within 60 s, cached response is returned without re-reading store
    const nowSec = Math.floor(fakeNow / 1000);
    await store.saveOperatorGroups!(
      [
        {
          id: 'Operator #CAFE',
          aliases: [],
          anchorWallet: w(70),
          wallets: [w(70), w(71)],
          links: [makeLink(70, w(70), w(71), 'money_chain')],
          tokens: [makeToken(70, w(70), nowSec - 60)],
          totalTokens: 1,
          deadTokens: 1,
          emptiedTokens: 0,
          aliveTokens: 0,
          unknownTokens: 0,
          updatedAt: nowSec,
        },
      ],
      new Map(),
    );
    fakeNow += OPERATORS_DIRECTORY_TTL_MS - 1_000;
    const rCached = await handleEngine(
      new Request('http://test/v1/operators'),
      new URL('http://test/v1/operators'),
      'GET',
      '/v1/operators',
      ctx,
    );
    const cachedBody = (await rCached!.json()) as OperatorsDirectoryResponse;
    expect(cachedBody.cached).toBe(true);
    expect(cachedBody.operators).toEqual([]);
    expect(listSpy).toHaveBeenCalledTimes(1);

    // Advance past 60 s -> cache expires, rebuilds from store, updates /health.operatorsDirectory.rows = 1
    fakeNow += 2_000;
    const rFresh = await handleEngine(
      new Request('http://test/v1/operators'),
      new URL('http://test/v1/operators'),
      'GET',
      '/v1/operators',
      ctx,
    );
    const freshBody = (await rFresh!.json()) as OperatorsDirectoryResponse;
    expect(freshBody.cached).toBe(false);
    expect(freshBody.operators.length).toBe(1);
    expect(freshBody.operators[0].id).toBe('Operator #CAFE');
    expect(listSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy).not.toHaveBeenCalled();

    const rHealth2 = await handleEngine(
      new Request('http://test/health'),
      new URL('http://test/health'),
      'GET',
      '/health',
      ctx,
    );
    const h2 = (await rHealth2!.json()) as {
      operatorsDirectory: { rows: number; builtAtMs: number | null; buildMs: number | null };
    };
    expect(h2.operatorsDirectory.rows).toBe(1);
    expect(h2.operatorsDirectory.builtAtMs).toBe(fakeNow);

    // Rate limit matches other read endpoints (OPERATOR_PER_MINUTE = 40)
    const rlStore = createMemoryStore();
    const rlCtx = makeCtx(rlStore, () => fakeNow);
    let lastStatus = 200;
    for (let i = 0; i <= OPERATOR_PER_MINUTE; i++) {
      const r = await handleEngine(
        new Request('http://test/v1/operators'),
        new URL('http://test/v1/operators'),
        'GET',
        '/v1/operators',
        rlCtx,
      );
      lastStatus = r!.status;
    }
    expect(lastStatus).toBe(429);
  });

  it('serves /operators with HTTP 200 and server-side title "Operators · Aletheia", and includes /operators in /sitemap.xml', async () => {
    const ctx = makeCtx();
    const pageRes = await dispatchRoute(new Request('https://aletheia.test/operators'), ctx);
    expect(pageRes?.status).toBe(200);
    const html = await pageRes!.text();
    expect(html).toContain('<title>Operators · Aletheia</title>');

    const sitemapRes = await handleApi(
      new Request('https://aletheia.test/sitemap.xml'),
      new URL('https://aletheia.test/sitemap.xml'),
      'GET',
      '/sitemap.xml',
      ctx,
    );
    expect(sitemapRes?.status).toBe(200);
    expect(await sitemapRes!.text()).toContain('<loc>https://aletheia.test/operators</loc>');
  });
});

describe('Stage 3 D5: OperatorsPage UI, Shell title, and ways in', () => {
  it('renders rows with capped "+", links to /operator/<id>, active-now empty wording, totals, sort switch, and sets tab title "Operators · Aletheia"', async () => {
    const mockRes: OperatorsDirectoryResponse = {
      sort: 'active',
      limit: 50,
      builtAtMs: 1_970_000_000_000,
      cached: false,
      totals: {
        operators: 2,
        wallets: 205,
        walletsHasCapped: true,
        tokens: 1630,
        died: 1625,
        alive: 5,
        unknown: 0,
        checked: 1630,
        activeLast60m: 0,
      },
      activeNow: [],
      operators: [
        {
          id: 'Operator #B017',
          code: 'B017',
          wallets: 201,
          walletsDisplay: '201+',
          walletsCapped: true,
          tokens: 1620,
          died: 1619,
          alive: 1,
          unknown: 0,
          checked: 1620,
          diedShare: 99.9,
          launchpads: { eleos: 1618, montra: 2 },
          firstLaunchAt: 1_969_000_000,
          lastLaunchAt: 1_969_990_000,
          launchesLast60m: 0,
          launchesLast24h: 24,
          linkRules: { money_chain: 200, shared_funder: 0 },
          traceState: 'capped',
          traceStopReason: 'max_hops_200',
        },
        {
          id: 'Operator #DC21',
          code: 'DC21',
          wallets: 4,
          walletsDisplay: '4',
          walletsCapped: false,
          tokens: 10,
          died: 6,
          alive: 4,
          unknown: 0,
          checked: 10,
          diedShare: 60,
          launchpads: { eleos: 10 },
          firstLaunchAt: 1_969_500_000,
          lastLaunchAt: 1_969_980_000,
          launchesLast60m: 0,
          launchesLast24h: 3,
          linkRules: { money_chain: 2, shared_funder: 1 },
          traceState: 'still_tracing',
          traceStopReason: null,
        },
      ],
      hasMore: false,
      nextCursor: null,
    };

    const dirSpy = vi.spyOn(api, 'operatorsDirectory').mockResolvedValue(mockRes);

    render(
      <MemoryRouter initialEntries={['/operators']}>
        <Shell>
          <Routes>
            <Route path="/operators" element={<OperatorsPage />} />
          </Routes>
        </Shell>
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText('Operator #B017')).toBeTruthy());
    expect(document.title).toBe('Operators · Aletheia');
    // Mobile bottom tabbar remains at 4 tabs (Home, Intel, Live, Docs)
    const tabbarLinks = document.querySelectorAll('#tabbar a');
    expect(tabbarLinks.length).toBe(4);

    // Totals line and Active-now empty wording
    expect(screen.getByTestId('operators-totals').textContent).toContain(
      '2 operators · 205+ wallets · 1,630 tokens · 1,625 died',
    );
    expect(screen.getByText('No operator launched in the last hour.')).toBeTruthy();

    // Links point to /operator/<id>, "+" shown for capped trace, no accusatory labels
    const linkB017 = screen.getByRole('link', { name: 'Operator #B017' });
    expect(linkB017.getAttribute('href')).toBe('/operator/B017');
    const linkDC21 = screen.getByRole('link', { name: 'Operator #DC21' });
    expect(linkDC21.getAttribute('href')).toBe('/operator/DC21');
    expect(screen.getByText('201+')).toBeTruthy();
    expect(screen.getByText('capped')).toBeTruthy();
    expect(screen.getByText('still tracing')).toBeTruthy();
    expect(document.body.textContent?.toLowerCase()).not.toContain('scammer');

    // Switching sort re-fetches with sort=tokens
    fireEvent.click(screen.getByRole('button', { name: 'Most tokens' }));
    await waitFor(() =>
      expect(dirSpy).toHaveBeenCalledWith(expect.objectContaining({ sort: 'tokens' })),
    );
  });

  it('renders honest empty state and error state with zero fake rows', async () => {
    vi.spyOn(api, 'operatorsDirectory').mockResolvedValueOnce({
      sort: 'active',
      limit: 50,
      builtAtMs: 1_970_000_000_000,
      cached: false,
      totals: { operators: 0, wallets: 0, walletsHasCapped: false, tokens: 0, died: 0, alive: 0, unknown: 0, checked: 0, activeLast60m: 0 },
      activeNow: [],
      operators: [],
      hasMore: false,
      nextCursor: null,
    });

    const { unmount } = render(
      <MemoryRouter initialEntries={['/operators']}>
        <OperatorsPage />
      </MemoryRouter>,
    );
    await waitFor(() =>
      expect(screen.getByText('No funding-linked operator networks stored yet.')).toBeTruthy(),
    );
    expect(screen.queryByRole('table')).toBeNull();
    unmount();

    vi.spyOn(api, 'operatorsDirectory').mockResolvedValueOnce(null);
    render(
      <MemoryRouter initialEntries={['/operators']}>
        <OperatorsPage />
      </MemoryRouter>,
    );
    await waitFor(() =>
      expect(screen.getByText('Could not load operators right now.')).toBeTruthy(),
    );
  });

  it('provides ways in from /operator/:id, /live Radar, and Docs Methodology', async () => {
    vi.spyOn(api, 'operatorById').mockResolvedValue(null);
    const { unmount: u1 } = render(
      <MemoryRouter initialEntries={['/operator/B017']}>
        <Routes>
          <Route path="/operator/:id" element={<OperatorPage />} />
        </Routes>
      </MemoryRouter>,
    );
    const allOps = screen.getByRole('link', { name: 'All operators' });
    expect(allOps.getAttribute('href')).toBe('/operators');
    u1();

    vi.spyOn(api, 'radarLaunches').mockResolvedValue({
      launches: [],
      freshness: null,
      nextCursor: null,
      totalMatching: 0,
      hiddenFarmsCount: 0,
      missingDataCount: 0,
      ignoredFilters: [],
      backfill: null,
    });
    vi.spyOn(api, 'health').mockResolvedValue({ ok: true, db: true, ai: true });
    const { unmount: u2 } = render(
      <MemoryRouter initialEntries={['/live']}>
        <LiveRadar />
      </MemoryRouter>,
    );
    const radarLink = screen.getByRole('link', { name: /Operators/i });
    expect(radarLink.getAttribute('href')).toBe('/operators');
    u2();

    render(
      <MemoryRouter initialEntries={['/docs']}>
        <Methodology />
      </MemoryRouter>,
    );
    expect(screen.getByRole('heading', { name: 'Operators' })).toBeTruthy();
    const docsLink = screen.getByRole('link', { name: /Browse all operators/i });
    expect(docsLink.getAttribute('href')).toBe('/operators');
  });

  it('D5.1: computes diedShare over checked tokens only (677/7/1/669 -> 87.5), shows "not checked yet", and omits share when 0 or <5 tokens are checked', async () => {
    const nowMs = 1_970_030_000_000;
    const nowSec = Math.floor(nowMs / 1000);
    const store = createMemoryStore();

    // Row 1: 677 tokens (7 died, 1 alive, 669 unknown) -> checked = 8, diedShare = 87.5 ("88% of checked")
    const gUnknownHeavy: OperatorGroup = {
      id: 'Operator #1C59',
      aliases: [],
      anchorWallet: w(301),
      wallets: [w(301), w(302)],
      links: [makeLink(301, w(301), w(302), 'money_chain')],
      tokens: [
        makeToken(301, w(301), nowSec - 120, { launchpad: 'eleos', outcome: 'dead' }),
      ],
      totalTokens: 677,
      deadTokens: 7,
      emptiedTokens: 0,
      aliveTokens: 1,
      unknownTokens: 669,
      updatedAt: nowSec,
    };

    // Row 2: 0 checked (5 unknown) -> checked = 0, diedShare = null, UI omits share
    const gZeroChecked: OperatorGroup = {
      id: 'Operator #0000',
      aliases: [],
      anchorWallet: w(303),
      wallets: [w(303), w(304)],
      links: [makeLink(302, w(303), w(304), 'money_chain')],
      tokens: [
        makeToken(302, w(303), nowSec - 240, { launchpad: 'montra', outcome: 'unknown' }),
      ],
      totalTokens: 5,
      deadTokens: 0,
      emptiedTokens: 0,
      aliveTokens: 0,
      unknownTokens: 5,
      updatedAt: nowSec,
    };

    // Row 3: 3 checked (2 died, 1 alive, 0 unknown) -> checked = 3 (< 5), API diedShare = 66.7, UI omits share
    const gThreeChecked: OperatorGroup = {
      id: 'Operator #3333',
      aliases: [],
      anchorWallet: w(305),
      wallets: [w(305), w(306)],
      links: [makeLink(303, w(305), w(306), 'money_chain')],
      tokens: [
        makeToken(303, w(305), nowSec - 360, { launchpad: 'eleos', outcome: 'dead' }),
        makeToken(304, w(305), nowSec - 400, { launchpad: 'eleos', outcome: 'dead' }),
        makeToken(305, w(306), nowSec - 420, { launchpad: 'eleos', outcome: 'alive' }),
      ],
      totalTokens: 3,
      deadTokens: 2,
      emptiedTokens: 0,
      aliveTokens: 1,
      unknownTokens: 0,
      updatedAt: nowSec,
    };

    await store.saveOperatorGroups!([gUnknownHeavy, gZeroChecked, gThreeChecked], new Map());
    const ctx = makeCtx(store, () => nowMs);
    const res = await handleEngine(
      new Request('http://test/v1/operators?sort=tokens'),
      new URL('http://test/v1/operators?sort=tokens'),
      'GET',
      '/v1/operators',
      ctx,
    );
    expect(res?.status).toBe(200);
    const body = (await res!.json()) as OperatorsDirectoryResponse;
    // Sort "tokens" still orders by totalTokens: 677 -> 5 -> 3
    expect(body.operators.map((o) => o.id)).toEqual(['Operator #1C59', 'Operator #0000', 'Operator #3333']);

    const r1 = body.operators[0];
    expect(r1.checked).toBe(8);
    expect(r1.unknown).toBe(669);
    expect(r1.diedShare).toBe(87.5);

    const r0 = body.operators[1];
    expect(r0.checked).toBe(0);
    expect(r0.diedShare).toBeNull();

    const r3 = body.operators[2];
    expect(r3.checked).toBe(3);
    expect(r3.diedShare).toBe(66.7);

    expect(body.totals.unknown).toBe(674);
    expect(body.totals.checked).toBe(11);

    // Render OperatorsPage with this exact API response and verify UI wording for all 3 rows + totals line
    vi.spyOn(api, 'operatorsDirectory').mockResolvedValue(body);
    render(
      <MemoryRouter initialEntries={['/operators']}>
        <OperatorsPage />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getAllByText('Operator #1C59').length).toBeGreaterThanOrEqual(1));
    // Totals line includes not checked yet count
    expect(screen.getByTestId('operators-totals').textContent).toContain('685 tokens · 9 died · 674 not checked yet');

    // Table rows check
    const tableRows = document.querySelectorAll('table.op-dir-table tbody tr');
    expect(tableRows.length).toBe(3);
    // Row 1 (677/7/1/669): shows "669 not checked yet" and "88% of checked"
    expect(tableRows[0].textContent).toContain('7 died');
    expect(tableRows[0].textContent).toContain('1 alive');
    expect(tableRows[0].textContent).toContain('669 not checked yet');
    expect(tableRows[0].textContent).toContain('88% of checked');

    // Row 2 (0 checked / 5 unknown): shows "5 not checked yet" and NO percentage / "of checked"
    expect(tableRows[1].textContent).toContain('5 not checked yet');
    expect(tableRows[1].textContent).not.toContain('of checked');
    expect(tableRows[1].textContent).not.toContain('%');

    // Row 3 (3 checked < 5): shows "2 died · 1 alive" and NO percentage / "of checked"
    expect(tableRows[2].textContent).toContain('2 died');
    expect(tableRows[2].textContent).toContain('1 alive');
    expect(tableRows[2].textContent).not.toContain('of checked');
    expect(tableRows[2].textContent).not.toContain('%');

    // Active now cards also show unknown count & omit share for <5 checked (ordered by launchesLast60m: #3333 -> #1C59 -> #0000)
    const activeCards = Array.from(document.querySelectorAll('.op-dir-active-item'));
    expect(activeCards.length).toBe(3);
    const card1C59 = activeCards.find((el) => el.textContent?.includes('Operator #1C59'));
    const card0000 = activeCards.find((el) => el.textContent?.includes('Operator #0000'));
    const card3333 = activeCards.find((el) => el.textContent?.includes('Operator #3333'));
    expect(card1C59?.textContent).toContain('669 not checked yet');
    expect(card1C59?.textContent).toContain('88% of checked');
    expect(card0000?.textContent).toContain('5 not checked yet');
    expect(card0000?.textContent).not.toContain('of checked');
    expect(card0000?.textContent).not.toContain('%');
    expect(card3333?.textContent).toContain('2 died · 1 alive');
    expect(card3333?.textContent).not.toContain('of checked');
    expect(card3333?.textContent).not.toContain('%');
  });
});
