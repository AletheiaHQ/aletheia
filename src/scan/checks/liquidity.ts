import type { CheckResult, TokenInfo } from '../../lib/types';
import { LIQUIDITY, usd } from '../config';
import { LAUNCHPADS } from '../../chain/launchpads';
import { dexPairs, type DexPair } from '../../chain/dex';

export function scoreLiquidity(input: { liquidityUsd: number | null; lockedByLaunchpad: boolean | null; change: number | null }): CheckResult {
  const { liquidityUsd: l, lockedByLaunchpad: locked } = input;
  if (l === null) return { id: 'liquidity', level: 'unknown', value: 'no pool found', evidence: ['DexScreener lists no Elysium pool for this token.'] };
  const depth = usd(l);
  const evidence = [`Pool liquidity ${depth} (DexScreener).`, locked === true ? 'Locked by the launchpad.' : locked === false ? 'Not locked.' : 'Lock status not verified on chain.'];
  if (l < LIQUIDITY.highUsd) return { id: 'liquidity', level: 'high', value: `thin · ${depth}`, evidence };
  if (l < LIQUIDITY.lowUsd) return { id: 'liquidity', level: 'caution', value: `${locked ? 'locked · ' : ''}${depth}`, evidence };
  if (locked === false) return { id: 'liquidity', level: 'caution', value: `unlocked · ${depth}`, evidence };
  return { id: 'liquidity', level: 'low', value: locked ? `locked · ${depth}` : `${depth} · lock unknown`, evidence };
}

export async function runLiquidity(token: TokenInfo, pairs?: Promise<DexPair[]>): Promise<CheckResult> {
  try {
    const ps = await (pairs ?? dexPairs(token.address));
    const lockedByLaunchpad = token.launchpad ? LAUNCHPADS[token.launchpad].lockedByLaunchpad : null;
    if (!ps.length) return scoreLiquidity({ liquidityUsd: null, lockedByLaunchpad, change: null });
    // DexScreener leaves liquidity out for some v4 pools; that is "not reported", not "$0".
    const reported = ps.filter((p) => p.liquidityUsd !== null);
    if (!reported.length) return { id: 'liquidity', level: 'unknown', value: 'liquidity not reported', evidence: ['DexScreener lists the pool but does not report its liquidity.'] };
    return scoreLiquidity({ liquidityUsd: reported[0].liquidityUsd, lockedByLaunchpad, change: null });
  } catch {
    return { id: 'liquidity', level: 'unknown', value: 'liquidity unreadable right now', evidence: [] };
  }
}
