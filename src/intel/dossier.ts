// Creator dossier: every launch by one wallet and what became of it.
import type { Launchpad, TokenInfo } from '../lib/types';
import { creatorLaunches } from '../scan/checks/creator';
import { dexPairsMany } from '../chain/dex';
import { ethCall } from '../chain/rpc';
import { decodeString } from '../scan/scanToken';
import { CREATOR } from '../scan/config';
import { BLOCK_TIME_S } from '../chain/launchpads';

export type Outcome = 'rugged' | 'live' | 'no pool' | 'unknown';
export interface DossierLaunch { token: string; symbol: string; launchpad: Launchpad | null; block: number; timestamp: number; liquidityUsd: number | null | undefined; outcome: Outcome }
export interface Dossier { launches: DossierLaunch[]; labels: string[]; counts: { total: number; rugged: number; live: number; unknown: number }; pattern: string }

/**
 * liquidityUsd: a number = reported by DexScreener; null = DexScreener lists no pool at all; undefined = a pool
 * without a liquidity figure (or the lookup failed). Only a reported figure under the dead line counts as rugged.
 */
export function dossierFrom(rows: Omit<DossierLaunch, 'outcome'>[], _now = Date.now() / 1000): Dossier {
  const launches = rows.map((r) => ({
    ...r,
    outcome: (typeof r.liquidityUsd === 'number' ? (r.liquidityUsd < CREATOR.deadLiquidityUsd ? 'rugged' : 'live') : r.liquidityUsd === null ? 'no pool' : 'unknown') as Outcome,
  })).sort((a, b) => b.timestamp - a.timestamp);
  const rugged = launches.filter((l) => l.outcome === 'rugged').length, live = launches.filter((l) => l.outcome === 'live').length;
  const checkable = rugged + live;
  const labels: string[] = [];
  if (launches.length === 1) labels.push('FIRST LAUNCH');
  if (launches.length >= 3) labels.push('SERIAL LAUNCHER');
  if (rugged >= 2) labels.push('REPEAT RUGGER');
  const pattern = checkable === 0 ? 'None of these tokens has a liquidity figure to judge by.'
    : `${rugged} of ${checkable} checkable tokens lost their liquidity.`;
  return { launches, labels, counts: { total: launches.length, rugged, live, unknown: launches.length - checkable }, pattern };
}

/** Reads the creator's launches (this token included) from the chain and DexScreener. limit: how many, newest first. */
export async function creatorDossier(token: TokenInfo, limit: number, headBlock: number, headTs: number): Promise<Dossier | null> {
  const others = await creatorLaunches(token, { limit });
  if (others === null) return null;
  const all: { token: string; block: number; launchpad: Launchpad | null }[] = [
    { token: token.address.toLowerCase(), block: token.createdBlock ?? headBlock, launchpad: token.launchpad },
    ...others,
  ].slice(0, limit);
  const pairsByToken = await dexPairsMany(all.map((l) => l.token)).catch(() => null);
  const rows = await Promise.all(all.map(async (l) => {
    const sym = l.token === token.address.toLowerCase()
      ? token.symbol
      : await ethCall(l.token, '0x95d89b41').then(decodeString).catch(() => '');
    const pairs = pairsByToken === null ? undefined : (pairsByToken.get(l.token.toLowerCase()) ?? []);
    const reported = pairs?.map((p) => p.liquidityUsd).filter((x): x is number => x !== null) ?? [];
    const liquidityUsd = pairs === undefined ? undefined : pairs.length === 0 ? null : reported.length ? Math.max(...reported) : undefined;
    return { token: l.token, symbol: sym || l.token.slice(0, 8), launchpad: l.launchpad, block: l.block, timestamp: headTs - (headBlock - l.block) * BLOCK_TIME_S, liquidityUsd };
  }));
  return dossierFrom(rows);
}
