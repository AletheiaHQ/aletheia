// @vitest-environment jsdom
// Red-first tests for Letter 33: H1-H7.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { decodeFunctionData, encodeAbiParameters, parseAbi } from 'viem';
import { CHECK_IDS, type ScanReport } from '../../src/lib/types';
import { CURRENT_SCORE_VERSION } from '../../src/scan/config';
import { INITIALIZE_TOPIC, LAUNCHPADS, TRANSFER_TOPIC } from '../../src/chain/launchpads';
import { clearOracleCache, computePoolId, MODIFY_LIQUIDITY_TOPIC, SHARED_POOL_MANAGER, SWAP_TOPIC } from '../../src/chain/poolState';
import { rpc, rpcConfig } from '../../src/chain/rpc';
import * as scanTokenMod from '../../src/scan/scanToken';
import { holderGraph } from '../../src/intel/holderMap';
import { createMemoryStore } from '../../server/db/memoryStore';
import { createReportCache, createScanQueue } from '../../server/engine/cache';
import { dispatchRoute, type RouteCtx } from '../../server/routes/context';
import { resetScanDedup } from '../../server/routes/engine';
import { createUnifiedServer } from '../../server/http';
import { loadConfig } from '../../server/types';
import { resetRadar } from '../../src/scan/radar';
import { AskPane } from '../../src/components/AskPane';
import ScanPage from '../../src/pages/ScanPage';
import * as intelPageMod from '../../src/pages/IntelPage';

const origFetch = globalThis.fetch;
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  globalThis.fetch = origFetch;
  vi.restoreAllMocks();
  resetRadar();
  resetScanDedup();
  rpcConfig.maxInFlight = 4;
  rpcConfig.retries = 5;
  rpcConfig.retryBaseMs = 400;
  clearOracleCache();
  for (const fn of cleanups.reverse()) await fn();
  cleanups.length = 0;
});

function makeReport(overrides: Partial<ScanReport> = {}): ScanReport {
  const addr = '0x' + 'a'.repeat(40);
  return {
    token: {
      address: addr,
      name: 'AGI',
      symbol: 'AGI',
      launchpad: 'montra',
      createdBlock: 1000,
      createdAtTs: Math.floor(Date.now() / 1000) - 5 * 86_400, // 5 days old (>= 1 h)
      creator: '0x' + 'c'.repeat(40),
    },
    score: 45,
    band: 'caution',
    scoreVersion: CURRENT_SCORE_VERSION,
    reportHash: 'hash-agi-1',
    readAtBlock: 26_100_000,
    exit: {
      state: 'quoted',
      sizes: [
        { usdIn: 50, status: 'quoted', usdOut: 48.8, impactPct: 0.4 },
        { usdIn: 500, status: 'quoted', usdOut: 469, impactPct: 4.1 },
        { usdIn: 5000, status: 'quoted', usdOut: 3800, impactPct: 22 },
      ],
      feePct: 2,
      maxImpactPct: 22,
      transferBlocked: false,
      simulatedBlock: 26_100_000,
      simulatedBlockTs: Math.floor(Date.now() / 1000) - 5,
      simulatedAt: Date.now() - 5_000,
    },
    checks: CHECK_IDS.map((id) => ({ id, level: 'low' as const, value: 'ok', evidence: [] })),
    scannedAt: new Date().toISOString(),
    durationMs: 3200,
    ...overrides,
  };
}

describe('Letter 33 H1-H7', () => {
  it('H1a: RPC slot queue prioritizes watcher > user > auto, promotes starving auto after autoPromoteMs, and promotes auto->user dynamically', async () => {
    const rpcMod = await import('../../src/chain/rpc');
    expect(typeof (rpcMod as any).setRpcPriorityContext).toBe('function');

    rpcConfig.maxInFlight = 1;
    rpcConfig.retries = 0;
    (rpcConfig as any).autoPromoteMs = 5_000;

    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstHold = new Promise<void>((res) => { releaseFirst = res; });
    let callIdx = 0;

    globalThis.fetch = vi.fn(async (_u: any, init: any) => {
      const b = JSON.parse(init.body);
      const tag = String(b.params?.[0] ?? 'first');
      callIdx++;
      if (callIdx === 1) await firstHold;
      order.push(tag);
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x1' }));
    }) as any;

    const prioModPath = ['..', '..', 'server', 'engine', 'rpcPriority'].join('/');
    const { runWithRpcPriority } = await import(/* @vite-ignore */ prioModPath);
    const pHold = rpc('eth_blockNumber', ['hold']);
    await new Promise((r) => setTimeout(r, 10));

    // Enqueue auto FIRST, then user, then watcher
    const pAuto = runWithRpcPriority('auto', () => rpc('eth_blockNumber', ['auto']));
    const pUser = runWithRpcPriority('user', () => rpc('eth_blockNumber', ['user']));
    const pWatch = runWithRpcPriority('watcher', () => rpc('eth_blockNumber', ['watcher']));
    await new Promise((r) => setTimeout(r, 10));

    releaseFirst();
    await Promise.all([pHold, pAuto, pUser, pWatch]);
    expect(order).toEqual(['hold', 'watcher', 'user', 'auto']);

    // Anti-starvation: an auto waiter older than autoPromoteMs counts as user (FIFO ahead of a newer user call)
    order.length = 0;
    callIdx = 0;
    (rpcConfig as any).autoPromoteMs = 30;
    const hold2 = new Promise<void>((res) => { releaseFirst = res; });
    globalThis.fetch = vi.fn(async (_u: any, init: any) => {
      const b = JSON.parse(init.body);
      const tag = String(b.params?.[0] ?? 'first');
      callIdx++;
      if (callIdx === 1) await hold2;
      order.push(tag);
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x1' }));
    }) as any;
    const pHold2 = rpc('eth_blockNumber', ['hold2']);
    await new Promise((r) => setTimeout(r, 5));
    const pOldAuto = runWithRpcPriority('auto', () => rpc('eth_blockNumber', ['old_auto']));
    await new Promise((r) => setTimeout(r, 45)); // > autoPromoteMs (30ms)
    const pNewUser = runWithRpcPriority('user', () => rpc('eth_blockNumber', ['new_user']));
    await new Promise((r) => setTimeout(r, 5));
    releaseFirst();
    await Promise.all([pHold2, pOldAuto, pNewUser]);
    expect(order).toEqual(['hold2', 'old_auto', 'new_user']);
  });

  it('H1b: SERVER_SCAN_TIMEOUT_MS is 25s (browser stays 15s), retryIncompleteChecks re-runs ONLY incomplete checks, and ScanQueue promotes running auto job priority to user', async () => {
    expect(scanTokenMod.SCAN_TIMEOUT_MS).toBe(15_000);
    expect((scanTokenMod as any).SERVER_SCAN_TIMEOUT_MS).toBe(25_000);
    expect(typeof (scanTokenMod as any).retryIncompleteChecks).toBe('function');

    // Only `socials` is incomplete -> retryIncompleteChecks must NOT call eth_getLogs or re-run already-complete checks!
    const partial = makeReport({
      checks: CHECK_IDS.map((id) =>
        id === 'socials'
          ? { id, level: 'unknown' as const, value: 'socials unreadable right now', evidence: [], incomplete: true }
          : { id, level: 'low' as const, value: `${id}-kept`, evidence: [`${id}-ev`] },
      ),
    });
    const calledUrls: string[] = [];
    globalThis.fetch = vi.fn(async (url: any) => {
      calledUrls.push(String(url));
      if (String(url).includes('dexscreener')) {
        return new Response(JSON.stringify({
          pairs: [{
            chainId: 'elysium',
            baseToken: { address: partial.token!.address },
            info: { websites: [{ url: 'https://example.com' }], socials: [{ type: 'twitter', url: 'https://x.com/test' }] },
          }],
        }));
      }
      throw new Error('Unexpected RPC call: ' + String(url));
    }) as any;

    const fixed: ScanReport = await (scanTokenMod as any).retryIncompleteChecks(partial, { timeoutMs: 25_000 });
    expect(fixed.checks.some((c) => c.incomplete)).toBe(false);
    expect(fixed.checks.find((c) => c.id === 'creator')?.value).toBe('creator-kept');
    expect(fixed.checks.find((c) => c.id === 'socials')?.level).toBe('low');
    expect(calledUrls.every((u) => u.includes('dexscreener'))).toBe(true);

    // ScanQueue promotes a RUNNING auto job's priority box to 'user' when a visitor requests the same token
    const holder: { box: { priority: string } | null } = { box: null };
    let releaseJob!: () => void;
    const q = createScanQueue(
      async (_a, _lane, prioBox) => {
        holder.box = prioBox;
        await new Promise<void>((res) => { releaseJob = res; });
        return makeReport();
      },
      { autoConcurrency: 1, userConcurrency: 2 },
    );
    const pAuto = q.request('0x' + 'a'.repeat(40), 'auto');
    await new Promise((r) => setTimeout(r, 10));
    expect(holder.box?.priority).toBe('auto');
    const pUser = q.request('0x' + 'a'.repeat(40), 'user');
    expect(pUser).toBe(pAuto);
    expect(holder.box?.priority).toBe('user');
    releaseJob();
    await pAuto;
  });

  it('H2: returns saved complete report (<24h, launch >=1h) immediately with age & shared background refresh, waits for fresh on <1h launches, and ScanPage shows "Saved scan from ... Reading the chain again…" then updates', async () => {
    const ADDR = '0x' + 'a'.repeat(40);
    const YOUNG = '0x' + 'b'.repeat(40);
    let nowMs = 1_800_000_000_000;
    const store = createMemoryStore();
    const cache = createReportCache({ now: () => nowMs });

    // Saved complete report for 5-day-old token scanned 30 min ago (expired past 10-min cache TTL, < 24h)
    const oldRep = makeReport({
      token: { ...makeReport().token!, address: ADDR, symbol: 'AGI', createdAtTs: Math.floor(nowMs / 1000) - 5 * 86_400 },
      score: 45,
      band: 'caution',
      reportHash: 'saved-30m-hash',
      scannedAt: new Date(nowMs - 30 * 60_000).toISOString(),
    });
    await store.putReportSnapshot!(ADDR, CURRENT_SCORE_VERSION, oldRep, nowMs - 30 * 60_000);

    // Saved report for young token launched 20 minutes ago (< 1h -> must NOT serve stale!)
    const youngSaved = makeReport({
      token: { ...makeReport().token!, address: YOUNG, symbol: 'YNG', createdAtTs: Math.floor(nowMs / 1000) - 20 * 60 },
      score: 65,
      band: 'high',
      reportHash: 'young-saved',
      scannedAt: new Date(nowMs - 15 * 60_000).toISOString(),
    });
    await store.putReportSnapshot!(YOUNG, CURRENT_SCORE_VERSION, youngSaved, nowMs - 15 * 60_000);

    let releaseRefresh!: (r: ScanReport) => void;
    const freshRep = makeReport({
      token: oldRep.token,
      score: 41,
      band: 'caution',
      reportHash: 'fresh-updated-hash',
      scannedAt: new Date(nowMs + 5_000).toISOString(),
    });
    const scanFn = vi.fn((addr: string) => {
      if (addr.toLowerCase() === YOUNG) return Promise.resolve({ ...youngSaved, score: 70, reportHash: 'young-fresh' });
      return new Promise<ScanReport>((res) => { releaseRefresh = res; });
    });

    const ctx: RouteCtx = {
      config: loadConfig({ SITE_DOMAIN: 'aletheiascan.xyz' }),
      dbConfigured: false,
      store,
      ai: { configured: false, complete: async () => null, stream: async () => false },
      cache,
      scan: scanFn,
      freshness: () => null,
      queueInfo: () => ({ user: 0, auto: 0, running: 0 }),
      tierOf: async () => 'scout',
      htmlTemplate: () => '',
      clientIp: () => '203.0.113.20',
      now: () => nowMs,
    };

    // 1) Two concurrent visits to older token -> both return saved report AT ONCE with age, ONLY 1 shared background refresh!
    const [r1, r2] = await Promise.all([
      dispatchRoute(new Request(`https://aletheiascan.xyz/v1/scan/${ADDR}`), ctx),
      dispatchRoute(new Request(`https://aletheiascan.xyz/v1/scan/${ADDR}`), ctx),
    ]);
    expect(r1?.status).toBe(200);
    const b1 = (await r1!.json()) as any;
    expect(b1.report.reportHash).toBe('saved-30m-hash');
    expect(b1.stale).toBe(true);
    expect(b1.refreshing).toBe(true);
    expect(b1.savedAgeSec).toBe(1800);
    expect(r2?.status).toBe(200);
    expect(scanFn).toHaveBeenCalledTimes(1); // ONE shared background refresh!

    // 2) waitRefresh awaits the shared background refresh and returns updated report
    const waitP = dispatchRoute(new Request(`https://aletheiascan.xyz/v1/scan/${ADDR}?waitRefresh=1`), ctx);
    releaseRefresh(freshRep);
    const waitRes = await waitP;
    expect(waitRes?.status).toBe(200);
    const waitBody = (await waitRes!.json()) as any;
    expect(waitBody.report.reportHash).toBe('fresh-updated-hash');

    // 3) Launch < 1 hour old -> waits for fresh scan directly (NOT stale!)
    const youngRes = await dispatchRoute(new Request(`https://aletheiascan.xyz/v1/scan/${YOUNG}`), ctx);
    const youngBody = (await youngRes!.json()) as any;
    expect(youngBody.stale).toBeFalsy();
    expect(youngBody.report.reportHash).toBe('young-fresh');

    // 4) ScanPage shows "Saved scan from ... Reading the chain again…" immediately, then updates when refresh completes
    let releaseClientWait!: (r: Response) => void;
    globalThis.fetch = vi.fn(async (url: any) => {
      const u = String(url);
      if (u.includes('waitRefresh=1')) {
        return new Promise<Response>((res) => { releaseClientWait = res; });
      }
      if (u.startsWith(`/v1/scan/${ADDR}`)) {
        return new Response(JSON.stringify({ report: oldRep, cached: true, stale: true, refreshing: true, savedAgeSec: 1800 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (u === '/api/summary') return new Response(JSON.stringify({ fallback: true }), { status: 200 });
      return new Response(JSON.stringify({}), { status: 200 });
    }) as any;

    render(
      <MemoryRouter initialEntries={[`/scan/${ADDR}`]}>
        <Routes>
          <Route path="/scan/:address" element={<ScanPage />} />
        </Routes>
      </MemoryRouter>,
    );

    await screen.findByText(/Saved scan from .*Reading the chain again…/);
    releaseClientWait(new Response(JSON.stringify({ report: freshRep, cached: false, refreshed: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));
    await waitFor(() => {
      expect(document.body.textContent).not.toContain('Reading the chain again…');
    });
  });

  it('H3: AskPane auto-retries once on 409 (updating report on page and costing only 1 daily question) and shows note only if 2nd try also 409s', async () => {
    const oldRep = makeReport({ reportHash: 'old-hash-1' });
    const freshRep = makeReport({ score: 52, reportHash: 'fresh-hash-2' });
    const onUpdated = vi.fn();

    let calls = 0;
    const enc = new TextEncoder();
    globalThis.fetch = vi.fn(async (url: any, init: any) => {
      if (String(url) === '/api/ask') {
        calls++;
        const body = JSON.parse(String(init.body));
        if (calls === 1) {
          expect(body.reportHash).toBe('old-hash-1');
          return new Response(JSON.stringify({ updated: true, report: freshRep, reportHash: 'fresh-hash-2' }), { status: 409 });
        }
        expect(body.reportHash).toBe('fresh-hash-2');
        const stream = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(enc.encode('data: {"done":true,"answer":"Updated answer from fresh scan.","sources":["creator"],"left":4}\n\n'));
            c.close();
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as any;

    const { unmount } = render(<AskPane report={oldRep} onReportUpdated={onUpdated} />);
    fireEvent.click(screen.getByText('What are the biggest risks?'));
    await screen.findByText('Updated answer from fresh scan.');
    expect(calls).toBe(2);
    expect(onUpdated).toHaveBeenCalledWith(freshRep);
    expect(document.body.textContent).not.toContain('Ask again');
    expect(document.body.textContent).toContain('4 left today');
    unmount();

    // If the 2nd try ALSO returns 409, show the note and do NOT loop a 3rd time
    calls = 0;
    sessionStorage.clear();
    globalThis.fetch = vi.fn(async (url: any) => {
      if (String(url) === '/api/ask') {
        calls++;
        return new Response(JSON.stringify({ updated: true, report: freshRep, reportHash: 'hash-' + calls }), { status: 409 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as any;
    render(<AskPane report={oldRep} onReportUpdated={onUpdated} />);
    fireEvent.click(screen.getByText('Who holds the most?'));
    await screen.findByText(/Ask again to query the updated scan/);
    expect(calls).toBe(2);
  });

  it('H4: dossier count uses real number ("This is the only launch by this wallet." for 1; "Shows all N launches by this wallet." when all shown)', () => {
    const fn = (intelPageMod as any).dossierCountLine;
    expect(typeof fn).toBe('function');
    expect(fn(1, 1)).toBe('This is the only launch by this wallet.');
    expect(fn(1)).toBe('This is the only launch by this wallet.');
    expect(fn(2, 2)).toBe('Shows all 2 launches by this wallet.');
    expect(fn(3, 3)).toBe('Shows all 3 launches by this wallet.');
    expect(fn(3, 12)).toBe('Showing 3 of 12 launches by this wallet, newest first.');
  });

  it('H5: holderGraph names the top-N map scope for launch-block buyers and uses real wallet count when <10', () => {
    const T = (n: number) => '0x' + n.toString(16).padStart(40, '0');
    const h10 = Array.from({ length: 15 }, (_, i) => ({ address: T(100 + i), share: 0.01 }));
    const g10 = holderGraph(h10, { firstBlockBuyers: [T(100)], fromCreator: [], poolShare: 0.85, creator: null }, 10);
    expect(g10.findings[0]).toBe('1 of the top 10 wallets bought in the launch block · holds 1%');

    const h6 = Array.from({ length: 6 }, (_, i) => ({ address: T(200 + i), share: 0.05 }));
    const g6 = holderGraph(h6, { firstBlockBuyers: [T(200), T(201)], fromCreator: [], poolShare: 0.7, creator: null }, 10);
    expect(g6.findings[0]).toBe('2 of the top 6 wallets bought in the launch block · hold 10%');
  });

  it('H7: unknown pages return HTTP 404 with SPA HTML and noindex, while real routes and valid /scan/0x... stay 200 without noindex', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aletheia-h7-'));
    fs.writeFileSync(
      path.join(tmpDir, 'index.html'),
      '<!doctype html><html><head><title>Aletheia</title></head><body><div id="root">SPA</div></body></html>',
    );
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const srv = createUnifiedServer({
      distDir: tmpDir,
      config: loadConfig({ SITE_DOMAIN: 'aletheiascan.xyz' }),
      dbConfigured: false,
      store: createMemoryStore(),
      ai: { configured: false, complete: async () => null, stream: async () => false },
      cache: createReportCache(),
      scan: async () => null,
      freshness: () => null,
      queueInfo: () => ({ user: 0, auto: 0, running: 0 }),
      tierOf: async () => 'scout',
    });
    await new Promise<void>((res) => srv.server.listen(0, '127.0.0.1', res));
    cleanups.push(() => srv.close());
    const port = (srv.server.address() as { port: number }).port;

    const get = (reqPath: string) =>
      new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path: reqPath }, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        req.end();
      });

    // Unknown route -> 404 with SPA HTML + noindex
    const nf = await get('/no-such-page');
    expect(nf.status).toBe(404);
    expect(String(nf.headers['content-type'] ?? '')).toContain('text/html');
    expect(nf.body).toContain('SPA');
    expect(nf.body).toMatch(/<meta\s+name="robots"\s+content="noindex"/i);
    expect(String(nf.headers['x-robots-tag'] ?? '').toLowerCase()).toContain('noindex');

    // Invalid /scan/not-an-address -> 404 with HTML + noindex
    const badScan = await get('/scan/not-an-address');
    expect(badScan.status).toBe(404);
    expect(badScan.body).toMatch(/<meta\s+name="robots"\s+content="noindex"/i);

    // Pre-launch /holders -> 404 with HTML + noindex
    const preHolders = await get('/holders');
    expect(preHolders.status).toBe(404);
    expect(preHolders.body).toMatch(/<meta\s+name="robots"\s+content="noindex"/i);

    // Real routes + valid /scan/0x... stay 200 without noindex
    for (const p of ['/', '/live', '/intel', '/docs', `/scan/${'0x' + 'a'.repeat(40)}`]) {
      const ok = await get(p);
      expect(ok.status).toBe(200);
      expect(ok.body.toLowerCase()).not.toContain('noindex');
    }
  });

  it('J1: retryIncompleteChecks restores the exact launch-block evidence line and forced HIGH for both >7d and <7d tokens, and keeps it appearing once when Holders is not retried', async () => {
    const ZERO = '0x0000000000000000000000000000000000000000';
    const MULTICALL3 = '0xca11bde05977b3631167028862be2a173976ca11';
    const SUPPLY = 1_000_000_000n * 10n ** 18n;
    const LIQ = 173459393557747126646573n;
    const hex = (n: number) => '0x' + n.toString(16);
    const padAddr = (a: string): `0x${string}` => ('0x' + a.toLowerCase().replace(/^0x/, '').padStart(64, '0')) as `0x${string}`;
    const packUint = (v: bigint): `0x${string}` => ('0x' + v.toString(16).padStart(64, '0')) as `0x${string}`;
    const packInt = (v: bigint) => {
      const u = v < 0n ? (1n << 256n) + v : v;
      return '0x' + u.toString(16).padStart(64, '0');
    };
    const packSlot0 = (tick: number, sp?: bigint): `0x${string}` => {
      const s = sp ?? BigInt(Math.round(Math.pow(1.0001, tick / 2) * 2 ** 96));
      const tU24 = BigInt(tick < 0 ? tick + (1 << 24) : tick);
      return ('0x' + ((tU24 << 160n) | s).toString(16).padStart(64, '0')) as `0x${string}`;
    };
    const hypeSlot0 = packSlot0(-235000, BigInt(Math.round(Math.sqrt(62 / 1e12) * 2 ** 96)));
    const mcAbi = parseAbi([
      'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])',
    ]);
    const encodeMc = (items: { success: boolean; returnData: `0x${string}` }[]) =>
      encodeAbiParameters(
        [{ type: 'tuple[]', components: [{ name: 'success', type: 'bool' }, { name: 'returnData', type: 'bytes' }] }],
        [items],
      );
    const montraRef = 'reference' in LAUNCHPADS.montra.standard ? LAUNCHPADS.montra.standard.reference : '';

    const setupMock = (token: string, symbol: string, launchBlock: number, headBlock: number, launchTs: number, headTs: number) => {
      rpcConfig.retries = 0;
      rpcConfig.retryBaseMs = 1;
      clearOracleCache();
      const creator = '0x' + 'c'.repeat(40);
      const poolId = computePoolId(ZERO, token, 0x800000, 200, LAUNCHPADS.montra.hook).toLowerCase();
      const initLog = {
        address: SHARED_POOL_MANAGER,
        topics: [INITIALIZE_TOPIC, poolId, padAddr(ZERO), padAddr(token)],
        data: '0x' + [packUint(0x800000n), packInt(200n), padAddr(LAUNCHPADS.montra.hook), packUint(1n), packInt(166400n)].map((x) => x.slice(2)).join(''),
        blockNumber: hex(launchBlock),
        transactionHash: '0x' + '1'.repeat(64),
        logIndex: '0x0',
      };
      const modLog = {
        address: SHARED_POOL_MANAGER,
        topics: [MODIFY_LIQUIDITY_TOPIC, poolId, padAddr(LAUNCHPADS.montra.hook)],
        data: '0x' + [packInt(-887200n), packInt(166400n), packInt(LIQ), packUint(0n)].map((x) => x.slice(2)).join(''),
        blockNumber: hex(launchBlock),
        transactionHash: '0x' + '1'.repeat(64),
        logIndex: '0x2',
      };
      // 80% of supply bought in launch block
      const swapLog = {
        address: SHARED_POOL_MANAGER,
        topics: [SWAP_TOPIC, poolId, padAddr(creator)],
        data: '0x' + [packInt(-20n * 10n ** 18n), packInt(800_000_000n * 10n ** 18n), packUint(1n), packUint(1n), packInt(0n), packUint(0n)].map((x) => x.slice(2)).join(''),
        blockNumber: hex(launchBlock),
        transactionHash: '0x' + 'a'.repeat(64),
        logIndex: '0x1',
      };
      const transfers = [
        { address: token, topics: [TRANSFER_TOPIC, padAddr(ZERO), padAddr(SHARED_POOL_MANAGER)], data: packUint(SUPPLY), blockNumber: hex(launchBlock), transactionHash: '0x' + 'f'.repeat(64), logIndex: '0x0' },
        ...Array.from({ length: 12 }, (_, i) => ({
          address: token,
          topics: [TRANSFER_TOPIC, padAddr(SHARED_POOL_MANAGER), padAddr('0x' + (0x20 + i).toString(16).padStart(40, '0'))],
          data: packUint(SUPPLY / 100n),
          blockNumber: hex(launchBlock + 10 + i),
          transactionHash: '0x' + 'f'.repeat(64),
          logIndex: hex(i + 1),
        })),
      ];
      const launchTag = hex(launchBlock).toLowerCase();
      const headTag = hex(headBlock).toLowerCase();

      globalThis.fetch = vi.fn((url: RequestInfo | URL, init?: RequestInit) => {
        const u = String(url);
        if (u.includes('dexscreener')) return Promise.resolve(new Response(JSON.stringify({ pairs: [] })));
        const body = JSON.parse(String(init?.body ?? '{}')) as { id: number; method: string; params?: any[] };
        const ok = (result: unknown) => Promise.resolve(new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result })));
        switch (body.method) {
          case 'eth_blockNumber': return ok(hex(headBlock));
          case 'eth_getBlockByNumber': {
            const tag = String(body.params?.[0] ?? '').toLowerCase();
            return ok({ timestamp: hex(tag === launchTag ? launchTs : tag === headTag || tag === 'latest' ? headTs : headTs) });
          }
          case 'eth_getCode': {
            const addr = String(body.params?.[0] ?? '').toLowerCase();
            return ok(addr === token.toLowerCase() || addr === montraRef ? '0x6080604052' : '0x');
          }
          case 'eth_getStorageAt': return ok('0x' + '0'.repeat(64));
          case 'eth_getTransactionByHash': return ok({ from: creator, to: LAUNCHPADS.montra.launcher });
          case 'eth_getTransactionReceipt': return ok({ from: creator, to: LAUNCHPADS.montra.launcher, logs: [initLog, modLog] });
          case 'eth_getLogs': {
            const f = body.params?.[0] ?? {};
            const topics: (string | null)[] = f.topics ?? [];
            const addrs: string[] = Array.isArray(f.address) ? f.address.map((a: string) => a.toLowerCase()) : f.address ? [String(f.address).toLowerCase()] : [];
            if (topics[0] === INITIALIZE_TOPIC) return ok(topics[3]?.toLowerCase() === padAddr(token) ? [initLog] : []);
            if (topics[0] === SWAP_TOPIC) return ok([swapLog]);
            if (topics[0] === MODIFY_LIQUIDITY_TOPIC) return ok([modLog]);
            if (topics[0] === TRANSFER_TOPIC && addrs.includes(token.toLowerCase())) return ok(transfers);
            return ok([]);
          }
          case 'eth_call': {
            const to = String(body.params?.[0]?.to ?? '').toLowerCase();
            const data = String(body.params?.[0]?.data ?? '').toLowerCase();
            if (to === token.toLowerCase()) {
              if (data.startsWith('0x06fdde03') || data.startsWith('0x95d89b41')) return ok(encodeAbiParameters([{ type: 'string' }], [symbol]));
              if (data.startsWith('0x313ce567')) return ok(packUint(18n));
              if (data.startsWith('0x18160ddd')) return ok(packUint(SUPPLY));
            }
            if (to === SHARED_POOL_MANAGER && data.startsWith('0x1e2eaeaf')) return ok(hypeSlot0);
            if (to === MULTICALL3) {
              const decoded = decodeFunctionData({ abi: mcAbi, data: data as `0x${string}` });
              const calls = decoded.args[0];
              if (calls.length === 2) {
                return ok(encodeMc([{ success: true, returnData: packSlot0(150000) }, { success: true, returnData: packUint(LIQ) }]));
              }
              return ok(encodeMc(calls.map(() => ({ success: true, returnData: packUint(10n ** 18n) }))));
            }
            return ok(packUint(10n ** 18n));
          }
          default: return ok('0x0');
        }
      }) as typeof fetch;
    };

    const nowTs = 1_800_000_000;

    // 1) Older than 7 days (33 days ago, like $AGI)
    const OLD_TOK = '0x' + 'd'.repeat(40);
    setupMock(OLD_TOK, 'OLD33', 10_000_100, 14_000_100, nowTs - 33 * 86_400, nowTs);
    const fullOld = await scanTokenMod.scanToken(OLD_TOK);
    const fullOldHolders = fullOld.checks.find((c) => c.id === 'holders')!;
    expect(fullOld.forcedHigh ?? null).toBeNull();
    expect(fullOldHolders.evidence[0]).toBe('80% of supply was bought in the launch block, 33 days ago.');

    const partialOldHolders: ScanReport = {
      ...fullOld,
      checks: fullOld.checks.map((c) =>
        c.id === 'holders' ? { id: 'holders', level: 'unknown', value: 'timed out', evidence: [], incomplete: true } : c,
      ),
    };
    const retriedOld = await scanTokenMod.retryIncompleteChecks(partialOldHolders);
    const retriedOldHolders = retriedOld.checks.find((c) => c.id === 'holders')!;
    expect(retriedOld.checks.some((c) => c.incomplete)).toBe(false);
    expect(retriedOldHolders.evidence).toEqual(fullOldHolders.evidence);
    expect(retriedOld.forcedHigh ?? null).toEqual(fullOld.forcedHigh ?? null);
    expect(retriedOld.forcedHighs ?? []).toEqual(fullOld.forcedHighs ?? []);

    // When Holders itself is NOT retried (only socials incomplete), the launch-block line must appear exactly once
    const partialOldSocials: ScanReport = {
      ...fullOld,
      checks: fullOld.checks.map((c) =>
        c.id === 'socials' ? { id: 'socials', level: 'unknown', value: 'timed out', evidence: [], incomplete: true } : c,
      ),
    };
    const retriedOldSocials = await scanTokenMod.retryIncompleteChecks(partialOldSocials);
    const oldSocHolders = retriedOldSocials.checks.find((c) => c.id === 'holders')!;
    expect(oldSocHolders.evidence.filter((e) => /bought in the launch block/i.test(e))).toHaveLength(1);
    expect(oldSocHolders.evidence).toEqual(fullOldHolders.evidence);

    // 2) Younger than 7 days (2 days ago -> Forced HIGH applies)
    const YOUNG_TOK = '0x' + 'e'.repeat(40);
    setupMock(YOUNG_TOK, 'YNG2D', 10_000_200, 14_000_200, nowTs - 2 * 86_400, nowTs);
    const fullYoung = await scanTokenMod.scanToken(YOUNG_TOK);
    const fullYoungHolders = fullYoung.checks.find((c) => c.id === 'holders')!;
    expect(fullYoung.forcedHigh?.code).toBe('first_block_snipe');
    expect(fullYoungHolders.evidence[0]).toBe('80% of supply bought in the launch block (net of sells).');

    const partialYoungHolders: ScanReport = {
      ...fullYoung,
      checks: fullYoung.checks.map((c) =>
        c.id === 'holders' ? { id: 'holders', level: 'unknown', value: 'timed out', evidence: [], incomplete: true } : c,
      ),
    };
    const retriedYoung = await scanTokenMod.retryIncompleteChecks(partialYoungHolders);
    const retriedYoungHolders = retriedYoung.checks.find((c) => c.id === 'holders')!;
    expect(retriedYoung.checks.some((c) => c.incomplete)).toBe(false);
    expect(retriedYoungHolders.evidence).toEqual(fullYoungHolders.evidence);
    expect(retriedYoung.forcedHigh).toEqual(fullYoung.forcedHigh);
    expect(retriedYoung.forcedHighs).toEqual(fullYoung.forcedHighs);

    // When Holders itself is NOT retried on young token, the launch-block line must appear exactly once and forcedHigh kept
    const partialYoungSocials: ScanReport = {
      ...fullYoung,
      checks: fullYoung.checks.map((c) =>
        c.id === 'socials' ? { id: 'socials', level: 'unknown', value: 'timed out', evidence: [], incomplete: true } : c,
      ),
    };
    const retriedYoungSocials = await scanTokenMod.retryIncompleteChecks(partialYoungSocials);
    const yngSocHolders = retriedYoungSocials.checks.find((c) => c.id === 'holders')!;
    expect(yngSocHolders.evidence.filter((e) => /bought in the launch block/i.test(e))).toHaveLength(1);
    expect(yngSocHolders.evidence).toEqual(fullYoungHolders.evidence);
    expect(retriedYoungSocials.forcedHigh).toEqual(fullYoung.forcedHigh);
  });
});
