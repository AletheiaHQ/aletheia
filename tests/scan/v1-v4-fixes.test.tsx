// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { decodeFunctionData, encodeAbiParameters, parseAbi } from 'viem';
import { rpcConfig } from '../../src/chain/rpc';
import { INITIALIZE_TOPIC, LAUNCHPADS, TRANSFER_TOPIC } from '../../src/chain/launchpads';
import {
  clearDeadFateCache,
  clearOracleCache,
  computePoolId,
  ELEOS_POOL_MANAGER,
  MODIFY_LIQUIDITY_TOPIC,
  SHARED_POOL_MANAGER,
  SWAP_TOPIC,
} from '../../src/chain/poolState';
import { scanToken } from '../../src/scan/scanToken';
import { isReportComplete } from '../../src/scan/score';
import { CURRENT_SCORE_VERSION, SCORE } from '../../src/scan/config';
import { factsFrom, factsText } from '../../src/lib/askFacts';
import { templateSummary } from '../../src/scan/template';
import { buildPrompt, buildAskPrompt } from '../../server/prompt';
import { Methodology } from '../../src/components/Methodology';
import { radarForcedLabel, formatRadarChip } from '../../src/hooks/useLivePage';
import { handleApi } from '../../server/routes/api';
import { createMemoryStore } from '../../server/db/memoryStore';
import { createReportCache } from '../../server/engine/cache';
import { loadConfig } from '../../server/types';
import type { HoldersResult } from '../../src/scan/checks/holders';

const ZERO = '0x0000000000000000000000000000000000000000';
const MULTICALL3 = '0xca11bde05977b3631167028862be2a173976ca11';
const SUPPLY_1B = 1_000_000_000n * 10n ** 18n;
const ELEOS_L = 173459393557747126646573n;

const hex = (n: number) => '0x' + n.toString(16);
const padAddr = (a: string): `0x${string}` => ('0x' + a.toLowerCase().replace(/^0x/, '').padStart(64, '0')) as `0x${string}`;
const packUint = (v: bigint): `0x${string}` => ('0x' + v.toString(16).padStart(64, '0')) as `0x${string}`;
const packInt = (v: bigint) => {
  const u = v < 0n ? (1n << 256n) + v : v;
  return '0x' + u.toString(16).padStart(64, '0');
};
function encodeAbiString(s: string): `0x${string}` {
  return encodeAbiParameters([{ type: 'string' }], [s]);
}
function packSlot0(tick: number, sqrtPriceX96?: bigint): `0x${string}` {
  const sp = sqrtPriceX96 ?? BigInt(Math.round(Math.pow(1.0001, tick / 2) * 2 ** 96));
  const tU24 = BigInt(tick < 0 ? tick + (1 << 24) : tick);
  return ('0x' + ((tU24 << 160n) | sp).toString(16).padStart(64, '0')) as `0x${string}`;
}
const hypeSlot0 = packSlot0(-235000, BigInt(Math.round(Math.sqrt(62 / 1e12) * 2 ** 96)));
function encodeMcResult(items: { success: boolean; returnData: `0x${string}` }[]): `0x${string}` {
  return encodeAbiParameters(
    [{ type: 'tuple[]', components: [{ name: 'success', type: 'bool' }, { name: 'returnData', type: 'bytes' }] }],
    [items],
  );
}
function mkInitLog(pm: string, poolId: string, c0: string, c1: string, fee: number, ts: number, hook: string, initTick: number, blk: number, tx: string, blockTs?: number) {
  return {
    address: pm,
    topics: [INITIALIZE_TOPIC, poolId, padAddr(c0), padAddr(c1)],
    data: '0x' + [packUint(BigInt(fee)), packInt(BigInt(ts)), padAddr(hook), packUint(1n), packInt(BigInt(initTick))].map((x) => x.slice(2)).join(''),
    blockNumber: hex(blk),
    transactionHash: tx,
    logIndex: '0x0',
    ...(blockTs !== undefined ? { blockTimestamp: hex(blockTs) } : {}),
  };
}
function mkSwapLog(pm: string, poolId: string, sender: string, a0: bigint, a1: bigint, blk: number) {
  return {
    address: pm,
    topics: [SWAP_TOPIC, poolId, padAddr(sender)],
    data: '0x' + [packInt(a0), packInt(a1), packUint(1n), packUint(1n), packInt(0n), packUint(0n)].map((x) => x.slice(2)).join(''),
    blockNumber: hex(blk),
    transactionHash: '0x' + 'a'.repeat(64),
    logIndex: '0x1',
  };
}
function mkModLiqLog(pm: string, poolId: string, sender: string, tl: number, tu: number, delta: bigint, salt: bigint, blk: number, tx: string) {
  return {
    address: pm,
    topics: [MODIFY_LIQUIDITY_TOPIC, poolId, padAddr(sender)],
    data: '0x' + [packInt(BigInt(tl)), packInt(BigInt(tu)), packInt(delta), packUint(salt)].map((x) => x.slice(2)).join(''),
    blockNumber: hex(blk),
    transactionHash: tx,
    logIndex: '0x2',
  };
}
function mkTransfer(token: string, from: string, to: string, value: bigint, blk: number) {
  return {
    address: token,
    topics: [TRANSFER_TOPIC, padAddr(from), padAddr(to)],
    data: packUint(value),
    blockNumber: hex(blk),
    transactionHash: '0x' + 'f'.repeat(64),
    logIndex: '0x0',
  };
}

const origFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = origFetch;
  clearDeadFateCache();
  clearOracleCache();
  rpcConfig.retries = 5;
  rpcConfig.retryBaseMs = 400;
});

function installScenario(opts: {
  token: string;
  symbol: string;
  creator: string;
  launchBlock: number;
  headBlock: number;
  launchTs: number | 'fail';
  headTs: number | 'fail';
  includeInitLogTs?: boolean;
  launchSupply: bigint | 'fail' | '0x' | 0n;
  currentSupply: bigint;
  launchBuyWei: bigint;
}) {
  rpcConfig.retries = 0;
  rpcConfig.retryBaseMs = 1;
  const poolId = computePoolId(ZERO, opts.token, 0x800000, 200, LAUNCHPADS.montra.hook).toLowerCase();
  const launchInit = mkInitLog(
    SHARED_POOL_MANAGER, poolId, ZERO, opts.token, 0x800000, 200, LAUNCHPADS.montra.hook, 166400, opts.launchBlock, '0x' + '1'.repeat(64),
    opts.includeInitLogTs && typeof opts.launchTs === 'number' ? opts.launchTs : undefined,
  );
  const launchMod = mkModLiqLog(SHARED_POOL_MANAGER, poolId, LAUNCHPADS.montra.hook, -887200, 166400, ELEOS_L, 0n, opts.launchBlock, '0x' + '1'.repeat(64));
  const launchSwap = mkSwapLog(SHARED_POOL_MANAGER, poolId, opts.creator, -20n * 10n ** 18n, opts.launchBuyWei, opts.launchBlock);
  // 12 small distributed holders (~1% each) so Holders is LOW on its own (letting us cleanly see whether forced HIGH fired!)
  const transfers = [
    mkTransfer(opts.token, ZERO, SHARED_POOL_MANAGER, opts.currentSupply, opts.launchBlock),
    ...Array.from({ length: 12 }, (_, i) =>
      mkTransfer(opts.token, SHARED_POOL_MANAGER, '0x' + (0x20 + i).toString(16).padStart(40, '0'), opts.currentSupply / 100n, opts.launchBlock + 10 + i),
    ),
  ];
  const mcAbi = parseAbi([
    'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])',
  ]);
  const launchTag = hex(opts.launchBlock).toLowerCase();
  const headTag = hex(opts.headBlock).toLowerCase();
  const montraRef = 'reference' in LAUNCHPADS.montra.standard ? LAUNCHPADS.montra.standard.reference : '';

  globalThis.fetch = vi.fn((url: RequestInfo | URL, init?: RequestInit) => {
    const u = String(url);
    if (u.includes('dexscreener')) return Promise.resolve(new Response(JSON.stringify({ pairs: [] })));
    const body = JSON.parse(String(init?.body ?? '{}')) as { id: number; method: string; params?: any[] };
    const ok = (result: unknown) => Promise.resolve(new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result })));
    const err = (msg: string, code = -32000) => Promise.resolve(new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code, message: msg } })));

    switch (body.method) {
      case 'eth_blockNumber':
        return ok(hex(opts.headBlock));
      case 'eth_getBlockByNumber': {
        const tag = String(body.params?.[0] ?? '').toLowerCase();
        if (tag === launchTag) {
          if (opts.launchTs === 'fail') return err('missing trie node', -32000);
          return ok({ timestamp: hex(opts.launchTs) });
        }
        if (tag === headTag || tag === 'latest') {
          if (opts.headTs === 'fail') return err('block unavailable', -32000);
          return ok({ timestamp: hex(opts.headTs) });
        }
        return ok({ timestamp: hex(typeof opts.headTs === 'number' ? opts.headTs : 1_800_000_000) });
      }
      case 'eth_getCode': {
        const addr = String(body.params?.[0] ?? '').toLowerCase();
        if (addr === opts.token.toLowerCase() || addr === montraRef) return ok('0x6080604052');
        return ok('0x');
      }
      case 'eth_getStorageAt':
        return ok('0x' + '0'.repeat(64));
      case 'eth_getTransactionByHash':
        return ok({ from: opts.creator, to: LAUNCHPADS.montra.launcher });
      case 'eth_getTransactionReceipt':
        return ok({ from: opts.creator, to: LAUNCHPADS.montra.launcher, logs: [launchInit, launchMod] });
      case 'eth_getLogs': {
        const f = body.params?.[0] ?? {};
        const topics: (string | null)[] = f.topics ?? [];
        const addrs: string[] = Array.isArray(f.address) ? f.address.map((a: string) => a.toLowerCase()) : f.address ? [String(f.address).toLowerCase()] : [];
        if (topics[0] === INITIALIZE_TOPIC) {
          if (topics[3]?.toLowerCase() === padAddr(opts.token)) return ok([launchInit]);
          return ok([]);
        }
        if (topics[0] === SWAP_TOPIC) return ok([launchSwap]);
        if (topics[0] === MODIFY_LIQUIDITY_TOPIC) return ok([launchMod]);
        if (topics[0] === TRANSFER_TOPIC && addrs.includes(opts.token.toLowerCase())) return ok(transfers);
        return ok([]);
      }
      case 'eth_call': {
        const to = String(body.params?.[0]?.to ?? '').toLowerCase();
        const data = String(body.params?.[0]?.data ?? '').toLowerCase();
        const blockTag = String(body.params?.[1] ?? 'latest').toLowerCase();
        if (to === opts.token.toLowerCase()) {
          if (data.startsWith('0x06fdde03') || data.startsWith('0x95d89b41')) return ok(encodeAbiString(opts.symbol));
          if (data.startsWith('0x313ce567')) return ok(packUint(18n));
          if (data.startsWith('0x18160ddd')) {
            if (blockTag === launchTag) {
              if (opts.launchSupply === 'fail') return err('missing archive state', -32000);
              if (opts.launchSupply === '0x') return ok('0x');
              return ok(packUint(opts.launchSupply));
            }
            return ok(packUint(opts.currentSupply));
          }
        }
        if (to === SHARED_POOL_MANAGER && data.startsWith('0x1e2eaeaf')) return ok(hypeSlot0);
        if (to === MULTICALL3) {
          const decoded = decodeFunctionData({ abi: mcAbi, data: data as `0x${string}` });
          const calls = decoded.args[0];
          if (calls.length === 2) {
            return ok(encodeMcResult([
              { success: true, returnData: packSlot0(150000) },
              { success: true, returnData: packUint(ELEOS_L) },
            ]));
          }
          return ok(encodeMcResult(calls.map(() => ({ success: true, returnData: packUint(0n) }))));
        }
        return ok('0x');
      }
      default:
        return ok(null);
    }
  }) as typeof fetch;
}

describe('Letter 15: V1–V4 fixes', () => {
  it('V1: failed historical totalSupply() read (or 0x / 0) returns incomplete and NO forced HIGH — never falls back to burned current supply', async () => {
    const TOK = '0x' + 'a'.repeat(40);
    const CREATOR = '0x' + 'c'.repeat(40);
    const nowTs = 1_800_000_000;
    // 30% of 1B bought at launch (300M), 60% burned later (currentSupply = 400M; fallback would falsely yield 300/400 = 75%!)
    for (const badSupply of ['fail', '0x', 0n] as const) {
      installScenario({
        token: TOK,
        symbol: 'BURN30',
        creator: CREATOR,
        launchBlock: 10_000_000,
        headBlock: 10_005_000,
        launchTs: nowTs - 3600,
        headTs: nowTs,
        launchSupply: badSupply,
        currentSupply: 400_000_000n * 10n ** 18n,
        launchBuyWei: 300_000_000n * 10n ** 18n,
      });
      const rep = await scanToken(TOK);
      expect(rep.forcedHigh ?? null).toBeNull();
      expect(rep.firstBlockBuyPct).toBeNull();
      expect(rep.firstBlockIncomplete).toBe(true);
      expect(isReportComplete(rep)).toBe(false);
    }
  });

  it('V2: Radar renders concise whole-number label ("60% bought at launch") under chip with full reason in title', () => {
    expect(radarForcedLabel({ code: 'first_block_snipe', reason: '59.9% of supply bought in the launch block' })).toBe('60% bought at launch');
    expect(radarForcedLabel({ code: 'first_block_snipe', reason: '66.2% of supply bought in the launch block' })).toBe('66% bought at launch');
    expect(radarForcedLabel({ code: 'first_block_snipe', reason: '85% of supply bought in the launch block' })).toBe('85% bought at launch');

    const html = formatRadarChip(65, 'high', { code: 'first_block_snipe', reason: '59.9% of supply bought in the launch block' });
    expect(html).toContain('title="Forced HIGH: 59.9% of supply bought in the launch block"');
    expect(html).toContain('>60% bought at launch<');
    expect(html).not.toContain('>Forced HIGH: 59.9% of supply bought in the launch block<');
  });

  it('V3: 7-day first-block forced HIGH window — forces at 6d 23h, stops forcing at 7d 1h (keeping Holders evidence & API pct, hiding Forced HIGH from Ask/summary/AI), and keeps forcing when age is unknown', async () => {
    expect(SCORE.firstBlockForcedHighMaxAgeDays).toBe(7);

    const TOK = '0x' + 'b'.repeat(40);
    const CREATOR = '0x' + 'c'.repeat(40);
    const nowTs = 1_800_000_000;

    // 1) 6 days 23 hours -> Forced HIGH applies
    installScenario({
      token: TOK,
      symbol: 'AGE6D',
      creator: CREATOR,
      launchBlock: 10_000_000,
      headBlock: 14_000_000,
      launchTs: nowTs - (6 * 86_400 + 23 * 3_600),
      headTs: nowTs,
      launchSupply: SUPPLY_1B,
      currentSupply: SUPPLY_1B,
      launchBuyWei: 850_000_000n * 10n ** 18n,
    });
    const rep6d = await scanToken(TOK);
    expect(rep6d.forcedHigh?.reason).toContain('85%');
    expect(rep6d.band).toBe('high');
    expect(rep6d.score).toBeGreaterThanOrEqual(65);
    expect(rep6d.firstBlockBuyPct).toBeCloseTo(85, 1);

    // 2) 7 days 1 hour -> NOT forced HIGH, Holders evidence keeps fact with days ago, API keeps firstBlockBuyPct, Ask/summary/AI do NOT say "Forced HIGH"
    installScenario({
      token: TOK,
      symbol: 'AGE7D',
      creator: CREATOR,
      launchBlock: 10_000_001,
      headBlock: 14_000_001,
      launchTs: nowTs - (7 * 86_400 + 3_600),
      headTs: nowTs,
      launchSupply: SUPPLY_1B,
      currentSupply: SUPPLY_1B,
      launchBuyWei: 850_000_000n * 10n ** 18n,
    });
    const rep7d = await scanToken(TOK);
    expect(rep7d.forcedHigh ?? null).toBeNull();
    expect(rep7d.firstBlockBuyPct).toBeCloseTo(85, 1);
    expect(rep7d.band).not.toBe('high');
    expect(rep7d.score!).toBeLessThan(65);
    const h7 = rep7d.checks.find((c) => c.id === 'holders') as HoldersResult;
    expect(h7.evidence.join(' ')).toContain('85% of supply was bought in the launch block, 7 days ago.');

    const facts7 = factsFrom(rep7d)!;
    expect(facts7.forcedHigh).toBeUndefined();
    expect(factsText(facts7)).not.toMatch(/forced high/i);
    expect(templateSummary(rep7d)).not.toMatch(/forced high/i);
    expect(buildPrompt(facts7).user).not.toMatch(/forced high/i);
    expect(buildAskPrompt(facts7, 'What happened at launch?', []).system).not.toMatch(/forced high/i);

    // 3) Unknown age (launch timestamp read fails) -> KEEP forced HIGH
    installScenario({
      token: TOK,
      symbol: 'AGEUNK',
      creator: CREATOR,
      launchBlock: 10_000_002,
      headBlock: 14_000_002,
      launchTs: 'fail',
      headTs: nowTs,
      launchSupply: SUPPLY_1B,
      currentSupply: SUPPLY_1B,
      launchBuyWei: 850_000_000n * 10n ** 18n,
    });
    const repUnk = await scanToken(TOK);
    expect(repUnk.forcedHigh?.reason).toContain('85%');
    expect(repUnk.band).toBe('high');
    expect(repUnk.score).toBeGreaterThanOrEqual(65);

    // Methodology mentions the 7 days rule in plain English
    render(<Methodology />);
    expect(screen.getByText(/first 7 days/i)).toBeTruthy();
  });

  it('V4: /scan/:address HTML title and og:title ignore old score_version rows and fall back to neutral title', async () => {
    const SOLBRO = '0x9613b92c52114685d51a90ac3907ccec023ebe21';
    const HTML = '<!doctype html><html><head><title>Aletheia</title><meta property="og:title" content="Aletheia"><meta property="og:description" content="desc"><meta property="og:image" content="/og.png"></head><body></body></html>';
    const store = createMemoryStore();
    const cache = createReportCache();
    // Legacy (score_version = null) scan: 40 CAUTION
    await store.logScan({
      address: SOLBRO,
      symbol: 'SOLBRO',
      score: 40,
      band: 'caution',
      launchpad: 'eleos',
      source: 'user',
      at: Date.now() - 60_000,
    });
    const ctx: any = {
      config: loadConfig({ SITE_DOMAIN: 'aletheia.test' }),
      dbConfigured: true,
      store,
      ai: { configured: false },
      cache,
      scan: async () => null,
      freshness: () => null,
      queueInfo: () => ({ user: 0, auto: 0, running: 0 }),
      tierOf: async () => 'scout',
      clientIp: () => '127.0.0.1',
      htmlTemplate: () => HTML,
    };

    const rOld = await handleApi(new Request(`https://aletheia.test/scan/${SOLBRO}`), new URL(`https://aletheia.test/scan/${SOLBRO}`), 'GET', `/scan/${SOLBRO}`, ctx);
    const htmlOld = await rOld!.text();
    expect(htmlOld).toContain('<title>Scan this token on Aletheia</title>');
    expect(htmlOld).toContain('property="og:title" content="Scan this token on Aletheia"');
    expect(htmlOld).not.toContain('40 CAUTION');

    // Now log a current-version scan: 67 HIGH
    await store.logScan({
      address: SOLBRO,
      symbol: 'SOLBRO',
      score: 67,
      band: 'high',
      launchpad: 'eleos',
      source: 'user',
      scoreVersion: CURRENT_SCORE_VERSION,
      at: Date.now(),
    });
    const rNew = await handleApi(new Request(`https://aletheia.test/scan/${SOLBRO}`), new URL(`https://aletheia.test/scan/${SOLBRO}`), 'GET', `/scan/${SOLBRO}`, ctx);
    const htmlNew = await rNew!.text();
    expect(htmlNew).toContain('<title>$SOLBRO · 67 HIGH RISK · Aletheia</title>');
    expect(htmlNew).toContain('property="og:title" content="$SOLBRO · 67 HIGH RISK · Aletheia"');
  });
});
