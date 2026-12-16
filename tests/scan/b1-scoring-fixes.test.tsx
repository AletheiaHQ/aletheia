// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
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
import { MONTRA_QUOTER, ELEOS_QUOTER } from '../../src/chain/quote';
import { scanToken } from '../../src/scan/scanToken';
import { score, isReportComplete } from '../../src/scan/score';
import { CURRENT_SCORE_VERSION } from '../../src/scan/config';
import { factsFrom, factsText } from '../../src/lib/askFacts';
import { holderGraph } from '../../src/intel/holderMap';
import { compareReports } from '../../src/intel/compare';
import { templateSummary } from '../../src/scan/template';
import { renderCard } from '../../src/card/renderCard';
import { buildTokenOgSvg } from '../../server/og';
import { launchView } from '../../server/routes/engine';
import { handlePulse, clearPulseCache } from '../../server/routes/pulse';
import { handleApi } from '../../server/routes/api';
import { createMemoryStore } from '../../server/db/memoryStore';
import { SCHEMA_SQL } from '../../server/db/schema';
import { createReportCache } from '../../server/engine/cache';
import { loadConfig } from '../../server/types';
import { HomeReport } from '../../src/components/HomeReport';
import type { HoldersResult } from '../../src/scan/checks/holders';
import type { CheckResult, ScanReport } from '../../src/lib/types';

// Recorded real on-chain $SOLBRO parameters (block 25999309, inspected at block 25999310 while hidden bag sat in SHARED_PM)
const SOLBRO = '0x9613b92c52114685d51a90ac3907ccec023ebe21';
const SOLBRO_CREATOR = '0x6bc2c8b3c6d95337482cbae83f0de031cc663da7';
const POSM = '0x1d1c51b9d07fd27d36412a2b66cc23d19eb3e518';
const MULTICALL3 = '0xca11bde05977b3631167028862be2a173976ca11';
const ZERO = '0x0000000000000000000000000000000000000000';
const SUPPLY = 1_000_000_000n * 10n ** 18n;
const SOLBRO_LAUNCH_BLK = 25_999_309;
const SOLBRO_ELEOS_POOL = '0x8f073e154f14d323b0d1a41b8e6877fe2cdfc9590e2da92f1984730b5925f7d9';
const SOLBRO_SHARED_POOL = '0xf3869473d1b8a7866458b96c5944d3a120c979ae32d2fb633069ffc4d7761bb5';
const SOLBRO_LAUNCH_TX = '0x2fa2ef8a3a07c7d9bdf617c6699506d7759fbd7cae6cc97e492cf09fac94f3bd';
const SOLBRO_POOL2_TX = '0x29c933bfe03528d5249980a56f83dbcb51a4bfb4588ef4df4886ad21758548fa';
const SOLBRO_DEVBUY_WEI = 599_295_538_380_000_000_000_000_000n;
const SOLBRO_POOL2_L = 935_446_615_622_899_604_893_801n;
const SOLBRO_NFT_ID = 407_862n;
const ELEOS_L = 173_459_393_557_747_126_646_573n;

const padAddr = (a: string) => '0x' + a.replace(/^0x/, '').toLowerCase().padStart(64, '0');
const packUint = (v: bigint): `0x${string}` => ('0x' + v.toString(16).padStart(64, '0')) as `0x${string}`;
const packS256 = (v: bigint): string => (v < 0n ? (1n << 256n) + v : v).toString(16).padStart(64, '0');
const hex = (n: number) => '0x' + n.toString(16);

const packSlot0 = (tick: number, sqrtPriceX96?: bigint): `0x${string}` => {
  const sp = sqrtPriceX96 ?? BigInt(Math.floor(Math.pow(1.0001, tick / 2) * Math.pow(2, 96)));
  const tBits = BigInt(tick < 0 ? 0x1000000 + tick : tick) & 0xffffffn;
  return ('0x' + ((sp & ((1n << 160n) - 1n)) | (tBits << 160n)).toString(16).padStart(64, '0')) as `0x${string}`;
};

const encodeMcResult = (items: { success: boolean; returnData: `0x${string}` }[]) =>
  encodeAbiParameters(
    [{ type: 'tuple[]', components: [{ name: 'success', type: 'bool' }, { name: 'returnData', type: 'bytes' }] }],
    [items],
  );

const encodeAbiString = (s: string): `0x${string}` => {
  const h = Buffer.from(s, 'utf8').toString('hex');
  const padded = h.padEnd(Math.ceil(h.length / 64) * 64 || 64, '0');
  return ('0x' + (32).toString(16).padStart(64, '0') + s.length.toString(16).padStart(64, '0') + padded) as `0x${string}`;
};

const hypeSlot0 = packSlot0(0, BigInt(Math.floor(Math.sqrt(62 / 1e12) * Math.pow(2, 96))));

function mkInitLog(pm: string, poolId: string, c0: string, c1: string, fee: number, ts: number, hook: string, initTick: number, blk: number, tx: string) {
  return {
    address: pm,
    topics: [INITIALIZE_TOPIC, poolId, padAddr(c0), padAddr(c1)],
    data: '0x' + fee.toString(16).padStart(64, '0') + packS256(BigInt(ts)) + hook.slice(2).padStart(64, '0') + '0'.repeat(64) + packS256(BigInt(initTick)),
    blockNumber: hex(blk),
    transactionHash: tx,
    logIndex: '0x0',
  };
}

function mkSwapLog(pm: string, poolId: string, sender: string, a0: bigint, a1: bigint, blk: number, tx = '0x' + 'a'.repeat(64)) {
  return {
    address: pm,
    topics: [SWAP_TOPIC, poolId, padAddr(sender)],
    data: '0x' + packS256(a0) + packS256(a1) + '0'.repeat(64 * 4),
    blockNumber: hex(blk),
    transactionHash: tx,
    logIndex: '0x1',
  };
}

function mkModLiqLog(pm: string, poolId: string, sender: string, tl: number, tu: number, delta: bigint, salt: bigint, blk: number, tx: string) {
  return {
    address: pm,
    topics: [MODIFY_LIQUIDITY_TOPIC, poolId, padAddr(sender)],
    data: '0x' + packS256(BigInt(tl)) + packS256(BigInt(tu)) + packS256(delta) + salt.toString(16).padStart(64, '0'),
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
  clearPulseCache();
  rpcConfig.retries = 5;
  rpcConfig.retryBaseMs = 400;
});

function installRecordedScenario(opts: {
  token: string;
  symbol: string;
  creator: string;
  launchBlock: number;
  headBlock: number;
  launchInit: ReturnType<typeof mkInitLog>;
  otherInits?: ReturnType<typeof mkInitLog>[];
  launchSwaps: ReturnType<typeof mkSwapLog>[] | 'fail';
  launchModLiq: ReturnType<typeof mkModLiqLog>;
  otherModLiqs?: Record<string, ReturnType<typeof mkModLiqLog>[]>;
  otherPoolSlot0?: Record<string, `0x${string}`>;
  transfers: ReturnType<typeof mkTransfer>[];
  nftOwners?: Record<string, string | null>; // `${contract}:${tokenId}` -> owner or null (revert)
  txFroms?: Record<string, string>;
  contractCodes?: Record<string, string>;
  launchTick?: number;
  currentSupply?: bigint;
  launchSupply?: bigint;
  onModLiqCall?: (poolId: string) => void;
}) {
  rpcConfig.retries = 0;
  rpcConfig.retryBaseMs = 1;
  const allInits = [opts.launchInit, ...(opts.otherInits ?? [])];
  const mcAbi = parseAbi([
    'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])',
  ]);
  const liveBal = new Map<string, bigint>();
  for (const t of opts.transfers) {
    const f = '0x' + t.topics[1].slice(26).toLowerCase();
    const to = '0x' + t.topics[2].slice(26).toLowerCase();
    const v = BigInt(t.data);
    liveBal.set(f, (liveBal.get(f) ?? 0n) - v);
    liveBal.set(to, (liveBal.get(to) ?? 0n) + v);
  }

  globalThis.fetch = vi.fn((url: RequestInfo | URL, init?: RequestInit) => {
    const u = String(url);
    if (u.includes('dexscreener')) return Promise.resolve(new Response(JSON.stringify({ pairs: [] })));
    const body = JSON.parse(String(init?.body ?? '{}')) as { id: number; method: string; params?: any[] };
    const ok = (result: unknown) => Promise.resolve(new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result })));
    const err = (msg: string, code = -32000) => Promise.resolve(new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code, message: msg } })));

    switch (body.method) {
      case 'eth_blockNumber':
        return ok(hex(opts.headBlock));
      case 'eth_getBlockByNumber':
        return ok({ timestamp: hex(1_800_000_000) });
      case 'eth_getCode': {
        const addr = String(body.params?.[0] ?? '').toLowerCase();
        if (opts.contractCodes && addr in opts.contractCodes) return ok(opts.contractCodes[addr]);
        if (addr === POSM) return ok('0x6080604052');
        if (addr === opts.token.toLowerCase()) return ok('0x6080604052');
        const eleosRef = 'reference' in LAUNCHPADS.eleos.standard ? LAUNCHPADS.eleos.standard.reference : '';
        const montraRef = 'reference' in LAUNCHPADS.montra.standard ? LAUNCHPADS.montra.standard.reference : '';
        if (addr === eleosRef || addr === montraRef) return ok('0x6080604052');
        return ok('0x');
      }
      case 'eth_getStorageAt':
        return ok('0x' + '0'.repeat(64));
      case 'eth_getTransactionByHash': {
        const hash = String(body.params?.[0] ?? '').toLowerCase();
        const from = opts.txFroms?.[hash] ?? opts.creator;
        return ok({ from, to: POSM });
      }
      case 'eth_getTransactionReceipt':
        return ok({ from: opts.creator, to: LAUNCHPADS.eleos.launcher, logs: [opts.launchInit, opts.launchModLiq] });
      case 'eth_getLogs': {
        const f = body.params?.[0] ?? {};
        const topics: (string | null)[] = f.topics ?? [];
        const addrs: string[] = Array.isArray(f.address) ? f.address.map((a: string) => a.toLowerCase()) : f.address ? [String(f.address).toLowerCase()] : [];
        if (topics[0] === INITIALIZE_TOPIC) {
          const matched = allInits.filter((l) => {
            if (addrs.length && !addrs.includes(l.address.toLowerCase())) return false;
            if (topics[2] && l.topics[2].toLowerCase() !== topics[2].toLowerCase()) return false;
            if (topics[3] && l.topics[3].toLowerCase() !== topics[3].toLowerCase()) return false;
            return true;
          });
          return ok(matched);
        }
        if (topics[0] === SWAP_TOPIC) {
          if (opts.launchSwaps === 'fail') return err('RPC timeout on swap logs', -32000);
          const pid = topics[1]?.toLowerCase();
          return ok(opts.launchSwaps.filter((l) => !pid || l.topics[1].toLowerCase() === pid));
        }
        if (topics[0] === MODIFY_LIQUIDITY_TOPIC) {
          const pid = topics[1]?.toLowerCase() ?? '';
          opts.onModLiqCall?.(pid);
          if (pid === opts.launchInit.topics[1].toLowerCase()) return ok([opts.launchModLiq]);
          return ok(opts.otherModLiqs?.[pid] ?? []);
        }
        if (topics[0] === TRANSFER_TOPIC && addrs.includes(opts.token.toLowerCase())) {
          return ok(opts.transfers);
        }
        return ok([]);
      }
      case 'eth_call': {
        const to = String(body.params?.[0]?.to ?? '').toLowerCase();
        const data = String(body.params?.[0]?.data ?? '').toLowerCase();
        const blockTag = String(body.params?.[1] ?? 'latest').toLowerCase();
        const launchTag = hex(opts.launchBlock).toLowerCase();
        if (to === opts.token.toLowerCase()) {
          if (data.startsWith('0x06fdde03')) return ok(encodeAbiString(opts.symbol));
          if (data.startsWith('0x95d89b41')) return ok(encodeAbiString(opts.symbol));
          if (data.startsWith('0x18160ddd')) {
            const sup = blockTag === launchTag && opts.launchSupply !== undefined ? opts.launchSupply : (opts.currentSupply ?? SUPPLY);
            return ok(packUint(sup));
          }
          if (data.startsWith('0x313ce567')) return ok(packUint(18n));
          if (data.startsWith('0x70a08231')) {
            const holder = '0x' + data.slice(34, 74);
            const b = liveBal.get(holder) ?? 0n;
            return ok(packUint(b > 0n ? b : 0n));
          }
          if (data.startsWith('0xa9059cbb')) return ok(packUint(1n));
        }
        if (data.startsWith('0x6352211e')) {
          const tokenId = BigInt('0x' + data.slice(10, 74)).toString();
          const key = `${to}:${tokenId}`;
          const owner = opts.nftOwners?.[key];
          if (owner) return ok(padAddr(owner));
          return err('execution reverted: NOT_MINTED', 3);
        }
        if (to === SHARED_POOL_MANAGER && data.startsWith('0x1e2eaeaf')) {
          const slot = '0x' + data.slice(10, 74);
          if (opts.otherPoolSlot0?.[slot]) return ok(opts.otherPoolSlot0[slot]);
          return ok(hypeSlot0);
        }
        if (to === ELEOS_POOL_MANAGER && data.startsWith('0x1e2eaeaf')) {
          const slot = '0x' + data.slice(10, 74);
          if (opts.otherPoolSlot0?.[slot]) return ok(opts.otherPoolSlot0[slot]);
          return ok(packSlot0(opts.launchTick ?? 160000));
        }
        if (to === MULTICALL3) {
          const decoded = decodeFunctionData({ abi: mcAbi, data: data as `0x${string}` });
          const calls = decoded.args[0];
          const results: { success: boolean; returnData: `0x${string}` }[] = calls.map((c) => {
            const ct = c.target.toLowerCase();
            const cd = c.callData.toLowerCase();
            if (ct === opts.token.toLowerCase() && cd.startsWith('0x70a08231')) {
              const holder = '0x' + cd.slice(34, 74);
              const b = liveBal.get(holder) ?? 0n;
              return { success: true, returnData: packUint(b > 0n ? b : 0n) };
            }
            if (cd.startsWith('0x1e2eaeaf')) {
              const slot = '0x' + cd.slice(10, 74);
              if (opts.otherPoolSlot0?.[slot]) return { success: true, returnData: opts.otherPoolSlot0[slot] };
              // Launch pool liquidity slot (base + 3) vs slot0 (base)
              return { success: true, returnData: packSlot0(opts.launchTick ?? 160000) };
            }
            if (ct === MONTRA_QUOTER || ct === ELEOS_QUOTER) {
              return { success: true, returnData: packUint(10n ** 18n) };
            }
            return { success: true, returnData: packUint(0n) };
          });
          // For standard 2-call readOnChainMarketResult ([slot0, liquidity]), set the 2nd word to ELEOS_L
          if (calls.length === 2 && calls[0].callData.startsWith('0x1e2eaeaf') && calls[1].callData.startsWith('0x1e2eaeaf')) {
            results[1] = { success: true, returnData: packUint(ELEOS_L) };
          }
          return ok(encodeMcResult(results));
        }
        return ok('0x');
      }
      default:
        return ok(null);
    }
  }) as typeof fetch;
}

describe('B1: first-block override, hidden creator bag, forced HIGH & score version', () => {
  it('B1.1 + B1.2: $SOLBRO recorded logs — detects 59.93% first-block buy (forced HIGH >= 65) AND 59.93% hidden creator bag in SHARED_PM second pool, with consistent numbers across holder map, Compare, Ask facts & creator share', async () => {
    const launchInit = mkInitLog(ELEOS_POOL_MANAGER, SOLBRO_ELEOS_POOL, ZERO, SOLBRO, 0, 200, LAUNCHPADS.eleos.hook, 173200, SOLBRO_LAUNCH_BLK, SOLBRO_LAUNCH_TX);
    const pool2Init = mkInitLog(SHARED_POOL_MANAGER, SOLBRO_SHARED_POOL, ZERO, SOLBRO, 10000, 200, ZERO, 154908, SOLBRO_LAUNCH_BLK, SOLBRO_POOL2_TX);
    const launchSwap = mkSwapLog(ELEOS_POOL_MANAGER, SOLBRO_ELEOS_POOL, LAUNCHPADS.eleos.hook, -45n * 10n ** 18n, SOLBRO_DEVBUY_WEI, SOLBRO_LAUNCH_BLK, SOLBRO_LAUNCH_TX);
    const launchMod = mkModLiqLog(ELEOS_POOL_MANAGER, SOLBRO_ELEOS_POOL, LAUNCHPADS.eleos.hook, -887200, 173200, ELEOS_L, 0n, SOLBRO_LAUNCH_BLK, SOLBRO_LAUNCH_TX);
    const pool2Mod = mkModLiqLog(SHARED_POOL_MANAGER, SOLBRO_SHARED_POOL, POSM, 78800, 130800, SOLBRO_POOL2_L, SOLBRO_NFT_ID, SOLBRO_LAUNCH_BLK, SOLBRO_POOL2_TX);

    // Compute exact slot0 storage key for SOLBRO_SHARED_POOL
    const { poolBaseSlot } = await import('../../src/chain/poolState');
    const pool2BaseSlot = poolBaseSlot(SOLBRO_SHARED_POOL).toLowerCase();

    // Transfers at block 25999310: 1B minted to ELEOS_PM, 599.295M bought by creator, then moved into SHARED_PM
    const transfers = [
      mkTransfer(SOLBRO, ZERO, ELEOS_POOL_MANAGER, SUPPLY, SOLBRO_LAUNCH_BLK),
      mkTransfer(SOLBRO, ELEOS_POOL_MANAGER, SOLBRO_CREATOR, SOLBRO_DEVBUY_WEI, SOLBRO_LAUNCH_BLK),
      mkTransfer(SOLBRO, SOLBRO_CREATOR, SHARED_POOL_MANAGER, SOLBRO_DEVBUY_WEI, SOLBRO_LAUNCH_BLK),
    ];

    installRecordedScenario({
      token: SOLBRO,
      symbol: 'SOLBRO',
      creator: SOLBRO_CREATOR,
      launchBlock: SOLBRO_LAUNCH_BLK,
      headBlock: SOLBRO_LAUNCH_BLK + 1,
      launchInit,
      otherInits: [pool2Init],
      launchSwaps: [launchSwap],
      launchModLiq: launchMod,
      otherModLiqs: { [SOLBRO_SHARED_POOL]: [pool2Mod] },
      otherPoolSlot0: { [pool2BaseSlot]: packSlot0(154908) },
      transfers,
      nftOwners: { [`${POSM}:${SOLBRO_NFT_ID}`]: SOLBRO_CREATOR },
      txFroms: { [SOLBRO_LAUNCH_TX]: SOLBRO_CREATOR, [SOLBRO_POOL2_TX]: SOLBRO_CREATOR },
    });

    const report = await scanToken(SOLBRO);
    expect(isReportComplete(report)).toBe(true);
    expect(report.band).toBe('high');
    expect(report.score).toBeGreaterThanOrEqual(65);
    expect(report.forcedHigh).toMatchObject({ code: 'first_block_snipe' });
    expect(report.forcedHigh!.reason).toContain('59.9%');
    expect(report.firstBlockBuyPct).toBeCloseTo(59.93, 1);

    const h = report.checks.find((c) => c.id === 'holders') as HoldersResult;
    expect(h.level).toBe('high');
    // Launch pool holds ONLY ~40.07% (NOT 100%)
    expect(h.poolShare!).toBeCloseTo(0.4007, 2);
    // Creator is credited with the 59.93% hidden bag from SHARED_PM; SHARED_PM leaves NO phantom dust holder
    const creatorEntry = h.holders!.find((x) => x.address === SOLBRO_CREATOR);
    expect(creatorEntry).toBeDefined();
    expect(creatorEntry!.share).toBeCloseTo(0.5993, 2);
    expect(h.holders!.find((x) => x.address === SHARED_POOL_MANAGER)).toBeUndefined();
    expect(h.holders!.length).toBe(1);
    expect(h.value).toContain('creator 59.9%');
    expect(h.evidence.join(' ')).toMatch(/60% of supply sits in a second pool opened by the creator/i);

    // Consistency across Holder map, Ask facts, and Compare!
    const graph = holderGraph(h.holders!, { firstBlockBuyers: h.firstBlockBuyers ?? [], fromCreator: h.fromCreator ?? [], poolShare: h.poolShare ?? 0, creator: SOLBRO_CREATOR }, 20);
    const poolNode = graph.nodes.find((n) => n.id === 'pool');
    const creatorNode = graph.nodes.find((n) => n.id === SOLBRO_CREATOR);
    expect(poolNode!.share).toBeCloseTo(0.4007, 2);
    expect(creatorNode!.share).toBeCloseTo(0.5993, 2);

    const facts = factsFrom(report)!;
    const fText = factsText(facts);
    expect(facts.forcedHigh?.reason).toContain('59.9%');
    expect(facts.holders!.poolPct).toBeCloseTo(40.1, 0);
    expect(facts.holders!.top[0].address).toBe(SOLBRO_CREATOR);
    expect(facts.holders!.top[0].pct).toBeCloseTo(59.93, 1);
    expect(fText).toContain('Forced HIGH');
    expect(fText).toContain('59.9');

    const cmp = compareReports([report, { ...report, token: { ...report.token!, symbol: 'OTHER' }, checks: report.checks.map((c) => c.id === 'holders' ? { ...c, level: 'low', value: 'top 10 · 10%' } : c) }]);
    expect(cmp.rows.find((r) => r.check === 'holders')!.cells[0].value).toBe(h.value);
  });

  it('B1.2: second pool on the SAME pool manager (Montra on SHARED_PM) subtracts second pool from launch pool share and credits owner — and marks unknown owner as one holder', async () => {
    const TOK = '0x' + '2'.repeat(40);
    const CREATOR = '0x' + 'c'.repeat(40);
    const BLK = 25_990_000;
    const launchPoolId = computePoolId(ZERO, TOK, 0x800000, 200, LAUNCHPADS.montra.hook).toLowerCase();
    const pool2Id = computePoolId(ZERO, TOK, 10000, 200, ZERO).toLowerCase();
    const { poolBaseSlot } = await import('../../src/chain/poolState');
    const pool2Slot = poolBaseSlot(pool2Id).toLowerCase();

    const launchInit = mkInitLog(SHARED_POOL_MANAGER, launchPoolId, ZERO, TOK, 0x800000, 200, LAUNCHPADS.montra.hook, 166400, BLK, '0x' + '1'.repeat(64));
    const pool2Init = mkInitLog(SHARED_POOL_MANAGER, pool2Id, ZERO, TOK, 10000, 200, ZERO, 154908, BLK + 1, '0x' + '2'.repeat(64));
    const launchMod = mkModLiqLog(SHARED_POOL_MANAGER, launchPoolId, LAUNCHPADS.montra.hook, -887200, 166400, ELEOS_L, 0n, BLK, '0x' + '1'.repeat(64));
    // Sub-case A: second pool on SAME manager owned by creator via NFT
    const pool2Mod = mkModLiqLog(SHARED_POOL_MANAGER, pool2Id, POSM, 78800, 130800, SOLBRO_POOL2_L, 999n, BLK + 1, '0x' + '2'.repeat(64));
    // All 1B tokens sit inside SHARED_PM (40% in launch pool + 60% in second pool on the SAME manager!)
    const transfers = [mkTransfer(TOK, ZERO, SHARED_POOL_MANAGER, SUPPLY, BLK)];

    installRecordedScenario({
      token: TOK,
      symbol: 'SAMEPM',
      creator: CREATOR,
      launchBlock: BLK,
      headBlock: BLK + 50,
      launchInit,
      otherInits: [pool2Init],
      launchSwaps: [],
      launchModLiq: launchMod,
      otherModLiqs: { [pool2Id]: [pool2Mod] },
      otherPoolSlot0: { [pool2Slot]: packSlot0(154908) },
      transfers,
      nftOwners: { [`${POSM}:999`]: CREATOR },
      txFroms: { ['0x' + '1'.repeat(64)]: CREATOR, ['0x' + '2'.repeat(64)]: CREATOR },
    });

    const repA = await scanToken(TOK);
    const hA = repA.checks.find((c) => c.id === 'holders') as HoldersResult;
    expect(hA.level).toBe('high');
    expect(hA.poolShare!).toBeCloseTo(0.4007, 2);
    expect(hA.holders!.find((x) => x.address === CREATOR)!.share).toBeCloseTo(0.5993, 2);
    expect(hA.evidence.join(' ')).toMatch(/60% of supply sits in a second pool opened by the creator/i);

    // Sub-case B: owner cannot be resolved (NFT reverts AND tx.from is a contract/missing) -> "held in a second pool, owner unknown" counted as 1 holder
    const UNKNOWN_ROUTER = '0x' + 'd'.repeat(40);
    const pool2ModUnknown = mkModLiqLog(SHARED_POOL_MANAGER, pool2Id, UNKNOWN_ROUTER, 78800, 130800, SOLBRO_POOL2_L, 0n, BLK + 1, '0x' + '3'.repeat(64));
    installRecordedScenario({
      token: TOK,
      symbol: 'SAMEPM',
      creator: CREATOR,
      launchBlock: BLK,
      headBlock: BLK + 50,
      launchInit,
      otherInits: [pool2Init],
      launchSwaps: [],
      launchModLiq: launchMod,
      otherModLiqs: { [pool2Id]: [pool2ModUnknown] },
      otherPoolSlot0: { [pool2Slot]: packSlot0(154908) },
      transfers,
      nftOwners: {},
      txFroms: { ['0x' + '1'.repeat(64)]: CREATOR, ['0x' + '3'.repeat(64)]: UNKNOWN_ROUTER },
      contractCodes: { [UNKNOWN_ROUTER]: '0x6080604052' },
    });

    const repB = await scanToken(TOK);
    const hB = repB.checks.find((c) => c.id === 'holders') as HoldersResult;
    expect(hB.level).toBe('high');
    expect(hB.poolShare!).toBeCloseTo(0.4007, 2);
    expect(hB.holders!.length).toBe(1);
    expect(hB.holders![0].share).toBeCloseTo(0.5993, 2);
    expect(hB.evidence.join(' ')).toContain('held in a second pool, owner unknown');
  });

  it('B1.1 + B1.2: normal token with 1 pool and modest first-block buys has NO forced HIGH and NO second-pool warning', async () => {
    const TOK = '0x' + '3'.repeat(40);
    const CREATOR = '0x' + 'c'.repeat(40);
    const BLK = 25_990_000;
    const poolId = computePoolId(ZERO, TOK, 0x800000, 200, LAUNCHPADS.montra.hook).toLowerCase();
    const launchInit = mkInitLog(SHARED_POOL_MANAGER, poolId, ZERO, TOK, 0x800000, 200, LAUNCHPADS.montra.hook, 166400, BLK, '0x' + '1'.repeat(64));
    const launchMod = mkModLiqLog(SHARED_POOL_MANAGER, poolId, LAUNCHPADS.montra.hook, -887200, 166400, ELEOS_L, 0n, BLK, '0x' + '1'.repeat(64));
    // 10% bought in launch block across 6 wallets
    const swaps = [mkSwapLog(SHARED_POOL_MANAGER, poolId, '0x' + '5'.repeat(40), -5n * 10n ** 18n, 100_000_000n * 10n ** 18n, BLK)];
    const transfers = [
      mkTransfer(TOK, ZERO, SHARED_POOL_MANAGER, SUPPLY, BLK),
      ...Array.from({ length: 6 }, (_, i) => mkTransfer(TOK, SHARED_POOL_MANAGER, '0x' + (0x10 + i).toString(16).padStart(40, '0'), 15_000_000n * 10n ** 18n, BLK + 1 + i)),
    ];

    installRecordedScenario({
      token: TOK,
      symbol: 'CLEAN',
      creator: CREATOR,
      launchBlock: BLK,
      headBlock: BLK + 100,
      launchInit,
      launchSwaps: swaps,
      launchModLiq: launchMod,
      transfers,
    });

    const rep = await scanToken(TOK);
    expect(isReportComplete(rep)).toBe(true);
    expect(rep.forcedHigh ?? null).toBeNull();
    expect(rep.firstBlockBuyPct).toBeCloseTo(10, 1);
    const h = rep.checks.find((c) => c.id === 'holders') as HoldersResult;
    expect(h.evidence.join(' ')).not.toContain('second pool');
  });

  it('B1.1: failed launch-block Swap log read marks report incomplete, NEVER 0%', async () => {
    const TOK = '0x' + '4'.repeat(40);
    const CREATOR = '0x' + 'c'.repeat(40);
    const BLK = 25_990_000;
    const poolId = computePoolId(ZERO, TOK, 0, 200, LAUNCHPADS.eleos.hook).toLowerCase();
    const launchInit = mkInitLog(ELEOS_POOL_MANAGER, poolId, ZERO, TOK, 0, 200, LAUNCHPADS.eleos.hook, 173200, BLK, '0x' + '1'.repeat(64));
    const launchMod = mkModLiqLog(ELEOS_POOL_MANAGER, poolId, LAUNCHPADS.eleos.hook, -887200, 173200, ELEOS_L, 0n, BLK, '0x' + '1'.repeat(64));
    const transfers = [mkTransfer(TOK, ZERO, ELEOS_POOL_MANAGER, SUPPLY, BLK)];

    installRecordedScenario({
      token: TOK,
      symbol: 'RPCERR',
      creator: CREATOR,
      launchBlock: BLK,
      headBlock: BLK + 100,
      launchInit,
      launchSwaps: 'fail',
      launchModLiq: launchMod,
      transfers,
    });

    const rep = await scanToken(TOK);
    expect(rep.firstBlockBuyPct).toBeNull();
    expect(rep.firstBlockIncomplete).toBe(true);
    expect(isReportComplete(rep)).toBe(false);
    expect(rep.forcedHigh ?? null).toBeNull();
  });

  it('B1.1: threshold boundary 49.9% (no override) vs 50.1% (forced HIGH >= 65), and net of sells in the launch block', async () => {
    const runCase = async (deltas: bigint[]) => {
      const TOK = '0x' + '5'.repeat(40);
      const CREATOR = '0x' + 'c'.repeat(40);
      const BLK = 25_990_000;
      const poolId = computePoolId(ZERO, TOK, 0, 200, LAUNCHPADS.eleos.hook).toLowerCase();
      const launchInit = mkInitLog(ELEOS_POOL_MANAGER, poolId, ZERO, TOK, 0, 200, LAUNCHPADS.eleos.hook, 173200, BLK, '0x' + '1'.repeat(64));
      const launchMod = mkModLiqLog(ELEOS_POOL_MANAGER, poolId, LAUNCHPADS.eleos.hook, -887200, 173200, ELEOS_L, 0n, BLK, '0x' + '1'.repeat(64));
      const swaps = deltas.map((d) => mkSwapLog(ELEOS_POOL_MANAGER, poolId, '0x' + '8'.repeat(40), -1n, d, BLK));
      const transfers = [mkTransfer(TOK, ZERO, ELEOS_POOL_MANAGER, SUPPLY, BLK)];
      installRecordedScenario({ token: TOK, symbol: 'BND', creator: CREATOR, launchBlock: BLK, headBlock: BLK + 100, launchInit, launchSwaps: swaps, launchModLiq: launchMod, transfers });
      return scanToken(TOK);
    };

    // 49.9% net -> NOT forced HIGH
    const r499 = await runCase([499_000_000n * 10n ** 18n]);
    expect(r499.firstBlockBuyPct).toBeCloseTo(49.9, 1);
    expect(r499.forcedHigh ?? null).toBeNull();

    // 50.1% net -> forced HIGH >= 65
    const r501 = await runCase([501_000_000n * 10n ** 18n]);
    expect(r501.firstBlockBuyPct).toBeCloseTo(50.1, 1);
    expect(r501.forcedHigh?.code).toBe('first_block_snipe');
    expect(r501.band).toBe('high');
    expect(r501.score).toBeGreaterThanOrEqual(65);

    // 70% bought - 25% sold in same launch block = 45% net -> NOT forced HIGH
    const rNet45 = await runCase([700_000_000n * 10n ** 18n, -250_000_000n * 10n ** 18n]);
    expect(rNet45.firstBlockBuyPct).toBeCloseTo(45, 1);
    expect(rNet45.forcedHigh ?? null).toBeNull();

    // 75% bought - 20% sold in same launch block = 55% net -> forced HIGH >= 65
    const rNet55 = await runCase([750_000_000n * 10n ** 18n, -200_000_000n * 10n ** 18n]);
    expect(rNet55.firstBlockBuyPct).toBeCloseTo(55, 1);
    expect(rNet55.forcedHigh?.code).toBe('first_block_snipe');
    expect(rNet55.score).toBeGreaterThanOrEqual(65);
  });

  it('B1.3: forced HIGH gives max(score, 65) even when <3 checks are known, and appears on report, OG share image, saved card, Radar, Ask and template summary', async () => {
    const lowChecks: CheckResult[] = [
      { id: 'creator', level: 'low', value: 'first launch', evidence: [] },
      { id: 'holders', level: 'low', value: 'top 10 · 10%', evidence: [] },
      { id: 'liquidity', level: 'low', value: '$12k', evidence: [] },
      { id: 'contract', level: 'low', value: 'standard launchpad token', evidence: [] },
      { id: 'socials', level: 'low', value: 'website + X', evidence: [] },
    ];
    const fh = { code: 'first_block_snipe' as const, reason: '59.9% of supply bought in the launch block' };
    // Even with all LOW checks (base 10), forced HIGH lifts to 65 HIGH
    expect(score(lowChecks, { forcedHigh: fh })).toEqual({ score: 65, band: 'high' });
    // Even with < 3 known checks, forced HIGH still produces 65 HIGH
    const sparseChecks: CheckResult[] = [
      { id: 'creator', level: 'unknown', value: 'unavailable', evidence: [] },
      { id: 'holders', level: 'unknown', value: 'too early: 0 holders', evidence: [] },
      { id: 'liquidity', level: 'low', value: '$8k', evidence: [] },
      { id: 'contract', level: 'low', value: 'standard launchpad token', evidence: [] },
      { id: 'socials', level: 'unknown', value: 'none', evidence: [] },
    ];
    expect(score(sparseChecks, { forcedHigh: fh })).toEqual({ score: 65, band: 'high' });

    const rep: ScanReport = {
      token: { address: SOLBRO, name: 'SOLBRO', symbol: 'SOLBRO', launchpad: 'eleos', createdBlock: SOLBRO_LAUNCH_BLK, creator: SOLBRO_CREATOR },
      checks: lowChecks,
      score: 65,
      band: 'high',
      forcedHigh: fh,
      firstBlockBuyPct: 59.9,
      scoreVersion: CURRENT_SCORE_VERSION,
      scannedAt: new Date().toISOString(),
      durationMs: 1200,
    };

    // 1. OG share image SVG
    const svg = buildTokenOgSvg(rep);
    expect(svg).toContain('Forced HIGH: 59.9% of supply bought in the launch block');

    // 2. Saved card (canvas draw calls)
    const drawnText: string[] = [];
    const fakeCtx = new Proxy(
      {
        fillText: (s: string) => drawnText.push(s),
        measureText: (s: string) => ({ width: s.length * 8 }),
        createRadialGradient: () => ({ addColorStop: () => {} }),
        beginPath: () => {}, arc: () => {}, moveTo: () => {}, lineTo: () => {}, closePath: () => {}, stroke: () => {}, fill: () => {}, fillRect: () => {},
      } as any,
      { set: () => true },
    );
    const fakeCanvas = { width: 0, height: 0, getContext: () => fakeCtx, toBlob: (cb: (b: Blob) => void) => cb(new Blob(['ok'])) } as any;
    await renderCard(rep, { domain: 'aletheiascan.xyz', canvas: () => fakeCanvas });
    expect(drawnText.join(' | ')).toContain('Forced HIGH: 59.9% of supply bought in the launch block');

    // 3. Radar launchView (API)
    const lv = launchView({ token: SOLBRO, symbol: 'SOLBRO', launchpad: 'eleos', creator: SOLBRO_CREATOR, block: SOLBRO_LAUNCH_BLK, timestamp: 1_800_000_000 }, rep);
    expect(lv.forcedHigh).toEqual(fh);

    // 4. Ask facts + template summary
    expect(factsText(factsFrom(rep)!)).toContain('Forced HIGH');
    expect(templateSummary(rep)).toContain('Forced HIGH: 59.9% of supply bought in the launch block');

    // 5. UI Report (HomeReport)
    const { container } = render(<MemoryRouter><HomeReport report={rep} scanning={false} /></MemoryRouter>);
    expect(container.querySelector('.forced-high')?.textContent).toBe('Forced HIGH: 59.9% of supply bought in the launch block');
  });

  it('B1.4: scans.score_version isolates Pulse split, cleanest today and recent scans from pre-B1 (null) scores, hiding split until 20 current-version scans exist', async () => {
    expect(SCHEMA_SQL).toContain('score_version');
    const store = createMemoryStore();
    const nowMs = 1_800_000_000_000;
    const nowSec = Math.floor(nowMs / 1000);
    // Log 25 legacy (null score_version) LOW scans — these must NOT populate Pulse split, cleanest, or /api/stats recent!
    for (let i = 0; i < 25; i++) {
      await store.logScan({
        address: '0x' + (0x100 + i).toString(16).padStart(40, '0'),
        symbol: `OLD${i}`,
        score: 20,
        band: 'low',
        launchpad: 'eleos',
        source: 'user',
        at: nowMs - 10_000 - i * 1000,
      });
    }
    // Log 5 current-version HIGH scans (< 20 -> split must still be null!)
    for (let i = 0; i < 5; i++) {
      await store.logScan({
        address: '0x' + (0x200 + i).toString(16).padStart(40, '0'),
        symbol: `NEW${i}`,
        score: 70,
        band: 'high',
        launchpad: 'eleos',
        source: 'user',
        at: nowMs - 5_000 - i * 1000,
        scoreVersion: CURRENT_SCORE_VERSION,
      });
    }
    const ctx: any = {
      config: loadConfig({}),
      dbConfigured: true,
      store,
      ai: { configured: false },
      cache: createReportCache(),
      scan: async () => null,
      freshness: () => null,
      queueInfo: () => ({ user: 0, auto: 0, running: 0 }),
      tierOf: async () => 'scout',
      clientIp: () => '127.0.0.1',
      htmlTemplate: () => '',
      now: () => nowMs,
    };

    clearPulseCache();
    const p1Res = await handlePulse('GET', '/api/pulse', ctx);
    const p1 = await p1Res!.json();
    expect(p1.scanned).toBe(5);
    expect(p1.split).toBeNull();
    expect(p1.cleanest).toEqual([]);

    const stRes = await handleApi(new Request('http://localhost/api/stats'), new URL('http://localhost/api/stats'), 'GET', '/api/stats', ctx);
    const st = await stRes!.json();
    expect(st.recent.every((r: any) => String(r.symbol).startsWith('NEW'))).toBe(true);
    expect(st.recent).toHaveLength(5);

    // Add 15 more current-version scans (total 20 current-version) -> Pulse split now appears with ONLY current-version scans!
    for (let i = 5; i < 20; i++) {
      await store.logScan({
        address: '0x' + (0x200 + i).toString(16).padStart(40, '0'),
        symbol: `NEW${i}`,
        score: i === 19 ? 20 : 70,
        band: i === 19 ? 'low' : 'high',
        launchpad: 'eleos',
        source: 'auto',
        at: nowMs - 1_000 - i * 10,
        scoreVersion: CURRENT_SCORE_VERSION,
      });
    }
    clearPulseCache();
    const p2Res = await handlePulse('GET', '/api/pulse', ctx);
    const p2 = await p2Res!.json();
    expect(p2.scanned).toBe(20);
    expect(p2.split).toEqual({ low: 1, caution: 0, high: 19 });
    expect(p2.cleanest.map((c: any) => c.symbol)).toEqual(['NEW19']);
  });

  it('B1.1 + B1.2 edge cases: burnable token uses launch-block totalSupply (never >100% or false-positive after burn), and closed 1-wei secondary pool skips ModifyLiquidity with zero phantom holder', async () => {
    const TOK = '0x' + '6'.repeat(40);
    const CREATOR = '0x' + 'c'.repeat(40);
    const BLK = 3_615_029;
    const poolId = computePoolId(ZERO, TOK, 0x800000, 200, LAUNCHPADS.montra.hook).toLowerCase();
    const launchInit = mkInitLog(SHARED_POOL_MANAGER, poolId, ZERO, TOK, 0x800000, 200, LAUNCHPADS.montra.hook, 166400, BLK, '0x' + '1'.repeat(64));
    const launchMod = mkModLiqLog(SHARED_POOL_MANAGER, poolId, LAUNCHPADS.montra.hook, -887200, 166400, ELEOS_L, 0n, BLK, '0x' + '1'.repeat(64));
    // Case A ($MONTRA pattern): 4B minted at launch, 3.4B bought (85%), later burned down to 866M
    const LAUNCH_SUP = 4_000_000_000n * 10n ** 18n;
    const CUR_SUP = 866_000_000n * 10n ** 18n;
    installRecordedScenario({
      token: TOK,
      symbol: 'BURN85',
      creator: CREATOR,
      launchBlock: BLK,
      headBlock: BLK + 1000,
      launchSupply: LAUNCH_SUP,
      currentSupply: CUR_SUP,
      launchInit,
      launchSwaps: [mkSwapLog(SHARED_POOL_MANAGER, poolId, CREATOR, -50_000n * 10n ** 18n, 3_400_000_000n * 10n ** 18n, BLK)],
      launchModLiq: launchMod,
      transfers: [mkTransfer(TOK, ZERO, SHARED_POOL_MANAGER, CUR_SUP, BLK)],
    });
    const rep85 = await scanToken(TOK);
    expect(rep85.firstBlockBuyPct).toBeCloseTo(85, 1);
    expect(rep85.forcedHigh?.reason).toContain('85%');

    // Case B: 45% bought at launch (450M / 1B), later 20% supply burned -> current supply 800M (must stay 45%, NOT false-positive 56.25%!)
    installRecordedScenario({
      token: TOK,
      symbol: 'BURN45',
      creator: CREATOR,
      launchBlock: BLK,
      headBlock: BLK + 1000,
      launchSupply: SUPPLY,
      currentSupply: 800_000_000n * 10n ** 18n,
      launchInit,
      launchSwaps: [mkSwapLog(SHARED_POOL_MANAGER, poolId, CREATOR, -10n * 10n ** 18n, 450_000_000n * 10n ** 18n, BLK)],
      launchModLiq: launchMod,
      transfers: [mkTransfer(TOK, ZERO, SHARED_POOL_MANAGER, 800_000_000n * 10n ** 18n, BLK)],
    });
    const rep45 = await scanToken(TOK);
    expect(rep45.firstBlockBuyPct).toBeCloseTo(45, 1);
    expect(rep45.forcedHigh ?? null).toBeNull();

    // Case C: closed secondary pool leaving 1 wei dust in SHARED_PM skips ModifyLiquidity and adds NO phantom holder
    const ELEOS_TOK = '0x' + '7'.repeat(40);
    const ePool = computePoolId(ZERO, ELEOS_TOK, 0, 200, LAUNCHPADS.eleos.hook).toLowerCase();
    const sPool = computePoolId(ZERO, ELEOS_TOK, 10000, 200, ZERO).toLowerCase();
    const modLiqQueries: string[] = [];
    installRecordedScenario({
      token: ELEOS_TOK,
      symbol: 'CLOSED2',
      creator: CREATOR,
      launchBlock: BLK,
      headBlock: BLK + 500,
      launchInit: mkInitLog(ELEOS_POOL_MANAGER, ePool, ZERO, ELEOS_TOK, 0, 200, LAUNCHPADS.eleos.hook, 173200, BLK, '0x' + '1'.repeat(64)),
      otherInits: [mkInitLog(SHARED_POOL_MANAGER, sPool, ZERO, ELEOS_TOK, 10000, 200, ZERO, 154908, BLK, '0x' + '2'.repeat(64))],
      launchSwaps: [mkSwapLog(ELEOS_POOL_MANAGER, ePool, CREATOR, -45n * 10n ** 18n, 599_000_000n * 10n ** 18n, BLK)],
      launchModLiq: mkModLiqLog(ELEOS_POOL_MANAGER, ePool, LAUNCHPADS.eleos.hook, -887200, 173200, ELEOS_L, 0n, BLK, '0x' + '1'.repeat(64)),
      transfers: [
        mkTransfer(ELEOS_TOK, ZERO, ELEOS_POOL_MANAGER, SUPPLY, BLK),
        mkTransfer(ELEOS_TOK, ELEOS_POOL_MANAGER, SHARED_POOL_MANAGER, 1n, BLK),
      ],
      onModLiqCall: (pid) => modLiqQueries.push(pid),
    });
    const repClosed = await scanToken(ELEOS_TOK);
    expect(modLiqQueries).not.toContain(sPool);
    const hClosed = repClosed.checks.find((c) => c.id === 'holders') as HoldersResult;
    expect(hClosed.holders!.find((x) => x.address === SHARED_POOL_MANAGER)).toBeUndefined();
    expect(hClosed.holders!.length).toBe(0);
  });
});
