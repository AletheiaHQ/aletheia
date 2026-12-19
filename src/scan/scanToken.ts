// Runs the checks for one address and builds the report.
import { CHECK_IDS, type CheckId, type CheckResult, type CreatorOperatorResponse, type ExitSimulation, type ForcedHigh, type HookXRay, type ScanReport, type TokenInfo } from '../lib/types';
import { getCode, ethCall, blockNumber, blockTimestamp, RpcError } from '../chain/rpc';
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
import { evaluateLiveCheck } from './checks/live';
import { applyOperatorToCreatorCheck, OPERATOR_PENDING_EVIDENCE } from './operatorScore';

export type ResolveLiveFn = (address: string) => Promise<{ check: CheckResult; forcedHigh?: ForcedHigh | null }>;
export type ResolveOperatorFn = (creator: string, hintBlock?: number | null) => Promise<CreatorOperatorResponse | null>;
import { score, whyScore, reportContentHash, orderForcedHighs, forcedHighList } from './score';
import { normalise, isWalletCode } from '../lib/address';

export const SCAN_TIMEOUT_MS = 15_000;
export const SERVER_SCAN_TIMEOUT_MS = 25_000;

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

const FIRST_BLOCK_EVIDENCE_RE = /^[\d.]+% of supply (?:was )?bought in the launch block(?:\s*\(net of sells\)|, \d+ days? ago)\.$/;
const FIRST_BLOCK_AGED_RE = /^[\d.]+% of supply was bought in the launch block, (\d+) days? ago\.$/;
const FIRST_BLOCK_INCOMPLETE_NOTE = 'Launch-block swaps or launch supply could not be read; first-block buying check is incomplete.';

/**
 * Shared by scanToken and retryIncompleteChecks so launch-block evidence wording,
 * 7-day forced-HIGH rules, and deduplication can never drift apart (J1).
 */
function applyFirstBlockOutcome(input: {
  pct: number | null | undefined;
  ageSec: number | null | undefined;
  incomplete: boolean;
  holdersCheck: CheckResult | undefined;
  rawForced: ForcedHigh[];
}): void {
  const { pct, ageSec, incomplete, holdersCheck, rawForced } = input;
  if (incomplete) {
    if (holdersCheck) {
      holdersCheck.incomplete = true;
      // G1.4: An incomplete Holders result keeps a proven HIGH (or caution), never a clean LOW
      if (holdersCheck.level === 'low') holdersCheck.level = 'unknown';
      if (!holdersCheck.evidence.includes(FIRST_BLOCK_INCOMPLETE_NOTE)) {
        holdersCheck.evidence = [...holdersCheck.evidence, FIRST_BLOCK_INCOMPLETE_NOTE];
      }
    }
    return;
  }
  if (!isFirstBlockForcedHigh(pct)) return;
  const pctText = formatFirstBlockPct(pct!);
  let line: string;
  if (isWithinForcedHighAge(ageSec)) {
    if (!rawForced.some((f) => f.code === 'first_block_snipe')) {
      rawForced.push({
        code: 'first_block_snipe',
        reason: `${pctText}% of supply bought in the launch block`,
      });
    }
    line = `${pctText}% of supply bought in the launch block (net of sells).`;
  } else {
    const daysAgo = Math.max(SCORE.firstBlockForcedHighMaxAgeDays, Math.floor((ageSec ?? 0) / 86_400));
    line = `${pctText}% of supply was bought in the launch block, ${daysAgo} ${daysAgo === 1 ? 'day' : 'days'} ago.`;
  }
  if (holdersCheck) {
    const rest = holdersCheck.evidence.filter((e) => !FIRST_BLOCK_EVIDENCE_RE.test(e));
    holdersCheck.evidence = [line, ...rest];
  }
}

async function resolveKeptFirstBlockAgeSec(
  token: TokenInfo,
  partial: ScanReport,
  existingHolders: CheckResult | undefined,
  headP: Promise<number | null>,
  allowRpc: boolean,
): Promise<number | null> {
  if (allowRpc && token.createdBlock !== null && token.createdBlock !== undefined) {
    try {
      const launchTsP =
        typeof token.createdAtTs === 'number' && Number.isFinite(token.createdAtTs) && token.createdAtTs > 0
          ? Promise.resolve(token.createdAtTs)
          : blockTimestamp(token.createdBlock);
      const headBlkP = headP.then((n) => (n !== null && n > 0 ? n : blockNumber()));
      const [launchTs, headBlk] = await Promise.all([launchTsP, headBlkP]);
      const headTs = await blockTimestamp(headBlk);
      if (Number.isFinite(launchTs) && Number.isFinite(headTs) && headTs >= launchTs) {
        return headTs - launchTs;
      }
    } catch { /* fall back to metadata / prior report */ }
  }
  if (typeof token.createdAtTs === 'number' && Number.isFinite(token.createdAtTs) && token.createdAtTs > 0) {
    const refSec = Math.floor((Date.parse(partial.scannedAt) || Date.now()) / 1000);
    if (refSec >= token.createdAtTs) return refSec - token.createdAtTs;
  }
  if (forcedHighList(partial).some((f) => f.code === 'first_block_snipe')) return 0;
  for (const line of existingHolders?.evidence ?? []) {
    const m = FIRST_BLOCK_AGED_RE.exec(line);
    if (m) return Number(m[1]) * 86_400;
  }
  return null;
}

const empty = (t0: number, error?: 'unavailable'): ScanReport => ({
  token: null, checks: CHECK_IDS.map((id) => ({ id, level: 'unknown', value: error ? 'chain unavailable' : 'not a token', evidence: [], ...(error ? { incomplete: true } : {}) })),
  score: null, band: null, scannedAt: new Date().toISOString(), durationMs: Date.now() - t0, ...(error ? { error } : {}),
});

export async function scanToken(
  address: string,
  opts: {
    signal?: AbortSignal;
    onCheck?: (c: CheckResult) => void;
    timeoutMs?: number;
    resolveLive?: ResolveLiveFn;
    resolveOperator?: ResolveOperatorFn;
  } = {},
): Promise<ScanReport> {
  const t0 = Date.now();
  const budgetMs = opts.timeoutMs ?? SCAN_TIMEOUT_MS;
  const innerDeadline = t0 + Math.max(3_000, budgetMs - 1_500);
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

  const earlySwapsForHolders = firstBlockP
    .then((fb) => (fb.earlySwaps ? { swaps: fb.earlySwaps, launchSupply: fb.launchSupply ?? null } : null))
    .catch(() => null);

  const creatorP = runCreator(token, { deadlineMs: innerDeadline });
  const holdersP: Promise<HoldersResult> = runHolders(token, {
    pairs,
    onChainMarket: onChainMarketP,
    earlySwaps: earlySwapsForHolders,
    onCandidates: resolveCandidates,
    deadlineMs: innerDeadline,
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
      deadlineMs: innerDeadline,
    }),
  ).then(({ check, exit }) => {
    settled.exit = exit;
    return check;
  });

  const notReadLive = () => ({
    check: evaluateLiveCheck({
      available: false,
      watchedFromLaunch: false,
      watchStartAt: null,
      watchUntilAt: null,
      events: [],
      nowSec: Math.floor(Date.now() / 1000),
    }),
    forcedHigh: null as ForcedHigh | null,
  });
  const liveOutcomeP: Promise<{ check: CheckResult; forcedHigh?: ForcedHigh | null }> = opts.resolveLive
    ? opts.resolveLive(addr).catch(() => notReadLive())
    : Promise.resolve(notReadLive());
  liveOutcomeP.catch(() => {});

  const operatorRespP: Promise<CreatorOperatorResponse | null> =
    opts.resolveOperator && token.creator
      ? opts.resolveOperator(token.creator, token.createdBlock).catch(() => null)
      : Promise.resolve(null);
  operatorRespP.catch(() => {});

  const runners: Record<CheckId, Promise<CheckResult>> = {
    creator: creatorP,
    holders: holdersP,
    exit: exitP,
    liquidity: liquidityP,
    contract: contractP.then((c) => ({ id: c.id, level: c.level, value: c.value, evidence: c.evidence, ...(c.incomplete ? { incomplete: true } : {}) })),
    socials: socialsP,
    live: liveOutcomeP.then((o) => o.check),
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  // The scan budget (15 s browser, 25 s server) covers the whole scan, including the token and launch lookups above.
  const remaining = Math.max(1000, budgetMs - (Date.now() - t0));
  const deadline = new Promise<'timeout'>((res) => { timer = setTimeout(() => res('timeout'), remaining); });
  const [results, fbRes, liveRes, opRes] = await Promise.all([
    Promise.all(CHECK_IDS.map(async (id) => {
      const r = await Promise.race([
        runners[id].catch((): CheckResult =>
          id === 'live'
            ? notReadLive().check
            : { id, level: 'unknown', value: 'check failed', evidence: [], incomplete: true },
        ),
        deadline,
      ]);
      const c: CheckResult =
        r === 'timeout'
          ? id === 'live'
            ? notReadLive().check
            : { id, level: 'unknown', value: 'timed out', evidence: [], incomplete: true }
          : r;
      opts.onCheck?.(c);
      return c;
    })),
    Promise.race([firstBlockP, deadline]),
    Promise.race([liveOutcomeP, deadline]),
    Promise.race([operatorRespP, deadline]),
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
  if (liveRes !== 'timeout' && liveRes.forcedHigh) {
    rawForced.push(liveRes.forcedHigh);
  }

  const fb = fbRes === 'timeout' ? { pct: null, netTokens: null, swapCount: 0, ageSec: null, incomplete: true } : fbRes;
  const firstBlockIncomplete = fb.incomplete === true;
  const firstBlockBuyPct = firstBlockIncomplete ? null : fb.pct;
  applyFirstBlockOutcome({
    pct: firstBlockBuyPct,
    ageSec: fb.ageSec,
    incomplete: firstBlockIncomplete,
    holdersCheck: results.find((c) => c.id === 'holders'),
    rawForced,
  });

  const forcedHighs = orderForcedHighs(rawForced);
  const forcedHigh = forcedHighs[0] ?? null;

  // Stage 3 D2: Fold stored operator network record into Creator check (store-only, zero scan-path RPC).
  const operatorResp = opRes === 'timeout' ? null : opRes;
  if (operatorResp && token.creator) {
    const creatorIdx = results.findIndex((c) => c.id === 'creator');
    if (creatorIdx >= 0) {
      results[creatorIdx] = applyOperatorToCreatorCheck(results[creatorIdx], {
        creator: token.creator,
        scannedToken: token.address,
        operatorResp,
      });
    }
  }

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

/**
 * H1: Re-runs ONLY the checks that ended incomplete on a partial ScanReport, preserving already-complete checks,
 * recomputing score/band/forcedHighs/why/reportHash. Caller replaces saved report only if the returned report is complete.
 */
export async function retryIncompleteChecks(
  partial: ScanReport,
  opts: { timeoutMs?: number; resolveLive?: ResolveLiveFn; resolveOperator?: ResolveOperatorFn } = {},
): Promise<ScanReport> {
  if (!partial.token) return partial;
  const incompleteIds = new Set<CheckId>(
    partial.checks.filter((c) => c.incomplete === true).map((c) => c.id),
  );
  const needFirstBlock = partial.firstBlockIncomplete === true;
  if (incompleteIds.size === 0 && !needFirstBlock) return partial;

  const t0 = Date.now();
  const budgetMs = opts.timeoutMs ?? SERVER_SCAN_TIMEOUT_MS;
  const innerDeadline = t0 + Math.max(3_000, budgetMs - 1_500);
  const token: TokenInfo = { ...partial.token };

  // Only re-run findLaunch if launch info was missing AND an incomplete check depends on it
  let launchLookupFailed = false;
  if (
    !token.launchpad &&
    !token.poolId &&
    (incompleteIds.has('liquidity') || incompleteIds.has('exit') || incompleteIds.has('creator') || incompleteIds.has('holders'))
  ) {
    try {
      const launch = await findLaunch(token.address);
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
    } catch {
      launchLookupFailed = true;
    }
  }

  let supply = token.supply ? BigInt(token.supply) : 0n;
  const decimals = token.decimals ?? 18;
  const needSupply = supply <= 0n && (incompleteIds.has('exit') || incompleteIds.has('holders') || incompleteIds.has('liquidity') || needFirstBlock);
  if (needSupply) {
    try {
      const rawSup = await ethCall(token.address, '0x18160ddd');
      if (rawSup && rawSup !== '0x') {
        supply = BigInt(rawSup);
        token.supply = supply.toString();
      }
    } catch { /* leave 0n; dependent checks will remain incomplete */ }
  }

  const settled: {
    market: OnChainMarket | null;
    readAtBlock: number | null;
    exit: ExitSimulation | null;
    contractRaw: ContractRunResult | null;
  } = {
    market: null,
    readAtBlock: partial.readAtBlock ?? null,
    exit: partial.exit ?? null,
    contractRaw: null,
  };

  const needKeptFirstBlockAge = !needFirstBlock && isFirstBlockForcedHigh(partial.firstBlockBuyPct);
  const needHead =
    incompleteIds.has('exit') ||
    needFirstBlock ||
    (incompleteIds.has('liquidity') && !!token.poolId) ||
    (incompleteIds.has('holders') && (!!token.poolId || needKeptFirstBlockAge));
  const headP: Promise<number | null> = needHead
    ? blockNumber().then((n) => { settled.readAtBlock = n; return n; }, () => null)
    : Promise.resolve(partial.readAtBlock ?? null);

  const needPairs = incompleteIds.has('socials') || incompleteIds.has('liquidity') || incompleteIds.has('holders');
  const pairsP: Promise<DexPair[]> = needPairs ? dexPairs(token.address) : Promise.resolve([]);
  pairsP.catch(() => {});

  const needMarket = !!token.poolId && !!token.poolManager && !!token.currency0 && !!token.currency1 &&
    (incompleteIds.has('liquidity') || incompleteIds.has('exit') || incompleteIds.has('holders'));
  const onChainMarketResP: Promise<OnChainMarketResult> = needMarket
    ? headP.then((blk) =>
        readOnChainMarketResult(token.address, {
          poolId: token.poolId!,
          poolManager: token.poolManager!,
          currency0: token.currency0!,
          currency1: token.currency1!,
          launchpad: token.launchpad ?? null,
          initTick: token.initTick ?? null,
          initTxHash: token.initTxHash ?? null,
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

  const firstBlockP = needFirstBlock
    ? readFirstBlockBuy(token, supply, { headBlock: headP })
    : null;
  firstBlockP?.catch(() => {});

  const existingHolders = partial.checks.find((c) => c.id === 'holders') as HoldersResult | undefined;
  const existingContract = partial.checks.find((c) => c.id === 'contract');

  const keptAgeP: Promise<number | null> | null = needKeptFirstBlockAge
    ? resolveKeptFirstBlockAgeSec(token, partial, existingHolders, headP, incompleteIds.has('holders') || needHead)
    : null;
  keptAgeP?.catch(() => {});

  let resolveCandidates!: (cands: string[]) => void;
  const candidateHoldersP: Promise<string[]> = incompleteIds.has('holders')
    ? new Promise<string[]>((res) => { resolveCandidates = res; })
    : Promise.resolve((existingHolders?.holders ?? []).map((h) => h.address));

  const contractP: Promise<ContractRunResult> | null = incompleteIds.has('contract')
    ? runContract(token).then((c) => { settled.contractRaw = c; return c; })
    : null;

  const runners: Partial<Record<CheckId, Promise<CheckResult>>> = {};
  if (incompleteIds.has('creator')) {
    runners.creator = runCreator(token, { deadlineMs: innerDeadline });
  }
  if (incompleteIds.has('holders')) {
    runners.holders = runHolders(token, {
      pairs: pairsP,
      onChainMarket: onChainMarketP,
      earlySwaps: firstBlockP
        ? firstBlockP.then((fb) => (fb.earlySwaps ? { swaps: fb.earlySwaps, launchSupply: fb.launchSupply ?? null } : null)).catch(() => null)
        : undefined,
      onCandidates: resolveCandidates,
      deadlineMs: innerDeadline,
    });
  }
  if (incompleteIds.has('liquidity')) {
    runners.liquidity = runLiquidity(token, pairsP, onChainMarketResP, { launchLookupFailed });
  }
  if (contractP) {
    runners.contract = contractP.then((c) => ({
      id: c.id,
      level: c.level,
      value: c.value,
      evidence: c.evidence,
      ...(c.incomplete ? { incomplete: true } : {}),
    }));
  }
  if (incompleteIds.has('socials')) {
    runners.socials = runSocials(token, pairsP);
  }
  const liveRetryOutcomeP = opts.resolveLive
    ? opts.resolveLive(token.address).catch(() => null)
    : Promise.resolve(null);
  if (opts.resolveLive) {
    runners.live = liveRetryOutcomeP.then(
      (o) =>
        o?.check ??
        partial.checks.find((c) => c.id === 'live') ??
        evaluateLiveCheck({ available: false, watchedFromLaunch: false, watchStartAt: null, watchUntilAt: null, events: [], nowSec: Math.floor(Date.now() / 1000) }),
    );
  }
  if (incompleteIds.has('exit')) {
    const hasPriorTrades = firstBlockP
      ? firstBlockP.then((fb) => (fb.incomplete ? null : fb.swapCount > 0 ? true : false)).catch(() => null)
      : undefined;
    const isStandardToken = contractP
      ? contractP.then((c) => c.isStandardToken ?? null).catch(() => null)
      : Promise.resolve(existingContract ? existingContract.value.startsWith('standard launchpad token') : null);
    runners.exit = headP.then((blk) =>
      runExit(token, {
        supply,
        decimals,
        freshBlock: blk ?? undefined,
        marketAtBlock: onChainMarketResP,
        hasPriorTrades,
        candidateHolders: candidateHoldersP,
        isStandardToken,
        launchLookupFailed,
        deadlineMs: innerDeadline,
      }),
    ).then(({ check, exit }) => {
      settled.exit = exit;
      return check;
    });
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const remaining = Math.max(1000, budgetMs - (Date.now() - t0));
  const deadline = new Promise<'timeout'>((res) => { timer = setTimeout(() => res('timeout'), remaining); });

  const existingCreator = partial.checks.find((c) => c.id === 'creator');
  const shouldRefreshOperator = Boolean(
    opts.resolveOperator &&
      token.creator &&
      (incompleteIds.has('creator') || existingCreator?.evidence.includes(OPERATOR_PENDING_EVIDENCE)),
  );
  const operatorRetryP: Promise<CreatorOperatorResponse | null> = shouldRefreshOperator
    ? opts.resolveOperator!(token.creator!, token.createdBlock).catch(() => null)
    : Promise.resolve(null);
  operatorRetryP.catch(() => {});

  const [results, fbRes, keptAgeRes, liveRetryRes, opRetryRes] = await Promise.all([
    Promise.all(CHECK_IDS.map(async (id): Promise<CheckResult> => {
      const prev = partial.checks.find((c) => c.id === id) ?? { id, level: 'unknown' as const, value: id === 'live' ? 'not read' : '—', evidence: [] };
      const runner = runners[id];
      if (!runner) return { ...prev, evidence: [...prev.evidence] };
      const r = await Promise.race([
        runner.catch((): CheckResult =>
          id === 'live'
            ? { ...prev, evidence: [...prev.evidence] }
            : { id, level: 'unknown', value: 'check failed', evidence: [], incomplete: true },
        ),
        deadline,
      ]);
      return r === 'timeout'
        ? id === 'live'
          ? { ...prev, evidence: [...prev.evidence] }
          : { id, level: 'unknown', value: 'timed out', evidence: [], incomplete: true }
        : r;
    })),
    firstBlockP ? Promise.race([firstBlockP, deadline]) : Promise.resolve(null),
    keptAgeP ? Promise.race([keptAgeP, deadline]) : Promise.resolve(null),
    Promise.race([liveRetryOutcomeP, deadline]),
    Promise.race([operatorRetryP, deadline]),
  ]);
  clearTimeout(timer);

  if (settled.market) {
    token.priceUsd = settled.market.priceUsd;
    token.marketCapUsd = settled.market.marketCapUsd;
    token.quoteLiquidityUsd = settled.market.quoteLiquidityUsd;
    token.twoSidedLiquidityUsd = settled.market.twoSidedLiquidityUsd;
  }

  const exitSim = settled.exit;
  let hookXRay: HookXRay | null = settled.contractRaw?.hookXRay ?? partial.hookXRay ?? null;
  if (hookXRay && exitSim && exitSim.feePct !== null) {
    hookXRay = { ...hookXRay, measuredSellFeePct: exitSim.feePct };
    const contractIdx = results.findIndex((c) => c.id === 'contract');
    if (contractIdx >= 0 && settled.contractRaw?.baseCodeCheck) {
      results[contractIdx] = applyHookXRay(settled.contractRaw.baseCodeCheck, hookXRay, token.fee ?? null);
    }
  }

  const rawForced: ForcedHigh[] = [];
  if (incompleteIds.has('exit')) {
    if (exitSim?.state === 'cannot_sell') {
      rawForced.push({ code: 'cannot_sell', reason: 'cannot sell: the sell simulation reverts' });
    }
    if (exitSim?.state === 'transfers_blocked' || exitSim?.transferBlocked === true) {
      rawForced.push({ code: 'transfers_blocked', reason: 'transfers blocked: holder transfers revert' });
    }
  } else {
    for (const f of forcedHighList(partial)) {
      if (f.code === 'cannot_sell' || f.code === 'transfers_blocked') rawForced.push(f);
    }
  }
  if (liveRetryRes && liveRetryRes !== 'timeout' && liveRetryRes.forcedHigh) {
    rawForced.push(liveRetryRes.forcedHigh);
  } else {
    for (const f of forcedHighList(partial)) {
      if (f.code === 'creator_first_hour_dump') rawForced.push(f);
    }
  }

  let firstBlockIncomplete = false;
  let firstBlockBuyPct = partial.firstBlockBuyPct ?? null;
  const holdersCheck = results.find((c) => c.id === 'holders');
  if (needFirstBlock) {
    const fb = fbRes === 'timeout' || fbRes === null
      ? { pct: null, netTokens: null, swapCount: 0, ageSec: null, incomplete: true }
      : fbRes;
    firstBlockIncomplete = fb.incomplete === true;
    firstBlockBuyPct = firstBlockIncomplete ? null : fb.pct;
    applyFirstBlockOutcome({
      pct: firstBlockBuyPct,
      ageSec: fb.ageSec,
      incomplete: firstBlockIncomplete,
      holdersCheck,
      rawForced,
    });
  } else {
    const keptAgeSec = keptAgeRes === 'timeout' ? null : keptAgeRes;
    applyFirstBlockOutcome({
      pct: firstBlockBuyPct,
      ageSec: keptAgeSec,
      incomplete: false,
      holdersCheck,
      rawForced,
    });
  }

  const opRetry = opRetryRes === 'timeout' ? null : opRetryRes;
  if (opRetry && token.creator) {
    const creatorIdx = results.findIndex((c) => c.id === 'creator');
    if (creatorIdx >= 0) {
      results[creatorIdx] = applyOperatorToCreatorCheck(results[creatorIdx], {
        creator: token.creator,
        scannedToken: token.address,
        operatorResp: opRetry,
      });
    }
  }

  const forcedHighs = orderForcedHighs(rawForced);
  const forcedHigh = forcedHighs[0] ?? null;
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
    readAtBlock: settled.readAtBlock,
    scannedAt: new Date().toISOString(),
    durationMs: partial.durationMs + (Date.now() - t0),
  };
  out.reportHash = reportContentHash(out);
  return out;
}

