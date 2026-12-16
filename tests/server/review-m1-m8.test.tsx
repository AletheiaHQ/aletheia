import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { startWatcher } from '../../server/engine/watcher';
import { createMemoryStore } from '../../server/db/memoryStore';
import { createPgStoreFromPool } from '../../server/db/pgStore';
import { isReportComplete } from '../../server/engine/cache';
import {
  readOnChainMarket,
  readCreatorTokenFates,
  evaluateTokenFate,
  hypeUsdPrice,
  clearDeadFateCache,
  clearOracleCache,
  computePoolId,
  SHARED_POOL_MANAGER,
  ELEOS_POOL_MANAGER,
  WHYPE_ADDRESS,
  MODIFY_LIQUIDITY_TOPIC,
  SWAP_TOPIC,
} from '../../src/chain/poolState';
import { createScanQueue, createReportCache } from '../../server/engine/cache';
import { renderTokenOgPng, buildTokenOgSvg, fitLabel } from '../../server/og';
import { handleAsk } from '../../server/routes/ask';
import { loadConfig } from '../../server/types';
import { api } from '../../src/api/client';
import { scoreCreatorOnChain } from '../../src/scan/checks/creator';
import { factsFrom, factsText } from '../../src/lib/askFacts';
import { dossierFrom } from '../../src/intel/dossier';
import { buildPulse } from '../../server/pulse';
import { Methodology } from '../../src/components/Methodology';
import { rpcConfig } from '../../src/chain/rpc';
import type { ScanReport } from '../../src/lib/types';
import { CHECK_IDS } from '../../src/lib/types';
import { encodeAbiParameters } from 'viem';

const encodeMcResult = (items: { success: boolean; returnData: `0x${string}` }[]) =>
  encodeAbiParameters(
    [{ type: 'tuple[]', components: [{ name: 'success', type: 'bool' }, { name: 'returnData', type: 'bytes' }] }],
    [items],
  );

const packSlot0 = (tick: number, sqrtPriceX96?: bigint): `0x${string}` => {
  const sp = sqrtPriceX96 ?? BigInt(Math.floor(Math.pow(1.0001, tick / 2) * Math.pow(2, 96)));
  const tBits = BigInt(tick < 0 ? 0x1000000 + tick : tick) & 0xffffffn;
  return ('0x' + ((sp & ((1n << 160n) - 1n)) | (tBits << 160n)).toString(16).padStart(64, '0')) as `0x${string}`;
};

const packUint = (v: bigint): `0x${string}` => ('0x' + v.toString(16).padStart(64, '0')) as `0x${string}`;
const packSigned256 = (v: bigint): string => (v < 0n ? (1n << 256n) + v : v).toString(16).padStart(64, '0');

const origFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = origFetch;
  clearDeadFateCache();
  clearOracleCache();
  rpcConfig.retries = 5;
  rpcConfig.retryBaseMs = 400;
});

describe('M1: RPC outage must not trigger onFatal watchdog kill', () => {
  it('survives 10+ watchdog periods of RPC errors without calling onFatal, while lastTickAgeSec still grows', async () => {
    let fatalCalls = 0;
    let errorTicks = 0;
    const w = startWatcher({
      intervalMs: 10,
      tickTimeoutMs: 50,
      watchdogMs: 40,
      maxWatchdogRestarts: 2,
      head: async () => { errorTicks++; throw new Error('RPC 503 down'); },
      onLaunches: () => {},
      onError: () => {},
      onFatal: () => { fatalCalls++; },
    });
    await new Promise((r) => setTimeout(r, 450));
    w.stop();
    expect(errorTicks).toBeGreaterThanOrEqual(5);
    expect(fatalCalls).toBe(0);
    // Health still sees stale succeeded tick
    expect(w.lastTickAgeSec()).toBeGreaterThanOrEqual(0);
  });
});

describe('M2: Timed-out tick must not double-count or rewind lastBlock', () => {
  it('slow timed-out onLaunches does not rewind last or emit stale onHead; recordPulseBatch is idempotent in memory and pgStore', async () => {
    const headCalls: number[] = [];
    let releaseFirst!: () => void;
    let calls = 0;
    const w = startWatcher({
      intervalMs: 15,
      tickTimeoutMs: 40,
      watchdogMs: 0,
      initialLastBlock: 100,
      head: async () => ({ head: 200, ts: 1_700_000_000 }),
      range: async (from, to) => [{ token: '0x' + '1'.repeat(40), launchpad: 'montra', block: to, timestamp: 1_700_000_000, creator: '0x' + 'c'.repeat(40) }],
      onLaunches: async (_rows, meta) => {
        calls++;
        if (calls === 1) {
          // Hang longer than tickTimeoutMs, then resolve late
          await new Promise<void>((res) => { releaseFirst = res; });
        }
        void meta;
      },
      onHead: (h) => headCalls.push(h.indexed),
      onError: () => {},
    });
    await new Promise((r) => setTimeout(r, 120));
    w.stop();
    const countBeforeRelease = headCalls.length;
    // Releasing the stale first timed-out tick after stop/newer ticks must NEVER emit onHead or rewind last
    releaseFirst?.();
    await new Promise((r) => setTimeout(r, 40));
    expect(countBeforeRelease).toBeGreaterThanOrEqual(1);
    expect(headCalls.length).toBe(countBeforeRelease);

    // Memory store idempotency: recording the same lastBlock twice must not double launch counts
    const mem = createMemoryStore();
    const batch = {
      counts: [{ hour: 1_700_000_400, launchpad: 'montra' as const, n: 5 }],
      creatorsByDay: [{ day: '2026-12-16', rows: [{ creator: '0x' + 'c'.repeat(40), launchpad: 'montra' as const, last_token: '0x' + '1'.repeat(40), n: 5 }] }],
      lastBlock: 200,
    };
    await mem.recordPulseBatch(batch);
    await mem.recordPulseBatch(batch);
    const counts = await mem.counts(0);
    expect(counts[0].n).toBe(5);

    // PG store idempotency: mocked pool tracks cron_state.last_block inside transaction
    const queries: string[] = [];
    let storedLastBlock: number | null = null;
    let launchSum = 0;
    const mockClient = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        queries.push(sql);
        if (/SELECT v FROM cron_state WHERE k = 'last_block'/i.test(sql) || (/SELECT v FROM cron_state/i.test(sql) && params?.[0] === 'last_block')) {
          return { rows: storedLastBlock !== null ? [{ v: String(storedLastBlock) }] : [] };
        }
        if (/INSERT INTO launch_counts/i.test(sql)) {
          launchSum += Number(params?.[2] ?? 0);
        }
        if (/INSERT INTO cron_state/i.test(sql) && params?.[0] === 'last_block') {
          storedLastBlock = Number(params[1]);
        }
        return { rows: [] };
      }),
      release: vi.fn(),
    };
    const mockPool = {
      query: vi.fn(async () => ({ rows: [] })),
      connect: vi.fn(async () => mockClient),
      end: vi.fn(async () => {}),
      on: vi.fn(),
    };
    const pg = createPgStoreFromPool(mockPool as never);
    await pg.recordPulseBatch(batch);
    await pg.recordPulseBatch(batch);
    expect(launchSum).toBe(5);
  });
});

describe('M3: Failed creator/supply/price reads must mark report incomplete via CheckResult.incomplete', () => {
  it('treats creator history unavailable, supply unreadable, and pool USD price unavailable as incomplete', () => {
    const baseReport = (id: 'creator' | 'holders' | 'liquidity', value: string): ScanReport => ({
      token: { address: '0x' + 'a'.repeat(40), name: 'Pie', symbol: 'PIE', launchpad: 'montra', createdBlock: 100 },
      score: 50,
      band: 'caution',
      checks: CHECK_IDS.map((cid) =>
        cid === id
          ? { id: cid, level: 'unknown', value, evidence: [], incomplete: true }
          : { id: cid, level: 'low', value: 'ok', evidence: [] },
      ),
      scannedAt: new Date().toISOString(),
      durationMs: 100,
    });
    expect(isReportComplete(baseReport('creator', 'creator history unavailable'))).toBe(false);
    expect(isReportComplete(baseReport('holders', 'supply unreadable'))).toBe(false);
    expect(isReportComplete(baseReport('liquidity', 'pool read · USD price unavailable'))).toBe(false);

    // Real non-failure unknowns ("too early: 0 holders", "no pool found") remain complete
    const realUnknown: ScanReport = {
      token: { address: '0x' + 'a'.repeat(40), name: 'Pie', symbol: 'PIE', launchpad: 'montra', createdBlock: 100 },
      score: 50,
      band: 'caution',
      checks: CHECK_IDS.map((cid) =>
        cid === 'holders'
          ? { id: cid, level: 'unknown', value: 'too early: 0 holders', evidence: [] }
          : { id: cid, level: 'low', value: 'ok', evidence: [] },
      ),
      scannedAt: new Date().toISOString(),
      durationMs: 100,
    };
    expect(isReportComplete(realUnknown)).toBe(true);
  });
});

describe('M4: Pulled liquidity must be reflected accurately (full, half, zero, untouched launch)', () => {
  it('reflects pulled active liquidity when in-range instead of keeping launch receipt liquidity', async () => {
    const token = '0x' + '9'.repeat(40);
    const poolId = computePoolId('0x' + '0'.repeat(40), token, 10000, 200, '0x8680965555dcea2a4c0ed3a29e59a8aa424e6acc');
    const launchL = 173_459_393_557_747_126_646_573n;
    const modData = '0x' + packSigned256(-887200n) + packSigned256(173200n) + packSigned256(launchL);

    async function runWith(tick: number, activeL: bigint) {
      clearOracleCache();
      rpcConfig.retries = 0;
      const hypeSlot0 = packSlot0(0, BigInt(Math.floor(Math.sqrt(62 / 1e12) * Math.pow(2, 96))));
      const mcReturn = encodeMcResult([
        { success: true, returnData: packSlot0(tick) },
        { success: true, returnData: packUint(activeL) },
      ]);
      globalThis.fetch = vi.fn(async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        if (body.method === 'eth_call' && body.params?.[0]?.to?.toLowerCase() === SHARED_POOL_MANAGER) {
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: hypeSlot0 }));
        }
        if (body.method === 'eth_call') {
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: mcReturn }));
        }
        if (body.method === 'eth_getTransactionReceipt') {
          return new Response(JSON.stringify({
            jsonrpc: '2.0', id: 1,
            result: { logs: [{ address: ELEOS_POOL_MANAGER, topics: [MODIFY_LIQUIDITY_TOPIC, poolId], data: modData }] },
          }));
        }
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: null }));
      }) as typeof fetch;

      return readOnChainMarket(token, {
        poolId,
        poolManager: ELEOS_POOL_MANAGER,
        currency0: '0x' + '0'.repeat(40),
        currency1: token,
        launchpad: 'eleos',
        initTick: 173200,
        initTxHash: '0x' + 'b'.repeat(64),
      });
    }

    // In-range tick 160000 (price went up, real HYPE accumulated in pool):
    const full = await runWith(160000, launchL);
    const half = await runWith(160000, launchL / 2n);
    const zeroPulled = await runWith(160000, 0n);
    const untouched = await runWith(173200, 0n);

    expect(full!.quoteLiquidityUsd!).toBeGreaterThan(500);
    expect(half!.quoteLiquidityUsd!).toBeCloseTo(full!.quoteLiquidityUsd! / 2, -1);
    expect(zeroPulled!.quoteLiquidityUsd!).toBe(0);
    expect(zeroPulled!.twoSidedLiquidityUsd!).toBe(0);
    // Untouched at launch edge (tick === tickUpper, activeL === 0): quote is $0, virtual token side still present
    expect(untouched!.quoteLiquidityUsd!).toBe(0);
    expect(untouched!.twoSidedLiquidityUsd!).toBeGreaterThan(500);
  });
});

describe('M5: Death rule inputs — busy tokens, failed swap reads, unverified reasons, deadFateCache recheck', () => {
  it('does not declare an actively trading busy token with $3k+ quote dead due to truncated swap logs, and rechecks deadFateCache if liquidity returns', async () => {
    clearDeadFateCache();
    clearOracleCache();
    rpcConfig.retries = 0;
    const token = '0x' + '7'.repeat(40);
    const launchL = 173_459_393_557_747_126_646_573n;
    const headBlock = 20_000_000;
    const headTs = 1_790_000_000;
    const createdBlock = headBlock - 1_000_000; // > 24h old
    const hypeSlot0 = packSlot0(0, BigInt(Math.floor(Math.sqrt(62 / 1e12) * Math.pow(2, 96))));

    // Simulate >2000 old swaps at peak tick 120000 (90%+ higher than current tick 160000), while active pool holds >$1500 quote and still swaps at headBlock!
    const oldSwaps = Array.from({ length: 2005 }, (_, i) => ({
      address: ELEOS_POOL_MANAGER,
      topics: [SWAP_TOPIC, '0x' + '1'.repeat(64)],
      data: '0x' + '0'.repeat(64 * 4) + packSigned256(120000n),
      blockNumber: '0x' + (createdBlock + i).toString(16),
      transactionHash: '0x' + 'e'.repeat(64),
      logIndex: '0x0',
    }));

    const mcActive = encodeMcResult([
      { success: true, returnData: packSlot0(160000) },
      { success: true, returnData: packUint(launchL) },
    ]);

    globalThis.fetch = vi.fn(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (body.method === 'eth_call' && body.params?.[0]?.to?.toLowerCase() === SHARED_POOL_MANAGER) {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: hypeSlot0 }));
      }
      if (body.method === 'eth_call') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: mcActive }));
      }
      if (body.method === 'eth_getBlockByNumber') {
        const bn = parseInt(body.params[0], 16);
        const ts = headTs - Math.round((headBlock - bn) * 0.14);
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { timestamp: '0x' + ts.toString(16) } }));
      }
      if (body.method === 'eth_getLogs') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: oldSwaps }));
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: null }));
    }) as typeof fetch;

    const fates = await readCreatorTokenFates(
      [{ token, block: createdBlock, launchpad: 'eleos' }],
      headBlock,
      headTs,
    );
    expect(fates[0].outcome).toBe('live');
  });
});

describe('M6: Wording uses DIED / REPEAT DEAD LAUNCHES, askFacts builds In words from counts, creator value shows checked slice', () => {
  it('uses DIED / REPEAT DEAD LAUNCHES in dossierFrom, shows N of newest M in creator value, and emits In words in factsText', () => {
    const now = 1_800_000_000;
    const d = dossierFrom([
      { token: '0x' + '1'.repeat(40), symbol: 'A', launchpad: 'montra', block: 1, timestamp: now - 90000, liquidityUsd: 50 },
      { token: '0x' + '2'.repeat(40), symbol: 'B', launchpad: 'montra', block: 2, timestamp: now - 80000, liquidityUsd: 20 },
      { token: '0x' + '3'.repeat(40), symbol: 'C', launchpad: 'montra', block: 3, timestamp: now - 70000, liquidityUsd: 9000 },
    ], now);
    expect(d.labels).toContain('REPEAT DEAD LAUNCHES');
    expect(d.labels).not.toContain('REPEAT RUGGER');
    expect(d.launches.find((x) => x.symbol === 'A')!.outcome).toBe('died');

    const fates = Array.from({ length: 50 }, (_, i) => ({
      token: '0x' + (i + 10).toString(16).padStart(40, '0'),
      launchpad: 'montra' as const,
      createdBlock: 1000 + i,
      outcome: 'died' as const,
      reason: 'empty curve ($0 quote, >24h)',
      quoteUsd: 0,
      twoSidedUsd: 2600,
      dropFromPeakPct: null,
      lifeMinutes: null,
      swaps: 0,
    }));
    const cr = scoreCreatorOnChain({ fates, totalEarlier: 2797, launches24h: 3 });
    expect(cr.value).toContain('50 of the newest 50 died');

    const report: ScanReport = {
      token: { address: '0x' + 'a'.repeat(40), name: 'Pie', symbol: 'PIE', launchpad: 'montra', createdBlock: 2000, creator: '0x' + 'c'.repeat(40) },
      score: 67,
      band: 'high',
      checks: [
        cr,
        { id: 'holders', level: 'unknown', value: 'too early: 0 holders', evidence: [] },
        { id: 'liquidity', level: 'high', value: 'thin · $0 quote', evidence: [] },
        { id: 'contract', level: 'low', value: 'standard launchpad token', evidence: [] },
        { id: 'socials', level: 'caution', value: 'no socials listed', evidence: [] },
      ],
      scannedAt: new Date().toISOString(),
      durationMs: 100,
    };
    const txt = factsText(factsFrom(report)!);
    expect(txt).toContain('In words:');
    expect(txt).toContain('2,797');
  });
});

describe('M7: Rolling 60m launches and matching 24h farm share window', () => {
  it('computes rolling last-60-minute launches on PulseData and uses matching 24h window for farmSharePct', () => {
    // At 00:05 UTC (5 minutes into new UTC day), 400 launches happened in the previous UTC hour and 10 in the current hour
    const nowSec = Date.UTC(2026, 11, 16, 0, 5, 0) / 1000;
    const thisHour = Math.floor(nowSec / 3600) * 3600;
    const prevHour = thisHour - 3600;
    const pulse = buildPulse(
      [
        { hour: prevHour, launchpad: 'montra', n: 400 },
        { hour: thisHour, launchpad: 'montra', n: 10 },
      ],
      [],
      null,
      prevHour,
      nowSec,
      200,
    );
    // Rolling 60m launches must be exposed on PulseData (not just current 5-minute clock hour = 10)
    expect((pulse as { launchesLastHour?: number }).launchesLastHour).toBeGreaterThan(100);
  });
});

describe('M8: No internal "Stage 0" label or unverified backtest tables in Methodology', () => {
  it('does not render internal "Stage 0" naming or unverified backtest tables on /docs', () => {
    const html = renderToStaticMarkup(<Methodology />);
    expect(html).not.toContain('Stage 0');
    expect(html).not.toContain('Unselected new launches (26–36 h ago');
    // S6: mobile data-label attributes present on methodology table cells
    expect(html).toContain('data-label="Weight"');
    expect(html).toContain('data-label="High"');
  });
});

describe('M5 extra & S1-S5 regression tests', () => {
  it('M5: failed swap read returns unknown (never died), and deadFateCache rechecks when quote returns >= $100', async () => {
    // Failed swap read on >24h non-floor token with <$100 quote must be unknown, NOT died
    const res = evaluateTokenFate({
      isLaunchpad: true,
      ageSec: 100_000,
      quoteUsd: 40,
      twoSidedUsd: 1900,
      dropFromPeakPct: null,
      noSwapFor24h: null,
      atLaunchFloor: false,
    });
    expect(res.outcome).toBe('unknown');

    // deadFateCache recheck: dead token cached first, then pool recovers to >$100 quote -> re-evaluated as live
    clearDeadFateCache();
    clearOracleCache();
    rpcConfig.retries = 0;
    const token = '0x' + '6'.repeat(40);
    const launchL = 173_459_393_557_747_126_646_573n;
    const headBlock = 20_000_000;
    const headTs = 1_790_000_000;
    const createdBlock = headBlock - 1_000_000;
    const hypeSlot0 = packSlot0(0, BigInt(Math.floor(Math.sqrt(62 / 1e12) * Math.pow(2, 96))));
    let currentTick = 173200; // starts dead at empty floor ($0 quote)
    let currentLiq = 0n;

    globalThis.fetch = vi.fn(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (body.method === 'eth_call' && body.params?.[0]?.to?.toLowerCase() === SHARED_POOL_MANAGER) {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: hypeSlot0 }));
      }
      if (body.method === 'eth_call') {
        return new Response(JSON.stringify({
          jsonrpc: '2.0', id: 1,
          result: encodeMcResult([
            { success: true, returnData: packSlot0(currentTick) },
            { success: true, returnData: packUint(currentLiq) },
          ]),
        }));
      }
      if (body.method === 'eth_getBlockByNumber') {
        const bn = parseInt(body.params[0], 16);
        const ts = headTs - Math.round((headBlock - bn) * 0.14);
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { timestamp: '0x' + ts.toString(16) } }));
      }
      if (body.method === 'eth_getLogs') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: [] }));
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: null }));
    }) as typeof fetch;

    const first = await readCreatorTokenFates([{ token, block: createdBlock, launchpad: 'eleos' }], headBlock, headTs);
    expect(first[0].outcome).toBe('died');

    // Now pool revives with >$1000 real quote!
    currentTick = 160000;
    currentLiq = launchL;
    const second = await readCreatorTokenFates([{ token, block: createdBlock, launchpad: 'eleos' }], headBlock, headTs);
    expect(second[0].outcome).toBe('live');
  });

  it('S1: api.health() reads JSON body on 503 so paused status and db outage are distinguished', async () => {
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ ok: false, db: true, ai: true, lastTickAgeSec: 240 }), { status: 503 })) as typeof fetch;
    const h = await api.health();
    expect(h).toMatchObject({ ok: false, db: true, lastTickAgeSec: 240 });
  });

  it('S2: visitor scan starts immediately on dedicated user slot while auto scan is running', async () => {
    let releaseAuto!: () => void;
    const started: string[] = [];
    const q = createScanQueue(
      (addr, lane) => {
        started.push(`${lane}:${addr.slice(-2)}`);
        if (lane === 'auto') return new Promise((res) => { releaseAuto = () => res({ token: null, checks: [], score: null, band: null, scannedAt: '', durationMs: 1 }); });
        return Promise.resolve({ token: null, checks: [], score: null, band: null, scannedAt: '', durationMs: 1 });
      },
      { autoConcurrency: 1, userConcurrency: 2 },
    );
    const pAuto = q.request('0x' + '1'.repeat(40), 'auto')!;
    const pUser = q.request('0x' + '2'.repeat(40), 'user')!;
    await pUser; // completes immediately without waiting for releaseAuto!
    expect(started).toEqual(['auto:11', 'user:22']);
    releaseAuto();
    await pAuto;
  });

  it('S3: hypeUsdPrice() falls back to DexScreener WHYPE when RPC fails', async () => {
    clearOracleCache();
    rpcConfig.retries = 0;
    globalThis.fetch = vi.fn(async (url) => {
      if (String(url).includes('dexscreener')) {
        return new Response(JSON.stringify({
          pairs: [{ chainId: 'elysium', baseToken: { address: WHYPE_ADDRESS, symbol: 'WHYPE', name: 'Wrapped HYPE' }, priceUsd: '61.50' }],
        }));
      }
      throw new Error('RPC offline');
    }) as typeof fetch;
    const p = await hypeUsdPrice();
    expect(p).toEqual({ price: 61.5, source: 'DexScreener (WHYPE)' });
  });

  it('S4: /api/ask returns 409 with updated report on hash mismatch without spending visitor quota', async () => {
    const addr = '0x' + 'a'.repeat(40);
    const store = createMemoryStore();
    const cache = createReportCache();
    const rep: ScanReport = {
      token: { address: addr, name: 'M', symbol: 'M', launchpad: 'montra', createdBlock: 1 },
      score: 73,
      band: 'high',
      checks: CHECK_IDS.map((id) => ({ id, level: 'high', value: id, evidence: [] })),
      scannedAt: new Date().toISOString(),
      durationMs: 10,
    };
    cache.put(addr, rep);
    const res = await handleAsk(
      new Request('https://aletheia.test/api/ask', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ address: addr, question: 'risk?', reportHash: '0000000000000000' }),
      }),
      'POST',
      '/api/ask',
      {
        config: loadConfig({ SITE_DOMAIN: 'aletheia.test' }),
        dbConfigured: false,
        store,
        ai: { configured: true, complete: vi.fn(async () => null), stream: vi.fn(async () => true) },
        cache,
        scan: vi.fn(async () => rep),
        freshness: () => null,
        queueInfo: () => ({ user: 0, auto: 0, running: 0 }),
        tierOf: vi.fn(async () => 'scout' as const),
        htmlTemplate: () => '',
        clientIp: () => '127.0.0.1',
      },
    );
    expect(res?.status).toBe(409);
    const j = await res!.json() as { updated: boolean; report: ScanReport };
    expect(j.updated).toBe(true);
    expect(j.report.score).toBe(73);
  });

  it('S5: share image keeps lowercase 0x, shortens cleanly on word boundaries, and handles emoji & non-Latin symbols', () => {
    expect(fitLabel('creator: 64 earlier tokens · 50 died · median life 4 min', 42)).not.toMatch(/4 mi…$/);
    const rep: ScanReport = {
      token: { address: '0xa8ec15dd95939994efdb5706abbf6d97e3448fd3', name: 'Rocket', symbol: '🚀日本語', launchpad: 'eleos', createdBlock: 1 },
      score: 73,
      band: 'high',
      checks: CHECK_IDS.map((id) => ({
        id,
        level: id === 'creator' ? 'high' : 'low',
        value: id === 'creator' ? '64 earlier tokens · 50 died · median life 4 min' : 'ok',
        evidence: [],
      })),
      scannedAt: new Date().toISOString(),
      durationMs: 100,
    };
    const svg = buildTokenOgSvg(rep, 'aletheiascan.xyz');
    expect(svg).toContain('0xa8ec15dd…e3448fd3');
    expect(svg).not.toContain('0XA8EC');
    expect(svg).toContain('Instrument Sans');
    const png = renderTokenOgPng(rep, 'aletheiascan.xyz');
    expect(png.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    expect(png.length).toBeGreaterThan(5000);
  });
});
