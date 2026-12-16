// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { encodeAbiParameters } from 'viem';
import { CHECK_IDS, type CheckResult, type HookXRay, type ScanReport } from '../../src/lib/types';
import { CURRENT_SCORE_VERSION, SCORE } from '../../src/scan/config';
import { score, orderForcedHighs } from '../../src/scan/score';
import { decodeHookBits, inspectHook, hookLockSummary } from '../../src/scan/hook';
import { applyHookXRay } from '../../src/scan/checks/contract';
import { scoreOnChainLiquidity } from '../../src/scan/checks/liquidity';
import { classifyRevert, parseSellQuestionUsd } from '../../src/chain/quote';
import { scoreExit, checkHolderTransfers } from '../../src/scan/checks/exit';
import { LAUNCHPADS } from '../../src/chain/launchpads';
import { SHARED_POOL_MANAGER, ELEOS_POOL_MANAGER } from '../../src/chain/poolState';
import { buildTokenOgSvg } from '../../server/og';
import { compareReports } from '../../src/intel/compare';
import { Methodology } from '../../src/components/Methodology';
import { radarForcedLabel } from '../../src/hooks/useLivePage';
import { dispatchRoute, type RouteCtx } from '../../server/routes/context';
import { resetScanDedup } from '../../server/routes/engine';
import { createMemoryStore } from '../../server/db/memoryStore';
import { createReportCache } from '../../server/engine/cache';
import { loadConfig } from '../../server/types';
import ScanPage from '../../src/pages/ScanPage';
import { api } from '../../src/api/client';
import { radar } from '../../src/scan/radar';

function encodeWrappedError(target: `0x${string}`, selector: `0x${string}`, reason: `0x${string}`, details: `0x${string}`): `0x${string}` {
  const inner = encodeAbiParameters(
    [{ type: 'address' }, { type: 'bytes4' }, { type: 'bytes' }, { type: 'bytes' }],
    [target, selector, reason, details],
  );
  return ('0x90bfb865' + inner.slice(2)) as `0x${string}`;
}
function encodeUnexpectedRevert(inner: `0x${string}`): `0x${string}` {
  return ('0xc47bc67c' + encodeAbiParameters([{ type: 'bytes' }], [inner]).slice(2)) as `0x${string}`;
}

const origFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = origFetch;
});

describe('Stage 1 B2: Hook X-ray, Exit simulator, six checks, Refresh & Ask quote', () => {
  it('B2.1 Hook X-ray: decodes low 14 bits with "can" wording, exact lock wording per pad, and custom-hook flags', async () => {
    const montraBits = decodeHookBits(LAUNCHPADS.montra.hook);
    expect(montraBits.map((p) => p.name)).toContain('beforeAddLiquidity');
    expect(montraBits.map((p) => p.name)).toContain('beforeSwap');
    expect(montraBits.map((p) => p.name)).toContain('afterSwap');
    expect(montraBits.map((p) => p.name)).not.toContain('beforeRemoveLiquidity');
    expect(montraBits.every((p) => /\bcan\b/i.test(p.label))).toBe(true);

    const eleosBits = decodeHookBits(LAUNCHPADS.eleos.hook);
    expect(eleosBits.map((p) => p.name)).toContain('beforeRemoveLiquidity');
    expect(eleosBits.every((p) => /\bcan\b/i.test(p.label))).toBe(true);

    // Exact lock wording from Letter 13 §4 #1
    expect(hookLockSummary('montra', LAUNCHPADS.montra.hook)).toBe('launch liquidity locked in the Montra hook. This does not stop holders from selling.');
    expect(hookLockSummary('ascend', LAUNCHPADS.ascend.hook)).toBe('launch liquidity locked in the Ascend hook. This does not stop holders from selling.');
    expect(hookLockSummary('eleos', LAUNCHPADS.eleos.hook)).toBe('liquidity removal blocked by the hook. This does not stop holders from selling.');
    expect(hookLockSummary(null, '0x000000000000000000000000000000000000008c')).toContain('lock status unknown');

    // Known launchpad hooks require 0 RPC calls
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    const xray = await inspectHook({
      address: '0x' + '1'.repeat(40),
      name: 'M',
      symbol: 'M',
      launchpad: 'montra',
      createdBlock: 100,
      hook: LAUNCHPADS.montra.hook,
      dynamicFee: true,
      fee: 0x800000,
    }, 3.0);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(xray.name).toBe('Montra hook');
    expect(xray.isCustom).toBe(false);
    expect(xray.dynamicFee).toBe(true);
    expect(xray.upgradeable).toBe(false);
    expect(xray.measuredSellFeePct).toBe(3.0);
  });

  it('B2.2 Revert classification (Letter 13 §4 #2): trusts PartialFillRejected ONLY from Montra hook, PoolNotInitialized ONLY from PM when slot0 is zero', () => {
    const montraPartial = encodeUnexpectedRevert(
      encodeWrappedError(LAUNCHPADS.montra.hook as `0x${string}`, '0xb47b2fb1', '0xa1b44d46', '0xa9e35b2f'),
    );
    expect(classifyRevert(montraPartial, { poolManager: SHARED_POOL_MANAGER, slot0Zero: false })).toBe('exceeds_pool');

    // Custom hook spoofing 0xa1b44d46 must NEVER be trusted as exceeds_pool!
    const customFake = encodeUnexpectedRevert(
      encodeWrappedError('0x12345678901234567890123456789012345600cc', '0xb47b2fb1', '0xa1b44d46', '0xa9e35b2f'),
    );
    expect(classifyRevert(customFake, { poolManager: SHARED_POOL_MANAGER, slot0Zero: false })).toBe('contract_revert');

    // PoolNotInitialized (0x486aa307): accepted ONLY when slot0Zero is true and not from a hook
    expect(classifyRevert(encodeUnexpectedRevert('0x486aa307'), { poolManager: SHARED_POOL_MANAGER, slot0Zero: true })).toBe('unsupported');
    expect(classifyRevert(encodeUnexpectedRevert('0x486aa307'), { poolManager: SHARED_POOL_MANAGER, slot0Zero: false })).toBe('contract_revert');
    const hookFakeUninit = encodeUnexpectedRevert(
      encodeWrappedError('0x12345678901234567890123456789012345600cc', '0x575e24b4', '0x486aa307', '0xa9e35b2f'),
    );
    expect(classifyRevert(hookFakeUninit, { poolManager: SHARED_POOL_MANAGER, slot0Zero: true })).toBe('contract_revert');
  });

  it('B2.3 Exit states & thresholds: drained pool = HIGH, never-traded = unknown, exact 3% fee = caution, $500 not fitting = at least caution, low needs $500 quoted + impact<=30% + fee<3%', () => {
    // Drained pool (traded before, <$1 quote now) -> HIGH "pool is empty, nothing left to sell into"
    const drained = scoreExit({ state: 'pool_empty', sizes: [], feePct: null, maxImpactPct: null, transferBlocked: null, simulatedBlock: 100, simulatedBlockTs: 1_800_000_000, simulatedAt: Date.now() });
    expect(drained.level).toBe('high');
    expect(drained.value).toBe('pool is empty, nothing left to sell into');
    expect(drained.incomplete).toBeFalsy();

    // Never-traded pool -> unknown, complete, "no buyers yet, nothing to sell into"
    const neverTraded = scoreExit({ state: 'no_buyers', sizes: [], feePct: null, maxImpactPct: null, transferBlocked: null, simulatedBlock: 100, simulatedBlockTs: 1_800_000_000, simulatedAt: Date.now() });
    expect(neverTraded.level).toBe('unknown');
    expect(neverTraded.value).toBe('no buyers yet, nothing to sell into');
    expect(neverTraded.incomplete).toBeFalsy();

    // Exact 3.0% fee (Montra default) -> CAUTION (Letter 13 §4 #5)
    const montra3 = scoreExit({
      state: 'quoted',
      sizes: [
        { usdIn: 50, status: 'quoted', usdOut: 48.2, impactPct: 0.6 },
        { usdIn: 500, status: 'quoted', usdOut: 460, impactPct: 5.0 },
        { usdIn: 5000, status: 'quoted', usdOut: 3800, impactPct: 21.0 },
      ],
      feePct: 3.0,
      maxImpactPct: 21.0,
      transferBlocked: false,
      simulatedBlock: 100,
      simulatedBlockTs: 1_800_000_000,
      simulatedAt: Date.now(),
    });
    expect(montra3.level).toBe('caution');

    // $500 does not fit -> at least CAUTION even with 1% fee!
    const smallPool = scoreExit({
      state: 'quoted',
      sizes: [
        { usdIn: 50, status: 'quoted', usdOut: 45, impactPct: 9.0 },
        { usdIn: 500, status: 'exceeds_pool', usdOut: null, impactPct: null },
        { usdIn: 5000, status: 'exceeds_pool', usdOut: null, impactPct: null },
      ],
      feePct: 1.0,
      maxImpactPct: 9.0,
      transferBlocked: false,
      simulatedBlock: 100,
      simulatedBlockTs: 1_800_000_000,
      simulatedAt: Date.now(),
    });
    expect(smallPool.level).toBe('caution');

    // Deep pool, 1% fee, $500 quoted with 4% impact -> LOW
    const cleanExit = scoreExit({
      state: 'quoted',
      sizes: [
        { usdIn: 50, status: 'quoted', usdOut: 49.4, impactPct: 0.2 },
        { usdIn: 500, status: 'quoted', usdOut: 475, impactPct: 4.0 },
        { usdIn: 5000, status: 'quoted', usdOut: 4100, impactPct: 17.0 },
      ],
      feePct: 1.0,
      maxImpactPct: 17.0,
      transferBlocked: false,
      simulatedBlock: 100,
      simulatedBlockTs: 1_800_000_000,
      simulatedAt: Date.now(),
    });
    expect(cleanExit.level).toBe('low');

    // Fee > 10% (or quote=0 confirmed) -> HIGH
    const taxHigh = scoreExit({
      state: 'quoted',
      sizes: [{ usdIn: 50, status: 'quoted', usdOut: 0, impactPct: 100 }],
      feePct: 100,
      maxImpactPct: 100,
      transferBlocked: false,
      simulatedBlock: 100,
      simulatedBlockTs: 1_800_000_000,
      simulatedAt: Date.now(),
    });
    expect(taxHigh.level).toBe('high');
  });

  it('B2.4 Transfer check (Letter 13 §4 #4): simulates transfer to BOTH poolManager and fresh address; >=2 failing holders = blocked, 1 passing = ok', async () => {
    const TOK = '0x' + '5'.repeat(40);
    const H1 = '0x' + '1'.repeat(40);
    const H2 = '0x' + '2'.repeat(40);
    const PM = SHARED_POOL_MANAGER;

    // Honeypot that allows wallet-to-wallet transfer, ONLY blocks transfer TO poolManager -> 2 holders revert -> blocked!
    const callMock = vi.fn(async (method: string, params: any[]) => {
      if (method === 'eth_getCode') return '0x';
      if (method === 'eth_call') {
        const tx = params[0];
        const data = String(tx.data).toLowerCase();
        if (data.startsWith('0x70a08231')) return '0x' + (1000n * 10n ** 18n).toString(16).padStart(64, '0');
        if (data.startsWith('0xa9059cbb')) {
          const to = '0x' + data.slice(34, 74);
          if (to === PM) throw Object.assign(new Error('execution reverted'), { code: 3 });
          return '0x' + '1'.padStart(64, '0');
        }
      }
      return '0x';
    });
    const blocked = await checkHolderTransfers(TOK, PM, [H1, H2], 12345, { rpcCall: callMock });
    expect(blocked.blocked).toBe(true);
    expect(blocked.revertedCount).toBe(2);
    expect(blocked.testedCount).toBe(2);
  });

  it('B2.5 Six checks, CURRENT_SCORE_VERSION = 2, multi-reason Forced HIGH ordering & compact Radar', () => {
    expect(CURRENT_SCORE_VERSION).toBe(2);
    expect(CHECK_IDS).toEqual(['creator', 'holders', 'exit', 'liquidity', 'contract', 'socials']);
    expect(SCORE.weights).toEqual({ creator: 0.25, holders: 0.20, exit: 0.15, liquidity: 0.15, contract: 0.15, socials: 0.05 });

    const ordered = orderForcedHighs([
      { code: 'first_block_snipe', reason: '60% of supply bought in the launch block' },
      { code: 'transfers_blocked', reason: 'transfers blocked: holder transfers revert' },
      { code: 'cannot_sell', reason: 'cannot sell: the sell simulation reverts' },
    ]);
    expect(ordered.map((x) => x.code)).toEqual(['cannot_sell', 'transfers_blocked', 'first_block_snipe']);

    const checks: CheckResult[] = CHECK_IDS.map((id) => ({ id, level: 'unknown', value: '—', evidence: [] }));
    const scored = score(checks, { forcedHighs: ordered });
    expect(scored.score).toBe(65);
    expect(scored.band).toBe('high');

    // Radar stays compact for all 3 forced HIGH codes
    expect(radarForcedLabel({ code: 'cannot_sell', reason: 'cannot sell: the sell simulation reverts' })).toBe('cannot sell');
    expect(radarForcedLabel({ code: 'transfers_blocked', reason: 'transfers blocked: holder transfers revert' })).toBe('transfers blocked');
    expect(radarForcedLabel({ code: 'first_block_snipe', reason: '59.9% of supply bought in the launch block' })).toBe('60% bought at launch');
  });

  it('B2.6 Six-check surfaces: OG SVG has 6 checks (no slice(0,5)), Compare has 6 rows, Methodology has six checks and never mentions seven or live behaviour', () => {
    const rep: ScanReport = {
      token: { address: '0x' + 'a'.repeat(40), name: 'Six', symbol: 'SIX', launchpad: 'montra', createdBlock: 100 },
      score: 50,
      band: 'caution',
      scoreVersion: CURRENT_SCORE_VERSION,
      checks: CHECK_IDS.map((id) => ({ id, level: 'caution', value: `val-${id}`, evidence: [] })),
      scannedAt: new Date().toISOString(),
      durationMs: 200,
    };
    const svg = buildTokenOgSvg(rep);
    for (const id of CHECK_IDS) expect(svg).toContain(`val-${id}`);

    const cmp = compareReports([rep, rep]);
    expect(cmp.rows).toHaveLength(6);
    expect(cmp.sentence).toContain('six checks');

    const { container } = render(<Methodology />);
    const text = container.textContent ?? '';
    expect(text).toMatch(/six checks/i);
    expect(text).not.toMatch(/\bseven\b/i);
    expect(text).not.toMatch(/live behaviour/i);
  });

  it('B2.7 Refresh Exit endpoint (30s shared cache + honest exitCacheAgeSec + updated reportHash) and Ask sell-amount parser', async () => {
    expect(parseSellQuestionUsd('if I sell $200 how much do I get?')).toBe(200);
    expect(parseSellQuestionUsd('What happens if I sell $1,500?')).toBe(1500);
    expect(parseSellQuestionUsd('Is the creator safe?')).toBeNull();

    const ADDR = '0x' + '9'.repeat(40);
    const store = createMemoryStore();
    const cache = createReportCache();
    let nowMs = 1_800_000_000_000;
    const baseRep: ScanReport = {
      token: { address: ADDR, name: 'Test', symbol: 'TST', launchpad: 'montra', createdBlock: 100 },
      score: 50,
      band: 'caution',
      scoreVersion: CURRENT_SCORE_VERSION,
      reportHash: 'oldhash1234',
      checks: CHECK_IDS.map((id) => ({ id, level: 'caution', value: 'ok', evidence: [] })),
      scannedAt: new Date(nowMs).toISOString(),
      durationMs: 200,
    };
    cache.put(ADDR, baseRep);
    const refreshExit = vi.fn(async (_addr: string, cur: ScanReport) => ({
      ...cur,
      score: 65,
      band: 'high' as const,
      reportHash: 'newhash5678',
    }));
    const ctx: RouteCtx = {
      config: loadConfig({}),
      dbConfigured: false,
      store,
      ai: { configured: false, complete: async () => null, stream: async () => false },
      cache,
      scan: async () => baseRep,
      refreshExit,
      freshness: () => null,
      queueInfo: () => ({ user: 0, auto: 0, running: 0 }),
      tierOf: async () => 'scout',
      htmlTemplate: () => '',
      clientIp: () => '203.0.113.5',
      now: () => nowMs,
    };

    const r1 = await dispatchRoute(new Request(`https://aletheia.test/v1/scan/${ADDR}/refresh-exit`, { method: 'POST' }), ctx);
    expect(r1?.status).toBe(200);
    const j1 = await r1!.json() as { report: ScanReport; exitCacheAgeSec: number; cached: boolean };
    expect(j1.report.reportHash).toBe('newhash5678');
    expect(j1.exitCacheAgeSec).toBe(0);
    expect(j1.cached).toBe(false);
    expect(refreshExit).toHaveBeenCalledTimes(1);

    // 12 seconds later: hits 30s shared Exit cache with real age = 12s!
    nowMs += 12_000;
    const r2 = await dispatchRoute(new Request(`https://aletheia.test/v1/scan/${ADDR}/refresh-exit`, { method: 'POST' }), ctx);
    expect(r2?.status).toBe(200);
    const j2 = await r2!.json() as { report: ScanReport; exitCacheAgeSec: number; cached: boolean };
    expect(j2.cached).toBe(true);
    expect(j2.exitCacheAgeSec).toBe(12);
    expect(refreshExit).toHaveBeenCalledTimes(1);
    resetScanDedup();
  });

  it('B2.8 Custom hook flags (§8.1 #8) & Liquidity lock never lowers risk level (Letter 13 §4 #1)', () => {
    const baseClean: CheckResult = { id: 'contract', level: 'low', value: 'standard launchpad token', evidence: [] };
    // Custom hook + beforeSwap + dynamicFee -> caution + "Fee can change on every trade."
    const customDyn: HookXRay = {
      address: '0x1234567890123456789012345678901234560080',
      name: 'custom',
      isCustom: true,
      permissions: decodeHookBits('0x1234567890123456789012345678901234560080'),
      dynamicFee: true,
      upgradeable: false,
      measuredSellFeePct: 2.0,
      lockSummary: hookLockSummary(null, '0x1234567890123456789012345678901234560080'),
    };
    const rDyn = applyHookXRay(baseClean, customDyn, 0x800000);
    expect(rDyn.level).toBe('caution');
    expect(rDyn.evidence).toContain('Fee can change on every trade.');

    // Custom upgradeable hook -> caution
    const customUpg: HookXRay = { ...customDyn, dynamicFee: false, upgradeable: true, upgradeableKind: 'eip1967' };
    const rUpg = applyHookXRay(baseClean, customUpg, 3000);
    expect(rUpg.level).toBe('caution');
    expect(rUpg.evidence.join(' ')).toMatch(/upgradeable/i);

    // Custom returns-delta hook taking 5% on a pool with stated 0.3% fee (3000 pips) -> HIGH
    const customDelta: HookXRay = {
      ...customDyn,
      address: '0x123456789012345678901234567890123456008c',
      permissions: decodeHookBits('0x123456789012345678901234567890123456008c'),
      dynamicFee: false,
      measuredSellFeePct: 5.0,
    };
    const rDelta = applyHookXRay(baseClean, customDelta, 3000);
    expect(rDelta.level).toBe('high');
    expect(rDelta.evidence.join(' ')).toContain('above the pool\'s stated 0.3% fee');

    // Liquidity lock NEVER lowers risk level on thin launchpad pool (<$1k real quote stays HIGH)
    const thinMontra = scoreOnChainLiquidity({
      poolId: '0x' + '1'.repeat(64),
      poolManager: SHARED_POOL_MANAGER,
      currency0: '0x' + '0'.repeat(40),
      currency1: '0x' + '2'.repeat(40),
      tokenIs1: true,
      quoteSymbol: 'HYPE',
      sqrtPriceX96: 1n << 96n,
      tick: 160000,
      initTick: 166400,
      activeLiquidity: 1000n,
      quoteHuman: 2,
      tokenHuman: 1000,
      priceInQuote: 0.001,
      priceUsd: 0.06,
      quoteLiquidityUsd: 120,
      twoSidedLiquidityUsd: 2400,
      marketCapUsd: 6000,
      priceSource: 'PoolManager.extsload',
      block: 100,
      singleSidedLaunch: true,
    }, true, { launchpad: 'montra', hook: LAUNCHPADS.montra.hook });
    expect(thinMontra.level).toBe('high');
    expect(thinMontra.evidence.join(' ')).toContain('Launch liquidity locked in the Montra hook. This does not stop holders from selling.');
  });

  it('B2.9 Ask route runs live single-size quote for "if I sell $200..." without interpolating and injects exact result into AI prompt', async () => {
    const ADDR = '0x' + '8'.repeat(40);
    const store = createMemoryStore();
    const cache = createReportCache();
    const rep: ScanReport = {
      token: { address: ADDR, name: 'QuoteTok', symbol: 'QTK', launchpad: 'montra', createdBlock: 100 },
      score: 35,
      band: 'caution',
      scoreVersion: CURRENT_SCORE_VERSION,
      checks: CHECK_IDS.map((id) => ({ id, level: 'low', value: 'ok', evidence: [] })),
      scannedAt: new Date().toISOString(),
      durationMs: 200,
    };
    cache.put(ADDR, rep);

    let capturedSystem = '';
    const quoteSell = vi.fn(async (_tok: any, usdIn: number) => ({
      status: 'quoted' as const,
      usdIn,
      usdOut: 191.4,
      feePct: 3.0,
      impactPct: 1.3,
      simulatedBlock: 26_100_000,
      simulatedBlockTs: 1_800_000_000,
    }));

    const ctx: RouteCtx = {
      config: loadConfig({}),
      dbConfigured: false,
      store,
      ai: {
        configured: true,
        complete: async () => null,
        stream: async (sys, _usr, onDelta) => {
          capturedSystem = sys;
          onDelta('Simulated sell of $200 returns about $191.4 (3% fee, 1.3% impact).\nSOURCES: exit');
          return true;
        },
      },
      cache,
      scan: async () => rep,
      quoteSell,
      freshness: () => null,
      queueInfo: () => ({ user: 0, auto: 0, running: 0 }),
      tierOf: async () => 'scout',
      htmlTemplate: () => '',
      clientIp: () => '203.0.113.9',
    };

    const res = await dispatchRoute(
      new Request('https://aletheia.test/api/ask', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ address: ADDR, question: 'if I sell $200 how much do I get?' }),
      }),
      ctx,
    );
    expect(res?.status).toBe(200);
    const bodyText = await res!.text();
    expect(quoteSell).toHaveBeenCalledTimes(1);
    expect(quoteSell).toHaveBeenCalledWith(rep.token, 200);
    expect(capturedSystem).toContain('LIVE SELL QUOTE FOR THIS QUESTION');
    expect(capturedSystem).toContain('$191.4');
    expect(capturedSystem).toContain('26100000');
    expect(capturedSystem).toContain('exit');
    expect(bodyText).toContain('"sources":["exit"]');
  });

  it('B2.10 ScanPage renders 6 checks, Exit 3-size table + Refresh Exit button, expandable Hook panel, and ALL ordered Forced HIGH reasons', async () => {
    const ADDR = '0x' + '7'.repeat(40);
    const initialRep: ScanReport = {
      token: { address: ADDR, name: 'Demo', symbol: 'DMO', launchpad: 'montra', createdBlock: 500, hook: LAUNCHPADS.montra.hook, dynamicFee: true },
      score: 65,
      band: 'high',
      scoreVersion: CURRENT_SCORE_VERSION,
      forcedHigh: { code: 'cannot_sell', reason: 'cannot sell: the sell simulation reverts' },
      forcedHighs: [
        { code: 'cannot_sell', reason: 'cannot sell: the sell simulation reverts' },
        { code: 'first_block_snipe', reason: '60% of supply bought in the launch block' },
      ],
      exit: {
        state: 'quoted',
        sizes: [
          { usdIn: 50, status: 'quoted', usdOut: 48.2, impactPct: 0.6 },
          { usdIn: 500, status: 'quoted', usdOut: 455, impactPct: 6.2 },
          { usdIn: 5000, status: 'exceeds_pool', usdOut: null, impactPct: null, reason: 'more than this pool can pay' },
        ],
        feePct: 3.0,
        maxImpactPct: 6.2,
        transferBlocked: false,
        simulatedBlock: 26_123_456,
        simulatedBlockTs: Math.floor(Date.now() / 1000) - 2,
        simulatedAt: Date.now() - 2000,
      },
      hookXRay: {
        address: LAUNCHPADS.montra.hook,
        name: 'Montra hook',
        isCustom: false,
        permissions: decodeHookBits(LAUNCHPADS.montra.hook),
        dynamicFee: true,
        upgradeable: false,
        measuredSellFeePct: 3.0,
        lockSummary: hookLockSummary('montra', LAUNCHPADS.montra.hook),
      },
      checks: CHECK_IDS.map((id) => ({ id, level: 'caution', value: `v-${id}`, evidence: [] })),
      scannedAt: new Date().toISOString(),
      durationMs: 300,
    };

    const refreshedRep: ScanReport = {
      ...initialRep,
      exit: { ...initialRep.exit!, simulatedBlock: 26_123_999 },
    };

    radar().put(ADDR, initialRep);
    const sumSpy = vi.spyOn(api, 'summary').mockResolvedValue({ fallback: true });
    const refSpy = vi.spyOn(api, 'refreshExit')
      .mockResolvedValueOnce({ report: refreshedRep, cached: false, exitCacheAgeSec: 0 })
      .mockResolvedValueOnce({ report: refreshedRep, cached: true, exitCacheAgeSec: 8 });

    render(
      <MemoryRouter initialEntries={[`/scan/${ADDR}`]}>
        <Routes>
          <Route path="/scan/:address" element={<ScanPage />} />
        </Routes>
      </MemoryRouter>,
    );

    await screen.findByText('Contract + hook', { selector: 'b' });
    expect(screen.getByText('Forced HIGH: cannot sell: the sell simulation reverts')).toBeTruthy();
    expect(screen.getByText('Forced HIGH: 60% of supply bought in the launch block')).toBeTruthy();
    expect(screen.getByText('$48.2')).toBeTruthy();
    expect(screen.getByText('exceeds pool')).toBeTruthy();
    expect(screen.getByText(/26,123,456/)).toBeTruthy();

    // Open Hook panel & inspect details
    const hookSummary = screen.getByText(/Hook details · Montra hook/);
    fireEvent.click(hookSummary);
    expect(screen.getByText(/launch liquidity locked in the Montra hook/i)).toBeTruthy();
    expect(screen.getByText(/can run code or change fees before every swap/i)).toBeTruthy();

    // Click Refresh Exit twice: 1st fresh, 2nd from 30s cache showing honest age
    const btn = screen.getByRole('button', { name: 'Refresh Exit' });
    fireEvent.click(btn);
    await waitFor(() => expect(screen.getByText(/26,123,999/)).toBeTruthy());
    fireEvent.click(btn);
    await waitFor(() => expect(screen.getAllByText(/simulated 8s ago/i).length).toBeGreaterThanOrEqual(2));

    sumSpy.mockRestore();
    refSpy.mockRestore();
  });
});
