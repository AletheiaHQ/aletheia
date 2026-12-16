// @vitest-environment jsdom
// Red-first tests for Letter 23: D1-D5 and E1-E3.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import { encodeAbiParameters, decodeFunctionData, parseAbi } from 'viem';
import { CHECK_IDS, type PoolDescriptor, type ScanReport } from '../../src/lib/types';
import { CURRENT_SCORE_VERSION } from '../../src/scan/config';
import { readSecondaryPools } from '../../src/scan/otherPools';
import { scoreHolders } from '../../src/scan/checks/holders';
import { templateSummary } from '../../src/scan/template';
import { SHARED_POOL_MANAGER, ELEOS_POOL_MANAGER, MODIFY_LIQUIDITY_TOPIC } from '../../src/chain/poolState';
import { MULTICALL3 } from '../../src/chain/multicall';
import { rpcConfig } from '../../src/chain/rpc';
import { createMemoryStore } from '../../server/db/memoryStore';
import { createPgStoreFromPool } from '../../server/db/pgStore';
import { createReportCache } from '../../server/engine/cache';
import { dispatchRoute, type RouteCtx } from '../../server/routes/context';
import { resetScanDedup } from '../../server/routes/engine';
import { createUnifiedServer } from '../../server/http';
import { loadConfig } from '../../server/types';
import { api } from '../../src/api/client';
import { useLivePage } from '../../src/hooks/useLivePage';
import { resetRadar } from '../../src/scan/radar';
import { HomeReport } from '../../src/components/HomeReport';
import { useRef } from 'react';

const origFetch = globalThis.fetch;
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  globalThis.fetch = origFetch;
  vi.restoreAllMocks();
  resetRadar();
  resetScanDedup();
  rpcConfig.retries = 5;
  rpcConfig.retryBaseMs = 400;
  for (const fn of cleanups.reverse()) await fn();
  cleanups.length = 0;
});

const packSlot0 = (tick: number): `0x${string}` => {
  const sp = BigInt(Math.floor(Math.pow(1.0001, tick / 2) * Math.pow(2, 96)));
  const tBits = BigInt(tick < 0 ? 0x1000000 + tick : tick) & 0xffffffn;
  return ('0x' + ((sp & ((1n << 160n) - 1n)) | (tBits << 160n)).toString(16).padStart(64, '0')) as `0x${string}`;
};
const packUint = (v: bigint): `0x${string}` => ('0x' + v.toString(16).padStart(64, '0')) as `0x${string}`;
const encodeMc = (items: { success: boolean; returnData: `0x${string}` }[]) =>
  encodeAbiParameters(
    [{ type: 'tuple[]', components: [{ name: 'success', type: 'bool' }, { name: 'returnData', type: 'bytes' }] }],
    [items],
  );
const MC_ABI = parseAbi([
  'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])',
]);

function makePool(idx: number, pm = SHARED_POOL_MANAGER): PoolDescriptor {
  return {
    poolId: '0x' + (idx + 1).toString(16).padStart(64, '0'),
    poolManager: pm,
    currency0: '0x' + '0'.repeat(40),
    currency1: '0x' + 'a'.repeat(40),
    createdBlock: 1000 + idx,
    hook: null,
    initTxHash: '0x' + (idx + 1).toString(16).padStart(64, '0'),
  };
}

function makeReport(overrides: Partial<ScanReport> = {}): ScanReport {
  const addr = '0x' + 'a'.repeat(40);
  return {
    token: { address: addr, name: 'Test', symbol: 'TST', launchpad: 'montra', createdBlock: 1000, creator: '0x' + 'c'.repeat(40) },
    score: 25,
    band: 'low',
    scoreVersion: CURRENT_SCORE_VERSION,
    reportHash: 'hash-base-1',
    readAtBlock: 26_100_000,
    exit: {
      state: 'quoted',
      sizes: [
        { usdIn: 50, status: 'quoted', usdOut: 49.4, impactPct: 0.2 },
        { usdIn: 500, status: 'quoted', usdOut: 485, impactPct: 2.0 },
        { usdIn: 5000, status: 'quoted', usdOut: 4500, impactPct: 9.0 },
      ],
      feePct: 1,
      maxImpactPct: 9,
      transferBlocked: false,
      simulatedBlock: 26_100_000,
      simulatedBlockTs: Math.floor(Date.now() / 1000) - 5,
      simulatedAt: Date.now() - 5_000,
    },
    checks: CHECK_IDS.map((id) => ({ id, level: 'low' as const, value: 'ok', evidence: [] })),
    scannedAt: new Date().toISOString(),
    durationMs: 250,
    ...overrides,
  };
}

describe('Letter 23 D1-D5 & E1-E3', () => {
  it('D1: batches up to 40 secondary pools per PM in one eth_getLogs call, treats >40 coverage limit as evidence (not incomplete), splits on truncation, and reports >=1% unattributed PM balance after subtracting launch pool', async () => {
    rpcConfig.retries = 0;
    rpcConfig.retryBaseMs = 1;
    const TOK = '0x' + 'a'.repeat(40);
    const SUPPLY = 1_000_000_000n * 10n ** 18n;

    // 1) 25 other pools on Shared PM (like $Troy) -> 1 batched eth_getLogs call, complete (incomplete = false)!
    const pools25 = Array.from({ length: 25 }, (_, i) => makePool(i, SHARED_POOL_MANAGER));
    const modLiqCalls25: unknown[] = [];
    globalThis.fetch = vi.fn(async (_u: any, init: any) => {
      const b = JSON.parse(init.body);
      if (b.method === 'eth_blockNumber') return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x10000' }));
      if (b.method === 'eth_call' && String(b.params[0].to).toLowerCase() === MULTICALL3.toLowerCase()) {
        const dec = decodeFunctionData({ abi: MC_ABI, data: b.params[0].data });
        const out = dec.args[0].map((c) => {
          if (c.callData.startsWith('0x70a08231')) return { success: true, returnData: packUint(SUPPLY / 2n) };
          return { success: true, returnData: packSlot0(160000) };
        });
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: encodeMc(out) }));
      }
      if (b.method === 'eth_getLogs' && b.params[0].topics?.[0] === MODIFY_LIQUIDITY_TOPIC) {
        modLiqCalls25.push(b.params[0].topics[1]);
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: [] }));
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x' }));
    }) as any;

    const r25 = await readSecondaryPools(TOK, pools25, SUPPLY, { launchPoolManager: SHARED_POOL_MANAGER, launchPoolTokens: SUPPLY / 2n } as any);
    expect(r25.incomplete).toBe(false);
    expect(modLiqCalls25).toHaveLength(1);
    expect(Array.isArray(modLiqCalls25[0])).toBe(true);
    expect((modLiqCalls25[0] as string[]).length).toBe(25);

    // 2) 60 other pools -> checks 40, NOT incomplete, reports coverage line with real numbers ("40" and "60"),
    //    AND when Shared PM holds 60% total with 50% in launch pool -> 10% unattributed is reported in evidence!
    const pools60 = Array.from({ length: 60 }, (_, i) => makePool(i, SHARED_POOL_MANAGER));
    const modLiqCalls60: unknown[] = [];
    globalThis.fetch = vi.fn(async (_u: any, init: any) => {
      const b = JSON.parse(init.body);
      if (b.method === 'eth_blockNumber') return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x10000' }));
      if (b.method === 'eth_call' && String(b.params[0].to).toLowerCase() === MULTICALL3.toLowerCase()) {
        const dec = decodeFunctionData({ abi: MC_ABI, data: b.params[0].data });
        const out = dec.args[0].map((c) => {
          if (c.callData.startsWith('0x70a08231')) return { success: true, returnData: packUint((SUPPLY * 60n) / 100n) };
          return { success: true, returnData: packSlot0(160000) };
        });
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: encodeMc(out) }));
      }
      if (b.method === 'eth_getLogs' && b.params[0].topics?.[0] === MODIFY_LIQUIDITY_TOPIC) {
        modLiqCalls60.push(b.params[0].topics[1]);
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: [] }));
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x' }));
    }) as any;

    const r60 = await readSecondaryPools(TOK, pools60, SUPPLY, {
      launchPoolManager: SHARED_POOL_MANAGER,
      launchPoolTokens: (SUPPLY * 50n) / 100n,
    } as any);
    expect(r60.incomplete).toBe(false);
    const notes60: string[] = (r60 as any).notes ?? [];
    expect(notes60.some((n) => /40/.test(n) && /60/.test(n) && /other pools/i.test(n))).toBe(true);
    expect(notes60.some((n) => /10%/.test(n))).toBe(true);

    // scoreHolders surfaces coverage & unattributed notes in evidence without marking incomplete!
    const hRes = scoreHolders({
      transfers: [{ from: '0x' + '0'.repeat(40), to: '0x' + '1'.repeat(40), value: SUPPLY / 10n, block: 1000 }],
      truncated: false,
      createdBlock: 1000,
      exclude: [SHARED_POOL_MANAGER],
      supply: SUPPLY,
      secondaryPools: r60.holdings,
      secondaryPoolManagers: [SHARED_POOL_MANAGER],
      secondaryIncomplete: r60.incomplete,
      ...({ secondaryNotes: notes60 } as any),
    });
    expect(hRes.incomplete).toBeFalsy();
    expect(hRes.evidence.some((e) => /40/.test(e) && /60/.test(e))).toBe(true);
    expect(hRes.evidence.some((e) => /10%/.test(e))).toBe(true);

    // 3) Truncation split: if a 4-pool batched eth_getLogs call hits a log-limit error, it splits into 2+2 and completes cleanly
    const pools4 = Array.from({ length: 4 }, (_, i) => makePool(i, ELEOS_POOL_MANAGER));
    const splitCalls: number[] = [];
    globalThis.fetch = vi.fn(async (_u: any, init: any) => {
      const b = JSON.parse(init.body);
      if (b.method === 'eth_blockNumber') return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x10000' }));
      if (b.method === 'eth_call' && String(b.params[0].to).toLowerCase() === MULTICALL3.toLowerCase()) {
        const dec = decodeFunctionData({ abi: MC_ABI, data: b.params[0].data });
        const out = dec.args[0].map((c) => (c.callData.startsWith('0x70a08231') ? { success: true, returnData: packUint(SUPPLY / 10n) } : { success: true, returnData: packSlot0(160000) }));
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: encodeMc(out) }));
      }
      if (b.method === 'eth_getLogs' && b.params[0].topics?.[0] === MODIFY_LIQUIDITY_TOPIC) {
        const t1 = b.params[0].topics[1];
        const count = Array.isArray(t1) ? t1.length : 1;
        splitCalls.push(count);
        if (count > 2) return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, error: { code: -32005, message: 'query returned more than 10000 results' } }));
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: [] }));
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x' }));
    }) as any;
    const rSplit = await readSecondaryPools(TOK, pools4, SUPPLY);
    expect(rSplit.incomplete).toBe(false);
    expect(splitCalls).toContain(4);
    expect(splitCalls.filter((n) => n === 2).length).toBe(2);
  });

  it('D2: wallet check keeps partial/failed results in a local map so rows never stay on SCANNING, finishes summary, and uses api.scan first without switching to browser RPC on 429', async () => {
    const W = '0x' + '7'.repeat(40);
    const T1 = '0x' + '1'.repeat(40);
    const T2 = '0x' + '2'.repeat(40);
    const T3 = '0x' + '3'.repeat(40);

    // Mock walletHoldings RPC (3 held tokens via fallback/multicall) + server /v1/scan answers:
    // T1 -> complete high-risk, T2 -> partial report, T3 -> 429 then server error (must NOT fall back to browser scanToken!)
    const partialRep = makeReport({
      token: { address: T2, name: 'Part', symbol: 'PRT', launchpad: 'montra', createdBlock: 100 },
      score: 20,
      band: 'low',
      checks: CHECK_IDS.map((id) => (id === 'creator' ? { id, level: 'unknown', value: 'unreadable', evidence: [], incomplete: true } : { id, level: 'low', value: 'ok', evidence: [] })),
    });
    const highRep = makeReport({
      token: { address: T1, name: 'High', symbol: 'HIG', launchpad: 'montra', createdBlock: 100 },
      score: 80,
      band: 'high',
    });

    let t3ApiCalls = 0;
    let browserScanRpcCalls = 0;
    const word = (n: bigint) => ('0x' + n.toString(16).padStart(64, '0')) as `0x${string}`;
    const transferTo = (token: string) => ({
      address: token,
      topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', '0x' + '0'.repeat(64), '0x' + W.slice(2).padStart(64, '0')],
      data: word(1n),
      blockNumber: '0x1',
      transactionHash: '0x1',
      logIndex: '0x0',
    });

    const origIO = (globalThis as any).IntersectionObserver;
    (globalThis as any).IntersectionObserver = class { observe() {} disconnect() {} };
    cleanups.push(() => { (globalThis as any).IntersectionObserver = origIO; });

    globalThis.fetch = vi.fn(async (url: any, init: any) => {
      const u = String(url);
      if (u.startsWith('/v1/scan/')) {
        if (u.includes(T1)) return new Response(JSON.stringify({ report: highRep, cached: true }), { status: 200, headers: { 'content-type': 'application/json' } });
        if (u.includes(T2)) return new Response(JSON.stringify({ report: partialRep, cached: false }), { status: 200, headers: { 'content-type': 'application/json' } });
        if (u.includes(T3)) {
          t3ApiCalls++;
          // Simulate server 429 rate_limited on first call, then unavailable on retry
          return new Response(JSON.stringify({ error: 'rate_limited' }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '0' } });
        }
      }
      if (u.startsWith('/v1/launches') || u.startsWith('/health') || u.startsWith('/api/stats')) {
        return new Response(JSON.stringify({ launches: [], recent: [], ok: true, db: true, ai: false }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.includes('dexscreener')) return new Response(JSON.stringify({ pairs: [] }));
      const b = JSON.parse(init.body);
      if (b.method === 'eth_blockNumber') return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x100' }));
      if (b.method === 'eth_getLogs') return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: [T1, T2, T3].map(transferTo) }));
      if (b.method === 'eth_getCode') { browserScanRpcCalls++; return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x6080604052' })); }
      if (b.method === 'eth_call') {
        const { to, data } = b.params[0];
        if (String(to).toLowerCase() === MULTICALL3.toLowerCase()) {
          const dec = decodeFunctionData({ abi: MC_ABI, data });
          const out = dec.args[0].map((c) => {
            if (c.callData.startsWith('0x70a08231')) return { success: true, returnData: word(10n ** 18n) };
            if (c.callData === '0x313ce567') return { success: true, returnData: word(18n) };
            if (c.callData === '0x95d89b41') return { success: true, returnData: ('0x' + '20'.padStart(64, '0') + '3'.padStart(64, '0') + Buffer.from('TOK').toString('hex').padEnd(64, '0')) as `0x${string}` };
            return { success: false, returnData: '0x' as `0x${string}` };
          });
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: encodeMc(out) }));
        }
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x' }));
    }) as any;

    function LiveHarness() {
      const ref = useRef<HTMLDivElement>(null);
      useLivePage(ref, () => {});
      return (
        <div ref={ref}>
          <div id="radarList" /><p id="radSum" /><b id="radAgo" /><button id="radFarmToggle" />
          <input id="wv" defaultValue={W} /><button id="wbtn" type="button">Check</button>
          <p id="wsum" /><div id="holds" />
          <div className="recent"><div id="recent" /></div>
        </div>
      );
    }

    const { container } = render(<LiveHarness />);
    (container.querySelector('#wbtn') as HTMLButtonElement).click();

    // Wait until wallet scan finishes
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      const txt = container.querySelector('#wsum')?.textContent ?? '';
      if (!txt.includes('scanning') && !txt.includes('Reading')) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    const wsum = container.querySelector('#wsum')?.textContent ?? '';
    const holdsText = container.querySelector('#holds')?.textContent ?? '';
    expect(holdsText).not.toContain('SCANNING');
    expect(holdsText).toContain('PARTIAL');
    expect(holdsText).toContain('RETRY LATER');
    expect(wsum).toContain('1 of 3');
    expect(wsum).toContain('1 could not be read');
    expect(t3ApiCalls).toBeGreaterThanOrEqual(2); // waited and retried server on 429
    expect(browserScanRpcCalls).toBe(0); // NEVER switched to browser RPC on 429!
  });

  it('D3: persists visitor snapshot at most once per 10 min per address and only when reportHash changes, with no cleanup DELETE inside putReportSnapshot', async () => {
    const ADDR = '0x' + 'd'.repeat(40);
    let nowMs = 1_800_000_000_000;
    const baseStore = createMemoryStore();
    const putSnapSpy = vi.fn(baseStore.putReportSnapshot!.bind(baseStore));
    const store = { ...baseStore, putReportSnapshot: putSnapSpy };
    const cache = createReportCache({ now: () => nowMs });
    const rep1 = makeReport({ token: { ...makeReport().token!, address: ADDR }, reportHash: 'hash-v1' });
    cache.put(ADDR, rep1);

    const ctx: RouteCtx = {
      config: loadConfig({ SITE_DOMAIN: 'aletheiascan.xyz' }),
      dbConfigured: false,
      store,
      ai: { configured: false, complete: async () => null, stream: async () => false },
      cache,
      scan: async () => rep1,
      freshness: () => null,
      queueInfo: () => ({ user: 0, auto: 0, running: 0 }),
      tierOf: async () => 'scout',
      htmlTemplate: () => '',
      clientIp: () => '203.0.113.10',
      now: () => nowMs,
    };

    // 50 views of one unchanged cached report -> MUST produce ONLY 1 snapshot write!
    for (let i = 0; i < 50; i++) {
      const r = await dispatchRoute(new Request(`https://aletheiascan.xyz/v1/scan/${ADDR}`), ctx);
      expect(r?.status).toBe(200);
    }
    expect(putSnapSpy).toHaveBeenCalledTimes(1);

    // Even if reportHash changes 2 minutes later (<10 min cooldown), do NOT write again yet
    nowMs += 2 * 60_000;
    const rep2 = { ...rep1, reportHash: 'hash-v2' };
    cache.put(ADDR, rep2);
    await dispatchRoute(new Request(`https://aletheiascan.xyz/v1/scan/${ADDR}`), ctx);
    expect(putSnapSpy).toHaveBeenCalledTimes(1);

    // After 10 minutes WITH a different reportHash -> writes once (total 2)
    nowMs += 9 * 60_000;
    await dispatchRoute(new Request(`https://aletheiascan.xyz/v1/scan/${ADDR}`), ctx);
    expect(putSnapSpy).toHaveBeenCalledTimes(2);

    // pgStore.putReportSnapshot must NOT execute any DELETE query (cleanup belongs in prune() only)
    const queries: string[] = [];
    const pgStore = createPgStoreFromPool({
      query: async (sql: string) => { queries.push(sql); return { rows: [] }; },
      connect: async () => ({ query: async () => ({ rows: [] }), release: () => {} }),
      end: async () => {},
    });
    await pgStore.putReportSnapshot!(ADDR, CURRENT_SCORE_VERSION, rep1, nowMs);
    expect(queries.some((q) => /^\s*DELETE\b/i.test(q))).toBe(false);
    queries.length = 0;
    await pgStore.prune(nowMs);
    expect(queries.some((q) => /DELETE\s+FROM\s+report_snapshots/i.test(q))).toBe(true);
  });

  it('D4: an in-flight Exit refresh started from an older report never overwrites a newer full scan that finished meanwhile, and returns the newer report', async () => {
    const ADDR = '0x' + '4'.repeat(40);
    let nowMs = 1_800_000_000_000;
    const store = createMemoryStore();
    const cache = createReportCache({ now: () => nowMs });

    const oldRep = makeReport({
      token: { ...makeReport().token!, address: ADDR },
      reportHash: 'old-base',
      scannedAt: new Date(nowMs).toISOString(),
    });
    cache.put(ADDR, oldRep);

    let releaseRefresh!: (r: ScanReport) => void;
    const slowRefresh = vi.fn(() => new Promise<ScanReport>((res) => { releaseRefresh = res; }));

    const ctx: RouteCtx = {
      config: loadConfig({}),
      dbConfigured: false,
      store,
      ai: { configured: false, complete: async () => null, stream: async () => false },
      cache,
      scan: async () => oldRep,
      refreshExit: slowRefresh,
      freshness: () => null,
      queueInfo: () => ({ user: 0, auto: 0, running: 0 }),
      tierOf: async () => 'scout',
      htmlTemplate: () => '',
      clientIp: () => '203.0.113.44',
      now: () => nowMs,
    };

    const refreshPromise = dispatchRoute(new Request(`https://aletheia.test/v1/scan/${ADDR}/refresh-exit`, { method: 'POST' }), ctx);
    await new Promise((r) => setTimeout(r, 10));

    // Meanwhile a newer full scan finishes and updates the cache!
    nowMs += 5_000;
    const newerFull = makeReport({
      token: { ...makeReport().token!, address: ADDR },
      score: 72,
      band: 'high',
      reportHash: 'newer-full-scan',
      scannedAt: new Date(nowMs).toISOString(),
    });
    cache.put(ADDR, newerFull);

    // Now the older Exit refresh resolves with old base + updated Exit
    releaseRefresh({ ...oldRep, reportHash: 'stale-refreshed-exit' });
    const res = await refreshPromise;
    expect(res?.status).toBe(200);
    const body = (await res!.json()) as { report: ScanReport };
    expect(body.report.reportHash).toBe('newer-full-scan');
    expect(cache.get(ADDR)?.reportHash).toBe('newer-full-scan');
  });

  it('D5: refresh-exit full-scan fallback counts against scan_fresh limit (10/min), never allowing 25 full scans per minute', async () => {
    const ADDR = '0x' + '5'.repeat(40);
    const store = createMemoryStore();
    const cache = createReportCache(); // empty cache -> refresh-exit triggers full scan!
    const scanFn = vi.fn(async () => makeReport({ token: { ...makeReport().token!, address: ADDR }, checks: CHECK_IDS.map((id) => ({ id, level: 'unknown', value: 'u', evidence: [], incomplete: true })) }));

    const ctx: RouteCtx = {
      config: loadConfig({}),
      dbConfigured: false,
      store,
      ai: { configured: false, complete: async () => null, stream: async () => false },
      cache,
      scan: scanFn,
      freshness: () => null,
      queueInfo: () => ({ user: 0, auto: 0, running: 0 }),
      tierOf: async () => 'scout',
      htmlTemplate: () => '',
      clientIp: () => '203.0.113.55',
    };

    // 10 uncached refresh-exit calls succeed (using all 10 scan_fresh slots)
    for (let i = 0; i < 10; i++) {
      const r = await dispatchRoute(new Request(`https://aletheia.test/v1/scan/${ADDR}/refresh-exit`, { method: 'POST' }), ctx);
      expect(r?.status).toBe(200);
    }
    // 11th call (whether refresh-exit or ?fresh=1) MUST be rate_limited (429)!
    const r11 = await dispatchRoute(new Request(`https://aletheia.test/v1/scan/${ADDR}/refresh-exit`, { method: 'POST' }), ctx);
    expect(r11?.status).toBe(429);
    const rFresh = await dispatchRoute(new Request(`https://aletheia.test/v1/scan/${ADDR}?fresh=1`), ctx);
    expect(rFresh?.status).toBe(429);
    expect(scanFn).toHaveBeenCalledTimes(10);
  });

  it('E1/E2/E3: partial templateSummary starts with "Partial scan:" without "low risk"; PARTIAL sits under score; HTML & JSON >1KB from writeWebResponse are gzipped with vary: accept-encoding', async () => {
    // E1
    const partialLow = makeReport({
      token: { ...makeReport().token!, symbol: 'Troy' },
      score: 27,
      band: 'low',
      checks: CHECK_IDS.map((id) => (id === 'holders' ? { id, level: 'unknown', value: 'unreadable', evidence: [], incomplete: true } : { id, level: 'low', value: 'ok', evidence: [] })),
    });
    const sum = templateSummary(partialLow);
    expect(sum.startsWith('Partial scan:')).toBe(true);
    expect(sum.toLowerCase()).not.toContain('low risk');

    // E2: CSS puts .ring .v b as display:block so PARTIAL sits under the number, not beside it
    const appCss = fs.readFileSync(path.resolve(process.cwd(), 'src/styles/app.css'), 'utf8');
    expect(appCss).toMatch(/\.ring\s+\.v\s+b\s*\{[^}]*display\s*:\s*block/i);
    const { container } = render(<MemoryRouter><HomeReport report={partialLow} scanning={false} /></MemoryRouter>);
    expect(container.querySelector('.ring .v .partial-tag')?.textContent).toBe('PARTIAL');

    // E3: HTML & JSON answers > 1 KB through writeWebResponse are gzipped when client sends accept-encoding: gzip
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aletheia-e3-'));
    fs.writeFileSync(
      path.join(tmpDir, 'index.html'),
      '<!doctype html><html><head><title>Aletheia</title></head><body>' + 'x'.repeat(2000) + '</body></html>',
    );
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const bigRep = makeReport({
      checks: CHECK_IDS.map((id) => ({ id, level: 'low', value: 'ok', evidence: ['e'.repeat(300)] })),
    });
    const cache = createReportCache();
    cache.put(bigRep.token!.address, bigRep);

    const srv = createUnifiedServer({
      distDir: tmpDir,
      config: loadConfig({ SITE_DOMAIN: 'aletheiascan.xyz' }),
      dbConfigured: false,
      store: createMemoryStore(),
      ai: { configured: false, complete: async () => null, stream: async () => false },
      cache,
      scan: async () => bigRep,
      freshness: () => null,
      queueInfo: () => ({ user: 0, auto: 0, running: 0 }),
      tierOf: async () => 'scout',
    });
    await new Promise<void>((res) => srv.server.listen(0, '127.0.0.1', res));
    cleanups.push(() => srv.close());
    const port = (srv.server.address() as { port: number }).port;

    const rawGet = (reqPath: string) =>
      new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path: reqPath, headers: { 'accept-encoding': 'gzip' } }, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
        });
        req.on('error', reject);
        req.end();
      });

    const htmlRes = await rawGet('/live');
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers['content-encoding']).toBe('gzip');
    expect(String(htmlRes.headers['vary'] ?? '').toLowerCase()).toContain('accept-encoding');
    expect(zlib.gunzipSync(htmlRes.body).toString('utf8')).toContain('Live Radar');

    const jsonRes = await rawGet(`/v1/scan/${bigRep.token!.address}`);
    expect(jsonRes.status).toBe(200);
    expect(jsonRes.headers['content-encoding']).toBe('gzip');
    expect(String(jsonRes.headers['vary'] ?? '').toLowerCase()).toContain('accept-encoding');
    expect(JSON.parse(zlib.gunzipSync(jsonRes.body).toString('utf8')).report.score).toBe(25);
  });
});
