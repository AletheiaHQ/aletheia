// Creator dossier: every launch by one wallet and what became of it.
import type { Launchpad, TokenInfo } from '../lib/types';
import { creatorLaunchSummary } from '../scan/checks/creator';
import { dexPairsMany } from '../chain/dex';
import { readCreatorTokenFates } from '../chain/poolState';
import { ethCall, blockTimestamp, interpolateBlockTs } from '../chain/rpc';
import { decodeString } from '../scan/scanToken';
import { CREATOR } from '../scan/config';

export type Outcome = 'died' | 'live' | 'no pool' | 'unknown';
export interface DossierLaunch { token: string; symbol: string; launchpad: Launchpad | null; block: number; timestamp: number; liquidityUsd: number | null | undefined; outcome: Outcome }
export interface Dossier { launches: DossierLaunch[]; labels: string[]; counts: { total: number; died: number; live: number; unknown: number }; totalFound?: number; pattern: string }

/**
 * liquidityUsd: a number = reported; null = no pool; undefined = unreadable.
 * Only a reported figure under the dead line counts as died in the pure helper.
 */
export function dossierFrom(rows: Omit<DossierLaunch, 'outcome'>[], _now = Date.now() / 1000, totalFound?: number): Dossier {
  const launches = rows.map((r) => ({
    ...r,
    outcome: (typeof r.liquidityUsd === 'number' ? (r.liquidityUsd < CREATOR.deadLiquidityUsd ? 'died' : 'live') : r.liquidityUsd === null ? 'no pool' : 'unknown') as Outcome,
  })).sort((a, b) => b.timestamp - a.timestamp);
  const died = launches.filter((l) => l.outcome === 'died').length, live = launches.filter((l) => l.outcome === 'live').length;
  const checkable = died + live;
  const allCount = Math.max(launches.length, totalFound ?? launches.length);
  const labels: string[] = [];
  if (allCount === 1) labels.push('FIRST LAUNCH');
  if (allCount >= 3) labels.push('SERIAL LAUNCHER');
  if (died >= 2) labels.push('REPEAT DEAD LAUNCHES');
  const pattern = checkable === 0 ? 'None of these tokens has a liquidity figure to judge by.'
    : `${died} of ${checkable} checkable tokens died.`;
  return { launches, labels, counts: { total: launches.length, died, live, unknown: launches.length - checkable }, ...(totalFound !== undefined ? { totalFound: allCount } : {}), pattern };
}

/** Reads the creator's launches (this token included) from the chain (extsload first, DexScreener fallback). limit: how many, newest first. */
export async function creatorDossier(token: TokenInfo, limit: number, headBlock: number, headTs: number): Promise<Dossier | null> {
  const summary = await creatorLaunchSummary(token, { limit });
  if (summary === null) return null;
  const { launches: others, totalEarlier } = summary;
  const all: { token: string; block: number; launchpad: Launchpad | null }[] = [
    { token: token.address.toLowerCase(), block: token.createdBlock ?? headBlock, launchpad: token.launchpad },
    ...others,
  ].slice(0, limit);
  const totalFound = Math.max(all.length, totalEarlier + 1);

  const oldestBlock = Math.min(...all.map((l) => l.block));
  const refBlock = Math.max(0, Math.min(oldestBlock, headBlock - 50_000));
  const refTs = await blockTimestamp(refBlock).catch(() => headTs - Math.round((headBlock - refBlock) * 0.13));

  const lpEntries = all.filter((l): l is { token: string; block: number; launchpad: Launchpad } => l.launchpad !== null);
  const [fates, pairsByToken] = await Promise.all([
    readCreatorTokenFates(lpEntries, headBlock, headTs, { budgetMs: 3_500, maxSwapChecks: 8 }).catch(() => []),
    dexPairsMany(all.map((l) => l.token)).catch(() => null),
  ]);
  const fateMap = new Map(fates.map((f) => [f.token.toLowerCase(), f]));

  const rows: DossierLaunch[] = await Promise.all(all.map(async (l) => {
    const sym = l.token === token.address.toLowerCase()
      ? token.symbol
      : await ethCall(l.token, '0x95d89b41').then(decodeString).catch(() => '');
    const timestamp = interpolateBlockTs(l.block, refBlock, refTs, headBlock, headTs);
    const fate = fateMap.get(l.token.toLowerCase());
    if (fate && fate.outcome !== 'unknown') {
      const outcome: Outcome = fate.outcome === 'died' ? 'died' : fate.outcome === 'live' ? 'live' : 'unknown';
      const liquidityUsd = fate.quoteUsd ?? fate.twoSidedUsd ?? null;
      return { token: l.token, symbol: sym || l.token.slice(0, 8), launchpad: l.launchpad, block: l.block, timestamp, liquidityUsd, outcome };
    }
    const pairs = pairsByToken === null ? undefined : (pairsByToken.get(l.token.toLowerCase()) ?? []);
    const reported = pairs?.map((p) => p.liquidityUsd).filter((x): x is number => x !== null) ?? [];
    const liquidityUsd = pairs === undefined ? undefined : pairs.length === 0 ? null : reported.length ? Math.max(...reported) : undefined;
    const outcome: Outcome = typeof liquidityUsd === 'number' ? (liquidityUsd < CREATOR.deadLiquidityUsd ? 'died' : 'live') : liquidityUsd === null ? 'no pool' : 'unknown';
    return { token: l.token, symbol: sym || l.token.slice(0, 8), launchpad: l.launchpad, block: l.block, timestamp, liquidityUsd, outcome };
  }));

  rows.sort((a, b) => b.timestamp - a.timestamp);
  const died = rows.filter((l) => l.outcome === 'died').length;
  const live = rows.filter((l) => l.outcome === 'live').length;
  const checkable = died + live;
  const labels: string[] = [];
  if (totalFound === 1) labels.push('FIRST LAUNCH');
  if (totalFound >= 3) labels.push('SERIAL LAUNCHER');
  if (died >= 2) labels.push('REPEAT DEAD LAUNCHES');
  const pattern = checkable === 0
    ? 'None of these tokens has a liquidity figure to judge by.'
    : `${died} of ${checkable} checkable tokens died (on-chain state).`;
  return { launches: rows, labels, counts: { total: rows.length, died, live, unknown: rows.length - checkable }, totalFound, pattern };
}
