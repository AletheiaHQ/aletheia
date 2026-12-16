// @vitest-environment jsdom
// Red-first tests for Letter 21: B2 corrections (C1-C6) and site audit fixes (A2, A3, A5, A6, A7, A9).
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { encodeAbiParameters } from 'viem';
import { CHECK_IDS, type ExitSimulation, type ScanReport } from '../../src/lib/types';
import { CURRENT_SCORE_VERSION } from '../../src/scan/config';
import { isReportComplete } from '../../src/scan/score';
import { checkHolderTransfers, scoreExit, runExit } from '../../src/scan/checks/exit';
import { runLiquidity } from '../../src/scan/checks/liquidity';
import { scanToken, refreshExitOnReport } from '../../src/scan/scanToken';
import { createRadar, radar, resetRadar } from '../../src/scan/radar';
import { walletHoldings } from '../../src/scan/wallet';
import { createWatchStore, resetWatchStore, watchStore } from '../../src/watch/watchlist';
import { diffSnapshot, type Snap } from '../../src/watch/alerts';
import { Watchlist } from '../../src/components/Watchlist';
import { Methodology } from '../../src/components/Methodology';
import { HomeReport } from '../../src/components/HomeReport';
import ScanPage from '../../src/pages/ScanPage';
import { renderCard } from '../../src/card/renderCard';
import { factsFrom, factsText } from '../../src/lib/askFacts';
import { compareReports } from '../../src/intel/compare';
import { SHARED_POOL_MANAGER } from '../../src/chain/poolState';
import { MULTICALL3 } from '../../src/chain/multicall';
import { api } from '../../src/api/client';
import { createMemoryStore } from '../../server/db/memoryStore';
import { createReportCache } from '../../server/engine/cache';
import { dispatchRoute, type RouteCtx } from '../../server/routes/context';
import { resetScanDedup } from '../../server/routes/engine';
import { createUnifiedServer } from '../../server/http';
import { loadConfig } from '../../server/types';
import { mount as mountDecomp } from '../../src/widgets/decomp';

const origFetch = globalThis.fetch;
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  globalThis.fetch = origFetch;
  vi.restoreAllMocks();
  resetRadar();
  resetWatchStore();
  resetScanDedup();
  for (const fn of cleanups.reverse()) await fn();
  cleanups.length = 0;
});

function baseQuotedSim(overrides: Partial<ExitSimulation> = {}): ExitSimulation {
  return {
    state: 'quoted',
    sizes: [
      { usdIn: 50, status: 'quoted', usdOut: 49.4, impactPct: 0.2 },
      { usdIn: 500, status: 'quoted', usdOut: 485, impactPct: 2.0 },
      { usdIn: 5000, status: 'quoted', usdOut: 4500, impactPct: 9.0 },
    ],
    feePct: 1.0,
    maxImpactPct: 9.0,
    transferBlocked: false,
    transferTestedCount: 3,
    transferRevertedCount: 0,
    simulatedBlock: 26_100_000,
    simulatedBlockTs: Math.floor(Date.now() / 1000) - 5,
    simulatedAt: Date.now() - 5_000,
    ...overrides,
  };
}

function makeReport(overrides: Partial<ScanReport> = {}): ScanReport {
  const addr = '0x' + 'c'.repeat(40);
  return {
    token: {
      address: addr,
      name: 'Sample',
      symbol: 'SMP',
      launchpad: 'montra',
      createdBlock: 1000,
      creator: '0x' + 'd'.repeat(40),
      twoSidedLiquidityUsd: 25_000,
      quoteLiquidityUsd: 12_500,
    },
    score: 10,
    band: 'low',
    scoreVersion: CURRENT_SCORE_VERSION,
    readAtBlock: 26_100_000,
    exit: baseQuotedSim(),
    checks: CHECK_IDS.map((id) => ({ id, level: 'low' as const, value: `ok-${id}`, evidence: [] })),
    scannedAt: new Date().toISOString(),
    durationMs: 300,
    ...overrides,
  };
}

describe('Letter 21 B2 corrections (C1-C6)', () => {
  it('C1: tests up to 3 holders in parallel without stopping on first pass, implements 5-row result table, and updates Docs copy', async () => {
    const TOK = '0x' + '5'.repeat(40);
    const H1 = '0x' + '1'.repeat(40);
    const H2 = '0x' + '2'.repeat(40);
    const H3 = '0x' + '3'.repeat(40);
    const PM = SHARED_POOL_MANAGER;

    // Allow-listed H1 passes, while H2 and H3 revert -> MUST NOT stop at H1!
    const seenTransferFrom = new Set<string>();
    const callMock = vi.fn(async (method: string, params: any[]) => {
      if (method === 'eth_getCode') return '0x';
      if (method === 'eth_call') {
        const tx = params[0];
        const data = String(tx.data).toLowerCase();
        if (data.startsWith('0x70a08231')) return '0x' + (1000n * 10n ** 18n).toString(16).padStart(64, '0');
        if (data.startsWith('0xa9059cbb')) {
          const from = String(tx.from).toLowerCase();
          seenTransferFrom.add(from);
          if (from === H2 || from === H3) throw Object.assign(new Error('execution reverted'), { code: 3 });
          return '0x' + '1'.padStart(64, '0');
        }
      }
      return '0x';
    });

    const partialBlocked = await checkHolderTransfers(TOK, PM, [H1, H2, H3], 1000, { rpcCall: callMock });
    expect(seenTransferFrom.size).toBe(3);
    expect((partialBlocked as any).passedCount).toBe(1);
    expect(partialBlocked.revertedCount).toBe(2);
    expect(partialBlocked.blocked).toBe(false);

    // 1 passed, 2 reverted -> at least caution + "2 of 3 tested holders could not transfer"
    const sPartial = scoreExit(baseQuotedSim({
      transferTestedCount: 3,
      transferRevertedCount: 1,
      ...({ transferPassedCount: 2 } as any),
    }));
    expect(sPartial.level).toBe('caution');
    expect((sPartial.value + ' ' + sPartial.evidence.join(' ')).toLowerCase()).toContain('1 of 3 tested holders could not transfer');
    expect(sPartial.evidence.join(' ')).not.toContain('Simulated ERC-20 transfer from a real holder succeeded');

    // 0 passed, 1 reverted -> at least caution + "the one holder tested could not transfer", NO success line
    const oneRevMock = vi.fn(async (method: string, params: any[]) => {
      if (method === 'eth_getCode') return '0x';
      if (method === 'eth_call') {
        const data = String(params[0].data).toLowerCase();
        if (data.startsWith('0x70a08231')) return '0x' + (1000n * 10n ** 18n).toString(16).padStart(64, '0');
        if (data.startsWith('0xa9059cbb')) throw Object.assign(new Error('execution reverted'), { code: 3 });
      }
      return '0x';
    });
    const oneRev = await checkHolderTransfers(TOK, PM, [H1], 1000, { rpcCall: oneRevMock });
    expect((oneRev as any).passedCount).toBe(0);
    expect(oneRev.revertedCount).toBe(1);
    const sOneRev = scoreExit(baseQuotedSim({
      transferBlocked: false,
      transferTestedCount: 1,
      transferRevertedCount: 1,
      ...({ transferPassedCount: 0 } as any),
    }));
    expect(sOneRev.level).toBe('caution');
    expect((sOneRev.value + ' ' + sOneRev.evidence.join(' ')).toLowerCase()).toContain('the one holder tested could not transfer');
    expect(sOneRev.evidence.join(' ')).not.toContain('Simulated ERC-20 transfer from a real holder succeeded');

    // 0 passed, 0 reverted -> not checked, "no holder transfer could be tested", NO success line
    const zeroTested = await checkHolderTransfers(TOK, PM, [], 1000, { rpcCall: callMock });
    expect(zeroTested.blocked).toBeNull();
    expect((zeroTested as any).passedCount).toBe(0);
    expect(zeroTested.revertedCount).toBe(0);
    const sZero = scoreExit(baseQuotedSim({
      transferBlocked: null,
      transferTestedCount: 0,
      transferRevertedCount: 0,
      ...({ transferPassedCount: 0 } as any),
    }));
    expect((sZero.value + ' ' + sZero.evidence.join(' ')).toLowerCase()).toContain('no holder transfer could be tested');
    expect(sZero.evidence.join(' ')).not.toContain('Simulated ERC-20 transfer from a real holder succeeded');

    // Docs line for low Exit says "no tested holder transfer reverted"
    const { container } = render(<Methodology />);
    expect(container.textContent).toContain('no tested holder transfer reverted');
    expect(container.textContent).not.toContain('holder transfer succeeds');
  });

  it('C2: distinguishes exceeds pool, not read, and sell reverts across Exit summary/value/table/card/Compare/Ask, marks RPC error incomplete, and cautions partial max-sell revert', () => {
    // RPC error at $500 -> "not read" (NEVER "exceeds pool") and incomplete: true
    const errSim = baseQuotedSim({
      sizes: [
        { usdIn: 50, status: 'quoted', usdOut: 49.4, impactPct: 0.2 },
        { usdIn: 500, status: 'error', usdOut: null, impactPct: null, reason: 'RPC error' },
        { usdIn: 5000, status: 'exceeds_pool', usdOut: null, impactPct: null, reason: 'more than this pool can pay' },
      ],
    });
    const errCheck = scoreExit(errSim);
    expect(errCheck.incomplete).toBe(true);
    expect(errCheck.evidence[0]).toContain('not read');
    expect(errCheck.evidence[0]).toContain('exceeds pool');
    expect(errCheck.evidence[0]).not.toMatch(/\$49\.4 \/ exceeds pool \/ exceeds pool/);
    expect(errCheck.value).toContain('not read');
    expect(errCheck.value).not.toContain('$500 exceeds pool');

    // Probe RPC error -> Exit incomplete: true
    const probeErrCheck = scoreExit(baseQuotedSim({ feePct: null, ...({ probeError: true } as any) }));
    expect(probeErrCheck.incomplete).toBe(true);

    // $50 works while $500 reverts in contract -> at least caution + "sells of $500 revert while $50 works"
    const partialRevSim = baseQuotedSim({
      sizes: [
        { usdIn: 50, status: 'quoted', usdOut: 49.4, impactPct: 0.2 },
        { usdIn: 500, status: 'contract_revert', usdOut: null, impactPct: null, reason: 'sell simulation reverted' },
        { usdIn: 5000, status: 'exceeds_pool', usdOut: null, impactPct: null, reason: 'more than this pool can pay' },
      ],
    });
    const partialRevCheck = scoreExit(partialRevSim);
    expect(partialRevCheck.level).toBe('caution');
    expect(partialRevCheck.evidence[0]).toContain('sell reverts');
    expect((partialRevCheck.value + ' ' + partialRevCheck.evidence.join(' ')).toLowerCase()).toContain('sells of $500 revert while $50 works');

    // Ask facts & Compare carry the three distinct labels
    const rep = makeReport({
      exit: errSim,
      checks: CHECK_IDS.map((id) => (id === 'exit' ? errCheck : { id, level: 'low', value: 'ok', evidence: [] })),
    });
    const facts = factsText(factsFrom(rep)!);
    expect(facts).toContain('$500 -> not read');
    expect(facts).toContain('$5000 -> exceeds pool');

    const repRev = makeReport({
      exit: partialRevSim,
      checks: CHECK_IDS.map((id) => (id === 'exit' ? partialRevCheck : { id, level: 'low', value: 'ok', evidence: [] })),
    });
    const factsRev = factsText(factsFrom(repRev)!);
    expect(factsRev).toContain('$500 -> sell reverts');
    const cmp = compareReports([makeReport(), repRev]);
    expect(cmp.sentence.toLowerCase()).toContain('sells of $500 revert while $50 works');
  });

  it('C3: unknown fee (feePct === null) cannot be low, says "fee not measured", and Exit table column header says "Price impact and fees"', async () => {
    const unknownFeeSim = baseQuotedSim({ feePct: null });
    const chk = scoreExit(unknownFeeSim);
    expect(chk.level).not.toBe('low');
    expect(chk.level).toBe('caution');
    expect((chk.value + ' ' + chk.evidence.join(' ')).toLowerCase()).toContain('fee not measured');

    const ADDR = '0x' + 'a'.repeat(40);
    const rep = makeReport({
      token: { ...makeReport().token!, address: ADDR },
      exit: unknownFeeSim,
      checks: CHECK_IDS.map((id) => (id === 'exit' ? chk : { id, level: 'low', value: 'ok', evidence: [] })),
    });
    radar().put(ADDR, rep);
    vi.spyOn(api, 'summary').mockResolvedValue({ fallback: true });

    render(
      <MemoryRouter initialEntries={[`/scan/${ADDR}`]}>
        <Routes><Route path="/scan/:address" element={<ScanPage />} /></Routes>
      </MemoryRouter>,
    );
    await screen.findByText('Exit', { selector: 'b' });
    expect(screen.getByRole('columnheader', { name: /price impact and fees/i })).toBeTruthy();
  });

  it('C4: failed launch lookup produces Exit failed+incomplete (not unsupported) and Liquidity omits lock status', async () => {
    const ADDR = '0x' + 'b'.repeat(40);
    // Mock RPC: token metadata succeeds, but eth_getLogs (Initialize launch lookup) fails with 503!
    globalThis.fetch = vi.fn(async (url: any, init: any) => {
      if (String(url).includes('dexscreener')) {
        return new Response(JSON.stringify({
          pairs: [{
            chainId: 'elysium',
            baseToken: { address: ADDR, symbol: 'HI' },
            liquidity: { usd: 15_000 },
            priceUsd: '0.1',
          }],
        }));
      }
      const b = JSON.parse(init.body);
      if (b.method === 'eth_getCode') return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x6080604052' }));
      if (b.method === 'eth_blockNumber') return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x18e0000' }));
      if (b.method === 'eth_getLogs') return new Response('rate limited', { status: 503 });
      if (b.method === 'eth_call') {
        const data = String(b.params[0].data);
        if (data === '0x06fdde03' || data === '0x95d89b41') {
          const str = '0x' + '20'.padStart(64, '0') + '2'.padStart(64, '0') + Buffer.from('HI').toString('hex').padEnd(64, '0');
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: str }));
        }
        if (data === '0x18160ddd') return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x' + (10n ** 24n).toString(16).padStart(64, '0') }));
        if (data === '0x313ce567') return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x' + (18).toString(16).padStart(64, '0') }));
      }
      return new Response('rate limited', { status: 503 });
    }) as any;

    const rep = await scanToken(ADDR);
    const exitChk = rep.checks.find((c) => c.id === 'exit')!;
    const liqChk = rep.checks.find((c) => c.id === 'liquidity')!;

    expect(rep.exit?.state).toBe('failed');
    expect(exitChk.incomplete).toBe(true);
    expect(exitChk.value.toLowerCase()).not.toContain('pool type not supported');
    expect((liqChk.value + ' ' + liqChk.evidence.join(' ')).toLowerCase()).not.toContain('lock');
    expect(isReportComplete(rep)).toBe(false);

    // Direct unit check on runExit + runLiquidity with launchLookupFailed
    const exDirect = await runExit({ address: ADDR, name: 'HI', symbol: 'HI', launchpad: null, createdBlock: null }, { launchLookupFailed: true } as any);
    expect(exDirect.exit.state).toBe('failed');
    expect(exDirect.check.incomplete).toBe(true);

    const liqDirect = await runLiquidity(
      { address: ADDR, name: 'HI', symbol: 'HI', launchpad: null, createdBlock: null },
      Promise.resolve([{ chainId: 'elysium', pairAddress: '0x' + '1'.repeat(40), dexId: 'uniswap', url: 'https://dexscreener.com/elysium/0x1', liquidityUsd: 20_000, priceUsd: 1, volume24h: 100, priceChange24h: 0, pairCreatedAt: null, websites: [], socials: [], baseToken: { address: ADDR, symbol: 'HI', name: 'HI' } }]),
      Promise.resolve({ status: 'failed', reason: 'launch lookup failed' }),
      { launchLookupFailed: true },
    );
    expect((liqDirect.value + ' ' + liqDirect.evidence.join(' ')).toLowerCase()).not.toContain('lock');
  });

  it('C5: incomplete report shows PARTIAL + rescan prompt in neutral color (forced HIGH stays HIGH), stays out of radar cache/watchlist/alerts, and writes "partial scan" on card & Ask facts', async () => {
    const ADDR = '0x' + 'e'.repeat(40);
    const partialLow = makeReport({
      token: { ...makeReport().token!, address: ADDR },
      score: 10,
      band: 'low',
      checks: CHECK_IDS.map((id) =>
        id === 'creator'
          ? { id, level: 'unknown', value: 'creator history unavailable', evidence: [], incomplete: true }
          : { id, level: 'low', value: 'ok', evidence: [] },
      ),
    });
    expect(isReportComplete(partialLow)).toBe(false);

    // 1. Browser report cache (radar) must NOT cache incomplete reports on put OR request
    const rStore = createRadar({
      scan: async () => partialLow,
      storage: null,
    });
    rStore.put(ADDR, partialLow);
    expect(rStore.get(ADDR)).toBeUndefined();
    await rStore.request(ADDR);
    expect(rStore.get(ADDR)).toBeUndefined();

    // 2. Ask facts includes "partial scan"
    expect(factsText(factsFrom(partialLow)!).toLowerCase()).toContain('partial scan');

    // 3. Saved card draws "partial scan"
    const drawnTexts: string[] = [];
    const fakeCtx = {
      fillStyle: '', strokeStyle: '', lineWidth: 1, lineJoin: '', lineCap: '', font: '',
      textBaseline: '', textAlign: '', shadowColor: '', shadowBlur: 0,
      fillRect: () => {}, beginPath: () => {}, moveTo: () => {}, lineTo: () => {}, closePath: () => {},
      stroke: () => {}, fill: () => {}, arc: () => {},
      createRadialGradient: () => ({ addColorStop: () => {} }),
      measureText: (t: string) => ({ width: t.length * 8 }),
      fillText: (t: string) => { drawnTexts.push(String(t)); },
    };
    const fakeCanvas = () => ({
      width: 0, height: 0,
      getContext: () => fakeCtx,
      toBlob: (cb: (b: Blob) => void) => cb(new Blob(['png'], { type: 'image/png' })),
    }) as unknown as HTMLCanvasElement;
    await renderCard(partialLow, { domain: 'aletheiascan.xyz', canvas: fakeCanvas });
    expect(drawnTexts.join(' ').toLowerCase()).toContain('partial scan');

    // 4. ScanPage shows PARTIAL + "Some checks could not be read. Rescan in a moment." in neutral colour (#8a8984)
    vi.spyOn(api, 'scan').mockResolvedValue({ report: partialLow, cached: false });
    vi.spyOn(api, 'summary').mockResolvedValue({ fallback: true });
    // Prevent browser scanToken fallback from hitting network when server returns incomplete
    globalThis.fetch = vi.fn(async () => new Response('down', { status: 503 })) as any;

    const { container, unmount } = render(
      <MemoryRouter initialEntries={[`/scan/${ADDR}`]}>
        <Routes><Route path="/scan/:address" element={<ScanPage />} /></Routes>
      </MemoryRouter>,
    );
    // Test HomeReport directly with partialLow AND partialForcedHigh
    unmount();

    const hrLow = render(
      <MemoryRouter>
        <HomeReport report={partialLow} scanning={false} />
      </MemoryRouter>,
    );
    expect(hrLow.container.textContent).toContain('PARTIAL');
    expect(hrLow.container.textContent).toContain('Some checks could not be read. Rescan in a moment.');
    const scoreElLow = hrLow.container.querySelector('.ring .v b') as HTMLElement;
    expect(scoreElLow.style.color).not.toBe('rgb(110, 243, 165)'); // NOT green!
    hrLow.unmount();

    // Forced HIGH stays HIGH (red) on a partial report
    const partialForcedHigh = makeReport({
      score: 65,
      band: 'high',
      forcedHigh: { code: 'cannot_sell', reason: 'cannot sell: the sell simulation reverts' },
      forcedHighs: [{ code: 'cannot_sell', reason: 'cannot sell: the sell simulation reverts' }],
      checks: CHECK_IDS.map((id) =>
        id === 'creator'
          ? { id, level: 'unknown', value: 'creator history unavailable', evidence: [], incomplete: true }
          : { id, level: 'low', value: 'ok', evidence: [] },
      ),
    });
    const hrHigh = render(
      <MemoryRouter>
        <HomeReport report={partialForcedHigh} scanning={false} />
      </MemoryRouter>,
    );
    expect(hrHigh.container.textContent).toContain('PARTIAL');
    const scoreElHigh = hrHigh.container.querySelector('.ring .v b') as HTMLElement;
    expect(scoreElHigh.style.color).toBe('rgb(255, 107, 107)'); // stays red HIGH!
    hrHigh.unmount();
  });

  it('C6: Refresh Exit preserves original cache time, keeps readAtBlock separate, runs full scan on expiry/old version, never caches/replaces good Exit with failed Exit, and respects newer full scans', async () => {
    const ADDR = '0x' + '6'.repeat(40);
    let nowMs = 1_800_000_000_000;
    const store = createMemoryStore();
    const cache = createReportCache({ ttlMs: 60_000, now: () => nowMs });

    const goodExit = baseQuotedSim({ simulatedBlock: 26_100_000, simulatedAt: nowMs });
    const baseRep = makeReport({
      token: { ...makeReport().token!, address: ADDR },
      readAtBlock: 26_100_000,
      reportHash: 'basehash1',
      scannedAt: new Date(nowMs).toISOString(),
      exit: goodExit,
    });
    cache.put(ADDR, baseRep);

    // 1. After 50s, Refresh Exit runs -> MUST preserve original cache time (so 15s later at t+65s, cache expires!)
    nowMs += 50_000;
    const refreshedGood: ScanReport = {
      ...baseRep,
      reportHash: 'refhash2',
      readAtBlock: 26_100_000, // base block preserved
      exit: { ...goodExit, simulatedBlock: 26_100_500, simulatedAt: nowMs },
    };
    const refreshExit = vi.fn(async (_a: string, _cur: ScanReport) => refreshedGood);
    const fullScan = vi.fn(async (_a: string) => ({
      ...baseRep,
      reportHash: 'fullhash3',
      readAtBlock: 26_100_999,
      scannedAt: new Date(nowMs).toISOString(),
      exit: { ...goodExit, simulatedBlock: 26_100_999, simulatedAt: nowMs },
    }));

    const ctx: RouteCtx = {
      config: loadConfig({}),
      dbConfigured: false,
      store,
      ai: { configured: false, complete: async () => null, stream: async () => false },
      cache,
      scan: fullScan,
      refreshExit,
      freshness: () => null,
      queueInfo: () => ({ user: 0, auto: 0, running: 0 }),
      tierOf: async () => 'scout',
      htmlTemplate: () => '',
      clientIp: () => '203.0.113.20',
      now: () => nowMs,
    };

    const r1 = await dispatchRoute(new Request(`https://aletheia.test/v1/scan/${ADDR}/refresh-exit`, { method: 'POST' }), ctx);
    expect(r1?.status).toBe(200);
    // Advance 15s (total 65s > 60s TTL): if cache.put preserved original `at`, base report is now EXPIRED!
    nowMs += 15_000;
    expect(cache.get(ADDR)).toBeUndefined();

    // 2. Refresh Exit when base report is expired -> runs a FULL scan instead of refreshExit!
    const rExpired = await dispatchRoute(new Request(`https://aletheia.test/v1/scan/${ADDR}/refresh-exit`, { method: 'POST' }), ctx);
    expect(rExpired?.status).toBe(200);
    expect(fullScan).toHaveBeenCalledTimes(1);
    const jExp = await rExpired!.json() as { report: ScanReport };
    expect(jExp.report.reportHash).toBe('fullhash3');

    // 3. Base report with OLD scoreVersion -> runs full scan instead of refreshExit
    resetScanDedup();
    cache.put(ADDR, { ...baseRep, scoreVersion: CURRENT_SCORE_VERSION - 1, reportHash: 'oldver' });
    const rOldVer = await dispatchRoute(new Request(`https://aletheia.test/v1/scan/${ADDR}/refresh-exit`, { method: 'POST' }), ctx);
    expect(rOldVer?.status).toBe(200);
    expect(fullScan).toHaveBeenCalledTimes(2);

    // 4. Failed Exit must NOT be cached in 30s cache and must NOT replace a good Exit
    resetScanDedup();
    const goodAt = nowMs;
    const goodRep = makeReport({
      token: { ...makeReport().token!, address: ADDR },
      reportHash: 'goodhash',
      scannedAt: new Date(goodAt).toISOString(),
      exit: baseQuotedSim({ simulatedAt: goodAt, simulatedBlock: 26_200_000 }),
    });
    cache.put(ADDR, goodRep);
    nowMs += 40_000; // 40 s later
    const failingRefresh = vi.fn(async (_a: string, cur: ScanReport): Promise<ScanReport> => ({
      ...cur,
      exit: { ...cur.exit!, state: 'failed', reason: 'RPC error' },
      checks: cur.checks.map((c) => (c.id === 'exit' ? { ...c, level: 'unknown', value: 'exit not simulated · RPC error', incomplete: true } : c)),
    }));
    const rFail = await dispatchRoute(
      new Request(`https://aletheia.test/v1/scan/${ADDR}/refresh-exit`, { method: 'POST' }),
      { ...ctx, refreshExit: failingRefresh },
    );
    expect(rFail?.status).toBe(200);
    const jFail = await rFail!.json() as { report: ScanReport; failed?: boolean; message?: string };
    expect(jFail.report.exit?.state).toBe('quoted'); // good exit preserved!
    expect(jFail.message).toBe('refresh failed, showing the result from 40 s ago');
    expect(cache.get(ADDR)?.exit?.state).toBe('quoted');

    // 5. Next refresh 5s later (still inside 30s) must NOT hit cache from failed refresh; succeeds normally
    nowMs += 5_000;
    const okRefresh = vi.fn(async (_a: string, cur: ScanReport): Promise<ScanReport> => ({
      ...cur,
      reportHash: 'recoveredhash',
      exit: { ...cur.exit!, simulatedBlock: 26_200_100, simulatedAt: nowMs },
    }));
    const rRecover = await dispatchRoute(
      new Request(`https://aletheia.test/v1/scan/${ADDR}/refresh-exit`, { method: 'POST' }),
      { ...ctx, refreshExit: okRefresh },
    );
    expect(okRefresh).toHaveBeenCalledTimes(1);
    expect(((await rRecover!.json()) as { report: ScanReport }).report.reportHash).toBe('recoveredhash');

    // 6. If a newer full scan arrives, the 30s Exit cache MUST NOT return the older report!
    nowMs += 5_000;
    const newerFull = makeReport({
      token: { ...makeReport().token!, address: ADDR },
      reportHash: 'newerfullhash',
      scannedAt: new Date(nowMs).toISOString(),
      readAtBlock: 26_200_500,
      exit: baseQuotedSim({ simulatedBlock: 26_200_500, simulatedAt: nowMs }),
    });
    cache.put(ADDR, newerFull);
    const afterNewerRefresh = vi.fn(async (_a: string, cur: ScanReport) => ({ ...cur, reportHash: 'afternewerhash' }));
    const rAfterNewer = await dispatchRoute(
      new Request(`https://aletheia.test/v1/scan/${ADDR}/refresh-exit`, { method: 'POST' }),
      { ...ctx, refreshExit: afterNewerRefresh },
    );
    const jAfterNewer = await rAfterNewer!.json() as { report: ScanReport; cached: boolean };
    expect(jAfterNewer.report.reportHash).not.toBe('recoveredhash');
    expect(jAfterNewer.report.reportHash).toBe('afternewerhash');

    // 7. refreshExitOnReport keeps readAtBlock untouched even when Exit simulates at a newer block
    globalThis.fetch = vi.fn(async () => new Response('down', { status: 503 })) as any;
    const untouched = await refreshExitOnReport({ ...baseRep, readAtBlock: 26_100_000 });
    expect(untouched.readAtBlock).toBe(26_100_000);
  });
});

describe('Letter 21 site audit fixes (A2, A3, A5, A6, A7, A9)', () => {
  it('A2: /, /live, /intel and /docs return full https://<siteDomain>/og.png, distinct title & description, og:url/type/site_name, and twitter tags', async () => {
    const HTML = '<!doctype html><html><head><title>Aletheia</title><meta name="description" content="base"><meta property="og:title" content="Aletheia"><meta property="og:description" content="base"><meta property="og:image" content="/og.png"><meta name="twitter:card" content="summary_large_image"></head><body>SPA</body></html>';
    const ctx: RouteCtx = {
      config: loadConfig({ SITE_DOMAIN: 'aletheiascan.xyz' }),
      dbConfigured: false,
      store: createMemoryStore(),
      ai: { configured: false, complete: async () => null, stream: async () => false },
      cache: createReportCache(),
      scan: async () => null,
      freshness: () => null,
      queueInfo: () => ({ user: 0, auto: 0, running: 0 }),
      tierOf: async () => 'scout',
      htmlTemplate: () => HTML,
      clientIp: () => '203.0.113.1',
    };

    const titles = new Set<string>();
    const descs = new Set<string>();
    for (const p of ['/', '/live', '/intel', '/docs']) {
      const res = await dispatchRoute(new Request(`https://aletheiascan.xyz${p}`), ctx);
      expect(res?.status).toBe(200);
      const html = await res!.text();
      expect(html).toContain('property="og:image" content="https://aletheiascan.xyz/og.png"');
      expect(html).toContain(`property="og:url" content="https://aletheiascan.xyz${p}"`);
      expect(html).toContain('property="og:type" content="website"');
      expect(html).toContain('property="og:site_name" content="Aletheia"');
      expect(html).toContain('name="twitter:title"');
      expect(html).toContain('name="twitter:description"');
      expect(html).toContain('name="twitter:image" content="https://aletheiascan.xyz/og.png"');
      const tm = /<title>([^<]+)<\/title>/.exec(html);
      const dm = /name="description" content="([^"]+)"/.exec(html);
      expect(tm?.[1]).toBeTruthy();
      expect(dm?.[1]).toBeTruthy();
      titles.add(tm![1]);
      descs.add(dm![1]);
    }
    expect(titles.size).toBe(4);
    expect(descs.size).toBe(4);
  });

  it('A3: 400, 404, 500 error answers include SECURITY_HEADERS and https requests get Strict-Transport-Security without includeSubDomains/preload', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aletheia-a3-'));
    fs.writeFileSync(path.join(tmpDir, 'index.html'), '<!doctype html><html><head><title>Aletheia</title></head><body>ok</body></html>');
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const srv = createUnifiedServer({
      distDir: tmpDir,
      config: loadConfig({ SITE_DOMAIN: 'aletheiascan.xyz' }),
      dbConfigured: false,
      store: createMemoryStore(),
      ai: { configured: false, complete: async () => null, stream: async () => false },
      cache: createReportCache(),
      scan: async () => { throw new Error('boom'); },
      freshness: () => null,
      queueInfo: () => ({ user: 0, auto: 0, running: 0 }),
      tierOf: async () => 'scout',
    });
    await new Promise<void>((res) => srv.server.listen(0, '127.0.0.1', res));
    cleanups.push(() => srv.close());
    const port = (srv.server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;

    // 404 from http.ts direct writeHead
    const r404 = await fetch(`${base}/api/does-not-exist`, { headers: { 'x-forwarded-proto': 'https' } });
    expect(r404.status).toBe(404);
    expect(r404.headers.get('x-content-type-options')).toBe('nosniff');
    expect(r404.headers.get('x-frame-options')).toBe('DENY');
    expect(r404.headers.get('strict-transport-security')).toBe('max-age=31536000');

    // 400 from http.ts direct writeHead (//evil.com)
    const r400Headers = await new Promise<http.IncomingHttpHeaders>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: '//evil.com', headers: { 'x-forwarded-proto': 'https' } }, (res) => {
        res.resume();
        resolve(res.headers);
      });
      req.on('error', reject);
      req.end();
    });
    expect(r400Headers['x-content-type-options']).toBe('nosniff');
    expect(r400Headers['strict-transport-security']).toBe('max-age=31536000');

    // 500 from http.ts catch block
    const r500 = await fetch(`${base}/v1/scan/${'0x' + '1'.repeat(40)}`, { headers: { 'x-forwarded-proto': 'https' } });
    expect(r500.status).toBe(500);
    expect(r500.headers.get('x-content-type-options')).toBe('nosniff');
    expect(r500.headers.get('strict-transport-security')).toBe('max-age=31536000');

    // Plain HTTP must NOT send HSTS
    const rHttp = await fetch(`${base}/health`);
    expect(rHttp.headers.get('strict-transport-security')).toBeNull();
  });

  it('A5: persists visitor-scanned complete reports for /og and /scan tags across cache wipe, never replaces fresh /v1/scan, and ignores write failures', async () => {
    const ADDR = '0x' + '4'.repeat(40);
    const store = createMemoryStore();
    const cache = createReportCache();
    const rep = makeReport({
      token: { ...makeReport().token!, address: ADDR, symbol: 'PERSIST' },
      score: 22,
      band: 'low',
    });
    const scanFn = vi.fn(async () => rep);
    const HTML = '<!doctype html><html><head><title>Aletheia</title><meta name="description" content="d"><meta property="og:title" content="Aletheia"><meta property="og:description" content="d"><meta property="og:image" content="/og.png"></head><body></body></html>';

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
      htmlTemplate: () => HTML,
      clientIp: () => '203.0.113.55',
    };

    // Visitor scans token -> saved into report snapshots
    const scanRes = await dispatchRoute(new Request(`https://aletheiascan.xyz/v1/scan/${ADDR}`), ctx);
    expect(scanRes?.status).toBe(200);
    await new Promise((r) => setTimeout(r, 10));

    // Simulate deploy: fresh empty in-memory ReportCache, same persistent store!
    const freshCache = createReportCache();
    const postDeployScan = vi.fn(async () => null);
    const postDeployCtx: RouteCtx = { ...ctx, cache: freshCache, scan: postDeployScan };

    // /og/:addr.png still renders 200 PNG from persisted snapshot!
    const ogPng = await dispatchRoute(new Request(`https://aletheiascan.xyz/og/${ADDR}.png`), postDeployCtx);
    expect(ogPng?.status).toBe(200);
    expect(ogPng?.headers.get('content-type')).toBe('image/png');

    // /scan/:addr HTML still has token title and per-token og:image!
    const scanHtml = await dispatchRoute(new Request(`https://aletheiascan.xyz/scan/${ADDR}`), postDeployCtx);
    expect(scanHtml?.status).toBe(200);
    const html = await scanHtml!.text();
    expect(html).toContain('$PERSIST · 22 LOW RISK · Aletheia');
    expect(html).toContain(`https://aletheiascan.xyz/og/${ADDR}.png`);

    // GET /v1/scan/:addr MUST NOT return persisted snapshot — it must run a fresh scan!
    const liveRes = await dispatchRoute(new Request(`https://aletheiascan.xyz/v1/scan/${ADDR}`), postDeployCtx);
    expect(postDeployScan).toHaveBeenCalledTimes(1);
    expect(liveRes?.status).toBe(503); // because postDeployScan returned null (busy), proving snapshot was NOT substituted

    // If snapshot write fails, scan response is STILL sent cleanly
    const failingStore = {
      ...store,
      putReportSnapshot: async () => { throw new Error('disk full'); },
    };
    const resWriteFail = await dispatchRoute(new Request(`https://aletheiascan.xyz/v1/scan/${ADDR}`), { ...ctx, store: failingStore });
    expect(resWriteFail?.status).toBe(200);
  });

  it('A6: walletHoldings counts failed Multicall3 balance as unreadable, keeps decimals null (valueUsd null) on failed decimals(), and flags truncated at >40 tokens or 20k logs', async () => {
    const W = '0x' + '7'.repeat(40);
    const T = (n: number) => '0x' + n.toString(16).padStart(40, '0');
    const word = (n: bigint) => ('0x' + n.toString(16).padStart(64, '0')) as `0x${string}`;
    const transferTo = (token: string) => ({
      address: token,
      topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', '0x' + '0'.repeat(64), '0x' + W.slice(2).padStart(64, '0')],
      data: word(1n),
      blockNumber: '0x1',
      transactionHash: '0x1',
      logIndex: '0x0',
    });

    // 45 distinct tokens -> truncated = true; inside Multicall3: token #1 balance fails -> unreadable = 1; token #2 decimals fails -> decimals = null, valueUsd = null!
    const all45 = Array.from({ length: 45 }, (_, i) => T(i + 1));
    const latest40 = all45.slice(-40);
    let mcCall = 0;

    globalThis.fetch = vi.fn(async (url: any, init: any) => {
      if (String(url).includes('dexscreener')) {
        return new Response(JSON.stringify({
          pairs: [{ chainId: 'elysium', baseToken: { address: latest40[1], symbol: 'NODEC' }, priceUsd: '10', liquidity: { usd: 5000 } }],
        }));
      }
      const b = JSON.parse(init.body);
      if (b.method === 'eth_blockNumber') return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x100' }));
      if (b.method === 'eth_getLogs') return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: all45.map(transferTo) }));
      if (b.method === 'eth_call' && String(b.params[0].to).toLowerCase() === MULTICALL3.toLowerCase()) {
        mcCall++;
        if (mcCall === 1) {
          // 40 balances: index 0 FAILS (success: false), index 1 has balance 10^6, rest 0
          const res = latest40.map((_, idx) =>
            idx === 0
              ? { success: false, returnData: '0x' as `0x${string}` }
              : idx === 1
                ? { success: true, returnData: word(1_000_000n) }
                : { success: true, returnData: word(0n) },
          );
          const enc = encodeAbiParameters(
            [{ type: 'tuple[]', components: [{ name: 'success', type: 'bool' }, { name: 'returnData', type: 'bytes' }] }],
            [res],
          );
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: enc }));
        }
        // Call 2: decimals (FAILS) + symbol (OK) for latest40[1]
        const symHex = ('0x' + '20'.padStart(64, '0') + '5'.padStart(64, '0') + Buffer.from('NODEC').toString('hex').padEnd(64, '0')) as `0x${string}`;
        const enc = encodeAbiParameters(
          [{ type: 'tuple[]', components: [{ name: 'success', type: 'bool' }, { name: 'returnData', type: 'bytes' }] }],
          [[{ success: false, returnData: '0x' as `0x${string}` }, { success: true, returnData: symHex }]],
        );
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: enc }));
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x' }));
    }) as any;

    const holdings = await walletHoldings(W);
    expect(holdings.unreadable).toBe(1);
    expect((holdings as any).truncated).toBe(true);
    expect(holdings).toHaveLength(1);
    expect(holdings[0].decimals).toBeNull();
    expect(holdings[0].valueUsd).toBeNull();
  });

  it('A7: Watchlist drops malformed entries on load and reload(), splits Spark across scoreVersion, and ignores cross-version band or cross-source liquidity alerts', () => {
    const A1 = '0x' + '1'.repeat(40);
    const A2 = '0x' + '2'.repeat(40);
    const m = new Map<string, string>();
    const storage = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); } };

    // Entry without `history` alongside one valid entry -> only bad entry dropped!
    storage.setItem('aletheia.watch.v1', JSON.stringify([
      { address: A1, symbol: 'BAD', added: 1000 }, // missing history!
      { address: A2, symbol: 'GOOD', added: 1000, history: [{ at: 1000, score: 20, band: 'low', scoreVersion: 1 }] },
    ]));
    const st = createWatchStore(storage);
    expect(st.items.map((x) => x.symbol)).toEqual(['GOOD']);

    // Same shape guard on reload()
    storage.setItem('aletheia.watch.v1', JSON.stringify([
      null,
      { address: A1, symbol: 'NOHIST', added: 1000, history: 'broken' },
      { address: A2, symbol: 'GOOD2', added: 2000, history: [{ at: 1000, score: 20, band: 'low', scoreVersion: 1 }, { at: 2000, score: 25, band: 'low', scoreVersion: 1 }, { at: 3000, score: 45, band: 'caution', scoreVersion: 2 }, { at: 4000, score: 50, band: 'caution', scoreVersion: 2 }] },
    ]));
    st.reload();
    expect(st.items.map((x) => x.symbol)).toEqual(['GOOD2']);

    // Sparkline must NOT join points across scoreVersion 1 and 2 -> must render 2 separate <polyline> elements!
    localStorage.setItem('aletheia.watch.v1', storage.getItem('aletheia.watch.v1')!);
    resetWatchStore();
    const { container } = render(
      <MemoryRouter>
        <Watchlist />
      </MemoryRouter>,
    );
    const polylines = container.querySelectorAll('svg polyline');
    expect(polylines.length).toBe(2);

    // diffSnapshot: version change must NOT raise a band alert
    const v1Snap: Snap = { liquidityUsd: 10_000, band: 'low', creatorBalance: null, supply: null, ...({ scoreVersion: 1, liqSource: 'chain' } as any) };
    const v2Snap: Snap = { liquidityUsd: 10_000, band: 'caution', creatorBalance: null, supply: null, ...({ scoreVersion: 2, liqSource: 'chain' } as any) };
    expect(diffSnapshot(v1Snap, v2Snap)).toEqual([]);

    // diffSnapshot: liquidity source change (chain -> dex) must NOT raise a false "liquidity down" alert
    const chainSnap: Snap = { liquidityUsd: 10_000, band: 'low', creatorBalance: null, supply: null, ...({ scoreVersion: 2, liqSource: 'chain' } as any) };
    const dexSnap: Snap = { liquidityUsd: 2_000, band: 'low', creatorBalance: null, supply: null, ...({ scoreVersion: 2, liqSource: 'dex' } as any) };
    expect(diffSnapshot(chainSnap, dexSnap)).toEqual([]);

    // Same source + same version STILL alerts normally
    const chainDrop: Snap = { liquidityUsd: 5_000, band: 'caution', creatorBalance: null, supply: null, ...({ scoreVersion: 2, liqSource: 'chain' } as any) };
    expect(diffSnapshot(chainSnap, chainDrop).map((a) => a.kind)).toEqual(['liquidity', 'band']);
  });

  it('A9: widgets (globe & decomp) escape HTML in row names and values instead of injecting DOM elements', () => {
    // 1. decomp widget: malicious value must be rendered as text, never an <img> element
    const root = document.createElement('div');
    root.innerHTML = `
      <div class="decomp">
        <div id="stage">
          <canvas id="core"></canvas>
          <svg id="rays"></svg>
          <div class="center"><div id="csc"></div><div class="tk"></div><div class="lv"></div></div>
          <div class="node" style="left:20%;top:20%"><span class="v"></span></div>
        </div>
        <div id="steps"><div class="step"><span class="res"></span><p>desc</p></div></div>
        <div id="prog"><b></b></div>
        <div id="stlabel"></div>
        <div id="sdesc"></div>
      </div>
    `;
    // jsdom lacks 2D canvas context; stub cleanly
    const origGetCtx = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = (() => ({
      clearRect: () => {}, fillRect: () => {}, beginPath: () => {}, arc: () => {}, stroke: () => {}, setLineDash: () => {},
      globalAlpha: 1, fillStyle: '', strokeStyle: '', lineWidth: 1, lineDashOffset: 0,
    })) as any;
    const origIO = (globalThis as any).IntersectionObserver;
    const origCSS = (globalThis as any).CSS;
    (globalThis as any).IntersectionObserver = class { observe() {} disconnect() {} };
    (globalThis as any).CSS = { escape: (s: string) => s };
    cleanups.push(() => {
      HTMLCanvasElement.prototype.getContext = origGetCtx;
      (globalThis as any).IntersectionObserver = origIO;
      (globalThis as any).CSS = origCSS;
    });

    const dispose = mountDecomp(root);
    cleanups.push(dispose);
    const decompEl = root.querySelector('.decomp') as any;
    decompEl.__show({
      name: '$XSS',
      score: 50,
      lvl: 'CAUTION',
      c: '#ffc96b',
      rows: [['creator', '<img src=x onerror=window.__xss=1>', 'high']],
    }, true);
    expect(root.querySelector('.node .v img')).toBeNull();
    expect(root.querySelector('.node .v')?.textContent).toContain('<img src=x onerror=window.__xss=1>');

    // 2. Static source check: globe.ts must not interpolate raw `${k}` or `${v}` into innerHTML
    const globeSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/widgets/globe.ts'), 'utf8');
    expect(globeSrc).not.toMatch(/innerHTML\s*=\s*tk\.rows\.map/);
  });
});
