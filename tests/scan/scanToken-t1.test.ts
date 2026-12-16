import { describe, it, expect, vi, afterEach } from 'vitest';
import { encodeAbiParameters, decodeFunctionData } from 'viem';
import { scanToken, SCAN_TIMEOUT_MS } from '../../src/scan/scanToken';
import { ELEOS_QUOTER } from '../../src/chain/quote';
import { rpcConfig } from '../../src/chain/rpc';
import { INITIALIZE_TOPIC, LAUNCHPADS } from '../../src/chain/launchpads';
import {
  clearDeadFateCache,
  clearOracleCache,
  computePoolId,
  ELEOS_POOL_MANAGER,
  MODIFY_LIQUIDITY_TOPIC,
  SHARED_POOL_MANAGER,
  WHYPE_ADDRESS,
} from '../../src/chain/poolState';
import { isReportComplete, createReportCache } from '../../server/engine/cache';
import { createMemoryStore } from '../../server/db/memoryStore';
import { handleEngine } from '../../server/routes/engine';
import { loadConfig } from '../../server/types';

const TOKEN = '0x' + '9'.repeat(40);
const CREATOR = '0x' + 'c'.repeat(40);
const TX_HASH = '0x' + 'b'.repeat(64);
const MULTICALL3 = '0xca11bde05977b3631167028862be2a173976ca11';
const HEAD_BLOCK = 20_000_000;
const CREATED_BLOCK = 19_999_000;
const LAUNCH_L = 173_459_393_557_747_126_646_573n;
const TOTAL_SUPPLY = 1_000_000_000n * 10n ** 18n;
const POOL_ID = computePoolId('0x' + '0'.repeat(40), TOKEN, 0, 200, LAUNCHPADS.eleos.hook);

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
const padAddr = (a: string): string => '0x' + a.replace(/^0x/, '').toLowerCase().padStart(64, '0');

const encodeAbiString = (s: string): `0x${string}` => {
  const hex = Buffer.from(s, 'utf8').toString('hex');
  const padded = hex.padEnd(Math.ceil(hex.length / 64) * 64 || 64, '0');
  return ('0x' + (32).toString(16).padStart(64, '0') + s.length.toString(16).padStart(64, '0') + padded) as `0x${string}`;
};

const initData =
  '0x' +
  '0'.repeat(64) + // word 0: fee = 0
  (200).toString(16).padStart(64, '0') + // word 1: tickSpacing = 200
  LAUNCHPADS.eleos.hook.slice(2).padStart(64, '0') + // word 2: hooks
  '0'.repeat(64) + // word 3: sqrtPriceX96
  packSigned256(173200n); // word 4: initTick = 173200

const initLog = {
  address: ELEOS_POOL_MANAGER,
  topics: [INITIALIZE_TOPIC, POOL_ID, padAddr('0x' + '0'.repeat(40)), padAddr(TOKEN)],
  data: initData,
  blockNumber: '0x' + CREATED_BLOCK.toString(16),
  transactionHash: TX_HASH,
  logIndex: '0x0',
};

const modLiqLog = {
  address: ELEOS_POOL_MANAGER,
  topics: [MODIFY_LIQUIDITY_TOPIC, POOL_ID],
  data: '0x' + packSigned256(-887200n) + packSigned256(173200n) + packSigned256(LAUNCH_L),
  blockNumber: '0x' + CREATED_BLOCK.toString(16),
  transactionHash: TX_HASH,
  logIndex: '0x1',
};

const MC3_ABI = [{
  name: 'aggregate3', type: 'function', stateMutability: 'payable',
  inputs: [{ name: 'calls', type: 'tuple[]', components: [{ name: 'target', type: 'address' }, { name: 'allowFailure', type: 'bool' }, { name: 'callData', type: 'bytes' }] }],
  outputs: [{ name: 'returnData', type: 'tuple[]', components: [{ name: 'success', type: 'bool' }, { name: 'returnData', type: 'bytes' }] }],
}] as const;

const hypeSlot0 = packSlot0(0, BigInt(Math.floor(Math.sqrt(62 / 1e12) * Math.pow(2, 96))));
const mcActive = encodeMcResult([
  { success: true, returnData: packSlot0(160000) },
  { success: true, returnData: packUint(LAUNCH_L) },
]);

function installFullScanFetch(mode: 'ok' | 'market_fail' | 'market_hang') {
  rpcConfig.retries = 0;
  rpcConfig.retryBaseMs = 1;
  globalThis.fetch = vi.fn((url: RequestInfo | URL, init?: RequestInit) => {
    const u = String(url);
    if (u.includes('dexscreener')) {
      if (mode === 'market_hang' && u.toLowerCase().includes(WHYPE_ADDRESS)) {
        // Never settles so readOnChainMarket stays pending past SCAN_TIMEOUT_MS
        return new Promise<Response>(() => {});
      }
      return Promise.resolve(new Response(JSON.stringify({ pairs: [] })));
    }
    const body = JSON.parse(String(init?.body ?? '{}')) as { id: number; method: string; params?: any[] };
    const ok = (result: unknown) => Promise.resolve(new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result })));
    const err = (msg: string) => Promise.resolve(new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32000, message: msg } })));

    switch (body.method) {
      case 'eth_blockNumber':
        return ok('0x' + HEAD_BLOCK.toString(16));
      case 'eth_getCode':
        return ok('0x6080604052');
      case 'eth_getStorageAt':
        return ok('0x' + '0'.repeat(64));
      case 'eth_getTransactionByHash':
        return ok({ from: CREATOR, to: LAUNCHPADS.eleos.launcher });
      case 'eth_getTransactionReceipt':
        return ok({ from: CREATOR, to: LAUNCHPADS.eleos.launcher, logs: [initLog, modLiqLog] });
      case 'eth_getLogs': {
        const filter = body.params?.[0] ?? {};
        const topics: (string | null)[] = filter.topics ?? [];
        if (topics[0] === INITIALIZE_TOPIC && topics[3]?.toLowerCase() === padAddr(TOKEN)) {
          return ok([initLog]);
        }
        return ok([]);
      }
      case 'eth_call': {
        const to = String(body.params?.[0]?.to ?? '').toLowerCase();
        const data = String(body.params?.[0]?.data ?? '').toLowerCase();
        if (to === TOKEN) {
          if (data.startsWith('0x06fdde03')) return ok(encodeAbiString('Machine Token'));
          if (data.startsWith('0x95d89b41')) return ok(encodeAbiString('MACHINE'));
          if (data.startsWith('0x18160ddd')) return ok(packUint(TOTAL_SUPPLY));
          if (data.startsWith('0x313ce567')) return ok(packUint(18n));
        }
        if (to === SHARED_POOL_MANAGER) {
          if (mode === 'market_hang') return err('oracle down -> fall back to hung dexscreener');
          return ok(hypeSlot0);
        }
        if (to === MULTICALL3) {
          if (mode === 'market_fail') return err('multicall3 rejected');
          try {
            const dec = decodeFunctionData({ abi: MC3_ABI, data: data as `0x${string}` });
            const calls = dec.args[0];
            if (calls.length > 0 && calls.every((c) => c.target.toLowerCase() === ELEOS_QUOTER.toLowerCase())) {
              return ok(encodeMcResult(calls.map(() => ({ success: true, returnData: packUint(10n ** 18n) }))));
            }
          } catch { /* fall through to pool state multicall */ }
          return ok(mcActive);
        }
        if (to === ELEOS_QUOTER.toLowerCase()) {
          return ok(packUint(10n ** 18n));
        }
        return ok('0x');
      }
      default:
        return ok(null);
    }
  }) as typeof fetch;
}

const origFetch = globalThis.fetch;
afterEach(() => {
  vi.useRealTimers();
  globalThis.fetch = origFetch;
  clearDeadFateCache();
  clearOracleCache();
  rpcConfig.retries = 5;
  rpcConfig.retryBaseMs = 400;
});

describe('T1: full scanToken preserves market fields, readAtBlock, and /v1/launches liquidityUsd', () => {
  it('T1.1: market read succeeds -> priceUsd, marketCapUsd, quoteLiquidityUsd, twoSidedLiquidityUsd and readAtBlock are set on report', async () => {
    installFullScanFetch('ok');
    const report = await scanToken(TOKEN);

    expect(report.token).not.toBeNull();
    expect(report.token!.priceUsd).toBeTypeOf('number');
    expect(report.token!.priceUsd!).toBeGreaterThan(0);
    expect(report.token!.marketCapUsd).toBeTypeOf('number');
    expect(report.token!.marketCapUsd!).toBeGreaterThan(0);
    expect(report.token!.quoteLiquidityUsd).toBeTypeOf('number');
    expect(report.token!.quoteLiquidityUsd!).toBeGreaterThan(500);
    expect(report.token!.twoSidedLiquidityUsd).toBeTypeOf('number');
    expect(report.token!.twoSidedLiquidityUsd!).toBeGreaterThan(500);
    expect(report.readAtBlock).toBe(HEAD_BLOCK);
    expect(isReportComplete(report)).toBe(true);
  });

  it('T1.2: market read fails -> report still returns, market fields are unset, and liquidity is incomplete when DexScreener has nothing', async () => {
    installFullScanFetch('market_fail');
    const report = await scanToken(TOKEN);

    expect(report.token).not.toBeNull();
    expect(report.token!.priceUsd).toBeUndefined();
    expect(report.token!.marketCapUsd).toBeUndefined();
    expect(report.token!.quoteLiquidityUsd).toBeUndefined();
    expect(report.token!.twoSidedLiquidityUsd).toBeUndefined();
    const liq = report.checks.find((c) => c.id === 'liquidity');
    expect(liq?.incomplete).toBe(true);
    expect(isReportComplete(report)).toBe(false);
  });

  it('T1.3: market read never settles -> report still returns within the scan budget', async () => {
    vi.useFakeTimers();
    installFullScanFetch('market_hang');

    const pending = scanToken(TOKEN);
    await vi.advanceTimersByTimeAsync(SCAN_TIMEOUT_MS + 200);
    const report = await pending;

    expect(report.token).not.toBeNull();
    expect(report.durationMs).toBeLessThanOrEqual(SCAN_TIMEOUT_MS + 500);
    expect(report.token!.priceUsd).toBeUndefined();
    expect(report.token!.quoteLiquidityUsd).toBeUndefined();
    const liq = report.checks.find((c) => c.id === 'liquidity');
    expect(liq?.value).toBe('timed out');
    expect(liq?.incomplete).toBe(true);
  });

  it('T1.4: after a full scanToken, /v1/launches returns a numeric liquidityUsd and quoteLiquidityUsd', async () => {
    installFullScanFetch('ok');
    const report = await scanToken(TOKEN);

    const cache = createReportCache();
    cache.addLaunches([
      {
        token: TOKEN,
        symbol: 'MACHINE',
        launchpad: 'eleos',
        block: CREATED_BLOCK,
        timestamp: 1_790_000_000,
        creator: CREATOR,
      },
    ]);
    cache.put(TOKEN, report);

    const req = new Request('https://aletheia.test/v1/launches?limit=10');
    const res = await handleEngine(req, new URL(req.url), 'GET', '/v1/launches', {
      config: loadConfig({ SITE_DOMAIN: 'aletheia.test' }),
      dbConfigured: false,
      store: createMemoryStore(),
      ai: { configured: false, complete: vi.fn(async () => null), stream: vi.fn(async () => false) },
      cache,
      scan: vi.fn(async () => report),
      freshness: () => ({ head: HEAD_BLOCK, indexed: HEAD_BLOCK, ts: 1_790_000_000 }),
      queueInfo: () => ({ user: 0, auto: 0, running: 0 }),
      tierOf: vi.fn(async () => 'scout' as const),
      htmlTemplate: () => '',
      clientIp: () => '127.0.0.1',
    });

    expect(res?.status).toBe(200);
    const data = (await res!.json()) as { launches: { token: string; liquidityUsd: number | null; quoteLiquidityUsd: number | null }[] };
    expect(data.launches).toHaveLength(1);
    expect(typeof data.launches[0].liquidityUsd).toBe('number');
    expect(data.launches[0].liquidityUsd!).toBeGreaterThan(500);
    expect(typeof data.launches[0].quoteLiquidityUsd).toBe('number');
    expect(data.launches[0].quoteLiquidityUsd!).toBeGreaterThan(500);
  });
});
