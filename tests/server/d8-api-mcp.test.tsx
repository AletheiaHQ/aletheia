// Stage 3 D8: Public API page (/api) + stateless Streamable HTTP MCP endpoint (POST /mcp).
// Tests: initialize, notifications/initialized, ping, tools/list, tools/call for all 6 read-only tools,
// exact disclaimer line on every result, fresh-scan limit (10/min), per-IP /mcp limit (30/min),
// invalid params & bad protocol requests, 16 KB body cap, /health.mcp 5-min rolling stats,
// SSR /api title + /sitemap.xml, ApiPage UI endpoint list + MCP config, Footer & Docs links, 4-tab nav.
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { createMemoryStore } from '../../server/db/memoryStore';
import { createReportCache } from '../../server/engine/cache';
import { getMcpHealth } from '../../server/engine/mcpStats';
import { dispatchRoute, type RouteCtx } from '../../server/routes/context';
import { resetScanDedup, SCAN_FRESH_PER_MINUTE } from '../../server/routes/engine';
import {
  MCP_DISCLAIMER,
  MCP_MAX_BODY_BYTES,
  MCP_PER_MINUTE,
  MCP_PROTOCOL_VERSION,
  MCP_TOOLS,
} from '../../server/routes/mcp';
import { loadConfig, type AppStore } from '../../server/types';
import { Footer } from '../../src/components/Footer';
import { Methodology } from '../../src/components/Methodology';
import { Shell } from '../../src/components/Shell';
import ApiPage from '../../src/pages/ApiPage';
import type {
  FirstBuyersResponse,
  OperatorGroup,
  OperatorLink,
  ScanReport,
} from '../../src/lib/types';

function addr(n: number): string {
  return '0x' + n.toString(16).padStart(40, '0');
}

function tx(n: number): string {
  return '0x' + n.toString(16).padStart(64, '0');
}

function makeReport(token: string, symbol: string, creator: string, opts: { score?: number; operatorText?: string } = {}): ScanReport {
  const score = opts.score ?? 27;
  const band = score <= 30 ? 'low' : score <= 60 ? 'caution' : 'high';
  return {
    token: {
      address: token,
      name: symbol,
      symbol,
      decimals: 18,
      supply: '1000000000000000000000000',
      launchpad: 'montra',
      creator,
      createdBlock: 27_100_000,
      createdAtTs: 1_995_000_000,
      poolId: null,
      poolManager: null,
      hook: null,
    },
    score,
    band,
    scoreVersion: 4,
    checks: [
      { id: 'creator', level: band, value: opts.operatorText ?? 'first launch', evidence: [] },
      { id: 'holders', level: 'low', value: 'top 10 · 18%', evidence: [] },
      { id: 'exit', level: 'caution', value: '$50 and $500 quoted', evidence: [] },
      { id: 'liquidity', level: 'low', value: '$12k quote depth', evidence: [] },
      { id: 'contract', level: 'low', value: 'standard launchpad token', evidence: [] },
      { id: 'socials', level: 'low', value: 'website + X listed', evidence: [] },
      { id: 'live', level: 'unknown', value: 'not watched from launch', evidence: [] },
    ],
    why: ['first launch'],
    forcedHigh: null,
    forcedHighs: [],
    scannedAt: '2026-12-19T14:00:00.000Z',
    durationMs: 900,
  };
}

function mcpReq(body: unknown, opts: { method?: string; contentType?: string; rawBody?: string } = {}): Request {
  const method = opts.method ?? 'POST';
  const headers: Record<string, string> = {};
  if (opts.contentType !== undefined) headers['content-type'] = opts.contentType;
  else if (method === 'POST') headers['content-type'] = 'application/json';
  return new Request('https://aletheiascan.xyz/mcp', {
    method,
    headers,
    body: method === 'POST' ? (opts.rawBody ?? JSON.stringify(body)) : undefined,
  });
}

function makeCtx(
  store: AppStore,
  nowFn: () => number,
  opts: {
    ownToken?: string;
    ip?: () => string;
    scan?: RouteCtx['scan'];
    getOperatorById?: RouteCtx['getOperatorById'];
    readWalletChainState?: RouteCtx['readWalletChainState'];
  } = {},
): RouteCtx {
  return {
    config: loadConfig({ SITE_DOMAIN: 'aletheiascan.xyz', TOKEN_ADDRESS: opts.ownToken ?? '' }),
    dbConfigured: false,
    store,
    ai: { configured: false, complete: async () => null, stream: async () => false },
    cache: createReportCache(),
    scan: opts.scan ?? (async () => null),
    getOperatorById: opts.getOperatorById,
    readWalletChainState: opts.readWalletChainState,
    freshness: () => ({ head: 27_900_000, indexed: 27_900_000, ts: Math.floor(nowFn() / 1000) }),
    lastTickAgeSec: () => 1,
    queueInfo: () => ({ user: 0, auto: 0, running: 0 }),
    tierOf: async () => 'scout',
    htmlTemplate: () =>
      '<!doctype html><html><head><title>Aletheia</title></head><body><div id="root"></div></body></html>',
    clientIp: opts.ip ?? (() => '10.0.0.1'),
    now: nowFn,
  };
}

beforeEach(() => {
  resetScanDedup();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Stage 3 D8: POST /mcp stateless Streamable HTTP MCP server', () => {
  it('handles initialize, notifications/initialized, ping, tools/list, and all 6 tools via tools/call with disclaimer on every result', async () => {
    const store = createMemoryStore();
    const nowSec = 1_996_000_000;
    const nowMs = nowSec * 1000;

    const tokTroy = addr(0x597e);
    const crTroy = addr(0x359d);
    const tokOwn = addr(0x9999);
    const wParent = addr(0xb001);
    const wChild = addr(0xb002);
    const tokOp = addr(0x7001);
    const tokFarm = addr(0x7002);
    const tokClean = addr(0x7003);

    const troyReport = makeReport(tokTroy, 'Troy', crTroy, {
      score: 27,
      operatorText: '4 earlier tokens · funding-linked to Operator #D801: 2 wallets, 3 tokens, 2 died',
    });

    const mcLink: OperatorLink = {
      linkKey: `mc:${wParent}:${wChild}`,
      fromWallet: wParent,
      toWallet: wChild,
      rule: 'money_chain',
      txHash: tx(101),
      block: 27_500_000,
      blockTs: nowSec - 3600,
      valueHype: 12.5,
      pctMoved: 98,
      secondSignal: null,
      createdAt: nowSec,
    };
    const opGroup: OperatorGroup = {
      id: 'Operator #D801',
      aliases: ['Operator #AAAA'],
      anchorWallet: wParent,
      wallets: [wParent, wChild],
      links: [mcLink],
      tokens: [
        {
          token: tokOp,
          symbol: 'OPTOK',
          launchpad: 'eleos',
          creator: wChild,
          block: 27_500_100,
          timestamp: nowSec - 3000,
          score: 76,
          band: 'high',
          liquidityUsd: 0,
          outcome: 'dead',
        },
      ],
      totalTokens: 1,
      deadTokens: 1,
      emptiedTokens: 0,
      aliveTokens: 0,
      unknownTokens: 0,
      updatedAt: nowSec,
    };
    await store.putOperatorLinks!([mcLink]);
    await store.saveOperatorGroups!([opGroup], new Map([['Operator #AAAA', 'Operator #D801']]));
    await store.upsertOperatorCreatorLaunches!([
      {
        token: tokOp,
        symbol: 'OPTOK',
        launchpad: 'eleos',
        creator: wChild,
        block: 27_500_100,
        timestamp: nowSec - 3000,
        score: 76,
        band: 'high',
        liquidityUsd: 0,
        quoteLiquidityUsd: 0,
        hasDiedEvent: true,
        hasEmptiedEvent: false,
      },
    ]);
    await store.putFirstFunder!({
      wallet: wChild,
      funder: wParent,
      txHash: tx(101),
      block: 27_500_000,
      blockTs: nowSec - 3600,
      valueWei: '12500000000000000000',
      valueHype: 12.5,
      funderBalBeforeWei: '12750000000000000000',
      funderPctMoved: 98,
      funderNonceNow: 4,
      funderIsContract: false,
      status: 'found',
      readAt: nowSec,
    });
    const fb: FirstBuyersResponse = {
      token: tokTroy,
      symbol: 'Troy',
      launchpad: 'montra',
      createdBlock: 27_100_000,
      createdAtTs: nowSec - 5 * 86_400,
      launchSupply: '1000000',
      readStatus: 'complete_70',
      complete: true,
      windowEndBlock: 27_100_100,
      windowEndTs: nowSec - 5 * 86_400 + 100,
      balancesBlock: 27_900_000,
      balancesBlockTs: nowSec,
      summary: {
        buyerCount: 1, totalPctSupply: 2.5, sniperCount: 0, sniperPctSupply: 0, bundleCount: 0,
        bundlePctSupply: 0, launchBlockBuyerCount: 0, launchBlockBuyPct: 0, holding: 1,
        soldPart: 0, soldAll: 0, movedOut: 0, notRead: 0,
      },
      buyers: [
        {
          rank: 1,
          wallet: wChild,
          blocksAfterLaunch: 3,
          firstBuyBlock: 27_100_003,
          firstBuyTx: tx(202),
          amountBoughtWei: '25000',
          pctSupply: 2.5,
          buyCount: 1,
          tags: [],
          status: 'holding',
          pctLeft: 100,
          soldPct: 0,
          movedPct: 0,
        },
      ],
    };
    await store.putFirstBuyers!(fb, nowSec);

    await store.upsertRadarLaunches!([
      {
        token: tokClean,
        symbol: 'CLEAN',
        launchpad: 'montra',
        creator: crTroy,
        block: 27_890_000,
        timestamp: nowSec - 600,
        creatorLaunches24h: 1,
        launchFarm: false,
        scanned: true,
        score: 28,
        band: 'low',
        liquidityUsd: 8_000,
        quoteLiquidityUsd: 4_000,
        creatorHoldingPct: 1,
        top10Pct: 19,
        firstBlockBuyPct: 2,
        forcedHigh: null,
        forcedHighs: [],
      },
      {
        token: tokFarm,
        symbol: 'FARM',
        launchpad: 'eleos',
        creator: wChild,
        block: 27_890_010,
        timestamp: nowSec - 300,
        creatorLaunches24h: 40,
        launchFarm: true,
        scanned: true,
        score: 82,
        band: 'high',
        liquidityUsd: 0,
        quoteLiquidityUsd: 0,
        creatorHoldingPct: 0,
        top10Pct: 20,
        firstBlockBuyPct: 0,
        forcedHigh: null,
        forcedHighs: [],
      },
    ]);

    await store.insertTokenOutcomes!([
      {
        token: tokOp,
        symbol: 'OPTOK',
        band: 'high',
        score: 76,
        scoreVersion: 4,
        launchpad: 'eleos',
        launchFarm: false,
        createdAt: nowSec - 2 * 86_400,
        scoredAt: nowSec - 2 * 86_400 + 30,
        outcome: 'died',
        reason: 'Pool emptied within 24 h',
        decidedAt: nowSec - 86_400,
      },
      {
        token: tokTroy,
        symbol: 'Troy',
        band: 'low',
        score: 27,
        scoreVersion: 4,
        launchpad: 'montra',
        launchFarm: false,
        createdAt: nowSec - 3 * 86_400,
        scoredAt: nowSec - 3 * 86_400 + 40,
        outcome: 'alive',
        reason: 'alive at 24 h',
        decidedAt: nowSec - 2 * 86_400,
      },
    ]);

    let scanCalls = 0;
    const ctx = makeCtx(store, () => nowMs, {
      ownToken: tokOwn,
      scan: async (a) => {
        scanCalls++;
        if (a === tokTroy) return troyReport;
        return null;
      },
      getOperatorById: async (id) => {
        const clean = id.replace(/^(?:Operator\s+)?#/i, '').toUpperCase();
        if (clean === 'D801' || clean === 'AAAA') return opGroup;
        return null;
      },
      readWalletChainState: async () => ({ status: 'ok', balanceHype: 1.5, txCount: 42 }),
    });
    ctx.cache.put(tokTroy, troyReport);

    // 1. initialize
    const initRes = await dispatchRoute(
      mcpReq({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', clientInfo: { name: 'test', version: '1.0' } } }),
      ctx,
    );
    expect(initRes?.status).toBe(200);
    const initJson = (await initRes!.json()) as { result: { protocolVersion: string; serverInfo: { name: string }; capabilities: { tools: object } } };
    expect(initJson.result.protocolVersion).toBe(MCP_PROTOCOL_VERSION);
    expect(initJson.result.serverInfo.name).toBe('aletheia');
    expect(initJson.result.capabilities.tools).toBeDefined();

    // 2. notifications/initialized -> 202 Accepted
    const notifRes = await dispatchRoute(mcpReq({ jsonrpc: '2.0', method: 'notifications/initialized' }), ctx);
    expect(notifRes?.status).toBe(202);

    // 3. ping -> {}
    const pingRes = await dispatchRoute(mcpReq({ jsonrpc: '2.0', id: 'p1', method: 'ping' }), ctx);
    expect(pingRes?.status).toBe(200);
    expect((await pingRes!.json()).result).toEqual({});

    // 4. tools/list -> all 6 read-only tools, zero advice words (safe/buy/sell) in descriptions
    const listRes = await dispatchRoute(mcpReq({ jsonrpc: '2.0', id: 2, method: 'tools/list' }), ctx);
    expect(listRes?.status).toBe(200);
    const listJson = (await listRes!.json()) as { result: { tools: typeof MCP_TOOLS } };
    expect(listJson.result.tools.map((t) => t.name)).toEqual([
      'scan_token',
      'get_operator',
      'get_wallet',
      'list_operators',
      'recent_launches',
      'track_record',
    ]);
    for (const tool of listJson.result.tools) {
      expect(tool.annotations.readOnlyHint).toBe(true);
      expect(tool.description.toLowerCase()).not.toMatch(/\b(safe|buy|sell)\b/);
    }

    const assertToolEndsWithDisclaimer = (j: { result: { content: Array<{ type: string; text: string }>; isError?: boolean; structuredContent?: Record<string, unknown> } }) => {
      expect(j.result.content[0].type).toBe('text');
      expect(j.result.content[0].text.endsWith(MCP_DISCLAIMER)).toBe(true);
    };

    // 5a. tools/call scan_token (cached hit -> scanCalls stays 0)
    const stRes = await dispatchRoute(
      mcpReq({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'scan_token', arguments: { address: tokTroy } } }),
      ctx,
    );
    const stJson = await stRes!.json();
    expect(stJson.result.isError).toBe(false);
    assertToolEndsWithDisclaimer(stJson);
    expect(scanCalls).toBe(0);
    expect(stJson.result.structuredContent).toMatchObject({
      address: tokTroy,
      symbol: 'Troy',
      score: 27,
      band: 'low',
      cached: true,
      reportUrl: `https://aletheiascan.xyz/scan/${tokTroy}`,
    });
    expect(stJson.result.structuredContent.checks.length).toBe(7);
    expect(stJson.result.structuredContent.operatorLine).toContain('Operator #D801');

    // 5b. scan_token own token -> never grades own token, ends with disclaimer
    const ownRes = await dispatchRoute(
      mcpReq({ jsonrpc: '2.0', id: 30, method: 'tools/call', params: { name: 'scan_token', arguments: { address: tokOwn } } }),
      ctx,
    );
    const ownJson = await ownRes!.json();
    expect(ownJson.result.isError).toBe(false);
    assertToolEndsWithDisclaimer(ownJson);
    expect(ownJson.result.structuredContent).toMatchObject({ ownToken: true, score: null, band: null });

    // 5c. tools/call get_operator (works via alias too!)
    const opRes = await dispatchRoute(
      mcpReq({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_operator', arguments: { id: 'AAAA' } } }),
      ctx,
    );
    const opJson = await opRes!.json();
    expect(opJson.result.isError).toBe(false);
    assertToolEndsWithDisclaimer(opJson);
    expect(opJson.result.structuredContent).toMatchObject({
      id: 'Operator #D801',
      wallets: 2,
      tokens: 1,
      died: 1,
      alive: 0,
      notChecked: 0,
      traceState: 'done',
      linkRules: { money_chain: 1, shared_funder: 0 },
      aliasCount: 1,
      operatorUrl: 'https://aletheiascan.xyz/operator/D801',
    });

    // 5d. tools/call get_operator not found -> isError: true + disclaimer
    const opMissRes = await dispatchRoute(
      mcpReq({ jsonrpc: '2.0', id: 40, method: 'tools/call', params: { name: 'get_operator', arguments: { id: 'FFFF' } } }),
      ctx,
    );
    const opMissJson = await opMissRes!.json();
    expect(opMissJson.result.isError).toBe(true);
    assertToolEndsWithDisclaimer(opMissJson);

    // 5e. tools/call get_wallet
    const wRes = await dispatchRoute(
      mcpReq({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'get_wallet', arguments: { address: wChild } } }),
      ctx,
    );
    const wJson = await wRes!.json();
    expect(wJson.result.isError).toBe(false);
    assertToolEndsWithDisclaimer(wJson);
    expect(wJson.result.structuredContent).toMatchObject({
      address: wChild,
      hasStoredActivity: true,
      chain: { status: 'ok', balanceHype: 1.5, txCount: 42 },
      earlyBuysTotal: 1,
      walletUrl: `https://aletheiascan.xyz/wallet/${wChild}`,
    });

    // 5f. tools/call list_operators
    const loRes = await dispatchRoute(
      mcpReq({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'list_operators', arguments: { sort: 'tokens', limit: 5 } } }),
      ctx,
    );
    const loJson = await loRes!.json();
    expect(loJson.result.isError).toBe(false);
    assertToolEndsWithDisclaimer(loJson);
    expect(loJson.result.structuredContent.sort).toBe('tokens');
    expect(loJson.result.structuredContent.operators[0].id).toBe('Operator #D801');

    // 5g. tools/call recent_launches (hideFarms true vs false)
    const rlHide = await dispatchRoute(
      mcpReq({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'recent_launches', arguments: { limit: 10, hideFarms: true } } }),
      ctx,
    );
    const rlHideJson = await rlHide!.json();
    expect(rlHideJson.result.isError).toBe(false);
    assertToolEndsWithDisclaimer(rlHideJson);
    expect(rlHideJson.result.structuredContent.launches.map((x: { symbol: string }) => x.symbol)).toEqual(['CLEAN']);

    const rlAll = await dispatchRoute(
      mcpReq({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'recent_launches', arguments: { limit: 10, hideFarms: false } } }),
      ctx,
    );
    const rlAllJson = await rlAll!.json();
    expect(rlAllJson.result.isError).toBe(false);
    assertToolEndsWithDisclaimer(rlAllJson);
    expect(rlAllJson.result.structuredContent.launches.length).toBe(2);

    // 5h. tools/call track_record
    const trRes = await dispatchRoute(
      mcpReq({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'track_record', arguments: { window: '7d' } } }),
      ctx,
    );
    const trJson = await trRes!.json();
    expect(trJson.result.isError).toBe(false);
    assertToolEndsWithDisclaimer(trJson);
    expect(trJson.result.structuredContent).toMatchObject({
      window: '7d',
      totals: expect.objectContaining({ tokens: 2, died: 1, alive: 1 }),
      trackRecordUrl: 'https://aletheiascan.xyz/track-record',
    });
  });

  it('enforces fresh-scan limit (10/min), per-IP /mcp limit (30/min), invalid params, 16 KB body cap, HTTP 405/415, and tracks /health.mcp rolling 5-min stats', async () => {
    const store = createMemoryStore();
    let clockMs = 1_996_500_000_000;
    const tok = addr(0x597e);
    const cr = addr(0x359d);
    const rep = makeReport(tok, 'Troy', cr);
    let currentIp = '10.1.1.1';

    const ctx = makeCtx(store, () => clockMs, {
      ip: () => currentIp,
      scan: async () => rep,
    });

    // 1. Fresh scan limit (10/min): 10 succeed, 11th returns MCP tool error with disclaimer
    for (let i = 0; i < SCAN_FRESH_PER_MINUTE; i++) {
      const r = await dispatchRoute(
        mcpReq({ jsonrpc: '2.0', id: i + 1, method: 'tools/call', params: { name: 'scan_token', arguments: { address: tok, fresh: true } } }),
        ctx,
      );
      const j = await r!.json();
      expect(j.result.isError).toBe(false);
    }
    const freshLimited = await dispatchRoute(
      mcpReq({ jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name: 'scan_token', arguments: { address: tok, fresh: true } } }),
      ctx,
    );
    const freshLimitedJson = await freshLimited!.json();
    expect(freshLimitedJson.result.isError).toBe(true);
    expect(freshLimitedJson.result.content[0].text).toContain('Fresh scan rate limit exceeded');
    expect(freshLimitedJson.result.content[0].text.endsWith(MCP_DISCLAIMER)).toBe(true);

    // 2. Invalid params & protocol errors on a fresh IP
    currentIp = '10.2.2.2';
    const badMethod = await dispatchRoute(mcpReq(null, { method: 'GET' }), ctx);
    expect(badMethod?.status).toBe(405);
    expect(badMethod?.headers.get('allow')).toBe('POST');

    const badCt = await dispatchRoute(mcpReq({ jsonrpc: '2.0', id: 1, method: 'ping' }, { contentType: 'text/plain' }), ctx);
    expect(badCt?.status).toBe(415);

    const badJson = await dispatchRoute(mcpReq(null, { rawBody: '{not json' }), ctx);
    expect(badJson?.status).toBe(400);
    expect((await badJson!.json()).error.code).toBe(-32700);

    // Body cap > 16 KB -> 413
    const hugeBody = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { pad: 'x'.repeat(MCP_MAX_BODY_BYTES + 128) } });
    const tooBig = await dispatchRoute(mcpReq(null, { rawBody: hugeBody }), ctx);
    expect(tooBig?.status).toBe(413);
    expect((await tooBig!.json()).error.message).toContain(String(MCP_MAX_BODY_BYTES));

    // Invalid tool parameters -> -32602
    const badCases = [
      { name: 'scan_token', arguments: { address: 'not-hex' } },
      { name: 'scan_token', arguments: { address: tok, fresh: 'yes' } },
      { name: 'get_operator', arguments: { id: 'not-valid-id!!' } },
      { name: 'get_wallet', arguments: { address: '0x123' } },
      { name: 'list_operators', arguments: { sort: 'bogus' } },
      { name: 'list_operators', arguments: { limit: 999 } },
      { name: 'recent_launches', arguments: { limit: 0 } },
      { name: 'track_record', arguments: { window: '999d' } },
      { name: 'nonexistent_tool', arguments: {} },
    ];
    for (const tc of badCases) {
      const r = await dispatchRoute(
        mcpReq({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: tc }),
        ctx,
      );
      const j = await r!.json();
      expect(j.error?.code).toBe(-32602);
      expect(typeof j.error?.message).toBe('string');
    }

    // 3. Per-IP /mcp rate limit (30/min) on a fresh IP
    currentIp = '10.3.3.3';
    for (let i = 0; i < MCP_PER_MINUTE; i++) {
      const r = await dispatchRoute(mcpReq({ jsonrpc: '2.0', id: i + 1, method: 'ping' }), ctx);
      expect(r?.status).toBe(200);
    }
    const overMcp = await dispatchRoute(mcpReq({ jsonrpc: '2.0', id: 999, method: 'ping' }), ctx);
    expect(overMcp?.status).toBe(429);
    expect(overMcp?.headers.get('retry-after')).toBeTruthy();
    expect((await overMcp!.json()).error.code).toBe(-32029);

    // 4. /health reports mcp: { callsLast5Min, errorsLast5Min } and rolls off after 5 minutes
    const h1 = await dispatchRoute(new Request('https://aletheiascan.xyz/health'), ctx);
    expect(h1?.status).toBe(200);
    const h1Json = await h1!.json();
    expect(h1Json.mcp.callsLast5Min).toBeGreaterThanOrEqual(MCP_PER_MINUTE + 10);
    expect(h1Json.mcp.errorsLast5Min).toBeGreaterThanOrEqual(badCases.length + 4);

    // Advance 6 minutes -> window rolls off to 0/0
    clockMs += 6 * 60_000;
    expect(getMcpHealth(clockMs)).toEqual({ callsLast5Min: 0, errorsLast5Min: 0 });
    const h2 = await dispatchRoute(new Request('https://aletheiascan.xyz/health'), ctx);
    expect((await h2!.json()).mcp).toEqual({ callsLast5Min: 0, errorsLast5Min: 0 });
  });

  it('serves /api SSR with title "API & agents · Aletheia" and includes /api in /sitemap.xml', async () => {
    const store = createMemoryStore();
    const ctx = makeCtx(store, () => 1_996_500_000_000);

    const ssrRes = await dispatchRoute(new Request('https://aletheiascan.xyz/api'), ctx);
    expect(ssrRes?.status).toBe(200);
    const html = await ssrRes!.text();
    expect(html).toContain('<title>API &amp; agents · Aletheia</title>');

    const sitemapRes = await dispatchRoute(new Request('https://aletheiascan.xyz/sitemap.xml'), ctx);
    expect(sitemapRes?.status).toBe(200);
    expect(await sitemapRes!.text()).toContain('<loc>https://aletheiascan.xyz/api</loc>');
  });
});

describe('Stage 3 D8: /api ("API & agents") UI, Footer & Docs links, and 4-tab nav', () => {
  it('renders every real public read endpoint, MCP endpoint + 6 tools + generic JSON config, disclaimer, and links from Footer & Docs without adding a tab', () => {
    const { container, unmount } = render(
      <MemoryRouter initialEntries={['/api']}>
        <Shell>
          <ApiPage />
        </Shell>
      </MemoryRouter>,
    );

    expect(document.title).toBe('API & agents · Aletheia');
    // Mobile bottom nav stays strictly at 4 tabs
    expect(container.querySelectorAll('#tabbar a').length).toBe(4);

    // MCP section: URL, generic JSON config (no third-party product names), all 6 tools
    expect(screen.getByTestId('api-mcp-url').textContent).toBe('https://aletheiascan.xyz/mcp');
    const cfgText = screen.getByTestId('api-mcp-config').textContent ?? '';
    expect(JSON.parse(cfgText)).toEqual({
      mcpServers: {
        aletheia: {
          type: 'streamable-http',
          url: 'https://aletheiascan.xyz/mcp',
        },
      },
    });
    for (const tool of MCP_TOOLS) {
      expect(screen.getByTestId('api-mcp-section').textContent).toContain(tool.name);
    }

    // Every real public read endpoint listed
    const expectedEndpoints = [
      '/v1/scan/:address',
      '/v1/launches',
      '/v1/events',
      '/v1/events/:address',
      '/v1/buyers/:address',
      '/v1/operators',
      '/v1/operator/:id',
      '/v1/operator/creator/:address',
      '/v1/wallet/:address',
      '/v1/track-record',
      '/api/pulse',
      '/health',
    ];
    for (const ep of expectedEndpoints) {
      expect(screen.getByTestId(`api-ep-${ep}`)).toBeTruthy();
    }

    // Fair use + exact disclaimer line
    expect(screen.getByTestId('api-disclaimer').textContent).toBe(MCP_DISCLAIMER);
    unmount();

    // Footer links to /api
    const { unmount: uF } = render(
      <MemoryRouter>
        <Footer />
      </MemoryRouter>,
    );
    expect(screen.getByRole('link', { name: 'API & agents' }).getAttribute('href')).toBe('/api');
    uF();

    // Docs (Methodology) links to /api
    render(
      <MemoryRouter>
        <Methodology />
      </MemoryRouter>,
    );
    expect(screen.getByRole('link', { name: /Open API & agents docs/i }).getAttribute('href')).toBe('/api');
  });
});
