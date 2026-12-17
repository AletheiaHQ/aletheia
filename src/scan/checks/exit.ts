// Stage 1 B2: Exit simulator (pinned-block 3-size sell quotes + dual-direction holder transfer check).
import type { CheckResult, ExitSimulation, ExitSizeQuote, Level, TokenInfo } from '../../lib/types';
import { EXIT, usd } from '../config';
import { LAUNCHPADS, BURN_ADDRESSES } from '../../chain/launchpads';
import {
  SHARED_POOL_MANAGER,
  ELEOS_POOL_MANAGER,
  SWAP_TOPIC,
  quoteLabel,
  quoteUsdPrice,
  readOnChainMarketResult,
  type OnChainMarket,
  type OnChainMarketResult,
} from '../../chain/poolState';
import {
  poolKeyFromToken,
  encodeSellQuoteCall,
  decodeQuoteUint256,
  floatToWei,
  expectedZeroFeeOutRaw,
  classifyRevert,
  extractRevertData,
  isRevertError,
  quoteControlPool,
  type PoolKey,
} from '../../chain/quote';
import { blockNumber, blockTimestamp, ethCallTx, getCode, getLogs, FULL_RANGE } from '../../chain/rpc';
import { multicall3 } from '../../chain/multicall';
import { pad32 } from '../../lib/address';

/** Deterministic normal unused EOA address (never burn/precompile) for wallet-to-wallet transfer simulation. */
export const FRESH_TRANSFER_RECEIVER = '0x7f1a0e9b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f';

const BURN_SET = new Set(BURN_ADDRESSES.map((a) => a.toLowerCase()));
const HEX_ADDR = /^0x[0-9a-f]{40}$/i;

function encodeBalanceOf(holder: string): string {
  return '0x70a08231' + pad32(holder).slice(2);
}

function encodeTransfer(to: string, amount: bigint): string {
  return '0xa9059cbb' + pad32(to).slice(2) + amount.toString(16).padStart(64, '0');
}

function decodeBoolOrEmpty(hex: string): boolean {
  if (!hex || hex === '0x') return true; // non-standard ERC-20 (e.g. USDT) returns empty on success
  if (hex.length < 66) return false;
  try {
    return BigInt(hex.slice(0, 66)) !== 0n;
  } catch {
    return false;
  }
}

export interface TransferCheckResult {
  blocked: boolean | null;
  testedCount: number;
  passedCount: number;
  revertedCount: number;
  rpcFailed: boolean;
}

/**
 * Letter 11 §4, Letter 13 §4 #4, and Letter 21 C1:
 * Reads real holder balances at `block`, then simulates ERC-20 `transfer` from up to 3 real EOA holders
 * in parallel BOTH to `poolManager` (sell direction) AND to a fresh normal EOA address.
 * Never stops after the first passing holder so an allow-listed insider cannot hide a block on others.
 * Transport / RPC errors count as neither passed nor reverted.
 */
export async function checkHolderTransfers(
  tokenAddress: string,
  poolManager: string,
  candidates: string[],
  block: number,
  opts: { rpcCall?: (method: string, params: unknown[]) => Promise<string> } = {},
): Promise<TransferCheckResult> {
  const blkTag = '0x' + block.toString(16);
  const callMethod = async (method: string, params: unknown[]): Promise<string> => {
    if (opts.rpcCall) return opts.rpcCall(method, params);
    if (method === 'eth_getCode') return getCode(String(params[0]));
    if (method === 'eth_call') {
      const tx = params[0] as { from?: string; to: string; data: string };
      return ethCallTx(tx, String(params[1] ?? blkTag), { retries: 1, timeoutMs: 4_000 });
    }
    throw new Error(`Unsupported method ${method}`);
  };

  const uniqueValid: string[] = [];
  const seen = new Set<string>();
  for (const raw of candidates) {
    const h = raw.toLowerCase();
    if (!HEX_ADDR.test(h) || BURN_SET.has(h) || seen.has(h)) continue;
    seen.add(h);
    uniqueValid.push(h);
  }

  let errorCount = 0;
  const eligible: { holder: string; bal: bigint }[] = [];

  if (!opts.rpcCall && uniqueValid.length > 0) {
    // G2 optimization: read balanceOf for ALL candidates in ONE Multicall3 call instead of 2*N separate RPC calls,
    // then run eth_getCode ONLY on candidates with bal > 0n until 3 real EOAs are found.
    let nonZero: { holder: string; bal: bigint }[] = [];
    try {
      const mc = await multicall3(
        uniqueValid.map((holder) => ({ target: tokenAddress, callData: encodeBalanceOf(holder) })),
        30,
        block,
      );
      for (let i = 0; i < uniqueValid.length; i++) {
        const r = mc[i];
        if (!r?.success || !r.returnData || r.returnData.length < 66) continue;
        const bal = BigInt(r.returnData.slice(0, 66));
        if (bal > 0n) nonZero.push({ holder: uniqueValid[i], bal });
      }
    } catch {
      errorCount++;
    }
    for (let i = 0; i < nonZero.length && eligible.length < 3; i += 3) {
      const batch = nonZero.slice(i, i + 3);
      const checked = await Promise.all(
        batch.map(async ({ holder, bal }) => {
          try {
            const code = await callMethod('eth_getCode', [holder, 'latest']);
            if (code && code !== '0x' && code !== '0x0') return { kind: 'skip' as const };
            return { kind: 'ok' as const, holder, bal };
          } catch {
            return { kind: 'error' as const };
          }
        }),
      );
      for (const c of checked) {
        if (c.kind === 'error') errorCount++;
        else if (c.kind === 'ok' && eligible.length < 3) eligible.push({ holder: c.holder, bal: c.bal });
      }
    }
  } else {
    // Probe candidates in parallel batches of 3 until we have up to 3 real EOA holders with non-zero balance
    for (let i = 0; i < uniqueValid.length && eligible.length < 3; i += 3) {
      const batch = uniqueValid.slice(i, i + 3);
      const checked = await Promise.all(
        batch.map(async (holder) => {
          try {
            const [code, balHex] = await Promise.all([
              callMethod('eth_getCode', [holder, 'latest']),
              callMethod('eth_call', [{ to: tokenAddress, data: encodeBalanceOf(holder) }, blkTag]),
            ]);
            if (code && code !== '0x' && code !== '0x0') return { kind: 'skip' as const };
            if (!balHex || balHex === '0x' || balHex.length < 66) return { kind: 'skip' as const };
            const bal = BigInt(balHex.slice(0, 66));
            return bal > 0n ? { kind: 'ok' as const, holder, bal } : { kind: 'skip' as const };
          } catch {
            return { kind: 'error' as const };
          }
        }),
      );
      for (const c of checked) {
        if (c.kind === 'error') errorCount++;
        else if (c.kind === 'ok' && eligible.length < 3) eligible.push({ holder: c.holder, bal: c.bal });
      }
    }
  }

  if (!eligible.length) {
    return { blocked: null, testedCount: 0, passedCount: 0, revertedCount: 0, rpcFailed: errorCount > 0 };
  }

  // Test ALL picked holders (up to 3) in parallel in BOTH directions (to poolManager and to fresh EOA)
  const testOne = async (holder: string, to: string, amt: bigint): Promise<'ok' | 'revert' | 'error'> => {
    try {
      const res = await callMethod('eth_call', [{ from: holder, to: tokenAddress, data: encodeTransfer(to, amt) }, blkTag]);
      return decodeBoolOrEmpty(res) ? 'ok' : 'revert';
    } catch (e) {
      return isRevertError(e) ? 'revert' : 'error';
    }
  };

  const outcomes = await Promise.all(
    eligible.map(async ({ holder, bal }) => {
      const amt = bal >= 100n ? bal / 100n : 1n;
      const [toPm, toFresh] = await Promise.all([
        testOne(holder, poolManager, amt),
        testOne(holder, FRESH_TRANSFER_RECEIVER, amt),
      ]);
      if (toPm === 'error' || toFresh === 'error') return 'error' as const;
      return toPm === 'ok' && toFresh === 'ok' ? ('pass' as const) : ('revert' as const);
    }),
  );

  let passedCount = 0;
  let revertedCount = 0;
  for (const o of outcomes) {
    if (o === 'pass') passedCount++;
    else if (o === 'revert') revertedCount++;
    else errorCount++;
  }
  const testedCount = passedCount + revertedCount;

  if (passedCount === 0 && revertedCount >= 2) {
    return { blocked: true, testedCount, passedCount, revertedCount, rpcFailed: false };
  }
  if (testedCount === 0) {
    return { blocked: null, testedCount: 0, passedCount: 0, revertedCount: 0, rpcFailed: errorCount > 0 };
  }
  return { blocked: false, testedCount, passedCount, revertedCount, rpcFailed: false };
}

export function exitSizeStatusText(status: ExitSizeQuote['status']): string {
  if (status === 'exceeds_pool') return 'exceeds pool';
  if (status === 'contract_revert') return 'sell reverts';
  if (status === 'error') return 'not read';
  return 'quoted';
}

export function formatExitUsd(n: number): string {
  if (!Number.isFinite(n)) return '—';
  if (n < 1) return '$' + n.toFixed(2);
  if (n < 100) return '$' + (Math.round(n * 10) / 10).toString();
  return usd(n);
}

function formatPct(n: number): string {
  const r = Math.round(n * 10) / 10;
  return `${Number.isInteger(r) ? r.toFixed(0) : r.toFixed(1)}%`;
}

function blockEvidence(sim: ExitSimulation): string {
  if (sim.simulatedBlock !== null) {
    return `Simulated at block #${sim.simulatedBlock.toLocaleString('en-US')}. Real results change with every trade.`;
  }
  return 'Simulated on chain. Real results change with every trade.';
}

/**
 * Converts an ExitSimulation into the Exit CheckResult following every rule in
 * §8.2, Letter 11 §4, Letter 13 §4 (#2-#6), and Letter 17 §3 (#2-#4).
 */
export function scoreExit(sim: ExitSimulation): CheckResult {
  if (sim.state === 'cannot_sell') {
    const evidence = [
      'Sell simulation reverted on every size that fits the pool.',
      ...(sim.confirmedBlock2 && sim.simulatedBlock
        ? [`Confirmed across two blocks (#${sim.simulatedBlock} and #${sim.confirmedBlock2}) while a control pool on the same manager quoted normally.`]
        : []),
      ...(sim.transferTaxUnmeasured ? ['Token code is non-standard: token transfer tax not measured.'] : []),
      blockEvidence(sim),
    ];
    return { id: 'exit', level: 'high', value: 'cannot sell: the sell simulation reverts', evidence };
  }

  if (sim.state === 'transfers_blocked') {
    const evidence = [
      `${sim.transferRevertedCount ?? 2} of ${sim.transferTestedCount ?? 2} real holders reverted on simulated ERC-20 transfer (checked both to the pool manager and to a fresh wallet).`,
      ...(sim.transferTaxUnmeasured ? ['Token code is non-standard: token transfer tax not measured.'] : []),
      blockEvidence(sim),
    ];
    return { id: 'exit', level: 'high', value: 'transfers blocked: holder transfers revert', evidence };
  }

  if (sim.state === 'pool_empty') {
    const evidence = [
      'Pool had trades before and now holds under $1 of real quote liquidity.',
      ...(sim.transferTaxUnmeasured ? ['Token code is non-standard: token transfer tax not measured.'] : []),
      blockEvidence(sim),
    ];
    return { id: 'exit', level: 'high', value: 'pool is empty, nothing left to sell into', evidence };
  }

  if (sim.state === 'no_buyers') {
    const evidence = [
      'No swaps recorded in this pool yet and real quote liquidity is under $1.',
      blockEvidence(sim),
    ];
    return { id: 'exit', level: 'unknown', value: 'no buyers yet, nothing to sell into', evidence };
  }

  if (sim.state === 'unsupported') {
    return {
      id: 'exit',
      level: 'unknown',
      value: 'exit not simulated · pool type not supported',
      evidence: [sim.reason ? `Exit simulator skipped: ${sim.reason}.` : 'No verified quote path for this pool type.'],
    };
  }

  if (sim.state === 'failed') {
    return {
      id: 'exit',
      level: 'unknown',
      value: `exit not simulated · ${sim.reason ?? 'RPC error'}`,
      evidence: [`Could not complete the simulated sell (${sim.reason ?? 'RPC error'}).`],
      incomplete: true,
    };
  }

  // state === 'quoted'
  const rev = sim.transferRevertedCount ?? 0;
  const tested = sim.transferTestedCount ?? (sim.transferPassedCount !== undefined ? sim.transferPassedCount + rev : 0);
  const pass = sim.transferPassedCount ?? (tested > 0 ? Math.max(0, tested - rev) : 0);

  if (pass === 0 && rev >= 2) {
    const evidence = [
      `${rev} of ${rev} real holders reverted on simulated ERC-20 transfer (checked both to the pool manager and to a fresh wallet).`,
      ...(sim.transferTaxUnmeasured ? ['Token code is non-standard: token transfer tax not measured.'] : []),
      blockEvidence(sim),
    ];
    return { id: 'exit', level: 'high', value: 'transfers blocked: holder transfers revert', evidence };
  }

  const s50 = sim.sizes.find((s) => s.usdIn === 50);
  const s500 = sim.sizes.find((s) => s.usdIn === 500);
  const s5000 = sim.sizes.find((s) => s.usdIn === 5000);
  const quoted = sim.sizes.filter((s) => s.status === 'quoted' && s.usdOut !== null);
  const hasRpcError = sim.probeError === true || sim.sizes.some((s) => s.status === 'error');
  const largerReverted = s50?.status === 'quoted'
    ? [s500, s5000].find((s) => s?.status === 'contract_revert')
    : undefined;

  let level: Level = 'low';
  if (sim.feePct !== null && sim.feePct > EXIT.feeHighPct) {
    level = 'high';
  } else if (sim.feePct !== null && sim.feePct >= EXIT.feeCautionPct) {
    level = 'caution';
  }
  // C3: unknown fee cannot be low
  if (sim.feePct === null) {
    if (level === 'low') level = 'caution';
  }
  // Letter 13 §4 #5: low requires $500 quoted with impact <= 30% and fee < 3%; if $50 or $500 does not fit -> at least caution.
  if (!s50 || s50.status !== 'quoted' || !s500 || s500.status !== 'quoted') {
    if (level === 'low') level = 'caution';
  }
  if (s500?.status === 'quoted' && s500.impactPct !== null && s500.impactPct > EXIT.impact500CautionPct) {
    if (level === 'low') level = 'caution';
  }
  // C2: $50 works while a larger fitting size reverts -> at least caution (max-sell limit signal)
  if (largerReverted) {
    if (level === 'low') level = 'caution';
  }
  // C1: any single or partial holder transfer revert -> at least caution
  if (rev >= 1) {
    if (level === 'low') level = 'caution';
  }

  const sizeParts = [s50, s500, s5000].filter((s): s is ExitSizeQuote => Boolean(s));
  const outList = sizeParts.map((s) => (s.status === 'quoted' && s.usdOut !== null ? formatExitUsd(s.usdOut) : exitSizeStatusText(s.status)));
  const feeStr = sim.feePct !== null ? `fee ${formatPct(sim.feePct)}` : 'fee not measured';
  const largestQuoted = quoted[quoted.length - 1] ?? null;
  const maxSellNote = largerReverted
    ? `sells of $${largerReverted.usdIn.toLocaleString('en-US')} revert while $50 works`
    : null;
  const transferWarn =
    pass >= 1 && rev >= 1
      ? `${rev} of ${pass + rev} tested holders could not transfer`
      : pass === 0 && rev === 1
        ? 'the one holder tested could not transfer'
        : null;

  const valueBits: string[] = [];
  if (quoted.length === 0) {
    if (sizeParts.some((s) => s.status === 'error')) valueBits.push('not read');
    else if (sizeParts.some((s) => s.status === 'contract_revert')) valueBits.push('sell reverts');
    else valueBits.push('pool under $50');
    valueBits.push(feeStr);
  } else if (s50?.status === 'quoted' && s500?.status === 'quoted') {
    valueBits.push(`$50→${formatExitUsd(s50.usdOut!)}`, `$500→${formatExitUsd(s500.usdOut!)}`, feeStr);
    if (maxSellNote) valueBits.push(maxSellNote);
    else if (s5000?.status === 'error') valueBits.push('$5,000 not read');
  } else {
    const first = quoted[0];
    valueBits.push(`$${first.usdIn}→${formatExitUsd(first.usdOut!)}`, feeStr);
    if (maxSellNote) {
      valueBits.push(maxSellNote);
    } else if (s500 && s500.status !== 'quoted') {
      valueBits.push(`$500 ${exitSizeStatusText(s500.status)}`);
    }
    if (s5000?.status === 'error' && s500?.status !== 'error') {
      valueBits.push('$5,000 not read');
    }
  }
  if (transferWarn) valueBits.push(transferWarn);
  const value = valueBits.join(' · ');

  const impactLabel = sim.feePct === null ? 'price impact and fees' : 'price impact';
  const summaryLine =
    `Selling $50 / $500 / $5,000 returns about ${outList.join(' / ')}` +
    (sim.feePct !== null ? ` · fees ${formatPct(sim.feePct)}` : ' · fee not measured') +
    (largestQuoted && largestQuoted.impactPct !== null
      ? ` · ${impactLabel} ${formatPct(largestQuoted.impactPct)} on $${largestQuoted.usdIn.toLocaleString('en-US')}.`
      : '.');

  const evidence = [summaryLine];
  if (maxSellNote) {
    evidence.push(`Sells of $${largerReverted!.usdIn.toLocaleString('en-US')} revert while $50 works (possible max-sell limit).`);
  }
  if (sim.confirmedBlock2 && sim.simulatedBlock) {
    evidence.push(`Near-zero quote confirmed across blocks #${sim.simulatedBlock} and #${sim.confirmedBlock2} with control pool verified.`);
  }
  // C1 exact 5-row transfer result table
  if (pass >= 1 && rev === 0) {
    evidence.push('Simulated ERC-20 transfer from a real holder succeeded to both the pool manager and a fresh wallet.');
  } else if (pass >= 1 && rev >= 1) {
    evidence.push(`${rev} of ${pass + rev} tested holders could not transfer.`);
  } else if (pass === 0 && rev === 1) {
    evidence.push('The one holder tested could not transfer.');
  } else {
    evidence.push('No holder transfer could be tested.');
  }
  if (sim.transferTaxUnmeasured) {
    evidence.push('Token code is non-standard: token transfer tax not measured.');
  }
  evidence.push(blockEvidence(sim));

  return { id: 'exit', level, value, evidence, ...(hasRpcError ? { incomplete: true } : {}) };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function filterHolderCandidates(token: TokenInfo, raw: string[]): string[] {
  const ex = new Set<string>(BURN_ADDRESSES.map((a) => a.toLowerCase()));
  if (token.poolManager) ex.add(token.poolManager.toLowerCase());
  if (token.hook) ex.add(token.hook.toLowerCase());
  if (token.creator) ex.add(token.creator.toLowerCase());
  if (token.launchpad) {
    const lp = LAUNCHPADS[token.launchpad];
    ex.add(lp.poolManager.toLowerCase());
    ex.add(lp.hook.toLowerCase());
    ex.add(lp.launcher.toLowerCase());
  }
  return raw
    .map((a) => a.toLowerCase())
    .filter((a) => HEX_ADDR.test(a) && !ex.has(a));
}

async function detectPriorTrades(
  token: TokenInfo,
  key: PoolKey,
  market: OnChainMarket,
  blk: number,
  hasPriorTradesP?: Promise<boolean | null>,
): Promise<boolean | null> {
  if (hasPriorTradesP) {
    const known = await hasPriorTradesP.catch(() => null);
    if (known === true) return true;
  }
  // If tick moved away from initTick, swaps definitely happened
  if (token.initTick !== null && token.initTick !== undefined && market.tick !== token.initTick) {
    return true;
  }
  if (!token.poolId) return null;
  try {
    const from = token.createdBlock ?? 0;
    const { logs } = await getLogs(
      { address: key.poolManager, topics: [SWAP_TOPIC, token.poolId], fromBlock: from, toBlock: blk },
      { maxLogs: 1, chunk: FULL_RANGE, deadline: Date.now() + 2_500 },
    );
    return logs.length > 0;
  } catch {
    return null;
  }
}

export interface RunExitOptions {
  supply?: bigint | null;
  decimals?: number;
  /** Pinned fresh block; if omitted, fetches fresh blockNumber(). */
  freshBlock?: number;
  /** Pre-fetched market result read at `freshBlock` (avoids duplicate slot0/liquidity multicall during full scan). */
  marketAtBlock?: Promise<OnChainMarketResult>;
  /** True if swaps were already seen in launch block (from firstBlock check, 0 extra RPC). */
  hasPriorTrades?: Promise<boolean | null>;
  /** Real holder addresses sorted by balance (from Holders check) for dual-direction transfer check. */
  candidateHolders?: Promise<string[]>;
  /** False when token code is not the launchpad standard template -> adds "token transfer tax not measured". */
  isStandardToken?: Promise<boolean | null>;
  /** True when findLaunch threw an RPC error rather than cleanly finding no launchpad pool (C4). */
  launchLookupFailed?: boolean;
  /** Optional wall-clock deadline ms so Exit never holds up the 15 s scan budget. */
  deadlineMs?: number;
}

/**
 * Runs the full Exit simulation for a token at ONE fresh pinned block (slot0 + liquidity + 3 quotes + fee probe + holder transfer check).
 */
export async function runExit(
  token: TokenInfo,
  opts: RunExitOptions = {},
): Promise<{ check: CheckResult; exit: ExitSimulation }> {
  const simulatedAt = Date.now();
  if (opts.launchLookupFailed) {
    const exit: ExitSimulation = {
      state: 'failed',
      sizes: [],
      feePct: null,
      maxImpactPct: null,
      transferBlocked: null,
      simulatedBlock: null,
      simulatedBlockTs: null,
      simulatedAt,
      reason: 'launch lookup failed',
    };
    return { check: scoreExit(exit), exit };
  }
  const key = poolKeyFromToken(token);
  if (!key || !token.poolId) {
    const exit: ExitSimulation = {
      state: 'unsupported',
      sizes: [],
      feePct: null,
      maxImpactPct: null,
      transferBlocked: null,
      simulatedBlock: null,
      simulatedBlockTs: null,
      simulatedAt,
      reason: 'pool type not supported',
    };
    return { check: scoreExit(exit), exit };
  }

  const pm = key.poolManager.toLowerCase();
  if (pm !== SHARED_POOL_MANAGER && pm !== ELEOS_POOL_MANAGER) {
    const exit: ExitSimulation = {
      state: 'unsupported',
      sizes: [],
      feePct: null,
      maxImpactPct: null,
      transferBlocked: null,
      simulatedBlock: null,
      simulatedBlockTs: null,
      simulatedAt,
      reason: 'pool type not supported',
    };
    return { check: scoreExit(exit), exit };
  }
  if (pm === ELEOS_POOL_MANAGER && key.currency1 !== token.address.toLowerCase()) {
    const exit: ExitSimulation = {
      state: 'unsupported',
      sizes: [],
      feePct: null,
      maxImpactPct: null,
      transferBlocked: null,
      simulatedBlock: null,
      simulatedBlockTs: null,
      simulatedAt,
      reason: 'pool type not supported',
    };
    return { check: scoreExit(exit), exit };
  }

  const tokDec = opts.decimals ?? token.decimals ?? 18;
  const supply = opts.supply ?? (token.supply ? BigInt(token.supply) : null);
  const deadlineMs = opts.deadlineMs ?? simulatedAt + 11_000;

  let blk: number;
  try {
    blk = opts.freshBlock ?? (await blockNumber());
  } catch {
    const exit: ExitSimulation = {
      state: 'failed',
      sizes: [],
      feePct: null,
      maxImpactPct: null,
      transferBlocked: null,
      simulatedBlock: null,
      simulatedBlockTs: null,
      simulatedAt,
      reason: 'RPC unavailable',
    };
    return { check: scoreExit(exit), exit };
  }

  const marketP = opts.marketAtBlock ?? readOnChainMarketResult(token.address, {
    poolId: token.poolId,
    poolManager: key.poolManager,
    currency0: key.currency0,
    currency1: key.currency1,
    launchpad: token.launchpad,
    initTick: token.initTick ?? null,
    initTxHash: token.initTxHash ?? null,
  }, { supply, decimals: tokDec, block: blk });

  const [mktRes, blkTs, isStd] = await Promise.all([
    marketP.catch((): OnChainMarketResult => ({ status: 'failed', reason: 'pool state read failed' })),
    blockTimestamp(blk).catch(() => null),
    opts.isStandardToken ? opts.isStandardToken.catch(() => null) : Promise.resolve(null),
  ]);
  const transferTaxUnmeasured = isStd === false;

  if (mktRes.status === 'no_pool') {
    const exit: ExitSimulation = {
      state: 'unsupported',
      sizes: [],
      feePct: null,
      maxImpactPct: null,
      transferBlocked: null,
      transferTaxUnmeasured,
      simulatedBlock: blk,
      simulatedBlockTs: blkTs,
      simulatedAt: Date.now(),
      reason: 'pool not initialized',
    };
    return { check: scoreExit(exit), exit };
  }
  if (mktRes.status === 'failed') {
    const exit: ExitSimulation = {
      state: 'failed',
      sizes: [],
      feePct: null,
      maxImpactPct: null,
      transferBlocked: null,
      transferTaxUnmeasured,
      simulatedBlock: blk,
      simulatedBlockTs: blkTs,
      simulatedAt: Date.now(),
      reason: mktRes.reason,
    };
    return { check: scoreExit(exit), exit };
  }

  const market = mktRes.market;
  if (market.priceUsd === null || market.priceUsd <= 0 || market.quoteLiquidityUsd === null) {
    const exit: ExitSimulation = {
      state: 'failed',
      sizes: [],
      feePct: null,
      maxImpactPct: null,
      transferBlocked: null,
      transferTaxUnmeasured,
      simulatedBlock: blk,
      simulatedBlockTs: blkTs,
      simulatedAt: Date.now(),
      reason: 'USD price unavailable',
    };
    return { check: scoreExit(exit), exit };
  }

  const runTransferCheck = async (): Promise<TransferCheckResult> => {
    if (!opts.candidateHolders || Date.now() > deadlineMs - 1_000) {
      return { blocked: null, testedCount: 0, passedCount: 0, revertedCount: 0, rpcFailed: false };
    }
    const maxCandWait = deadlineMs - simulatedAt > 15_000 ? 12_000 : 6_500;
    const remaining = Math.max(200, Math.min(maxCandWait, deadlineMs - Date.now() - 2_000));
    const rawHolders = await Promise.race([
      opts.candidateHolders.catch(() => [] as string[]),
      sleep(remaining).then(() => [] as string[]),
    ]);
    const filtered = filterHolderCandidates(token, rawHolders);
    if (!filtered.length) return { blocked: null, testedCount: 0, passedCount: 0, revertedCount: 0, rpcFailed: false };
    return checkHolderTransfers(token.address, key.poolManager, filtered.slice(0, 20), blk);
  };

  // Letter 17 §3 #3: Never hide a drained pool! Separate drained (had trades -> HIGH) from never-traded (unknown).
  if (market.quoteLiquidityUsd < EXIT.minQuoteUsd) {
    const [hadTrades, transferRes] = await Promise.all([
      detectPriorTrades(token, key, market, blk, opts.hasPriorTrades),
      runTransferCheck(),
    ]);
    if (transferRes.blocked === true) {
      const exit: ExitSimulation = {
        state: 'transfers_blocked',
        sizes: [],
        feePct: null,
        maxImpactPct: null,
        transferBlocked: true,
        transferTestedCount: transferRes.testedCount,
        transferPassedCount: transferRes.passedCount,
        transferRevertedCount: transferRes.revertedCount,
        transferTaxUnmeasured,
        simulatedBlock: blk,
        simulatedBlockTs: blkTs,
        simulatedAt: Date.now(),
      };
      return { check: scoreExit(exit), exit };
    }
    if (hadTrades === true) {
      const exit: ExitSimulation = {
        state: 'pool_empty',
        sizes: [],
        feePct: null,
        maxImpactPct: null,
        transferBlocked: transferRes.blocked,
        transferTestedCount: transferRes.testedCount,
        transferPassedCount: transferRes.passedCount,
        transferRevertedCount: transferRes.revertedCount,
        transferTaxUnmeasured,
        simulatedBlock: blk,
        simulatedBlockTs: blkTs,
        simulatedAt: Date.now(),
      };
      return { check: scoreExit(exit), exit };
    }
    if (hadTrades === null) {
      const exit: ExitSimulation = {
        state: 'failed',
        sizes: [],
        feePct: null,
        maxImpactPct: null,
        transferBlocked: transferRes.blocked,
        transferTestedCount: transferRes.testedCount,
        transferPassedCount: transferRes.passedCount,
        transferRevertedCount: transferRes.revertedCount,
        transferTaxUnmeasured,
        simulatedBlock: blk,
        simulatedBlockTs: blkTs,
        simulatedAt: Date.now(),
        reason: 'trade history unreadable',
      };
      return { check: scoreExit(exit), exit };
    }
    const exit: ExitSimulation = {
      state: 'no_buyers',
      sizes: [],
      feePct: null,
      maxImpactPct: null,
      transferBlocked: transferRes.blocked,
      transferTestedCount: transferRes.testedCount,
      transferPassedCount: transferRes.passedCount,
      transferRevertedCount: transferRes.revertedCount,
      transferTaxUnmeasured,
      simulatedBlock: blk,
      simulatedBlockTs: blkTs,
      simulatedAt: Date.now(),
    };
    return { check: scoreExit(exit), exit };
  }

  const quoteAddr = market.tokenIs1 ? market.currency0 : market.currency1;
  const qMeta = quoteLabel(quoteAddr);
  const qUsdInfo = await quoteUsdPrice(quoteAddr);
  if (!qUsdInfo) {
    const exit: ExitSimulation = {
      state: 'failed',
      sizes: [],
      feePct: null,
      maxImpactPct: null,
      transferBlocked: null,
      transferTaxUnmeasured,
      simulatedBlock: blk,
      simulatedBlockTs: blkTs,
      simulatedAt: Date.now(),
      reason: 'quote USD price unavailable',
    };
    return { check: scoreExit(exit), exit };
  }

  // Build calls for tiny fee probe + the 3 standard sizes that fit the pool
  interface PlannedQuote {
    kind: 'probe' | 'size';
    usdIn: number;
    amountIn: bigint;
    call: { to: string; data: string };
  }
  const planned: PlannedQuote[] = [];
  const sizesOut: ExitSizeQuote[] = [];

  const probeUsd = Math.min(1, Math.max(0.05, market.quoteLiquidityUsd * 0.001));
  const probeIn = floatToWei(probeUsd / market.priceUsd, tokDec);
  const probeCall = probeIn > 0n && (!supply || probeIn <= supply) ? encodeSellQuoteCall(key, token.address, probeIn) : null;
  if (probeCall) planned.push({ kind: 'probe', usdIn: probeUsd, amountIn: probeIn, call: probeCall });

  for (const usdIn of EXIT.sizesUsd) {
    if (usdIn > market.quoteLiquidityUsd * 0.999) {
      sizesOut.push({ usdIn, status: 'exceeds_pool', usdOut: null, impactPct: null, reason: 'more than this pool can pay' });
      continue;
    }
    const amountIn = floatToWei(usdIn / market.priceUsd, tokDec);
    if (amountIn <= 0n || (supply && supply > 0n && amountIn > supply)) {
      sizesOut.push({ usdIn, status: 'exceeds_pool', usdOut: null, impactPct: null, reason: 'more than circulating supply' });
      continue;
    }
    const call = encodeSellQuoteCall(key, token.address, amountIn);
    if (!call) {
      sizesOut.push({ usdIn, status: 'exceeds_pool', usdOut: null, impactPct: null, reason: 'more than this pool can pay' });
      continue;
    }
    planned.push({ kind: 'size', usdIn, amountIn, call });
    sizesOut.push({ usdIn, status: 'error', usdOut: null, impactPct: null, tokensIn: amountIn.toString() });
  }

  // Execute all planned quotes at ONE pinned block via Multicall3 (1 RPC call) + transfer check in parallel!
  const transferP = runTransferCheck();
  type QuoteOutcome = { ok: true; outRaw: bigint } | { ok: false; revertData: string | null; isRevert: boolean; reason: string };

  const runBatchAtBlock = async (items: PlannedQuote[], targetBlock: number): Promise<QuoteOutcome[]> => {
    if (!items.length) return [];
    const outcomes: QuoteOutcome[] = new Array(items.length);
    try {
      const mc = await multicall3(items.map((p) => ({ target: p.call.to, callData: p.call.data })), 20, targetBlock);
      const fallbackIdxs: number[] = [];
      for (let i = 0; i < items.length; i++) {
        const r = mc[i];
        if (r?.success) {
          const outRaw = decodeQuoteUint256(r.returnData);
          if (outRaw !== null) {
            outcomes[i] = { ok: true, outRaw };
            continue;
          }
        }
        if (r && !r.success && r.returnData && r.returnData.length >= 10) {
          outcomes[i] = { ok: false, revertData: r.returnData.toLowerCase(), isRevert: true, reason: 'execution reverted' };
          continue;
        }
        fallbackIdxs.push(i);
      }
      if (fallbackIdxs.length) {
        await Promise.all(
          fallbackIdxs.map(async (i) => {
            try {
              const hex = await ethCallTx({ to: items[i].call.to, data: items[i].call.data }, targetBlock, { retries: 1, timeoutMs: 5_000 });
              const outRaw = decodeQuoteUint256(hex);
              outcomes[i] = outRaw !== null
                ? { ok: true, outRaw }
                : { ok: false, revertData: null, isRevert: false, reason: 'invalid quote response' };
            } catch (e) {
              outcomes[i] = {
                ok: false,
                revertData: extractRevertData(e),
                isRevert: isRevertError(e),
                reason: isRevertError(e) ? 'execution reverted' : 'RPC error',
              };
            }
          }),
        );
      }
      return outcomes;
    } catch {
      // Multicall3 itself failed (e.g. RPC error or gas); fall back to direct parallel eth_call
      return Promise.all(
        items.map(async (item): Promise<QuoteOutcome> => {
          try {
            const hex = await ethCallTx({ to: item.call.to, data: item.call.data }, targetBlock, { retries: 1, timeoutMs: 5_000 });
            const outRaw = decodeQuoteUint256(hex);
            return outRaw !== null
              ? { ok: true, outRaw }
              : { ok: false, revertData: null, isRevert: false, reason: 'invalid quote response' };
          } catch (e) {
            return {
              ok: false,
              revertData: extractRevertData(e),
              isRevert: isRevertError(e),
              reason: isRevertError(e) ? 'execution reverted' : 'RPC error',
            };
          }
        }),
      );
    }
  };

  const outcomes = await runBatchAtBlock(planned, blk);

  let feePct: number | null = null;
  let probeError = false;
  let fittingCount = 0;
  let contractRevertCount = 0;
  let rpcErrorCount = 0;
  let firstRawRevert: string | undefined;
  let firstFittingPlan: PlannedQuote | null = null;
  let zeroDrainPlan: { plan: PlannedQuote; measuredFeePct: number } | null = null;

  const parseOutcome = (plan: PlannedQuote, res: QuoteOutcome) => {
    if (plan.kind === 'probe') {
      if (res.ok) {
        const zeroOut = expectedZeroFeeOutRaw(plan.amountIn, market.sqrtPriceX96, market.activeLiquidity, market.tokenIs1);
        if (zeroOut > 0) {
          const pct = Math.max(0, Math.min(100, Math.round((1 - Number(res.outRaw) / zeroOut) * 1000) / 10));
          feePct = pct;
          // Letter 13 §4 #3: near-zero quote on a tiny fitting probe
          if (res.outRaw === 0n || pct >= EXIT.zeroQuoteLossPct) {
            zeroDrainPlan = { plan, measuredFeePct: pct };
          }
        }
      } else if (!res.isRevert) {
        probeError = true;
      } else if (res.isRevert) {
        const kind = classifyRevert(res.revertData, { poolManager: key.poolManager, slot0Zero: false });
        if (kind === 'contract_revert') {
          if (!firstRawRevert && res.revertData) firstRawRevert = res.revertData;
          if (!firstFittingPlan) firstFittingPlan = plan;
          // Count probe revert only if no fixed size fits
        }
      }
      return;
    }

    const slot = sizesOut.find((s) => s.usdIn === plan.usdIn)!;
    fittingCount++;
    if (!firstFittingPlan) firstFittingPlan = plan;
    if (res.ok) {
      const usdOut = (Number(res.outRaw) / 10 ** qMeta.decimals) * qUsdInfo.price;
      const zeroOut = expectedZeroFeeOutRaw(plan.amountIn, market.sqrtPriceX96, market.activeLiquidity, market.tokenIs1);
      const zeroOutUsd = (zeroOut / 10 ** qMeta.decimals) * qUsdInfo.price;
      // Letter 13 §4 #3: quote of 0 or near-0 when size clearly fits pool
      if (
        plan.usdIn <= market.quoteLiquidityUsd! * 0.9 &&
        zeroOutUsd > plan.usdIn * 0.2 &&
        (res.outRaw === 0n || (1 - usdOut / zeroOutUsd) * 100 >= EXIT.zeroQuoteLossPct)
      ) {
        const drainFee = zeroOutUsd > 0 ? Math.max(0, Math.min(100, Math.round((1 - usdOut / zeroOutUsd) * 1000) / 10)) : 100;
        zeroDrainPlan = { plan, measuredFeePct: drainFee };
      }
      slot.status = 'quoted';
      slot.usdOut = Math.round(usdOut * 100) / 100;
      slot.quoteOut = res.outRaw.toString();
      return;
    }

    if (!res.isRevert) {
      rpcErrorCount++;
      slot.status = 'error';
      slot.reason = res.reason;
      return;
    }

    const kind = classifyRevert(res.revertData, { poolManager: key.poolManager, slot0Zero: false });
    if (kind === 'exceeds_pool') {
      slot.status = 'exceeds_pool';
      slot.reason = 'more than this pool can pay';
      fittingCount--; // didn't actually fit the pool!
      return;
    }
    contractRevertCount++;
    if (!firstRawRevert && res.revertData) firstRawRevert = res.revertData;
    slot.status = 'contract_revert';
    slot.reason = 'sell simulation reverted';
  };

  for (let i = 0; i < planned.length; i++) parseOutcome(planned[i], outcomes[i]);

  // If no fixed size fit (pool is $1..$49) and probe reverted with contract_revert, treat probe as the fitting test
  const probeIdx = planned.findIndex((p) => p.kind === 'probe');
  const probeContractReverted =
    probeIdx >= 0 &&
    !outcomes[probeIdx].ok &&
    outcomes[probeIdx].isRevert &&
    classifyRevert(outcomes[probeIdx].revertData, { poolManager: key.poolManager, slot0Zero: false }) === 'contract_revert';

  const allFittingReverted =
    (fittingCount > 0 && contractRevertCount === fittingCount && rpcErrorCount === 0) ||
    (fittingCount === 0 && probeContractReverted);

  // Confirm across block2 > blk + control pool whenever ALL fitting sizes reverted OR zero/drain quote fired
  let confirmedCannotSell = false;
  let confirmedBlock2: number | null = null;
  let controlVerified = false;
  let confirmFailed = false;

  const confirmAcrossSecondBlock = async (plan: PlannedQuote, expectMode: 'revert' | 'drain'): Promise<boolean> => {
    try {
      await sleep(350);
      let blk2 = await blockNumber();
      if (blk2 <= blk) {
        await sleep(350);
        blk2 = await blockNumber();
      }
      if (blk2 <= blk) return false;
      const [ctrlOk, mkt2, quote2] = await Promise.all([
        quoteControlPool(key.poolManager, blk2),
        readOnChainMarketResult(token.address, {
          poolId: token.poolId!,
          poolManager: key.poolManager,
          currency0: key.currency0,
          currency1: key.currency1,
          launchpad: token.launchpad,
          initTick: token.initTick ?? null,
          initTxHash: token.initTxHash ?? null,
        }, { supply, decimals: tokDec, block: blk2 }),
        runBatchAtBlock([plan], blk2).then((r) => r[0]),
      ]);
      if (!ctrlOk) {
        confirmFailed = true;
        return false;
      }
      controlVerified = true;
      confirmedBlock2 = blk2;
      if (mkt2.status !== 'ok' || (mkt2.market.quoteLiquidityUsd ?? 0) < EXIT.minQuoteUsd) {
        // Pool emptied between block 1 and block 2; not a contract sell block!
        return false;
      }
      if (expectMode === 'revert') {
        if (!quote2.ok && quote2.isRevert) {
          return classifyRevert(quote2.revertData, { poolManager: key.poolManager, slot0Zero: false }) === 'contract_revert';
        }
        if (!quote2.ok && !quote2.isRevert) confirmFailed = true;
        return false;
      }
      // expectMode === 'drain'
      if (quote2.ok) {
        const z2 = expectedZeroFeeOutRaw(plan.amountIn, mkt2.market.sqrtPriceX96, mkt2.market.activeLiquidity, mkt2.market.tokenIs1);
        const lossPct = z2 > 0 ? (1 - Number(quote2.outRaw) / z2) * 100 : 100;
        return quote2.outRaw === 0n || lossPct >= EXIT.zeroQuoteLossPct;
      }
      if (!quote2.isRevert) confirmFailed = true;
      return false;
    } catch {
      confirmFailed = true;
      return false;
    }
  };

  if (allFittingReverted && firstFittingPlan) {
    confirmedCannotSell = await confirmAcrossSecondBlock(firstFittingPlan, 'revert');
  } else {
    const drain = zeroDrainPlan as { plan: PlannedQuote; measuredFeePct: number } | null;
    if (drain) {
      const drainConfirmed = await confirmAcrossSecondBlock(drain.plan, 'drain');
      if (drainConfirmed) {
        feePct = Math.max(feePct ?? 0, drain.measuredFeePct);
      } else {
        // Letter 13 §4 #3: never report HIGH from an unconfirmed 0/near-zero quote (treat unconfirmed drain as failed/incomplete)
        const transferRes = await transferP;
        const exit: ExitSimulation = {
          state: 'failed',
          sizes: sizesOut,
          feePct: null,
          maxImpactPct: null,
          transferBlocked: transferRes.blocked,
          transferTestedCount: transferRes.testedCount,
          transferPassedCount: transferRes.passedCount,
          transferRevertedCount: transferRes.revertedCount,
          transferTaxUnmeasured,
          simulatedBlock: blk,
          simulatedBlockTs: blkTs,
          simulatedAt: Date.now(),
          reason: confirmFailed ? 'confirmation check unavailable' : 'near-zero quote did not confirm',
        };
        return { check: scoreExit(exit), exit };
      }
    }
  }

  const transferRes = await transferP;

  if (confirmedCannotSell) {
    const exit: ExitSimulation = {
      state: 'cannot_sell',
      sizes: sizesOut,
      feePct: null,
      maxImpactPct: null,
      transferBlocked: transferRes.blocked,
      transferTestedCount: transferRes.testedCount,
      transferRevertedCount: transferRes.revertedCount,
      transferTaxUnmeasured,
      simulatedBlock: blk,
      simulatedBlockTs: blkTs,
      simulatedAt: Date.now(),
      controlVerified,
      confirmedBlock2,
      rawRevert: firstRawRevert,
    };
    return { check: scoreExit(exit), exit };
  }

  if (allFittingReverted && !confirmedCannotSell) {
    const exit: ExitSimulation = {
      state: 'failed',
      sizes: sizesOut,
      feePct: null,
      maxImpactPct: null,
      transferBlocked: transferRes.blocked,
      transferTestedCount: transferRes.testedCount,
      transferRevertedCount: transferRes.revertedCount,
      transferTaxUnmeasured,
      simulatedBlock: blk,
      simulatedBlockTs: blkTs,
      simulatedAt: Date.now(),
      reason: confirmFailed ? 'confirmation check unavailable' : 'transient revert did not repeat',
    };
    return { check: scoreExit(exit), exit };
  }

  if (transferRes.blocked === true) {
    const exit: ExitSimulation = {
      state: 'transfers_blocked',
      sizes: sizesOut,
      feePct,
      maxImpactPct: null,
      transferBlocked: true,
      transferTestedCount: transferRes.testedCount,
      transferRevertedCount: transferRes.revertedCount,
      transferTaxUnmeasured,
      simulatedBlock: blk,
      simulatedBlockTs: blkTs,
      simulatedAt: Date.now(),
    };
    return { check: scoreExit(exit), exit };
  }

  // If every fitting call failed with transport/RPC error -> incomplete failed state (never guess)
  const quotedList = sizesOut.filter((s) => s.status === 'quoted' && s.usdOut !== null);
  if (rpcErrorCount > 0 && quotedList.length === 0) {
    const exit: ExitSimulation = {
      state: 'failed',
      sizes: sizesOut,
      feePct: null,
      maxImpactPct: null,
      transferBlocked: transferRes.blocked,
      transferTaxUnmeasured,
      simulatedBlock: blk,
      simulatedBlockTs: blkTs,
      simulatedAt: Date.now(),
      reason: 'RPC error',
    };
    return { check: scoreExit(exit), exit };
  }

  // Compute fee-adjusted price impact per quoted size
  const feeFrac = feePct !== null ? Math.min(0.9999, feePct / 100) : 0;
  let maxImpactPct: number | null = null;
  for (const s of quotedList) {
    const afterFeeSpot = s.usdIn * (1 - feeFrac);
    const imp = afterFeeSpot > 0
      ? Math.max(0, Math.min(100, Math.round((1 - s.usdOut! / afterFeeSpot) * 1000) / 10))
      : 100;
    s.impactPct = imp;
    if (maxImpactPct === null || imp > maxImpactPct) maxImpactPct = imp;
  }

  const exit: ExitSimulation = {
    state: 'quoted',
    sizes: sizesOut,
    feePct,
    maxImpactPct,
    transferBlocked: transferRes.blocked,
    transferTestedCount: transferRes.testedCount,
    transferPassedCount: transferRes.passedCount,
    transferRevertedCount: transferRes.revertedCount,
    transferTaxUnmeasured,
    ...(probeError ? { probeError: true } : {}),
    simulatedBlock: blk,
    simulatedBlockTs: blkTs,
    simulatedAt: Date.now(),
    ...(controlVerified ? { controlVerified, confirmedBlock2 } : {}),
  };
  return { check: scoreExit(exit), exit };
}
