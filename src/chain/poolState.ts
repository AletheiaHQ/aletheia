// On-chain Uniswap v4 pool state reader for Elysium (shared v4 manager + Eleos manager).
// Both managers verified to store `mapping(PoolId => Pool.State) pools` at storage slot 6:
//   base = keccak256(abi.encode(poolId, uint256(6)))
//   base + 0 = slot0 (uint160 sqrtPriceX96 | int24 tick | uint24 protocolFee | uint24 lpFee)
//   base + 3 = uint128 liquidity
import { keccak256, encodeAbiParameters, parseAbiParameters } from 'viem';
import type { Launchpad } from '../lib/types';
import { LAUNCHPADS } from './launchpads';
import { rpc, getLogs, getLogsBackward, FULL_RANGE, blockTimestamp, interpolateBlockTs, ethCall } from './rpc';
import { multicall3 } from './multicall';
import { dexPairs } from './dex';

export const SHARED_POOL_MANAGER = '0xe2e105d3f7209a9da11f83ccf3e7398a753823f1';
export const ELEOS_POOL_MANAGER = '0x5c54a7293d96b11a29a0256ee8dfdbc3059637da';
export const NATIVE_HYPE = '0x0000000000000000000000000000000000000000';
export const WHYPE_ADDRESS = '0xba876237b0f021a6c6d852d6c26e107997cc5e81';
export const USDC_ADDRESS = '0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65';
export const KNTQ_ADDRESS = '0xe45a355d9e9cad2ad85f2d03e3ee3102a036acf0';

/** Deepest verified on-chain HYPE(0x0)/USDC(6 dec) pool on Shared PoolManager (fee 3000, ts 60, hook 0x0). */
export const HYPE_USDC_POOL_ID = '0xb3032695ffb0a66e6342876dd2386835471466cb2bb70f341947d98a69e265cc';
/** Deepest verified on-chain HYPE(0x0)/KNTQ(18 dec) pool on Shared PoolManager. */
export const HYPE_KNTQ_POOL_ID = '0xf9b8a9101438145d62c9f03156b203c6c573931167e2d36f9061a32575706c8a';

export const EXTSLOAD_SELECTOR = '0x1e2eaeaf';
export const MODIFY_LIQUIDITY_TOPIC = '0xf208f4912782fd25c7f114ca3723a2d5dd6f3bcc3ac8db5af63baa85f711d5ec';
export const SWAP_TOPIC = '0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f';
export const POOLS_SLOT = 6n;

export interface Slot0 {
  sqrtPriceX96: bigint;
  tick: number;
  protocolFee: number;
  lpFee: number;
}

export interface LiquidityRange {
  tickLower: number;
  tickUpper: number;
  liquidity: bigint;
}

export interface OnChainMarket {
  poolId: string;
  poolManager: string;
  currency0: string;
  currency1: string;
  tokenIs1: boolean;
  quoteSymbol: string;
  sqrtPriceX96: bigint;
  tick: number;
  initTick: number | null;
  activeLiquidity: bigint;
  quoteHuman: number;
  tokenHuman: number;
  priceInQuote: number;
  priceUsd: number | null;
  quoteLiquidityUsd: number | null;
  twoSidedLiquidityUsd: number | null;
  marketCapUsd: number | null;
  priceSource: string;
  block: number | null;
  singleSidedLaunch: boolean;
}

export type TokenOutcome = 'died' | 'live' | 'too_new' | 'unknown';

export interface TokenFate {
  token: string;
  launchpad: Launchpad;
  createdBlock: number;
  outcome: TokenOutcome;
  reason: string;
  quoteUsd: number | null;
  twoSidedUsd: number | null;
  dropFromPeakPct: number | null;
  lifeMinutes: number | null;
  swaps: number | null;
  /** True when an RPC/multicall/oracle read failure caused this fate to be unknown (as opposed to real non-standard pool keys). */
  readFailed?: boolean;
}

export type OnChainMarketResult =
  | { status: 'ok'; market: OnChainMarket }
  | { status: 'no_pool' }
  | { status: 'failed'; reason: string };

export function poolBaseSlot(poolId: string, mappingSlot = POOLS_SLOT): `0x${string}` {
  return keccak256(encodeAbiParameters(parseAbiParameters('bytes32, uint256'), [poolId as `0x${string}`, mappingSlot]));
}

export function addSlot(slotHex: string, offset: bigint): `0x${string}` {
  return ('0x' + (BigInt(slotHex) + offset).toString(16).padStart(64, '0')) as `0x${string}`;
}

export function decodeSlot0(wordHex: string): Slot0 | null {
  if (!wordHex || wordHex === '0x' || wordHex.length < 66) return null;
  const v = BigInt(wordHex.slice(0, 66));
  const sqrtPriceX96 = v & ((1n << 160n) - 1n);
  if (sqrtPriceX96 === 0n) return null;
  let tick = Number((v >> 160n) & ((1n << 24n) - 1n));
  if (tick >= 1 << 23) tick -= 1 << 24;
  const protocolFee = Number((v >> 184n) & ((1n << 24n) - 1n));
  const lpFee = Number((v >> 208n) & ((1n << 24n) - 1n));
  return { sqrtPriceX96, tick, protocolFee, lpFee };
}

export function decodeLiquidity(wordHex: string): bigint {
  if (!wordHex || wordHex === '0x' || wordHex.length < 66) return 0n;
  return BigInt(wordHex.slice(0, 66)) & ((1n << 128n) - 1n);
}

export function computePoolId(currency0: string, currency1: string, fee: number, tickSpacing: number, hooks: string): `0x${string}` {
  return keccak256(
    encodeAbiParameters(parseAbiParameters('address, address, uint24, int24, address'), [
      currency0 as `0x${string}`,
      currency1 as `0x${string}`,
      fee,
      tickSpacing,
      hooks as `0x${string}`,
    ]),
  );
}

/** Deterministic standard v4 pool key for each launchpad's default launch curve. */
export function launchpadPoolKey(token: string, launchpad: Launchpad): {
  poolManager: string;
  poolId: `0x${string}`;
  currency0: string;
  currency1: string;
  tokenIs1: boolean;
  defaultTickLower: number;
  defaultTickUpper: number;
  defaultLiquidity: bigint;
} {
  const t = token.toLowerCase();
  if (launchpad === 'montra') {
    const poolId = computePoolId(NATIVE_HYPE, t, 0x800000, 200, LAUNCHPADS.montra.hook);
    return {
      poolManager: SHARED_POOL_MANAGER,
      poolId,
      currency0: NATIVE_HYPE,
      currency1: t,
      tokenIs1: true,
      defaultTickLower: -887200,
      defaultTickUpper: 166400,
      defaultLiquidity: 243697214427893426913638n,
    };
  }
  if (launchpad === 'eleos') {
    const poolId = computePoolId(NATIVE_HYPE, t, 0, 200, LAUNCHPADS.eleos.hook);
    return {
      poolManager: ELEOS_POOL_MANAGER,
      poolId,
      currency0: NATIVE_HYPE,
      currency1: t,
      tokenIs1: true,
      defaultTickLower: -887200,
      defaultTickUpper: 173200,
      defaultLiquidity: 173459393557747126646573n,
    };
  }
  // Ascend pairs with WHYPE, sorted by address
  const tokenIs1 = WHYPE_ADDRESS < t;
  const currency0 = tokenIs1 ? WHYPE_ADDRESS : t;
  const currency1 = tokenIs1 ? t : WHYPE_ADDRESS;
  const poolId = computePoolId(currency0, currency1, 0x800000, 200, LAUNCHPADS.ascend.hook);
  return {
    poolManager: SHARED_POOL_MANAGER,
    poolId,
    currency0,
    currency1,
    tokenIs1,
    defaultTickLower: tokenIs1 ? -34800 : -166000,
    defaultTickUpper: tokenIs1 ? 165200 : 34000,
    defaultLiquidity: 250000000000000000000000n,
  };
}

const Q96 = 2 ** 96;

/** Exact Uniswap v3/v4 token0 & token1 raw wei amounts inside [tickLower, tickUpper] at sqrtPriceX96. */
export function amountsInRange(L: bigint, sqrtPriceX96: bigint, tickLower: number, tickUpper: number): { amount0: number; amount1: number } {
  if (L <= 0n || sqrtPriceX96 <= 0n || tickLower >= tickUpper) return { amount0: 0, amount1: 0 };
  const sqrtP = Number(sqrtPriceX96) / Q96;
  const sa = Math.pow(1.0001, tickLower / 2);
  const sb = Math.pow(1.0001, tickUpper / 2);
  const lNum = Number(L);
  if (sqrtP <= sa) return { amount0: (lNum * (sb - sa)) / (sa * sb), amount1: 0 };
  if (sqrtP < sb) return { amount0: (lNum * (sb - sqrtP)) / (sqrtP * sb), amount1: lNum * (sqrtP - sa) };
  return { amount0: 0, amount1: lNum * (sb - sa) };
}

/** Token price denominated in quote token units, adjusted for decimals. */
export function tokenPriceInQuote(sqrtPriceX96: bigint, tokenIs1: boolean, tokenDecimals = 18, quoteDecimals = 18): number {
  const sqrtP = Number(sqrtPriceX96) / Q96;
  if (!Number.isFinite(sqrtP) || sqrtP <= 0) return 0;
  // sqrtP^2 = raw_c1 / raw_c0
  const rawC1PerC0 = sqrtP * sqrtP;
  if (tokenIs1) {
    // token is c1, quote is c0 => quote per token = (raw_c0 / raw_c1) * 10^(tokenDec - quoteDec)
    return (1 / rawC1PerC0) * Math.pow(10, tokenDecimals - quoteDecimals);
  }
  // token is c0, quote is c1 => quote per token = (raw_c1 / raw_c0) * 10^(tokenDec - quoteDec)
  return rawC1PerC0 * Math.pow(10, tokenDecimals - quoteDecimals);
}

function signed256(hexWord: string): bigint {
  let v = BigInt('0x' + hexWord);
  if (v >= 1n << 255n) v -= 1n << 256n;
  return v;
}

export function quoteLabel(addr: string): { symbol: string; decimals: number } {
  const a = addr.toLowerCase();
  if (a === NATIVE_HYPE) return { symbol: 'HYPE', decimals: 18 };
  if (a === WHYPE_ADDRESS) return { symbol: 'WHYPE', decimals: 18 };
  if (a === USDC_ADDRESS) return { symbol: 'USDC', decimals: 6 };
  if (a === KNTQ_ADDRESS) return { symbol: 'KNTQ', decimals: 18 };
  return { symbol: 'QUOTE', decimals: 18 };
}

let hypeCache: { price: number; source: string; at: number } | null = null;
let kntqCache: { price: number; source: string; at: number } | null = null;

export function clearOracleCache() {
  hypeCache = null;
  kntqCache = null;
}

const ORACLE_FRESH_MS = 60_000;
const ORACLE_MAX_STALE_MS = 15 * 60_000;

/** Reads HYPE/USD from the deepest on-chain HYPE/USDC v4 pool, falling back to DexScreener WHYPE pairs if RPC fails (S3). */
export async function hypeUsdPrice(): Promise<{ price: number; source: string } | null> {
  const now = Date.now();
  if (hypeCache && now - hypeCache.at < ORACLE_FRESH_MS) return { price: hypeCache.price, source: hypeCache.source };
  try {
    const slot0Word = await ethCall(SHARED_POOL_MANAGER, EXTSLOAD_SELECTOR + poolBaseSlot(HYPE_USDC_POOL_ID).slice(2));
    const s0 = decodeSlot0(slot0Word);
    if (s0) {
      const sqrtP = Number(s0.sqrtPriceX96) / Q96;
      const price = sqrtP * sqrtP * 1e12; // c0=HYPE(18), c1=USDC(6)
      if (Number.isFinite(price) && price > 0.01 && price < 100_000) {
        hypeCache = { price, source: 'PoolManager.extsload (HYPE/USDC)', at: Date.now() };
        return { price, source: hypeCache.source };
      }
    }
  } catch { /* fall through to DexScreener fallback */ }
  try {
    const ps = await dexPairs(WHYPE_ADDRESS);
    const pair = ps.find((p) => p.baseToken?.address?.toLowerCase() === WHYPE_ADDRESS && p.priceUsd !== null && p.priceUsd > 0.01 && p.priceUsd < 100_000);
    if (pair && pair.priceUsd !== null) {
      hypeCache = { price: pair.priceUsd, source: 'DexScreener (WHYPE)', at: Date.now() };
      return { price: hypeCache.price, source: hypeCache.source };
    }
  } catch { /* ignore */ }
  // S3: never reuse an indefinitely stale cached price; cap stale reuse to 15 minutes
  return hypeCache && Date.now() - hypeCache.at < ORACLE_MAX_STALE_MS ? { price: hypeCache.price, source: hypeCache.source } : null;
}

export async function quoteUsdPrice(quoteAddr: string): Promise<{ price: number; source: string } | null> {
  const a = quoteAddr.toLowerCase();
  if (a === USDC_ADDRESS) return { price: 1, source: 'USDC ($1)' };
  if (a === NATIVE_HYPE || a === WHYPE_ADDRESS) return hypeUsdPrice();
  if (a === KNTQ_ADDRESS) {
    if (kntqCache && Date.now() - kntqCache.at < 60_000) return { price: kntqCache.price, source: kntqCache.source };
    const hype = await hypeUsdPrice();
    if (hype) {
      try {
        const slot0Word = await ethCall(SHARED_POOL_MANAGER, EXTSLOAD_SELECTOR + poolBaseSlot(HYPE_KNTQ_POOL_ID).slice(2));
        const s0 = decodeSlot0(slot0Word);
        if (s0) {
          const sqrtP = Number(s0.sqrtPriceX96) / Q96;
          const kntqInHype = 1 / (sqrtP * sqrtP);
          const price = kntqInHype * hype.price;
          if (Number.isFinite(price) && price > 0) {
            kntqCache = { price, source: 'PoolManager.extsload (HYPE/KNTQ)', at: Date.now() };
            return { price, source: kntqCache.source };
          }
        }
      } catch { /* fallback below */ }
    }
  }
  try {
    const ps = await dexPairs(a);
    const p = ps.find((x) => x.baseToken.address.toLowerCase() === a && x.priceUsd !== null);
    if (p?.priceUsd) return { price: p.priceUsd, source: 'DexScreener' };
  } catch { /* ignore */ }
  return null;
}

/** Reads launch ModifyLiquidity range(s) from the launch tx receipt. */
async function readLaunchRanges(txHash: string, poolManager: string): Promise<LiquidityRange[]> {
  try {
    const rc = await rpc<{ logs?: { address: string; topics: string[]; data: string }[] }>('eth_getTransactionReceipt', [txHash]);
    const pm = poolManager.toLowerCase();
    const out: LiquidityRange[] = [];
    for (const l of rc?.logs ?? []) {
      if (l.address.toLowerCase() !== pm || l.topics[0] !== MODIFY_LIQUIDITY_TOPIC || l.data.length < 2 + 64 * 3) continue;
      const tickLower = Number(signed256(l.data.slice(2, 66)));
      const tickUpper = Number(signed256(l.data.slice(66, 130)));
      const liq = signed256(l.data.slice(130, 194));
      if (liq > 0n && tickLower < tickUpper) out.push({ tickLower, tickUpper, liquidity: liq });
    }
    return out;
  } catch {
    return [];
  }
}

export interface PoolHint {
  poolId: string;
  poolManager: string;
  currency0: string;
  currency1: string;
  launchpad: Launchpad | null;
  initTick: number | null;
  initTxHash?: string | null;
}

/** Reads exact on-chain market state, distinguishing genuine uninitialized pools ("no_pool") from RPC/multicall read failures ("failed"). */
export async function readOnChainMarketResult(
  tokenAddress: string,
  hint: PoolHint,
  opts: { supply?: bigint | null; decimals?: number; burnShare?: number; block?: number | 'latest' } = {},
): Promise<OnChainMarketResult> {
  const tAddr = tokenAddress.toLowerCase();
  const c0 = hint.currency0.toLowerCase();
  const c1 = hint.currency1.toLowerCase();
  const tokenIs1 = c1 === tAddr;
  const quoteAddr = tokenIs1 ? c0 : c1;
  const qMeta = quoteLabel(quoteAddr);
  const tokDec = opts.decimals ?? 18;
  const blockTag = opts.block ?? 'latest';

  const base = poolBaseSlot(hint.poolId);
  let mcFailed = false;
  const [mcRes, quoteUsdInfo, ranges] = await Promise.all([
    multicall3([
      { target: hint.poolManager, callData: EXTSLOAD_SELECTOR + base.slice(2) },
      { target: hint.poolManager, callData: EXTSLOAD_SELECTOR + addSlot(base, 3n).slice(2) },
    ], 150, blockTag).catch(() => {
      mcFailed = true;
      return [] as { success: boolean; returnData: string }[];
    }),
    quoteUsdPrice(quoteAddr),
    hint.initTxHash ? readLaunchRanges(hint.initTxHash, hint.poolManager) : Promise.resolve([]),
  ]);

  if (mcFailed || mcRes.length < 2) return { status: 'failed', reason: 'pool state multicall failed' };
  const w0 = mcRes[0];
  const w1 = mcRes[1];
  if (!w0?.success || !w0.returnData || w0.returnData.length < 66) {
    return { status: 'failed', reason: 'pool slot0 read failed' };
  }
  const s0 = decodeSlot0(w0.returnData);
  if (!s0) return { status: 'no_pool' };
  if (!w1?.success || !w1.returnData || w1.returnData.length < 66) {
    return { status: 'failed', reason: 'pool liquidity read failed' };
  }
  const activeLiq = decodeLiquidity(w1.returnData);

  let usedRanges = ranges;
  if (!usedRanges.length && hint.launchpad) {
    const key = launchpadPoolKey(tAddr, hint.launchpad);
    const tl = key.defaultTickLower;
    const tu = hint.initTick !== null && tokenIs1 ? hint.initTick : key.defaultTickUpper;
    const L = activeLiq > 0n ? activeLiq : key.defaultLiquidity;
    if (tl < tu && L > 0n) usedRanges = [{ tickLower: tl, tickUpper: tu, liquidity: L }];
  } else if (!usedRanges.length && activeLiq > 0n) {
    // Full-range approximation when launch ModifyLiquidity receipt is unavailable for custom pools
    usedRanges = [{ tickLower: -887200, tickUpper: 887200, liquidity: activeLiq }];
  }

  let raw0 = 0;
  let raw1 = 0;
  if (usedRanges.length === 1) {
    const r = usedRanges[0];
    const inRange = s0.tick >= r.tickLower && s0.tick < r.tickUpper;
    const atLaunchEdge = tokenIs1 ? s0.tick >= r.tickUpper : s0.tick < r.tickLower;
    // M4: when in range, ALWAYS use current activeLiq (even if lower or 0 after pulled liquidity).
    // activeLiq === 0 is normal ONLY at the untouched launch edge (e.g. Montra at tick === tickUpper).
    const L = inRange ? activeLiq : (atLaunchEdge && activeLiq === 0n ? r.liquidity : activeLiq);
    const a = amountsInRange(L, s0.sqrtPriceX96, r.tickLower, r.tickUpper);
    raw0 += a.amount0;
    raw1 += a.amount1;
  } else if (usedRanges.length > 1) {
    const inRangeRanges = usedRanges.filter((r) => s0.tick >= r.tickLower && s0.tick < r.tickUpper);
    const sumInRangeL = inRangeRanges.reduce((s, r) => s + r.liquidity, 0n);
    for (const r of usedRanges) {
      const inRange = s0.tick >= r.tickLower && s0.tick < r.tickUpper;
      let L = r.liquidity;
      if (inRange) {
        L = activeLiq === 0n ? 0n : (sumInRangeL > 0n ? (r.liquidity * activeLiq) / sumInRangeL : activeLiq);
      }
      const a = amountsInRange(L, s0.sqrtPriceX96, r.tickLower, r.tickUpper);
      raw0 += a.amount0;
      raw1 += a.amount1;
    }
  }

  const quoteHuman = (tokenIs1 ? raw0 : raw1) / 10 ** qMeta.decimals;
  const tokenHuman = (tokenIs1 ? raw1 : raw0) / 10 ** tokDec;
  const priceInQuote = tokenPriceInQuote(s0.sqrtPriceX96, tokenIs1, tokDec, qMeta.decimals);
  const priceUsd = quoteUsdInfo ? priceInQuote * quoteUsdInfo.price : null;
  const quoteLiquidityUsd = quoteUsdInfo ? quoteHuman * quoteUsdInfo.price : null;
  const twoSidedLiquidityUsd = quoteUsdInfo ? (quoteHuman + tokenHuman * priceInQuote) * quoteUsdInfo.price : null;

  let marketCapUsd: number | null = null;
  if (priceUsd !== null && opts.supply && opts.supply > 0n) {
    const circ = (Number(opts.supply) / 10 ** tokDec) * Math.max(0, 1 - (opts.burnShare ?? 0));
    marketCapUsd = circ * priceUsd;
  }

  const singleSidedLaunch = hint.launchpad !== null && usedRanges.length > 0 && (
    (tokenIs1 && usedRanges[0].tickUpper <= (hint.initTick ?? usedRanges[0].tickUpper) + 200) ||
    (!tokenIs1 && usedRanges[0].tickLower >= (hint.initTick ?? usedRanges[0].tickLower) - 200)
  );

  return {
    status: 'ok',
    market: {
      poolId: hint.poolId,
      poolManager: hint.poolManager,
      currency0: c0,
      currency1: c1,
      tokenIs1,
      quoteSymbol: qMeta.symbol,
      sqrtPriceX96: s0.sqrtPriceX96,
      tick: s0.tick,
      initTick: hint.initTick,
      activeLiquidity: activeLiq,
      quoteHuman,
      tokenHuman,
      priceInQuote,
      priceUsd,
      quoteLiquidityUsd,
      twoSidedLiquidityUsd,
      marketCapUsd,
      priceSource: quoteUsdInfo?.source ?? 'unavailable',
      block: typeof opts.block === 'number' ? opts.block : null,
      singleSidedLaunch,
    },
  };
}

/** Reads exact on-chain market state (returns null ONLY when pool is uninitialized; throws on RPC/multicall read failure). */
export async function readOnChainMarket(
  tokenAddress: string,
  hint: PoolHint,
  opts: { supply?: bigint | null; decimals?: number; burnShare?: number; block?: number | 'latest' } = {},
): Promise<OnChainMarket | null> {
  const res = await readOnChainMarketResult(tokenAddress, hint, opts);
  if (res.status === 'ok') return res.market;
  if (res.status === 'no_pool') return null;
  throw new Error(res.reason);
}

/**
 * Chain-calibrated death rule for Elysium pools (single-sided launchpads vs standard two-sided pools):
 * - Healthy brand-new single-sided launchpad tokens start at $0 real quote HYPE/WHYPE (with ~$1.8k–$4.2k virtual token-side curve value).
 * - Never mark a healthy brand-new token (< 24h old that hasn't pumped & dumped >= 90%) as died just because quote starts at $0.
 * - A token is DIED if:
 *   1) Pumped and dumped: price dropped >= 90% from peak AND (no swap for >= 24h OR real quote in pool < $50).
 *   2) Abandoned / stillborn launchpad token: age >= 24h AND real quote in pool < $100 AND no swap for >= 24h.
 *   3) Standard/non-launchpad drained LP: age >= 1h AND two-sided liquidity < $500 AND real quote < $500.
 */
export function evaluateTokenFate(input: {
  isLaunchpad: boolean;
  ageSec: number;
  quoteUsd: number | null;
  twoSidedUsd: number | null;
  dropFromPeakPct: number | null;
  noSwapFor24h: boolean | null;
  atLaunchFloor: boolean;
}): { outcome: TokenOutcome; reason: string } {
  const { isLaunchpad, ageSec, quoteUsd, twoSidedUsd, dropFromPeakPct, noSwapFor24h, atLaunchFloor } = input;
  if (quoteUsd === null && twoSidedUsd === null) return { outcome: 'unknown', reason: 'pool state unreadable' };

  if (dropFromPeakPct !== null && dropFromPeakPct >= 90 && (noSwapFor24h === true || (quoteUsd !== null && quoteUsd < 50))) {
    return { outcome: 'died', reason: `down ${Math.round(dropFromPeakPct)}% from peak` };
  }
  if (!isLaunchpad && ageSec >= 3600 && twoSidedUsd !== null && twoSidedUsd < 500 && (quoteUsd === null || quoteUsd < 500)) {
    return { outcome: 'died', reason: `liquidity $${Math.round(twoSidedUsd)}` };
  }
  if (isLaunchpad && ageSec >= 86_400 && (quoteUsd === null || quoteUsd < 100)) {
    if (atLaunchFloor) {
      return { outcome: 'died', reason: quoteUsd !== null && quoteUsd < 1 ? 'empty curve ($0 quote, >24h)' : `quote $${Math.round(quoteUsd ?? 0)} (>24h)` };
    }
    if (noSwapFor24h === true) {
      return { outcome: 'died', reason: `quote $${Math.round(quoteUsd ?? 0)}, no swaps in 24h` };
    }
    if (noSwapFor24h === null) {
      return { outcome: 'unknown', reason: 'swap history unreadable' };
    }
  }
  if (isLaunchpad && ageSec < 86_400 && (quoteUsd === null || quoteUsd < 100)) {
    return { outcome: 'too_new', reason: 'new launch (<24h, low quote yet)' };
  }
  return { outcome: 'live', reason: quoteUsd !== null ? `quote $${Math.round(quoteUsd)}` : `liquidity $${Math.round(twoSidedUsd ?? 0)}` };
}

/** In-memory cache of finished (died) token fates — rechecked cheaply against fresh slot0 quoteUsd in every batch (M5). */
const deadFateCache = new Map<string, TokenFate>();
export function clearDeadFateCache() { deadFateCache.clear(); }

/**
 * Evaluates up to 50 earlier launches by a creator directly on chain using 1 Multicall3 extsload batch
 * plus bounded Swap log lookups for peak drop and median lifetime.
 */
export async function readCreatorTokenFates(
  entries: { token: string; block: number; launchpad: Launchpad; timestamp?: number }[],
  headBlock: number,
  headTs: number,
  opts: { budgetMs?: number; maxSwapChecks?: number } = {},
): Promise<TokenFate[]> {
  if (!entries.length) return [];
  const deadline = Date.now() + (opts.budgetMs ?? 4_000);
  const hypeInfo = await hypeUsdPrice();
  const hypeUsd = hypeInfo?.price ?? null;

  // Estimate timestamps using a real reference block ~24h back (never fixed 0.1s)
  const oldestBlock = Math.min(...entries.map((e) => e.block));
  const refBlock = Math.max(0, Math.min(oldestBlock, headBlock - 50_000));
  const refTs = await blockTimestamp(refBlock).catch(() => headTs - Math.round((headBlock - refBlock) * 0.13));

  const slice = entries.slice(0, 50);
  const out = new Map<string, TokenFate>();
  const batchItems = slice.map((entry) => ({ entry, key: launchpadPoolKey(entry.token, entry.launchpad) }));

  // M5 #4: read slot0 + liquidity for ALL entries in 1 batch so even cached dead tokens are rechecked if quote returns >= $100
  const calls = batchItems.flatMap(({ key }) => {
    const base = poolBaseSlot(key.poolId);
    return [
      { target: key.poolManager, callData: EXTSLOAD_SELECTOR + base.slice(2) },
      { target: key.poolManager, callData: EXTSLOAD_SELECTOR + addSlot(base, 3n).slice(2) },
    ];
  });
  let multicallFailed = false;
  let words: { success: boolean; returnData: string }[] = [];
  try {
    words = await multicall3(calls);
    if (!words.length || words.every((w) => !w?.success)) multicallFailed = true;
  } catch {
    multicallFailed = true;
  }

  if (multicallFailed) {
    // M3 / R1: if all extsload calls failed, mark readFailed so callers never treat RPC outage as a complete report
    for (const { entry } of batchItems) {
      const k = entry.token.toLowerCase();
      const cached = deadFateCache.get(k);
      if (cached) { out.set(k, cached); continue; }
      out.set(k, {
        token: entry.token, launchpad: entry.launchpad, createdBlock: entry.block,
        outcome: 'unknown', reason: 'pool state read failed', quoteUsd: null, twoSidedUsd: null, dropFromPeakPct: null, lifeMinutes: null, swaps: null,
        readFailed: true,
      });
    }
    return slice.map((e) => out.get(e.token.toLowerCase())!).filter(Boolean);
  }

  const maxSwap = opts.maxSwapChecks ?? 8;
  const needSwapCheck: { idx: number; entry: { token: string; block: number; launchpad: Launchpad; timestamp?: number }; key: ReturnType<typeof launchpadPoolKey>; s0: Slot0; quoteUsd: number | null; twoSidedUsd: number | null; ageSec: number; atFloor: boolean }[] = [];

  for (let i = 0; i < batchItems.length; i++) {
    const { entry, key } = batchItems[i];
    const k = entry.token.toLowerCase();
    const w0 = words[i * 2];
    const w1 = words[i * 2 + 1];
    const w0Valid = Boolean(w0?.success && w0.returnData && w0.returnData.length >= 66);
    const w1Valid = Boolean(w1?.success && w1.returnData && w1.returnData.length >= 66);
    const s0 = w0Valid ? decodeSlot0(w0.returnData) : null;
    const launchTs = interpolateBlockTs(entry.block, refBlock, refTs, headBlock, headTs);
    const ageSec = Math.max(0, headTs - launchTs);

    if (!w0Valid) {
      const cached = deadFateCache.get(k);
      if (cached) { out.set(k, cached); continue; }
      out.set(k, {
        token: entry.token, launchpad: entry.launchpad, createdBlock: entry.block,
        outcome: 'unknown', reason: 'pool state read failed',
        quoteUsd: null, twoSidedUsd: null, dropFromPeakPct: null, lifeMinutes: null, swaps: null,
        readFailed: true,
      });
      continue;
    }

    if (!s0) {
      const cached = deadFateCache.get(k);
      if (cached) { out.set(k, cached); continue; }
      out.set(k, {
        token: entry.token, launchpad: entry.launchpad, createdBlock: entry.block,
        outcome: 'unknown', reason: 'non-standard pool key',
        quoteUsd: null, twoSidedUsd: null, dropFromPeakPct: null, lifeMinutes: null, swaps: null,
      });
      continue;
    }

    if (!w1Valid) {
      const cached = deadFateCache.get(k);
      if (cached) { out.set(k, cached); continue; }
      out.set(k, {
        token: entry.token, launchpad: entry.launchpad, createdBlock: entry.block,
        outcome: 'unknown', reason: 'pool state read failed',
        quoteUsd: null, twoSidedUsd: null, dropFromPeakPct: null, lifeMinutes: null, swaps: null,
        readFailed: true,
      });
      continue;
    }

    const liq = decodeLiquidity(w1.returnData);

    // M4: when tick is in range, ALWAYS use current active `liq` (including 0n if pulled).
    // Only fall back to defaultLiquidity at the untouched launch edge where v4 stores liq === 0.
    const tu = key.tokenIs1 ? Math.max(key.defaultTickUpper, s0.tick) : key.defaultTickUpper;
    const tl = key.tokenIs1 ? key.defaultTickLower : Math.min(key.defaultTickLower, s0.tick);
    const inRange = s0.tick >= tl && s0.tick < tu;
    const atLaunchEdge = key.tokenIs1 ? s0.tick >= tu : s0.tick < tl;
    const L = inRange ? liq : (atLaunchEdge && liq === 0n ? key.defaultLiquidity : liq);

    const { amount0, amount1 } = amountsInRange(L, s0.sqrtPriceX96, tl, tu);
    const quoteHuman = (key.tokenIs1 ? amount0 : amount1) / 1e18;
    const tokHuman = (key.tokenIs1 ? amount1 : amount0) / 1e18;
    const priceInQuote = tokenPriceInQuote(s0.sqrtPriceX96, key.tokenIs1, 18, 18);
    const quoteUsd = hypeUsd !== null ? quoteHuman * hypeUsd : null;
    const twoSidedUsd = hypeUsd !== null ? (quoteHuman + tokHuman * priceInQuote) * hypeUsd : null;

    // M5 #4 & A5: recheck cached dead tokens — evict if quote returned >= $100, and for the
    // fixed newest `maxSwap` slots always fetch missing swap/life data (swaps === null) so median life is stable.
    const cached = deadFateCache.get(k);
    if (cached) {
      if (quoteUsd !== null && quoteUsd >= 100) {
        deadFateCache.delete(k);
      } else if (i < maxSwap && cached.swaps === null) {
        // Fall through to swap check below to fill missing life data for this newest-N token.
      } else {
        out.set(k, cached);
        continue;
      }
    }

    // Single-sided floor: liq === 0 OR real quote < $15
    const atFloor = liq === 0n || (quoteUsd !== null && quoteUsd < 15);
    needSwapCheck.push({ idx: i, entry, key, s0, quoteUsd, twoSidedUsd, ageSec, atFloor });
  }

  // A5: always probe swaps strictly for the same newest `maxSwap` earlier tokens (idx < maxSwap) —
  // never slide the window onto older tokens as deadFateCache warms up.
  const toProbe = needSwapCheck.filter((item) => item.idx < maxSwap);
  await Promise.all(
    toProbe.map(async (item) => {
      if (Date.now() > deadline) return;
      const { entry, key, s0, quoteUsd, twoSidedUsd, ageSec, atFloor } = item;
      let dropFromPeakPct: number | null = null;
      let lifeMinutes: number | null = null;
      let swapsCount: number | null = null;
      let noSwapFor24h: boolean | null = null; // M5 #2: never default to true before reading swaps
      let swapReadComplete = false;
      let swapReadFailed = false;

      const exactBlockTs = async (blk: number): Promise<number> =>
        blockTimestamp(blk).catch(() => interpolateBlockTs(blk, refBlock, refTs, headBlock, headTs));
      const parseLogTs = (raw?: string): number | null => {
        if (!raw) return null;
        const n = parseInt(raw, 16);
        return Number.isFinite(n) && n > 0 ? n : null;
      };
      const readSpanTs = async (lastSwapBlock: number, lastSwapLogTs: number | null): Promise<[number, number]> => {
        const launchTs = entry.timestamp ?? await exactBlockTs(entry.block);
        if (lastSwapLogTs !== null) return [launchTs, lastSwapLogTs];
        if (lastSwapBlock === entry.block) return [launchTs, launchTs];
        return [launchTs, await exactBlockTs(lastSwapBlock)];
      };

      try {
        const { logs, truncated } = await getLogs(
          { address: key.poolManager, topics: [SWAP_TOPIC, key.poolId], fromBlock: entry.block, toBlock: headBlock },
          { maxLogs: 2_000, chunk: FULL_RANGE, deadline },
        );
        if (truncated) {
          // M5 #1: busy token — do NOT claim a peak drop from truncated early logs; read the NEWEST swaps for lastSwapTs
          const newest = await getLogsBackward(
            { address: key.poolManager, topics: [SWAP_TOPIC, key.poolId] },
            { maxLogs: 200, chunk: FULL_RANGE, stopAt: entry.block, deadline },
          );
          let lastSwapBlock = entry.block;
          let lastSwapLogTs: number | null = null;
          for (const s of newest) {
            const sb = parseInt(s.blockNumber, 16);
            if (sb >= lastSwapBlock) {
              lastSwapBlock = sb;
              lastSwapLogTs = parseLogTs(s.blockTimestamp) ?? lastSwapLogTs;
            }
          }
          if (newest.length > 0) {
            const [launchTs, lastSwapTs] = await readSpanTs(lastSwapBlock, lastSwapLogTs);
            swapsCount = Math.max(logs.length, newest.length);
            noSwapFor24h = headTs - lastSwapTs >= 86_400;
            lifeMinutes = Math.max(1, Math.round(Math.max(0, lastSwapTs - launchTs) / 60));
            swapReadComplete = true;
          }
          // Note: if truncated due to deadline before newest could be read, swapReadComplete stays false
          // and swapsCount stays null so deadFateCache is NOT poisoned with a bogus swaps: 0.
        } else if (logs.length > 0) {
          let bestTick = s0.tick;
          let lastSwapBlock = entry.block;
          let lastSwapLogTs: number | null = null;
          for (const s of logs) {
            if (s.data.length < 2 + 64 * 5) continue;
            const t = Number(signed256(s.data.slice(2 + 64 * 4, 2 + 64 * 5)));
            if (key.tokenIs1 ? t < bestTick : t > bestTick) bestTick = t;
            const sb = parseInt(s.blockNumber, 16);
            if (sb >= lastSwapBlock) {
              lastSwapBlock = sb;
              lastSwapLogTs = parseLogTs(s.blockTimestamp) ?? lastSwapLogTs;
            }
          }
          const peakPrice = key.tokenIs1 ? Math.pow(1.0001, -bestTick) : Math.pow(1.0001, bestTick);
          const curPrice = key.tokenIs1 ? Math.pow(1.0001, -s0.tick) : Math.pow(1.0001, s0.tick);
          if (peakPrice > 0) dropFromPeakPct = Math.max(0, Math.min(100, (1 - curPrice / peakPrice) * 100));
          const [launchTs, lastSwapTs] = await readSpanTs(lastSwapBlock, lastSwapLogTs);
          swapsCount = logs.length;
          noSwapFor24h = headTs - lastSwapTs >= 86_400;
          lifeMinutes = Math.max(1, Math.round(Math.max(0, lastSwapTs - launchTs) / 60));
          swapReadComplete = true;
        } else {
          // 0 swaps confirmed across full range
          swapsCount = 0;
          noSwapFor24h = ageSec >= 86_400;
          swapReadComplete = true;
        }
      } catch {
        // M5 #2: failed swap read leaves noSwapFor24h = null (unknown), NEVER true
        noSwapFor24h = null;
        dropFromPeakPct = null;
        swapsCount = null;
        swapReadFailed = true;
      }

      const { outcome, reason } = evaluateTokenFate({
        isLaunchpad: true,
        ageSec,
        quoteUsd,
        twoSidedUsd,
        dropFromPeakPct,
        noSwapFor24h,
        atLaunchFloor: atFloor,
      });
      const fate: TokenFate = {
        token: entry.token, launchpad: entry.launchpad, createdBlock: entry.block,
        outcome, reason, quoteUsd, twoSidedUsd, dropFromPeakPct, lifeMinutes, swaps: swapsCount,
        ...(outcome === 'unknown' && (swapReadFailed || (quoteUsd === null && twoSidedUsd === null)) ? { readFailed: true } : {}),
      };
      out.set(entry.token.toLowerCase(), fate);
      // M5 #4 & A5: for the newest `maxSwap` slots, only cache dead fates once swaps have been completely read
      if (outcome === 'died' && swapReadComplete) {
        if (deadFateCache.size > 10_000) deadFateCache.clear();
        deadFateCache.set(entry.token.toLowerCase(), fate);
      }
    }),
  );

  // Remaining items beyond maxSwapChecks (or skipped past deadline): evaluate strictly from extsload state (M5 #3: noSwapFor24h = null, never assert unverified swap silence)
  for (const item of needSwapCheck) {
    const k = item.entry.token.toLowerCase();
    if (out.has(k)) continue;
    const { entry, quoteUsd, twoSidedUsd, ageSec, atFloor } = item;
    const { outcome, reason } = evaluateTokenFate({
      isLaunchpad: true,
      ageSec,
      quoteUsd,
      twoSidedUsd,
      dropFromPeakPct: null,
      noSwapFor24h: null,
      atLaunchFloor: atFloor,
    });
    const fate: TokenFate = {
      token: entry.token, launchpad: entry.launchpad, createdBlock: entry.block,
      outcome, reason, quoteUsd, twoSidedUsd, dropFromPeakPct: null, lifeMinutes: null, swaps: null,
      ...(outcome === 'unknown' && quoteUsd === null && twoSidedUsd === null ? { readFailed: true } : {}),
    };
    out.set(k, fate);
    if (item.idx >= maxSwap && outcome === 'died' && atFloor && quoteUsd !== null && ageSec >= 86_400) {
      if (deadFateCache.size > 10_000) deadFateCache.clear();
      deadFateCache.set(k, fate);
    }
  }

  return slice.map((e) => out.get(e.token.toLowerCase())!).filter(Boolean);
}
