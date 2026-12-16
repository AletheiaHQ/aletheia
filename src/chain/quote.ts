// On-chain Uniswap v4 sell quoting via Elysium Quoter contracts (Stage 1 B2, verified in Part A).
import { encodeFunctionData, decodeAbiParameters } from 'viem';
import type { TokenInfo } from '../lib/types';
import { LAUNCHPADS } from './launchpads';
import {
  SHARED_POOL_MANAGER,
  ELEOS_POOL_MANAGER,
  KNTQ_ADDRESS,
  NATIVE_HYPE,
  quoteLabel,
  quoteUsdPrice,
  readOnChainMarketResult,
  type OnChainMarket,
} from './poolState';
import { ethCallTx, blockNumber, blockTimestamp, RpcError } from './rpc';
import { EXIT } from '../scan/config';

/** Shared PoolManager quoter (Montra, Ascend, custom Shared v4 pools). Selector 0x9efe7d00. */
export const MONTRA_QUOTER = '0xc6e9a8e1a99023b67067b8a3605403b8d7b3a157';
/** Eleos PoolManager quoter. Selector 0x62d3ef2a. */
export const ELEOS_QUOTER = '0x787344f1ac74d78772b5d9314551b3b727ee914b';

const ZERO_ADDR = '0x0000000000000000000000000000000000000000';
const MAX_UINT128 = (1n << 128n) - 1n;
const Q96 = 2 ** 96;

const MONTRA_QUOTER_ABI = [{
  name: 'quoteExactIn',
  type: 'function',
  stateMutability: 'nonpayable',
  inputs: [
    {
      name: 'key',
      type: 'tuple',
      components: [
        { name: 'currency0', type: 'address' },
        { name: 'currency1', type: 'address' },
        { name: 'fee', type: 'uint24' },
        { name: 'tickSpacing', type: 'int24' },
        { name: 'hooks', type: 'address' },
      ],
    },
    { name: 'zeroForOne', type: 'bool' },
    { name: 'amountIn', type: 'uint128' },
  ],
  outputs: [{ name: 'amountOut', type: 'uint256' }],
}] as const;

const ELEOS_QUOTER_ABI = [{
  name: 'quoteV4',
  type: 'function',
  stateMutability: 'nonpayable',
  inputs: [
    { name: 'poolManager', type: 'address' },
    {
      name: 'key',
      type: 'tuple',
      components: [
        { name: 'currency0', type: 'address' },
        { name: 'currency1', type: 'address' },
        { name: 'fee', type: 'uint24' },
        { name: 'tickSpacing', type: 'int24' },
        { name: 'hooks', type: 'address' },
      ],
    },
    { name: 'isBuy', type: 'bool' },
    { name: 'amountIn', type: 'uint256' },
  ],
  outputs: [{ name: 'amountOut', type: 'uint256' }],
}] as const;

export interface PoolKey {
  poolManager: string;
  currency0: string;
  currency1: string;
  fee: number;
  tickSpacing: number;
  hooks: string;
}

/** Reconstructs the Uniswap v4 PoolKey from TokenInfo, returning null if pool metadata is missing. */
export function poolKeyFromToken(token: TokenInfo): PoolKey | null {
  if (!token.poolManager || !token.currency0 || !token.currency1) return null;
  const pm = token.poolManager.toLowerCase();
  let fee = token.fee ?? null;
  let tickSpacing = token.tickSpacing ?? null;
  if (fee === null) {
    if (token.launchpad === 'montra' || token.launchpad === 'ascend') fee = 0x800000;
    else if (token.launchpad === 'eleos') fee = 0;
    else if (token.dynamicFee) fee = 0x800000;
  }
  if (tickSpacing === null && token.launchpad) tickSpacing = 200;
  if (fee === null || tickSpacing === null) return null;
  return {
    poolManager: pm,
    currency0: token.currency0.toLowerCase(),
    currency1: token.currency1.toLowerCase(),
    fee,
    tickSpacing,
    hooks: (token.hook ?? ZERO_ADDR).toLowerCase(),
  };
}

/** Encodes a sell quote eth_call for Shared PM (Montra/Ascend/custom) or Eleos PM. Returns null if unsupported or amountIn overflows uint128. */
export function encodeSellQuoteCall(key: PoolKey, tokenAddress: string, amountIn: bigint): { to: string; data: string } | null {
  if (amountIn <= 0n) return null;
  const pm = key.poolManager.toLowerCase();
  const t = tokenAddress.toLowerCase();
  const c0 = key.currency0.toLowerCase();
  const c1 = key.currency1.toLowerCase();
  if (t !== c0 && t !== c1) return null;
  const tokenIs1 = c1 === t;
  const keyTuple = {
    currency0: c0 as `0x${string}`,
    currency1: c1 as `0x${string}`,
    fee: key.fee,
    tickSpacing: key.tickSpacing,
    hooks: key.hooks as `0x${string}`,
  };

  if (pm === SHARED_POOL_MANAGER) {
    if (amountIn > MAX_UINT128) return null;
    const data = encodeFunctionData({
      abi: MONTRA_QUOTER_ABI,
      functionName: 'quoteExactIn',
      args: [keyTuple, !tokenIs1, amountIn],
    });
    return { to: MONTRA_QUOTER, data };
  }

  if (pm === ELEOS_POOL_MANAGER) {
    // Eleos quoteV4 uses `isBuy = false` to sell currency1 -> currency0.
    if (!tokenIs1) return null;
    const data = encodeFunctionData({
      abi: ELEOS_QUOTER_ABI,
      functionName: 'quoteV4',
      args: [ELEOS_POOL_MANAGER as `0x${string}`, keyTuple, false, amountIn],
    });
    return { to: ELEOS_QUOTER, data };
  }

  return null;
}

/** Encodes a permanent control-pool quote for verifying that the quoter + PoolManager path is healthy at a given block. */
export function encodeControlQuoteCall(poolManager: string): { to: string; data: string } | null {
  const pm = poolManager.toLowerCase();
  if (pm === SHARED_POOL_MANAGER) {
    // Permanent deep $MONTRA -> $KNTQ pool on Shared PoolManager
    const data = encodeFunctionData({
      abi: MONTRA_QUOTER_ABI,
      functionName: 'quoteExactIn',
      args: [
        {
          currency0: '0x063f7cc5339f92a5fd7baf3d22233044fda1f327',
          currency1: KNTQ_ADDRESS as `0x${string}`,
          fee: 0x800000,
          tickSpacing: 200,
          hooks: LAUNCHPADS.montra.hook as `0x${string}`,
        },
        true,
        100n * 10n ** 18n,
      ],
    });
    return { to: MONTRA_QUOTER, data };
  }
  if (pm === ELEOS_POOL_MANAGER) {
    // Permanent buy 0.01 HYPE -> $SOLBRO on Eleos PoolManager (token curve always has supply even when quote = $0)
    const data = encodeFunctionData({
      abi: ELEOS_QUOTER_ABI,
      functionName: 'quoteV4',
      args: [
        ELEOS_POOL_MANAGER as `0x${string}`,
        {
          currency0: NATIVE_HYPE as `0x${string}`,
          currency1: '0x9613b92c52114685d51a90ac3907ccec023ebe21',
          fee: 0,
          tickSpacing: 200,
          hooks: LAUNCHPADS.eleos.hook as `0x${string}`,
        },
        true,
        10n ** 16n,
      ],
    });
    return { to: ELEOS_QUOTER, data };
  }
  return null;
}

export function decodeQuoteUint256(hex: string): bigint | null {
  if (!hex || hex === '0x' || hex.length < 66) return null;
  try {
    return BigInt(hex.slice(0, 66));
  } catch {
    return null;
  }
}

/** Converts a positive floating-point token amount into raw wei bigint safely for arbitrarily large numbers. */
export function floatToWei(human: number, decimals = 18): bigint {
  if (!Number.isFinite(human) || human <= 0) return 0n;
  const expStr = human.toExponential(12);
  const [mant, expPart] = expStr.split('e');
  const exp = parseInt(expPart, 10);
  const [intPart, fracPart = ''] = mant.split('.');
  const digits = intPart + fracPart;
  const shift = exp - fracPart.length + decimals;
  if (shift >= 0) return BigInt(digits) * 10n ** BigInt(shift);
  const cut = digits.length + shift;
  if (cut <= 0) return 0n;
  return BigInt(digits.slice(0, cut));
}

/** Exact single-tick zero-fee Uniswap v4 output in raw quote units for selling `amountInRaw` of the token. */
export function expectedZeroFeeOutRaw(
  amountInRaw: bigint,
  sqrtPriceX96: bigint,
  activeLiquidity: bigint,
  tokenIs1: boolean,
): number {
  const amt = Number(amountInRaw);
  const sqrtP = Number(sqrtPriceX96) / Q96;
  if (!Number.isFinite(amt) || amt <= 0 || !Number.isFinite(sqrtP) || sqrtP <= 0) return 0;
  const L = Number(activeLiquidity);
  if (!Number.isFinite(L) || L <= 0) {
    return tokenIs1 ? amt / (sqrtP * sqrtP) : amt * (sqrtP * sqrtP);
  }
  if (tokenIs1) {
    // Selling token1 -> token0 (zeroForOne = false, sqrtP increases)
    const sqrtPNext = sqrtP + amt / L;
    return amt / (sqrtP * sqrtPNext);
  }
  // Selling token0 -> token1 (zeroForOne = true, sqrtP decreases)
  const invSqrtPNext = 1 / sqrtP + amt / L;
  const sqrtPNext = 1 / invSqrtPNext;
  return amt * sqrtP * sqrtPNext;
}

/** Extracts raw revert hex data (0x...) from an RpcError or JSON-RPC error object. */
export function extractRevertData(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null;
  const anyErr = err as { data?: unknown; message?: unknown };
  if (typeof anyErr.data === 'string' && /^0x[0-9a-fA-F]{8,}$/.test(anyErr.data)) {
    return anyErr.data.toLowerCase();
  }
  if (typeof anyErr.message === 'string') {
    const m = /0x[0-9a-fA-F]{8,}/.exec(anyErr.message);
    if (m) return m[0].toLowerCase();
  }
  return null;
}

/** True ONLY for genuine EVM execution reverts (never RPC timeouts, HTTP 429/5xx, or rate limits). */
export function isRevertError(err: unknown): boolean {
  if (err instanceof RpcError) {
    if (err.code === 'timeout' || err.code === 'http' || err.code === 'network') return false;
    if (err.code === -32017 || err.code === -32005) return false;
    if (err.code === 3) return true;
    return /execution reverted|\brevert\b/i.test(err.message);
  }
  if (err && typeof err === 'object') {
    const e = err as { code?: unknown; message?: unknown };
    if (e.code === 3) return true;
    if (typeof e.message === 'string' && /execution reverted|\brevert\b/i.test(e.message)) return true;
  }
  return false;
}

export type RevertKind = 'exceeds_pool' | 'unsupported' | 'contract_revert';

/**
 * Classifies a quoter revert strictly per Letter 13 §4 #2:
 * - Accept `PartialFillRejected` (`0xa1b44d46`) ONLY when `WrappedError.target === LAUNCHPADS.montra.hook`.
 * - Accept `PoolNotInitialized` (`0x486aa307`) ONLY directly from the PoolManager (NOT inside WrappedError from a hook)
 *   AND only when `slot0Zero` is true.
 * - Any other revert is `contract_revert`.
 */
export function classifyRevert(
  revertHex: string | null | undefined,
  ctx: { poolManager: string; slot0Zero: boolean },
): RevertKind {
  if (!revertHex || !/^0x[0-9a-fA-F]{8,}$/.test(revertHex)) return 'contract_revert';
  let cur = revertHex.toLowerCase();

  // Unwrap MontraQuoter `UnexpectedRevert(bytes)` (0xc47bc67c), up to 3 levels.
  for (let depth = 0; depth < 3 && cur.startsWith('0xc47bc67c') && cur.length > 10; depth++) {
    try {
      const [inner] = decodeAbiParameters([{ type: 'bytes' }], ('0x' + cur.slice(10)) as `0x${string}`);
      if (typeof inner === 'string' && inner.startsWith('0x') && inner.length >= 10) {
        cur = inner.toLowerCase();
      } else {
        break;
      }
    } catch {
      break;
    }
  }

  // Uniswap v4 CustomRevert `WrappedError(address target, bytes4 selector, bytes reason, bytes details)` (0x90bfb865)
  if (cur.startsWith('0x90bfb865') && cur.length > 10) {
    try {
      const [target, _selector, reason] = decodeAbiParameters(
        [{ type: 'address' }, { type: 'bytes4' }, { type: 'bytes' }, { type: 'bytes' }],
        ('0x' + cur.slice(10)) as `0x${string}`,
      );
      const targetAddr = String(target).toLowerCase();
      const reasonHex = String(reason).toLowerCase();
      if (targetAddr === LAUNCHPADS.montra.hook && reasonHex.startsWith('0xa1b44d46')) {
        return 'exceeds_pool';
      }
      // Never trust PartialFillRejected or PoolNotInitialized when emitted by a custom/non-Montra hook
      return 'contract_revert';
    } catch {
      return 'contract_revert';
    }
  }

  // Direct PoolManager revert (not wrapped by a hook)
  if (cur.startsWith('0x486aa307') && ctx.slot0Zero) {
    return 'unsupported';
  }

  return 'contract_revert';
}

/** Verifies the quoter + PoolManager path still works at `block` on a permanent control pool. */
export async function quoteControlPool(
  poolManager: string,
  block: number | 'latest',
  opts: { rpcCall?: (to: string, data: string, block: number | 'latest') => Promise<string> } = {},
): Promise<boolean> {
  const call = encodeControlQuoteCall(poolManager);
  if (!call) return false;
  try {
    const res = opts.rpcCall
      ? await opts.rpcCall(call.to, call.data, block)
      : await ethCallTx({ to: call.to, data: call.data }, block, { retries: 1, timeoutMs: 5_000 });
    const out = decodeQuoteUint256(res);
    return out !== null && out > 0n;
  } catch {
    return false;
  }
}

/** Parses sell-amount questions for Ask, e.g. "if I sell $200 how much do I get?" -> 200. */
export function parseSellQuestionUsd(question: string): number | null {
  const q = question.trim();
  if (!/\b(sell|selling|sold|dump|dumping|exit|exiting|cash\s*out|liquidate)\b/i.test(q)) return null;
  const m =
    /\$\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?\s*([kKmM])?\b/.exec(q) ??
    /\b(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?\s*([kKmM])?\s*(?:usd|usdc|dollars?)\b/i.exec(q);
  if (!m) return null;
  const numStr = m[1].replace(/,/g, '') + (m[2] ? '.' + m[2] : '');
  let val = Number(numStr);
  if (!Number.isFinite(val) || val <= 0) return null;
  const suffix = m[3]?.toLowerCase();
  if (suffix === 'k') val *= 1_000;
  else if (suffix === 'm') val *= 1_000_000;
  if (val < 0.01 || val > 10_000_000) return null;
  return Math.round(val * 100) / 100;
}

export interface SingleSellQuoteResult {
  status: 'quoted' | 'exceeds_pool' | 'no_buyers' | 'cannot_sell' | 'unsupported' | 'failed';
  usdIn: number;
  usdOut: number | null;
  feePct: number | null;
  impactPct: number | null;
  simulatedBlock: number | null;
  simulatedBlockTs: number | null;
  reason?: string;
}

/**
 * Runs ONE fresh pinned-block sell quote at an exact USD size (used by Ask for "if I sell $200...").
 * Never interpolates between fixed sizes.
 */
export async function quoteSingleSellUsd(
  token: TokenInfo,
  usdIn: number,
  opts: { supply?: bigint | null; decimals?: number } = {},
): Promise<SingleSellQuoteResult> {
  const key = poolKeyFromToken(token);
  if (!key || !token.poolId) {
    return { status: 'unsupported', usdIn, usdOut: null, feePct: null, impactPct: null, simulatedBlock: null, simulatedBlockTs: null, reason: 'pool type not supported' };
  }
  const pm = key.poolManager.toLowerCase();
  if (pm !== SHARED_POOL_MANAGER && pm !== ELEOS_POOL_MANAGER) {
    return { status: 'unsupported', usdIn, usdOut: null, feePct: null, impactPct: null, simulatedBlock: null, simulatedBlockTs: null, reason: 'pool type not supported' };
  }
  const tokDec = opts.decimals ?? token.decimals ?? 18;
  const supply = opts.supply ?? (token.supply ? BigInt(token.supply) : null);

  let blk: number;
  let blkTs: number | null = null;
  try {
    blk = await blockNumber();
  } catch {
    return { status: 'failed', usdIn, usdOut: null, feePct: null, impactPct: null, simulatedBlock: null, simulatedBlockTs: null, reason: 'RPC unavailable' };
  }
  const [mktRes, ts] = await Promise.all([
    readOnChainMarketResult(token.address, {
      poolId: token.poolId,
      poolManager: key.poolManager,
      currency0: key.currency0,
      currency1: key.currency1,
      launchpad: token.launchpad,
      initTick: token.initTick ?? null,
      initTxHash: token.initTxHash ?? null,
    }, { supply, decimals: tokDec, block: blk }),
    blockTimestamp(blk).catch(() => null),
  ]);
  blkTs = ts;

  if (mktRes.status === 'no_pool') {
    return { status: 'unsupported', usdIn, usdOut: null, feePct: null, impactPct: null, simulatedBlock: blk, simulatedBlockTs: blkTs, reason: 'pool not initialized' };
  }
  if (mktRes.status === 'failed') {
    return { status: 'failed', usdIn, usdOut: null, feePct: null, impactPct: null, simulatedBlock: blk, simulatedBlockTs: blkTs, reason: mktRes.reason };
  }
  const mkt: OnChainMarket = mktRes.market;
  if (mkt.priceUsd === null || mkt.priceUsd <= 0 || mkt.quoteLiquidityUsd === null) {
    return { status: 'failed', usdIn, usdOut: null, feePct: null, impactPct: null, simulatedBlock: blk, simulatedBlockTs: blkTs, reason: 'USD price unavailable' };
  }
  if (mkt.quoteLiquidityUsd < EXIT.minQuoteUsd) {
    return { status: 'no_buyers', usdIn, usdOut: null, feePct: null, impactPct: null, simulatedBlock: blk, simulatedBlockTs: blkTs, reason: 'pool has less than $1 of quote liquidity' };
  }
  if (usdIn > mkt.quoteLiquidityUsd * 0.999) {
    return { status: 'exceeds_pool', usdIn, usdOut: null, feePct: null, impactPct: null, simulatedBlock: blk, simulatedBlockTs: blkTs, reason: 'more than this pool can pay' };
  }
  const amountIn = floatToWei(usdIn / mkt.priceUsd, tokDec);
  if (amountIn <= 0n || (supply && supply > 0n && amountIn > supply)) {
    return { status: 'exceeds_pool', usdIn, usdOut: null, feePct: null, impactPct: null, simulatedBlock: blk, simulatedBlockTs: blkTs, reason: 'more than circulating supply' };
  }
  const call = encodeSellQuoteCall(key, token.address, amountIn);
  if (!call) {
    return { status: 'exceeds_pool', usdIn, usdOut: null, feePct: null, impactPct: null, simulatedBlock: blk, simulatedBlockTs: blkTs, reason: 'more than this pool can pay' };
  }

  const quoteAddr = mkt.tokenIs1 ? mkt.currency0 : mkt.currency1;
  const qMeta = quoteLabel(quoteAddr);
  const qUsdInfo = await quoteUsdPrice(quoteAddr);
  if (!qUsdInfo) {
    return { status: 'failed', usdIn, usdOut: null, feePct: null, impactPct: null, simulatedBlock: blk, simulatedBlockTs: blkTs, reason: 'quote USD price unavailable' };
  }

  // Run tiny probe + requested size at the exact same pinned block
  const probeUsd = Math.min(1, Math.max(0.05, mkt.quoteLiquidityUsd * 0.001));
  const probeIn = floatToWei(probeUsd / mkt.priceUsd, tokDec);
  const probeCall = probeIn > 0n ? encodeSellQuoteCall(key, token.address, probeIn) : null;

  try {
    const [rawMain, rawProbe] = await Promise.all([
      ethCallTx({ to: call.to, data: call.data }, blk, { retries: 1, timeoutMs: 5_000 }),
      probeCall ? ethCallTx({ to: probeCall.to, data: probeCall.data }, blk, { retries: 1, timeoutMs: 5_000 }).catch(() => null) : Promise.resolve(null),
    ]);
    const outRaw = decodeQuoteUint256(rawMain);
    if (outRaw === null) {
      return { status: 'failed', usdIn, usdOut: null, feePct: null, impactPct: null, simulatedBlock: blk, simulatedBlockTs: blkTs, reason: 'invalid quote response' };
    }
    const usdOut = (Number(outRaw) / 10 ** qMeta.decimals) * qUsdInfo.price;
    let feePct: number | null = null;
    if (rawProbe && probeIn > 0n) {
      const pOut = decodeQuoteUint256(rawProbe);
      const pZero = expectedZeroFeeOutRaw(probeIn, mkt.sqrtPriceX96, mkt.activeLiquidity, mkt.tokenIs1);
      if (pOut !== null && pZero > 0) {
        feePct = Math.max(0, Math.min(100, Math.round((1 - Number(pOut) / pZero) * 1000) / 10));
      }
    }
    const feeFrac = feePct !== null ? Math.min(0.9999, feePct / 100) : 0;
    const afterFeeSpot = usdIn * (1 - feeFrac);
    const impactPct = afterFeeSpot > 0
      ? Math.max(0, Math.min(100, Math.round((1 - usdOut / afterFeeSpot) * 1000) / 10))
      : 100;
    return {
      status: 'quoted',
      usdIn,
      usdOut: Math.round(usdOut * 100) / 100,
      feePct,
      impactPct,
      simulatedBlock: blk,
      simulatedBlockTs: blkTs,
    };
  } catch (e) {
    if (isRevertError(e)) {
      const kind = classifyRevert(extractRevertData(e), { poolManager: key.poolManager, slot0Zero: false });
      if (kind === 'exceeds_pool') {
        return { status: 'exceeds_pool', usdIn, usdOut: null, feePct: null, impactPct: null, simulatedBlock: blk, simulatedBlockTs: blkTs, reason: 'more than this pool can pay' };
      }
      return { status: 'cannot_sell', usdIn, usdOut: null, feePct: null, impactPct: null, simulatedBlock: blk, simulatedBlockTs: blkTs, reason: 'sell simulation reverted' };
    }
    return { status: 'failed', usdIn, usdOut: null, feePct: null, impactPct: null, simulatedBlock: blk, simulatedBlockTs: blkTs, reason: 'RPC error' };
  }
}
