// Runs the checks for one address and builds the report.
import { CHECK_IDS, type CheckId, type CheckResult, type ExitSimulation, type ForcedHigh, type HookXRay, type ScanReport, type TokenInfo } from '../lib/types';
import { getCode, ethCall, blockNumber, RpcError } from '../chain/rpc';
import { dexPairs, type DexPair } from '../chain/dex';
import { readOnChainMarketResult, type OnChainMarket, type OnChainMarketResult } from '../chain/poolState';
import { findLaunch } from './launchInfo';
import { readFirstBlockBuy, isFirstBlockForcedHigh, isWithinForcedHighAge, formatFirstBlockPct } from './firstBlock';
import { CURRENT_SCORE_VERSION, SCORE } from './config';
import { runCreator } from './checks/creator';
import { runHolders, type HoldersResult } from './checks/holders';
import { runExit } from './checks/exit';
import { runLiquidity } from './checks/liquidity';
import { runContract, applyHookXRay, type ContractRunResult } from './checks/contract';
import { runSocials } from './checks/socials';
import { score, whyScore, reportContentHash, orderForcedHighs, forcedHighList } from './score';
import { normalise, isWalletCode } from '../lib/address';

export const SCAN_TIMEOUT_MS = 15_000;

/** ABI string return value, or a bytes32 name (older tokens). */
export function decodeString(hex: string): string {
  const h = hex.replace(/^0x/, '');
  if (h.length >= 128) {
    const off = parseInt(h.slice(0, 64), 16) * 2, len = parseInt(h.slice(off, off + 64), 16);
    if (Number.isFinite(len) && len < 1000 && off + 64 + len * 2 <= h.length) return utf8(h.slice(off + 64, off + 64 + len * 2));
  }
  return utf8(h.slice(0, 64)).replace(/\0+$/, '');
}
const utf8 = (hex: string) => new TextDecoder().decode(new Uint8Array((hex.match(/../g) ?? []).map((b) => parseInt(b, 16)))).replace(/\0/g, '').trim();

/** A JSON-RPC error from the node itself (revert, bad call): the address answered, it just is not a token. */
const isNodeAnswer = (e: unknown) => e instanceof RpcError && typeof e.code === 'number';

/** Token metadata + supply/decimals, or null when the address is not an ERC-20. Network failures throw instead. */
async function readToken(address: string): Promise<{ token: TokenInfo; supply: bigint; decimals: number } | null> {
  const code = await getCode(address);
  if (isWalletCode(code)) return null;
  try {
    const nameP = ethCall(address, '0x06fdde03').catch((e) => {
      if (isNodeAnswer(e)) return '0x';
      throw e;
    });
    const decP = ethCall(address, '0x313ce567').then((d) => Number(BigInt(d))).catch(() => 18);
    const [name, symbol, supply, decimals] = await Promise.all([nameP, ethCall(address, '0x95d89b41'), ethCall(address, '0x18160ddd'), decP]);
    const sym = decodeString(symbol);
    if (!sym || !supply || supply === '0x') return null;
    const dec = Number.isFinite(decimals) && decimals >= 0 && decimals <= 36 ? decimals : 18;
    const sup = BigInt(supply);
    return {
      token: {
        address,
        name: decodeString(name) || sym,
        symbol: sym,
        launchpad: null,
        createdBlock: null,
        creator: null,
        supply: sup.toString(),
        decimals: dec,
      },
      supply: sup,
      decimals: dec,
    };
  } catch (e) {
    if (isNodeAnswer(e)) return null;
    throw e;
  }
}

const empty = (t0: number, error?: 'unavailable'): ScanReport => ({
  token: null, checks: CHECK_IDS.map((id) => ({ id, level: 'unknown', value: error ? 'chain unavailable' : 'not a token', evidence: [], ...(error ? { incomplete: true } : {}) })),
  score: null, band: null, scannedAt: new Date().toISOString(), durationMs: Date.now() - t0, ...(error ? { error } : {}),
});

export async function scanToken(address: string, opts: { signal?: AbortSignal; onCheck?: (c: CheckResult) => void } = {}): Promise<ScanReport> {
  const t0 = Date.now();
  const addr = normalise(address);
  // the launch lookup, head block, and DexScreener start at once alongside reading the token
  const settled: { market: OnChainMarket | null; readAtBlock: number | null; exit: ExitSimulation | null; contractRaw: ContractRunResult | null } = {
    market: null,
    readAtBlock: null,
    exit: null,
    contractRaw: null,
  };
  const launchResP = findLaunch(addr).then(
    (info) => ({ ok: true as const, info }),
    () => ({ ok: false as const, info: null }),
  );
  const headP = blockNumber().then((n) => { settled.readAtBlock = n; return n; }, () => null);
  const pairs: Promise<DexPair[]> = dexPairs(addr);
  pairs.catch(() => {});
  let meta: { token: TokenInfo; supply: bigint; decimals: number } | null;
  try { meta = await readToken(addr); } catch { return empty(t0, 'unavailable'); }
  if (!meta) return empty(t0);
  const { token, supply, decimals } = meta;
  const launchRes = await launchResP;
  const launch = launchRes.info;
  const launchLookupFailed = !launchRes.ok;
  if (launch) {
    Object.assign(token, {
      launchpad: launch.launchpad,
      createdBlock: launch.createdBlock,
      createdAtTs: launch.createdAtTs ?? null,
      creator: launch.creator,
      hook: launch.hook,
      dynamicFee: launch.dynamicFee,
      fee: launch.fee,
      tickSpacing: launch.tickSpacing,
      poolId: launch.pool,
      poolManager: launch.poolManager,
      currency0: launch.currency0,
      currency1: launch.currency1,
      initTick: launch.initTick,
      initTxHash: launch.initTxHash,
      otherPools: launch.otherPools ?? [],
    });
  }

  // Pin slot0 + liquidity + exit quotes to ONE fresh block (headP) so pool state and all 3 quotes always match.
  const onChainMarketResP: Promise<OnChainMarketResult> = launch
    ? headP.then((blk) =>
        readOnChainMarketResult(addr, {
          poolId: launch.pool,
          poolManager: launch.poolManager,
          currency0: launch.currency0,
          currency1: launch.currency1,
          launchpad: launch.launchpad,
          initTick: launch.initTick,
          initTxHash: launch.initTxHash,
        }, { supply, decimals, block: blk ?? 'latest' }),
      )
    : Promise.resolve(launchLookupFailed ? { status: 'failed', reason: 'launch lookup failed' } : { status: 'no_pool' });

  const onChainMarketP: Promise<OnChainMarket | null> = onChainMarketResP.then((r) => {
    if (r.status === 'ok') {
      settled.market = r.market;
      return r.market;
    }
    return null;
  }, () => null);
  onChainMarketP.catch(() => {});

  const firstBlockP = readFirstBlockBuy(token, supply, { headBlock: headP });
  firstBlockP.catch(() => {});

  let resolveCandidates!: (cands: string[]) => void;
  const candidateHoldersP = new Promise<string[]>((res) => { resolveCandidates = res; });

  const creatorP = runCreator(token);
  const holdersP: Promise<HoldersResult> = runHolders(token, {
    pairs,
    onChainMarket: onChainMarketP,
    onCandidates: resolveCandidates,
    deadlineMs: t0 + SCAN_TIMEOUT_MS - 1_500,
  });
  const liquidityP = runLiquidity(token, pairs, onChainMarketResP, { launchLookupFailed });
  const contractP: Promise<ContractRunResult> = runContract(token).then((c) => {
    settled.contractRaw = c;
    return c;
  });
  const socialsP = runSocials(token, pairs);
  const exitP = headP.then((blk) =>
    runExit(token, {
      supply,
      decimals,
      freshBlock: blk ?? undefined,
      marketAtBlock: onChainMarketResP,
      hasPriorTrades: firstBlockP.then((fb) => (fb.incomplete ? null : fb.swapCount > 0 ? true : false)).catch(() => null),
      candidateHolders: candidateHoldersP,
      isStandardToken: contractP.then((c) => c.isStandardToken ?? null).catch(() => null),
      launchLookupFailed,
      deadlineMs: t0 + SCAN_TIMEOUT_MS - 1_500,
    }),
  ).then(({ check, exit }) => {
    settled.exit = exit;
    return check;
  });

  const runners: Record<CheckId, Promise<CheckResult>> = {
    creator: creatorP,
    holders: holdersP,
    exit: exitP,
    liquidity: liquidityP,
    contract: contractP.then((c) => ({ id: c.id, level: c.level, value: c.value, evidence: c.evidence, ...(c.incomplete ? { incomplete: true } : {}) })),
    socials: socialsP,
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  // The 15 s budget covers the whole scan, including the token and launch lookups above.
  const remaining = Math.max(1000, SCAN_TIMEOUT_MS - (Date.now() - t0));
  const deadline = new Promise<'timeout'>((res) => { timer = setTimeout(() => res('timeout'), remaining); });
  const [results, fbRes] = await Promise.all([
    Promise.all(CHECK_IDS.map(async (id) => {
      const r = await Promise.race([
        runners[id].catch((): CheckResult => ({ id, level: 'unknown', value: 'check failed', evidence: [], incomplete: true })),
        deadline,
      ]);
      const c: CheckResult = r === 'timeout' ? { id, level: 'unknown', value: 'timed out', evidence: [], incomplete: true } : r;
      opts.onCheck?.(c);
      return c;
    })),
    Promise.race([firstBlockP, deadline]),
  ]);
  clearTimeout(timer);

  if (settled.market) {
    token.priceUsd = settled.market.priceUsd;
    token.marketCapUsd = settled.market.marketCapUsd;
    token.quoteLiquidityUsd = settled.market.quoteLiquidityUsd;
    token.twoSidedLiquidityUsd = settled.market.twoSidedLiquidityUsd;
  }

  // Fold measured sell fee from Exit into HookXRay + Contract check (returns-delta check, 0 extra RPC)
  const exitSim = settled.exit;
  let hookXRay: HookXRay | null = settled.contractRaw?.hookXRay ?? null;
  if (hookXRay && exitSim && exitSim.feePct !== null) {
    hookXRay = { ...hookXRay, measuredSellFeePct: exitSim.feePct };
    const contractIdx = results.findIndex((c) => c.id === 'contract');
    if (contractIdx >= 0 && settled.contractRaw?.baseCodeCheck) {
      results[contractIdx] = applyHookXRay(settled.contractRaw.baseCodeCheck, hookXRay, token.fee ?? null);
    }
  }

  // B1.1 + V1 + V3 + B2: Collect ALL applicable Forced HIGH overrides in priority order (cannot_sell > transfers_blocked > first_block_snipe)
  const rawForced: ForcedHigh[] = [];
  if (exitSim?.state === 'cannot_sell') {
    rawForced.push({ code: 'cannot_sell', reason: 'cannot sell: the sell simulation reverts' });
  }
  if (exitSim?.state === 'transfers_blocked' || exitSim?.transferBlocked === true) {
    rawForced.push({ code: 'transfers_blocked', reason: 'transfers blocked: holder transfers revert' });
  }

  const fb = fbRes === 'timeout' ? { pct: null, netTokens: null, swapCount: 0, ageSec: null, incomplete: true } : fbRes;
  const firstBlockIncomplete = fb.incomplete === true;
  const firstBlockBuyPct = firstBlockIncomplete ? null : fb.pct;
  const holdersCheck = results.find((c) => c.id === 'holders');
  if (firstBlockIncomplete) {
    if (holdersCheck) {
      holdersCheck.incomplete = true;
      // G1.4: An incomplete Holders result keeps a proven HIGH (or caution), never a clean LOW
      if (holdersCheck.level === 'low') holdersCheck.level = 'unknown';
      holdersCheck.evidence = [...holdersCheck.evidence, 'Launch-block swaps or launch supply could not be read; first-block buying check is incomplete.'];
    }
  } else if (isFirstBlockForcedHigh(firstBlockBuyPct)) {
    const pctText = formatFirstBlockPct(firstBlockBuyPct!);
    if (isWithinForcedHighAge(fb.ageSec)) {
      rawForced.push({
        code: 'first_block_snipe',
        reason: `${pctText}% of supply bought in the launch block`,
      });
      if (holdersCheck) {
        holdersCheck.evidence = [`${pctText}% of supply bought in the launch block (net of sells).`, ...holdersCheck.evidence];
      }
    } else {
      const daysAgo = Math.max(SCORE.firstBlockForcedHighMaxAgeDays, Math.floor((fb.ageSec ?? 0) / 86_400));
      if (holdersCheck) {
        holdersCheck.evidence = [
          `${pctText}% of supply was bought in the launch block, ${daysAgo} ${daysAgo === 1 ? 'day' : 'days'} ago.`,
          ...holdersCheck.evidence,
        ];
      }
    }
  }

  const forcedHighs = orderForcedHighs(rawForced);
  const forcedHigh = forcedHighs[0] ?? null;

  const readAtBlock = settled.readAtBlock;
  const scored = score(results, { forcedHighs });
  const why = whyScore(results);
  const out: ScanReport = {
    token,
    checks: results,
    ...scored,
    forcedHigh,
    forcedHighs,
    exit: exitSim,
    hookXRay,
    firstBlockBuyPct,
    ...(firstBlockIncomplete ? { firstBlockIncomplete: true } : {}),
    scoreVersion: CURRENT_SCORE_VERSION,
    why,
    readAtBlock,
    scannedAt: new Date().toISOString(),
    durationMs: Date.now() - t0,
  };
  out.reportHash = reportContentHash(out);
  return out;
}

/**
 * Re-runs ONLY the Exit check at a brand-new fresh block, updates score/band/forcedHighs/why/reportHash,
 * and returns a complete updated ScanReport (Letter 11 §4 + Letter 13 §4 #6).
 */
export async function refreshExitOnReport(report: ScanReport): Promise<ScanReport> {
  if (!report.token) return report;
  const token = report.token;
  const holdersCheck = report.checks.find((c) => c.id === 'holders') as HoldersResult | undefined;
  const candidateHolders = (holdersCheck?.holders ?? []).map((h) => h.address);
  const contractCheck = report.checks.find((c) => c.id === 'contract');
  const isStandard = contractCheck ? contractCheck.value.startsWith('standard launchpad token') : null;

  const { check: exitCheck, exit: exitSim } = await runExit(token, {
    supply: token.supply ? BigInt(token.supply) : null,
    decimals: token.decimals,
    // Never reuse cached/stored block — always read a fresh head block + fresh slot0 + quotes!
    candidateHolders: Promise.resolve(candidateHolders),
    isStandardToken: Promise.resolve(isStandard),
    deadlineMs: Date.now() + 10_000,
  });

  const checks = CHECK_IDS.map((id) => {
    if (id === 'exit') return exitCheck;
    return report.checks.find((c) => c.id === id) ?? { id, level: 'unknown' as const, value: '—', evidence: [] };
  });

  let hookXRay = report.hookXRay ?? null;
  if (hookXRay && exitSim.feePct !== null) {
    hookXRay = { ...hookXRay, measuredSellFeePct: exitSim.feePct };
  }

  // Keep any non-exit Forced HIGH (e.g. first_block_snipe), replace exit-derived ones with fresh results
  const keptForced = forcedHighList(report).filter((f) => f.code !== 'cannot_sell' && f.code !== 'transfers_blocked');
  if (exitSim.state === 'cannot_sell') {
    keptForced.push({ code: 'cannot_sell', reason: 'cannot sell: the sell simulation reverts' });
  }
  if (exitSim.state === 'transfers_blocked' || exitSim.transferBlocked === true) {
    keptForced.push({ code: 'transfers_blocked', reason: 'transfers blocked: holder transfers revert' });
  }
  const forcedHighs = orderForcedHighs(keptForced);
  const forcedHigh = forcedHighs[0] ?? null;

  const scored = score(checks, { forcedHighs });
  const why = whyScore(checks);
  const next: ScanReport = {
    ...report,
    checks,
    ...scored,
    forcedHigh,
    forcedHighs,
    exit: exitSim,
    hookXRay,
    scoreVersion: CURRENT_SCORE_VERSION,
    why,
    readAtBlock: report.readAtBlock,
  };
  next.reportHash = reportContentHash(next);
  return next;
}

