// Runs the checks for one address and builds the report.
import { CHECK_IDS, type CheckId, type CheckResult, type ForcedHigh, type ScanReport, type TokenInfo } from '../lib/types';
import { getCode, ethCall, blockNumber, RpcError } from '../chain/rpc';
import { dexPairs, type DexPair } from '../chain/dex';
import { readOnChainMarket, type OnChainMarket } from '../chain/poolState';
import { findLaunch } from './launchInfo';
import { readFirstBlockBuy, isFirstBlockForcedHigh, isWithinForcedHighAge, formatFirstBlockPct } from './firstBlock';
import { CURRENT_SCORE_VERSION, SCORE } from './config';
import { runCreator } from './checks/creator';
import { runHolders } from './checks/holders';
import { runLiquidity } from './checks/liquidity';
import { runContract } from './checks/contract';
import { runSocials } from './checks/socials';
import { score, whyScore, reportContentHash } from './score';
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
    return {
      token: { address, name: decodeString(name) || sym, symbol: sym, launchpad: null, createdBlock: null, creator: null },
      supply: BigInt(supply),
      decimals: Number.isFinite(decimals) && decimals >= 0 && decimals <= 36 ? decimals : 18,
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
  const settled: { market: OnChainMarket | null; readAtBlock: number | null } = { market: null, readAtBlock: null };
  const launchP = findLaunch(addr).catch(() => null);
  const headP = blockNumber().then((n) => { settled.readAtBlock = n; return n; }, () => null);
  const pairs: Promise<DexPair[]> = dexPairs(addr);
  pairs.catch(() => {});
  let meta: { token: TokenInfo; supply: bigint; decimals: number } | null;
  try { meta = await readToken(addr); } catch { return empty(t0, 'unavailable'); }
  if (!meta) return empty(t0);
  const { token, supply, decimals } = meta;
  const launch = await launchP;
  if (launch) {
    Object.assign(token, {
      launchpad: launch.launchpad,
      createdBlock: launch.createdBlock,
      createdAtTs: launch.createdAtTs ?? null,
      creator: launch.creator,
      hook: launch.hook,
      dynamicFee: launch.dynamicFee,
      poolId: launch.pool,
      poolManager: launch.poolManager,
      currency0: launch.currency0,
      currency1: launch.currency1,
      initTick: launch.initTick,
      initTxHash: launch.initTxHash,
      otherPools: launch.otherPools ?? [],
    });
  }

  const onChainMarketP: Promise<OnChainMarket | null> = launch
    ? readOnChainMarket(addr, {
        poolId: launch.pool,
        poolManager: launch.poolManager,
        currency0: launch.currency0,
        currency1: launch.currency1,
        launchpad: launch.launchpad,
        initTick: launch.initTick,
        initTxHash: launch.initTxHash,
      }, { supply, decimals })
    : Promise.resolve(null);
  onChainMarketP.then((m) => { settled.market = m; }, () => {});

  const firstBlockP = readFirstBlockBuy(token, supply, { headBlock: headP });

  const runners: Record<CheckId, () => Promise<CheckResult>> = {
    creator: () => runCreator(token),
    holders: () => runHolders(token, { pairs, onChainMarket: onChainMarketP }),
    liquidity: () => runLiquidity(token, pairs, onChainMarketP),
    contract: () => runContract(token),
    socials: () => runSocials(token, pairs),
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The 15 s budget covers the whole scan, including the token and launch lookups above.
  const remaining = Math.max(1000, SCAN_TIMEOUT_MS - (Date.now() - t0));
  const deadline = new Promise<'timeout'>((res) => { timer = setTimeout(() => res('timeout'), remaining); });
  const [results, fbRes] = await Promise.all([
    Promise.all(CHECK_IDS.map(async (id) => {
      const r = await Promise.race([runners[id]().catch((): CheckResult => ({ id, level: 'unknown', value: 'check failed', evidence: [], incomplete: true })), deadline]);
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

  // B1.1 + V1 + V3: Merge launch-block net buy check (incomplete on read failure/timeout, NEVER 0%; forces HIGH only within 7 days or unknown age)
  const fb = fbRes === 'timeout' ? { pct: null, netTokens: null, swapCount: 0, ageSec: null, incomplete: true } : fbRes;
  const firstBlockIncomplete = fb.incomplete === true;
  const firstBlockBuyPct = firstBlockIncomplete ? null : fb.pct;
  let forcedHigh: ForcedHigh | null = null;
  const holdersCheck = results.find((c) => c.id === 'holders');
  if (firstBlockIncomplete) {
    if (holdersCheck) {
      holdersCheck.incomplete = true;
      holdersCheck.evidence = [...holdersCheck.evidence, 'Launch-block swaps or launch supply could not be read; first-block buying check is incomplete.'];
    }
  } else if (isFirstBlockForcedHigh(firstBlockBuyPct)) {
    const pctText = formatFirstBlockPct(firstBlockBuyPct!);
    if (isWithinForcedHighAge(fb.ageSec)) {
      forcedHigh = {
        code: 'first_block_snipe',
        reason: `${pctText}% of supply bought in the launch block`,
      };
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

  const readAtBlock = settled.readAtBlock;
  const scored = score(results, { forcedHigh });
  const why = whyScore(results);
  const out: ScanReport = {
    token,
    checks: results,
    ...scored,
    forcedHigh,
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
