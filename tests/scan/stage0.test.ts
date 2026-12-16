import { describe, it, expect, vi } from 'vitest';
import {
  computePoolId,
  decodeLiquidity,
  decodeSlot0,
  evaluateTokenFate,
  tokenPriceInQuote,
  type OnChainMarket,
} from '../../src/chain/poolState';
import { scoreCreatorOnChain } from '../../src/scan/checks/creator';
import { scoreHolders } from '../../src/scan/checks/holders';
import { scoreContract } from '../../src/scan/checks/contract';
import { runSocials } from '../../src/scan/checks/socials';
import { scoreOnChainLiquidity } from '../../src/scan/checks/liquidity';
import { whyScore, reportContentHash } from '../../src/scan/score';
import { parseInput } from '../../src/input/parseInput';
import { compareReports } from '../../src/intel/compare';
import { createCreatorWatchStore } from '../../src/watch/watchlist';
import { renderTokenOgPng } from '../../server/og';
import { dispatchRoute, type RouteCtx } from '../../server/routes/context';
import { createMemoryStore } from '../../server/db/memoryStore';
import { createReportCache } from '../../server/engine/cache';
import { loadConfig } from '../../server/types';
import { buildPulse } from '../../server/pulse';
import type { ScanReport } from '../../src/lib/types';
import { CHECK_IDS } from '../../src/lib/types';

const TOKEN = '0x' + '1'.repeat(40);
const OTHER = '0x' + '2'.repeat(40);
const CREATOR = '0x' + 'c'.repeat(40);
const POOL = '0x5c54a7293d96b11a29a0256ee8dfdbc3059637da';
const ZERO = '0x0000000000000000000000000000000000000000';

function makeMarket(overrides: Partial<OnChainMarket> = {}): OnChainMarket {
  return {
    poolId: '0x' + 'a'.repeat(64),
    poolManager: POOL,
    currency0: ZERO,
    currency1: TOKEN,
    tokenIs1: true,
    quoteSymbol: 'HYPE',
    sqrtPriceX96: 1n << 96n,
    tick: 173200,
    initTick: 173200,
    activeLiquidity: 173459393557747126646573n,
    quoteHuman: 0,
    tokenHuman: 1_000_000_000,
    priceInQuote: 0.00000003,
    priceUsd: 0.000001866,
    quoteLiquidityUsd: 0,
    twoSidedLiquidityUsd: 1866,
    marketCapUsd: 1866,
    priceSource: 'PoolManager.extsload (HYPE/USDC)',
    block: 25_900_000,
    singleSidedLaunch: true,
    ...overrides,
  };
}

describe('Stage 0: on-chain pool state & calibrated death rule', () => {
  it('computes deterministic Uniswap v4 poolId and decodes slot0/liquidity', () => {
    const id = computePoolId(
      ZERO,
      '0xa8ec15dd95939994efdb5706abbf6d97e3448fd3',
      10000,
      200,
      '0x8680965555dcea2a4c0ed3a29e59a8aa424e6acc',
    );
    expect(id).toMatch(/^0x[0-9a-f]{64}$/);

    const negTick = BigInt(0x1000000 - 100);
    const packed = (1n << 96n) | (negTick << 160n) | (3000n << 208n);
    const s0 = decodeSlot0('0x' + packed.toString(16).padStart(64, '0'));
    expect(s0).not.toBeNull();
    expect(s0!.tick).toBe(-100);
    expect(s0!.lpFee).toBe(3000);
    expect(tokenPriceInQuote(1n << 96n, true, 18, 18)).toBeCloseTo(1, 6);
    expect(decodeLiquidity('0x' + (12345n).toString(16).padStart(64, '0'))).toBe(12345n);
  });

  it('does NOT count a brand-new single-sided launch with $0 quote as died (Decision 3a)', () => {
    const fresh = evaluateTokenFate({
      isLaunchpad: true,
      ageSec: 1800,
      quoteUsd: 0,
      twoSidedUsd: 1866,
      dropFromPeakPct: null,
      noSwapFor24h: true,
      atLaunchFloor: true,
    });
    expect(fresh.outcome).toBe('too_new');
  });

  it('marks a pumped-and-dumped token (>=90% drop + <$50 quote) as died even if <24h', () => {
    const dumped = evaluateTokenFate({
      isLaunchpad: true,
      ageSec: 7200,
      quoteUsd: 12,
      twoSidedUsd: 1870,
      dropFromPeakPct: 96,
      noSwapFor24h: false,
      atLaunchFloor: false,
    });
    expect(dumped.outcome).toBe('died');
  });

  it('marks an abandoned >24h launchpad token with <$100 quote as died', () => {
    const abandoned = evaluateTokenFate({
      isLaunchpad: true,
      ageSec: 90_000,
      quoteUsd: 0,
      twoSidedUsd: 1866,
      dropFromPeakPct: null,
      noSwapFor24h: true,
      atLaunchFloor: true,
    });
    expect(abandoned.outcome).toBe('died');
  });

  it('marks an active pool with meaningful quote liquidity as live', () => {
    const live = evaluateTokenFate({
      isLaunchpad: true,
      ageSec: 90_000,
      quoteUsd: 4500,
      twoSidedUsd: 9000,
      dropFromPeakPct: 20,
      noSwapFor24h: false,
      atLaunchFloor: false,
    });
    expect(live.outcome).toBe('live');
  });

  it('scores on-chain liquidity cleanly from PoolManager state', () => {
    const c0 = scoreOnChainLiquidity(makeMarket({ quoteLiquidityUsd: 0, twoSidedLiquidityUsd: 1866, singleSidedLaunch: true }), null);
    expect(c0.level).toBe('high');
    expect(c0.value).toContain('$0 quote');

    const cLow = scoreOnChainLiquidity(makeMarket({ quoteLiquidityUsd: 8000, twoSidedLiquidityUsd: 16000, singleSidedLaunch: false }), null);
    expect(cLow.level).toBe('low');
    expect(cLow.value).toContain('$16k');
    expect(cLow.evidence.join(' ')).toContain('PoolManager.extsload');
  });
});

describe('Stage 0: creator farms, wash trading, B9, B10, B17, B21', () => {
  it('flags a launch farm (>=20 launches in 24h) as HIGH with clear label (7.3)', () => {
    const fates = Array.from({ length: 12 }, (_, i) => ({
      token: '0x' + (i + 10).toString(16).padStart(40, '0'),
      launchpad: 'eleos' as const,
      createdBlock: 1000 + i,
      outcome: 'died' as const,
      reason: 'empty curve ($0 quote, >24h)',
      quoteUsd: 0,
      twoSidedUsd: 1866,
      dropFromPeakPct: 95,
      lifeMinutes: 18,
      swaps: 12,
    }));
    const c = scoreCreatorOnChain({ fates, totalEarlier: 45, launches24h: 28 });
    expect(c.level).toBe('high');
    expect(c.value).toContain('Launch farm: 28 launches in 24 h');
    expect(c.medianLifeMin).toBe(18);
  });

  it('flags wash trading / non-organic volume (B5 / 7.6) like $MACHINE', () => {
    const supply = 1_000_000n;
    const wallets = Array.from({ length: 8 }, (_, i) => '0x' + (i + 100).toString(16).padStart(40, '0'));
    const transfers = [
      { from: ZERO, to: POOL, value: 999_500n, block: 100 },
      ...wallets.map((w, i) => ({ from: POOL, to: w, value: 50n, block: 105 + i })),
      // 2 round-trip wallets selling back within minutes
      { from: wallets[0], to: POOL, value: 50n, block: 120 },
      { from: wallets[1], to: POOL, value: 50n, block: 125 },
    ];
    const c = scoreHolders({
      transfers,
      truncated: false,
      createdBlock: 100,
      exclude: [ZERO, POOL],
      supply,
      totalTransfers: 1800,
      market: { volume24hUsd: 404_000, liquidityUsd: 1865 },
    });
    expect(c.level).toBe('high');
    expect(c.organicVolume).toBe(false);
    expect(c.value).toContain('volume not organic');
  });

  it('does NOT rate 1-4 exact holders as LOW (B21 early-holder guard)', () => {
    const supply = 1_000_000n;
    const w1 = '0x' + '5'.repeat(40);
    const w2 = '0x' + '6'.repeat(40);
    const w3 = '0x' + '7'.repeat(40);
    const c = scoreHolders({
      transfers: [
        { from: ZERO, to: POOL, value: 990_000n, block: 100 },
        { from: POOL, to: w1, value: 1000n, block: 110 },
        { from: POOL, to: w2, value: 1000n, block: 112 },
        { from: POOL, to: w3, value: 1000n, block: 115 },
      ],
      truncated: false,
      createdBlock: 100,
      exclude: [ZERO, POOL],
      supply,
    });
    expect(c.level).toBe('unknown');
    expect(c.value).toBe('too early: 3 holders');
  });

  it('filters DexScreener pairs strictly by baseToken so quote-paired socials do not leak (B9)', async () => {
    const c = await runSocials(
      { address: TOKEN, name: 'Montra', symbol: 'MONTRA', launchpad: 'montra', createdBlock: 1 },
      Promise.resolve([
        {
          pairAddress: '0x1',
          dexId: 'uniswap',
          url: 'https://dexscreener.com/elysium/0x1',
          baseToken: { address: OTHER, symbol: 'OTHER', name: 'Other' },
          quoteToken: { address: TOKEN, symbol: 'MONTRA', name: 'Montra' },
          liquidityUsd: 50000,
          priceUsd: 1,
          fdv: 100000,
          volume24h: 1000,
          pairCreatedAt: Date.now(),
          websites: [{ url: 'https://other.xyz' }],
          socials: [{ type: 'twitter', url: 'https://x.com/other' }],
        },
      ]),
    );
    expect(c.level).toBe('caution');
    expect(c.value).toBe('no socials listed');
  });

  it('surfaces dynamic fee on known launchpad hooks instead of hiding it (B17)', () => {
    const c = scoreContract({
      codeHashMatchesStandard: true,
      selectors: [],
      ownerRenounced: null,
      pool: { kind: 'known', launchpad: 'Montra', dynamicFee: true },
    });
    expect(c.level).toBe('low');
    expect(c.value).toContain('dynamic fee');
  });

  it('ranks compareReports biggest difference by weighted severity instead of socials (B10)', () => {
    const rep = (sym: string, creatorLvl: 'low' | 'high', socialsLvl: 'low' | 'caution'): ScanReport => ({
      token: { address: TOKEN, name: sym, symbol: sym, launchpad: 'montra', createdBlock: 1 },
      score: creatorLvl === 'high' ? 60 : 15,
      band: creatorLvl === 'high' ? 'caution' : 'low',
      checks: CHECK_IDS.map((id) => ({
        id,
        level: id === 'creator' ? creatorLvl : id === 'socials' ? socialsLvl : 'low',
        value: id,
        evidence: [],
      })),
      scannedAt: '',
      durationMs: 10,
    });
    const out = compareReports([rep('A', 'high', 'low'), rep('B', 'low', 'caution')]);
    expect(out.sentence).toContain('biggest difference is the creator');
  });

  it('parses Montra token page URLs in parseInput (7.1)', () => {
    const addr = '0x063f7cc5339f92a5fd7baf3d22233044fda1f327';
    expect(parseInput(`https://montramarkets.xyz/token/${addr}`)).toEqual({ kind: 'address', address: addr });
  });

  it('computes whyScore top drivers and deterministic reportContentHash (7.7.2 & B2)', () => {
    const checks = CHECK_IDS.map((id) => ({
      id,
      level: (id === 'creator' || id === 'holders' ? 'high' : 'low') as 'high' | 'low',
      value: id === 'creator' ? 'Launch farm: 25 launches in 24 h' : id === 'holders' ? 'volume not organic' : 'ok',
      evidence: [],
    }));
    expect(whyScore(checks)).toEqual([
      'creator: Launch farm: 25 launches in 24 h',
      'holders: volume not organic',
    ]);
    const h1 = reportContentHash({ token: { address: TOKEN, name: 'A', symbol: 'A', launchpad: 'montra', createdBlock: 1 }, score: 75, band: 'high', checks });
    const h2 = reportContentHash({ token: { address: TOKEN, name: 'A', symbol: 'A', launchpad: 'montra', createdBlock: 1 }, score: 75, band: 'high', checks });
    const h3 = reportContentHash({ token: { address: TOKEN, name: 'A', symbol: 'A', launchpad: 'montra', createdBlock: 1 }, score: 25, band: 'low', checks });
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
  });
});

describe('Stage 0: creator watchlist, OG PNG, robots/sitemap, B2, B11, B12', () => {
  it('persists watched creators in storage (7.7.4)', () => {
    const map = new Map<string, string>();
    const storage = { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v) };
    const s = createCreatorWatchStore(storage);
    expect(s.add(CREATOR, 'PIE')).toBe('ok');
    expect(s.has(CREATOR)).toBe(true);
    expect(s.add(CREATOR)).toBe('exists');
    const s2 = createCreatorWatchStore(storage);
    expect(s2.items).toHaveLength(1);
    s2.remove(CREATOR);
    expect(s2.items).toHaveLength(0);
  });

  it('renders a valid 1200x630 PNG on /og/:address.png and serves /robots.txt & /sitemap.xml', async () => {
    const store = createMemoryStore();
    const cache = createReportCache();
    const rep: ScanReport = {
      token: { address: TOKEN, name: 'Test', symbol: 'TST', launchpad: 'montra', createdBlock: 1, creator: CREATOR },
      score: 74,
      band: 'high',
      why: ['creator: Launch farm: 25 launches in 24 h'],
      checks: CHECK_IDS.map((id) => ({ id, level: id === 'creator' ? 'high' : 'low', value: id + ' ok', evidence: [] })),
      scannedAt: new Date().toISOString(),
      durationMs: 120,
    };
    cache.put(TOKEN, rep);
    const pngDirect = renderTokenOgPng(rep, 'aletheiascan.xyz');
    expect(pngDirect.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

    const ctx: RouteCtx = {
      config: loadConfig({ SITE_DOMAIN: 'aletheia.test', SESSION_SECRET: 's'.repeat(64) }),
      dbConfigured: false,
      store,
      ai: { configured: false, complete: vi.fn(async () => null), stream: vi.fn(async () => false) },
      cache,
      scan: vi.fn(async () => rep),
      freshness: () => ({ head: 100, indexed: 100, ts: Math.floor(Date.now() / 1000) }),
      queueInfo: () => ({ user: 0, auto: 0, running: 0 }),
      tierOf: vi.fn(async () => 'scout' as const),
      htmlTemplate: () => '<html><head><title>A</title><meta property="og:title" content="A"><meta property="og:description" content="d"><meta property="og:image" content="/og.png"></head></html>',
      clientIp: () => '127.0.0.1',
    };

    const ogRes = await dispatchRoute(new Request(`https://aletheia.test/og/${TOKEN}.png`), ctx);
    expect(ogRes?.status).toBe(200);
    expect(ogRes?.headers.get('content-type')).toBe('image/png');
    const bytes = new Uint8Array(await ogRes!.arrayBuffer());
    expect(Array.from(bytes.slice(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);

    const ogMissing = await dispatchRoute(new Request(`https://aletheia.test/og/${OTHER}.png`), ctx);
    expect(ogMissing?.status).toBe(404);

    const robots = await dispatchRoute(new Request('https://aletheia.test/robots.txt'), ctx);
    expect(robots?.status).toBe(200);
    expect(await robots!.text()).toContain('Sitemap: https://aletheia.test/sitemap.xml');

    const sitemap = await dispatchRoute(new Request('https://aletheia.test/sitemap.xml'), ctx);
    expect(sitemap?.status).toBe(200);
    expect(await sitemap!.text()).toContain('<loc>https://aletheia.test/docs</loc>');
  });

  it('deduplicates recent() and excludes null-score rows (B11) and filters copycats from cleanest (B12)', async () => {
    const store = createMemoryStore();
    await store.logScan({ address: TOKEN, symbol: 'DUP', score: null, band: null, at: 1000, source: 'user' });
    await store.logScan({ address: TOKEN, symbol: 'DUP', score: 42, band: 'caution', at: 2000, source: 'user' });
    await store.logScan({ address: TOKEN, symbol: 'DUP', score: 44, band: 'caution', at: 3000, source: 'user' });
    const rec = await store.recent(8);
    expect(rec).toHaveLength(1);
    expect(rec[0].score).toBe(44);

    const nowSec = Math.floor(Date.now() / 1000);
    const hour = Math.floor(nowSec / 3600) * 3600;
    const pulse = buildPulse(
      [{ hour, launchpad: 'montra', n: 100 }],
      [
        { address: TOKEN, symbol: 'MONTRA1', launchpad: 'montra', score: 15, band: 'low', at: nowSec * 1000 },
        { address: OTHER, symbol: 'REAL', launchpad: 'montra', score: 20, band: 'low', at: nowSec * 1000 },
      ],
      null,
      hour,
      nowSec,
      80,
    );
    expect(pulse.cleanest.map((c) => c.symbol)).toEqual(['REAL']);
    expect(pulse.farmLaunches24h).toBe(80);
    expect(pulse.farmSharePct).toBe(80);
  });

  it('rejects /api/summary when client reportHash disagrees with authoritative server report (B2)', async () => {
    const store = createMemoryStore();
    const cache = createReportCache();
    const rep: ScanReport = {
      token: { address: TOKEN, name: 'Test', symbol: 'TST', launchpad: 'montra', createdBlock: 1, creator: CREATOR },
      score: 74,
      band: 'high',
      checks: CHECK_IDS.map((id) => ({ id, level: id === 'creator' ? 'high' : 'low', value: id + ' ok', evidence: [] })),
      scannedAt: new Date().toISOString(),
      durationMs: 120,
    };
    cache.put(TOKEN, rep);
    const complete = vi.fn(async () => 'AI summary');
    const ctx: RouteCtx = {
      config: loadConfig({ SITE_DOMAIN: 'aletheia.test', SESSION_SECRET: 's'.repeat(64) }),
      dbConfigured: false,
      store,
      ai: { configured: true, complete, stream: vi.fn(async () => true) },
      cache,
      scan: vi.fn(async () => rep),
      freshness: () => ({ head: 100, indexed: 100, ts: Math.floor(Date.now() / 1000) }),
      queueInfo: () => ({ user: 0, auto: 0, running: 0 }),
      tierOf: vi.fn(async () => 'scout' as const),
      htmlTemplate: () => '<html></html>',
      clientIp: () => '127.0.0.1',
    };
    const res = await dispatchRoute(new Request('https://aletheia.test/api/summary', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ address: TOKEN, reportHash: '0000000000000000' }),
    }), ctx);
    expect(res?.status).toBe(200);
    expect(await res!.json()).toMatchObject({ fallback: true });
    expect(complete).not.toHaveBeenCalled();
  });
});
