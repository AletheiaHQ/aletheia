import type { CheckResult, TokenInfo } from '../../lib/types';
import { LIQUIDITY, usd } from '../config';
import { LAUNCHPADS } from '../../chain/launchpads';
import { dexPairs, type DexPair } from '../../chain/dex';
import type { OnChainMarket, OnChainMarketResult } from '../../chain/poolState';

export function scoreLiquidity(input: { liquidityUsd: number | null; lockedByLaunchpad: boolean | null; change: number | null; source?: string }): CheckResult {
  const { liquidityUsd: l, lockedByLaunchpad: locked } = input;
  const src = input.source ?? 'DexScreener';
  if (l === null) return { id: 'liquidity', level: 'unknown', value: 'no pool found', evidence: [`No Elysium pool state found (${src}).`] };
  const depth = usd(l);
  const evidence = [`Pool liquidity ${depth} (${src}).`, locked === true ? 'Locked by the launchpad.' : locked === false ? 'Not locked.' : 'Lock status not verified on chain.'];
  if (l < LIQUIDITY.highUsd) return { id: 'liquidity', level: 'high', value: `thin · ${depth}`, evidence };
  if (l < LIQUIDITY.lowUsd) return { id: 'liquidity', level: 'caution', value: `${locked ? 'locked · ' : ''}${depth}`, evidence };
  if (locked === false) return { id: 'liquidity', level: 'caution', value: `unlocked · ${depth}`, evidence };
  return { id: 'liquidity', level: 'low', value: locked ? `locked · ${depth}` : `${depth} · lock unknown`, evidence };
}

/** Scores on-chain Uniswap v4 pool state (7.1). Single-sided launchpad pools are judged by real quote depth, not virtual token-side curve value. */
export function scoreOnChainLiquidity(market: OnChainMarket, lockedByLaunchpad: boolean | null): CheckResult {
  const lockLine = lockedByLaunchpad === true ? 'Locked by the launchpad.' : lockedByLaunchpad === false ? 'Not locked.' : 'Lock status not verified on chain.';
  const quoteUsd = market.quoteLiquidityUsd;
  const twoSidedUsd = market.twoSidedLiquidityUsd;
  const priceLine = market.priceUsd !== null ? `Spot price ~$${market.priceUsd < 0.0001 ? market.priceUsd.toExponential(2) : market.priceUsd.toFixed(6)} (${market.priceSource}).` : `Quote USD price unavailable (${market.priceSource}).`;
  const mcapLine = market.marketCapUsd !== null ? `Market cap ${usd(market.marketCapUsd)} (circulating supply).` : null;

  if (quoteUsd === null && twoSidedUsd === null) {
    return {
      id: 'liquidity',
      level: 'unknown',
      value: 'pool read · USD price unavailable',
      evidence: [`Pool state read via PoolManager.extsload (${market.quoteHuman.toFixed(4)} ${market.quoteSymbol} in pool).`, priceLine, lockLine],
      incomplete: true,
    };
  }

  if (market.singleSidedLaunch && quoteUsd !== null) {
    const qDepth = quoteUsd < 1 ? '$0' : usd(quoteUsd);
    const curveStr = twoSidedUsd !== null ? ` (${usd(twoSidedUsd)} curve)` : '';
    const evidence = [
      `Real quote in pool: ${market.quoteHuman.toFixed(4)} ${market.quoteSymbol} (${qDepth}) via PoolManager.extsload.`,
      ...(twoSidedUsd !== null ? [`Two-sided curve value: ${usd(twoSidedUsd)} (single-sided launchpad curve starts at $0 quote).`] : []),
      priceLine,
      ...(mcapLine ? [mcapLine] : []),
      lockLine,
    ];
    if (quoteUsd < LIQUIDITY.highUsd) {
      return { id: 'liquidity', level: 'high', value: `thin · ${qDepth} quote${curveStr}`, evidence };
    }
    if (quoteUsd < LIQUIDITY.lowUsd) {
      return { id: 'liquidity', level: 'caution', value: `${qDepth} quote · ${twoSidedUsd !== null ? usd(twoSidedUsd) : qDepth}`, evidence };
    }
    return { id: 'liquidity', level: 'low', value: `${twoSidedUsd !== null ? usd(twoSidedUsd) : qDepth} · lock unknown`, evidence };
  }

  const r = scoreLiquidity({ liquidityUsd: twoSidedUsd ?? quoteUsd, lockedByLaunchpad, change: null, source: `PoolManager.extsload · ${market.priceSource}` });
  if (mcapLine) r.evidence.splice(1, 0, mcapLine);
  if (quoteUsd !== null) r.evidence.splice(1, 0, `Real quote in pool: ${market.quoteHuman.toFixed(4)} ${market.quoteSymbol} (${usd(quoteUsd)}).`);
  return r;
}

export async function runLiquidity(
  token: TokenInfo,
  pairs?: Promise<DexPair[]>,
  onChainMarket?: Promise<OnChainMarket | null | OnChainMarketResult>,
): Promise<CheckResult> {
  try {
    const lockedByLaunchpad = token.launchpad ? LAUNCHPADS[token.launchpad].lockedByLaunchpad : null;
    let onChainFailed = false;
    if (onChainMarket) {
      try {
        const raw = await onChainMarket;
        if (raw && typeof raw === 'object' && 'status' in raw) {
          if (raw.status === 'ok') return scoreOnChainLiquidity(raw.market, lockedByLaunchpad);
          if (raw.status === 'failed') onChainFailed = true;
        } else if (raw) {
          return scoreOnChainLiquidity(raw, lockedByLaunchpad);
        }
      } catch {
        onChainFailed = true;
      }
    }
    const ps = await (pairs ?? dexPairs(token.address));
    const addr = token.address.toLowerCase();
    const basePairs = ps.filter((p) => !p.baseToken?.address || p.baseToken.address.toLowerCase() === addr);
    const list = basePairs.length ? basePairs : ps;
    if (!list.length) {
      if (onChainFailed) {
        return {
          id: 'liquidity',
          level: 'unknown',
          value: 'pool state unreadable right now',
          evidence: ['On-chain pool read failed and DexScreener returned no pairs.'],
          incomplete: true,
        };
      }
      return scoreLiquidity({ liquidityUsd: null, lockedByLaunchpad, change: null });
    }
    // DexScreener leaves liquidity out for some v4 pools; that is "not reported", not "$0".
    const reported = list.filter((p) => p.liquidityUsd !== null);
    if (!reported.length) {
      if (onChainFailed) {
        return {
          id: 'liquidity',
          level: 'unknown',
          value: 'pool state unreadable right now',
          evidence: ['On-chain pool read failed and DexScreener does not report liquidity.'],
          incomplete: true,
        };
      }
      return { id: 'liquidity', level: 'unknown', value: 'liquidity not reported', evidence: ['DexScreener lists the pool but does not report its liquidity.'] };
    }
    return scoreLiquidity({ liquidityUsd: reported[0].liquidityUsd, lockedByLaunchpad, change: null, source: 'DexScreener' });
  } catch {
    return { id: 'liquidity', level: 'unknown', value: 'liquidity unreadable right now', evidence: [], incomplete: true };
  }
}
