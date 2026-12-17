import type { CheckResult, Launchpad, TokenInfo } from '../../lib/types';
import { CREATOR } from '../config';
import { LAUNCHPADS } from '../../chain/launchpads';
import { getLogs, FULL_RANGE, blockNumber, blockTimestamp, interpolateBlockTs } from '../../chain/rpc';
import { dexPairsMany, type DexPair } from '../../chain/dex';
import { readCreatorTokenFates, type TokenFate } from '../../chain/poolState';
import { pad32, fromWord, short } from '../../lib/address';
import { tokenOfLaunchTx } from '../launchInfo';

export interface PrevLaunch { token: string; liquidityUsd: number | null }
export interface CreatorLaunchEntry { token: string; block: number; launchpad: Launchpad; timestamp?: number }
export interface CreatorResult extends CheckResult {
  launchFarm?: boolean;
  launches24h?: number;
  totalEarlier?: number;
  checkedCount?: number;
  diedCount?: number;
  medianLifeMin?: number | null;
  medianLifeChecked?: number;
}

const ALL_PADS: Launchpad[] = ['montra', 'eleos', 'ascend'];
const ASCEND_DEADLINE_MS = 4_000;
const ASCEND_MAX_LOGS = 5_000;
const MEDIAN_LIFE_WINDOW = 8;
const MEDIAN_LIFE_MIN_SAMPLE = 3;

/** prev = earlier launches whose liquidity could be read; total = all earlier launches found (some may be unreadable). */
export function scoreCreator(prev: PrevLaunch[] | null, total = prev?.length ?? 0): CreatorResult {
  if (prev === null) return { id: 'creator', level: 'unknown', value: 'creator history unavailable', evidence: [], incomplete: true };
  if (prev.length === 0) return { id: 'creator', level: 'caution', value: 'first launch', evidence: ['No earlier launches from this wallet on Montra, Ascend or Eleos.'] };
  const isDead = (p: PrevLaunch) => p.liquidityUsd === null || p.liquidityUsd < CREATOR.deadLiquidityUsd;
  const dead = prev.filter(isDead).length;
  const serial = total >= CREATOR.serialLaunches;
  const level = dead >= 2 ? 'high' : dead === 1 || serial ? 'caution' : 'low';
  const evidence = prev.map((p) => `${short(p.token)}: ${p.liquidityUsd === null ? 'no pool left' : isDead(p) ? `liquidity $${Math.round(p.liquidityUsd)}` : 'still trading'}`);
  if (serial) evidence.unshift(`Serial launcher: ${total}${total >= CREATOR.maxHistory ? ' or more' : ''} earlier tokens from this wallet.`);
  return {
    id: 'creator',
    level,
    value: serial ? `serial launcher · ${dead} of ${prev.length} died` : `${dead} of ${prev.length} died`,
    evidence,
    totalEarlier: total,
    checkedCount: prev.length,
    diedCount: dead,
  };
}

/** Scores on-chain creator history & launch-farm detection (7.2 & 7.3). */
export function scoreCreatorOnChain(input: {
  fates: TokenFate[];
  totalEarlier: number;
  launches24h: number;
  lifeWindow?: number;
}): CreatorResult {
  const { fates, totalEarlier, launches24h } = input;
  const lifeWindow = input.lifeWindow ?? MEDIAN_LIFE_WINDOW;
  const died = fates.filter((f) => f.outcome === 'died');
  const live = fates.filter((f) => f.outcome === 'live');
  const tooNew = fates.filter((f) => f.outcome === 'too_new');
  const checked = died.length + live.length;
  // A5: always take median life strictly over the newest `lifeWindow` (8) earlier tokens,
  // and omit it when fewer than 3 tokens have life data.
  const lives = fates
    .slice(0, lifeWindow)
    .filter((f) => f.outcome === 'died')
    .map((f) => f.lifeMinutes)
    .filter((x): x is number => x !== null && x > 0)
    .sort((a, b) => a - b);
  const medianLifeChecked = lives.length;
  const medianLifeMin = lives.length >= MEDIAN_LIFE_MIN_SAMPLE ? lives[Math.floor(lives.length / 2)] : null;
  const isFarm = launches24h >= CREATOR.launchFarm24h;
  const serial = totalEarlier >= CREATOR.serialLaunches;

  const totalFmt = totalEarlier.toLocaleString('en-US');
  const summaryBits = [`${totalFmt} earlier ${totalEarlier === 1 ? 'token' : 'tokens'}`];
  if (checked > 0 || died.length > 0) {
    // M6: explicitly name the checked slice when totalEarlier exceeds the sampled newest N
    summaryBits.push(totalEarlier > fates.length ? `${died.length} of the newest ${fates.length} died` : `${died.length} died`);
  }
  if (medianLifeMin !== null) summaryBits.push(`median life ${medianLifeMin} min (${medianLifeChecked} checked)`);
  const summaryLine = summaryBits.join(' · ');

  const evidence: string[] = [];
  if (isFarm) evidence.push(`Launch farm: ${launches24h} launches in the last 24 hours (threshold: ${CREATOR.launchFarm24h}).`);
  else if (serial) evidence.push(`Serial launcher: ${totalFmt} earlier tokens from this wallet.`);
  if (totalEarlier > fates.length) evidence.push(`Checked newest ${fates.length} of ${totalFmt} earlier tokens on chain (PoolManager.extsload).`);
  else evidence.push(`Checked ${fates.length} earlier ${fates.length === 1 ? 'token' : 'tokens'} on chain (PoolManager.extsload).`);
  if (tooNew.length > 0) evidence.push(`${tooNew.length} newer (<24 h) launches excluded from died count.`);
  for (const f of fates.slice(0, 10)) {
    evidence.push(`${short(f.token)} (${LAUNCHPADS[f.launchpad].name}): ${f.outcome === 'died' ? `died (${f.reason})` : f.outcome === 'too_new' ? 'new (<24 h)' : f.outcome === 'live' ? `trading (${f.reason})` : f.reason}`);
  }

  if (isFarm) {
    return {
      id: 'creator',
      level: 'high',
      value: `Launch farm: ${launches24h} launches in 24 h`,
      evidence,
      launchFarm: true,
      launches24h,
      totalEarlier,
      checkedCount: fates.length,
      diedCount: died.length,
      medianLifeMin,
      medianLifeChecked,
    };
  }

  const levelFor = (d: number, c: number): CreatorResult['level'] =>
    d >= 2 ? 'high' : d === 1 || serial || c === 0 ? 'caution' : 'low';
  const level = levelFor(died.length, checked);
  const failedReadCount = fates.filter((f) => f.outcome === 'unknown' && f.readFailed).length;
  // R1: mark incomplete when failed individual chain reads could change the creator risk level
  const worstLevel = levelFor(died.length + failedReadCount, checked + failedReadCount);
  const bestLevel = levelFor(died.length, checked + failedReadCount);
  const incomplete = failedReadCount > 0 && (worstLevel !== level || bestLevel !== level);

  return {
    id: 'creator',
    level,
    value: summaryLine,
    evidence,
    launchFarm: false,
    launches24h,
    totalEarlier,
    checkedCount: fates.length,
    diedCount: died.length,
    medianLifeMin,
    medianLifeChecked,
    ...(incomplete ? { incomplete: true } : {}),
  };
}

async function launchesOnPad(
  pad: Launchpad,
  creator: string,
  self: string,
  limit: number,
  ascendDeadlineMs = ASCEND_DEADLINE_MS,
): Promise<{ entries: CreatorLaunchEntry[]; total: number; blocks: number[] }> {
  const lp = LAUNCHPADS[pad];
  if ('topic' in lp.creatorIn && lp.tokenIn) {
    const topics: (string | null)[] = [lp.launchTopic];
    for (let i = 1; i < lp.creatorIn.topic; i++) topics.push(null);
    topics.push(pad32(creator));
    const { logs } = await getLogs({ address: lp.launcher, topics, fromBlock: 0, toBlock: 'latest' }, { chunk: FULL_RANGE });
    const ti = lp.tokenIn.topic;
    const all = logs
      .filter((l) => l.address.toLowerCase() === lp.launcher && l.topics.length > ti)
      .map((l) => {
        const ts = l.blockTimestamp ? parseInt(l.blockTimestamp, 16) : undefined;
        return { token: fromWord(l.topics[ti]), block: parseInt(l.blockNumber, 16), launchpad: pad, ...(ts ? { timestamp: ts } : {}) };
      });
    const blocks = all.map((x) => x.block);
    const others = all.filter((x) => x.token !== self);
    return { entries: others.slice(-limit), total: others.length, blocks };
  }
  const { logs } = await getLogs(
    { address: lp.launcher, topics: [lp.launchTopic], fromBlock: 0, toBlock: 'latest' },
    { chunk: FULL_RANGE, maxLogs: ASCEND_MAX_LOGS, deadline: Date.now() + ascendDeadlineMs },
  );
  const w = 'dataWord' in lp.creatorIn ? lp.creatorIn.dataWord : 0;
  const mineAll = logs
    .filter((l) => l.address.toLowerCase() === lp.launcher && l.data.length >= 2 + 64 * (w + 1))
    .filter((l) => fromWord(l.data.slice(2 + 64 * w, 2 + 64 * (w + 1))) === creator);
  const blocks = mineAll.map((l) => parseInt(l.blockNumber, 16));
  const mine = [...mineAll].reverse().slice(0, limit);
  const resolved = await Promise.all(
    mine.map(async (l) => {
      const t = await tokenOfLaunchTx(l.transactionHash).catch(() => null);
      const ts = l.blockTimestamp ? parseInt(l.blockTimestamp, 16) : undefined;
      return t && t !== self ? { token: t, block: parseInt(l.blockNumber, 16), launchpad: pad, ...(ts ? { timestamp: ts } : {}) } : null;
    }),
  );
  const entries = resolved.filter((x): x is CreatorLaunchEntry => x !== null);
  return { entries, total: Math.max(entries.length, mineAll.length - 1), blocks };
}

async function readCreatorLaunches(
  token: TokenInfo,
  limit: number,
  ascendDeadlineMs = ASCEND_DEADLINE_MS,
): Promise<{ launches: CreatorLaunchEntry[]; totalEarlier: number; allBlocks: number[]; failedPads: Launchpad[] } | null> {
  if (!token.creator) return null;
  const self = token.address.toLowerCase();
  const creator = token.creator.toLowerCase();

  const settled = await Promise.allSettled(ALL_PADS.map((pad) => launchesOnPad(pad, creator, self, limit, ascendDeadlineMs)));
  const failedPads: Launchpad[] = [];
  const byToken = new Map<string, CreatorLaunchEntry>();
  let totalEarlier = 0;
  const allBlocks: number[] = [];

  settled.forEach((res, idx) => {
    const pad = ALL_PADS[idx];
    if (res.status === 'rejected') {
      failedPads.push(pad);
      return;
    }
    totalEarlier += res.value.total;
    for (const b of res.value.blocks) allBlocks.push(b);
    for (const entry of res.value.entries) {
      const prev = byToken.get(entry.token);
      if (!prev || entry.block > prev.block) byToken.set(entry.token, entry);
    }
  });

  // Never report "first launch" or drop rugs when the token's own launchpad failed or all found results are empty under partial failure
  if (failedPads.length === ALL_PADS.length) return null;
  if (token.launchpad && failedPads.includes(token.launchpad)) return null;
  if (failedPads.length > 0 && byToken.size === 0) return null;

  const sorted = [...byToken.values()].sort((a, b) => b.block - a.block).slice(0, limit);
  return { launches: sorted, totalEarlier: Math.max(totalEarlier, sorted.length), allBlocks, failedPads };
}

/** Earlier launches by the same creator across Montra, Eleos, and Ascend, newest first, excluding this token. */
export async function creatorLaunches(token: TokenInfo, opts: { limit?: number } = {}): Promise<CreatorLaunchEntry[] | null> {
  const res = await readCreatorLaunches(token, opts.limit ?? CREATOR.maxHistory);
  return res ? res.launches : null;
}

/** Also returns total earlier launches count so Dossier can display "showing N of M" (B13). */
export async function creatorLaunchSummary(token: TokenInfo, opts: { limit?: number } = {}): Promise<{ launches: CreatorLaunchEntry[]; totalEarlier: number } | null> {
  const res = await readCreatorLaunches(token, opts.limit ?? CREATOR.maxHistory);
  return res ? { launches: res.launches, totalEarlier: res.totalEarlier } : null;
}

export async function runCreator(token: TokenInfo, opts: { deadlineMs?: number } = {}): Promise<CreatorResult> {
  try {
    const t0 = Date.now();
    const serverBudget = opts.deadlineMs !== undefined && opts.deadlineMs - t0 > 15_000;
    const ascendMs = serverBudget ? 7_000 : ASCEND_DEADLINE_MS;
    const read = await readCreatorLaunches(token, CREATOR.maxHistory, ascendMs);
    if (read === null) return scoreCreator(null);
    const { launches, totalEarlier, allBlocks, failedPads } = read;
    if (launches.length === 0) return scoreCreator([]);

    // 7.2 & 7.3: Primary path — on-chain pool state via PoolManager.extsload + real block timestamps
    let onChainResult: CreatorResult | null = null;
    let onChainBlockFailed = false;
    let onChainFailedTokens = new Set<string>();
    try {
      const head = await blockNumber();
      const headTs = await blockTimestamp(head);
      const refBlock = Math.max(0, head - 50_000);
      const refTs = await blockTimestamp(refBlock);
      const secPerBlock = head > refBlock && headTs > refTs ? (headTs - refTs) / (head - refBlock) : 0.13;
      const blocksIn24h = Math.round(86_400 / Math.max(0.05, secPerBlock));
      const cutoffBlock = Math.max(0, head - blocksIn24h);
      const launches24h = allBlocks.filter((b) => {
        if (b >= cutoffBlock) return true;
        const ts = interpolateBlockTs(b, refBlock, refTs, head, headTs);
        return headTs - ts <= 86_400;
      }).length;

      const fateBudgetMs = serverBudget && opts.deadlineMs !== undefined
        ? Math.max(6_000, Math.min(11_000, opts.deadlineMs - Date.now() - 2_000))
        : 6_000;
      const fates = await readCreatorTokenFates(launches, head, headTs, { budgetMs: fateBudgetMs, maxSwapChecks: MEDIAN_LIFE_WINDOW });
      onChainFailedTokens = new Set(fates.filter((f) => f.outcome === 'unknown' && f.readFailed).map((f) => f.token.toLowerCase()));
      const resolvedCount = fates.filter((f) => f.outcome !== 'unknown').length;
      if (resolvedCount > 0 || launches24h >= CREATOR.launchFarm24h) {
        onChainResult = scoreCreatorOnChain({ fates, totalEarlier, launches24h, lifeWindow: MEDIAN_LIFE_WINDOW });
      }
    } catch {
      onChainBlockFailed = true;
    }

    if (onChainResult) {
      if (failedPads.length > 0) {
        onChainResult.evidence.push(`Could not read history on ${failedPads.map((p) => LAUNCHPADS[p].name).join(', ')}.`);
        if (onChainResult.level === 'low') onChainResult.level = 'caution';
      }
      return onChainResult;
    }

    // Fallback when on-chain Multicall3/block timestamp is unavailable (e.g. unit test mocks or custom pools)
    const onChainReadFailed = onChainBlockFailed || onChainFailedTokens.size > 0;
    const all: Map<string, DexPair[]> | null = await dexPairsMany(launches.map((l) => l.token)).catch(() => null);
    if (all === null) return scoreCreator(null);

    const prev: PrevLaunch[] = [];
    const resolvedByDex = new Set<string>();
    let skipped = 0;
    for (const l of launches) {
      const k = l.token.toLowerCase();
      const reported = (all.get(k) ?? []).map((p) => p.liquidityUsd).filter((x): x is number => x !== null);
      if (reported.length) {
        prev.push({ token: l.token, liquidityUsd: Math.max(...reported) });
        resolvedByDex.add(k);
      } else {
        skipped++;
      }
    }
    if (prev.length === 0) {
      if (totalEarlier >= CREATOR.serialLaunches) {
        return {
          id: 'creator',
          level: 'caution',
          value: `serial launcher · ${totalEarlier} launches · uncheckable`,
          evidence: [
            `Serial launcher: ${totalEarlier}${totalEarlier >= CREATOR.maxHistory ? ' or more' : ''} earlier tokens from this wallet.`,
            ...(onChainReadFailed ? ['On-chain pool state reads failed.'] : []),
            'DexScreener reports no liquidity for any of them.',
          ],
          totalEarlier,
          ...(onChainReadFailed ? { incomplete: true } : {}),
        };
      }
      return {
        id: 'creator',
        level: 'unknown',
        value: `${totalEarlier} earlier launches · not checkable`,
        evidence: [
          ...(onChainReadFailed ? ['On-chain pool state reads failed.'] : []),
          'DexScreener reports no liquidity for any of them.',
        ],
        totalEarlier,
        ...(onChainReadFailed ? { incomplete: true } : {}),
      };
    }
    const r = scoreCreator(prev, totalEarlier);
    if (skipped) {
      if (!r.value.startsWith('serial')) r.value = `${r.value} · ${totalEarlier} launches`;
      r.evidence.push(`${skipped} earlier tokens left out: DexScreener reports no liquidity for them.`);
      if (r.level === 'low' && skipped >= CREATOR.uncheckableCaution) r.level = 'caution';
    }
    if (onChainReadFailed) {
      const unresolvedFailed = onChainBlockFailed
        ? skipped
        : [...onChainFailedTokens].filter((t) => !resolvedByDex.has(t)).length;
      if (unresolvedFailed > 0) {
        const dead = r.diedCount ?? 0;
        const serial = totalEarlier >= CREATOR.serialLaunches;
        const worstLevel = dead + unresolvedFailed >= 2 ? 'high' : dead + unresolvedFailed === 1 || serial ? 'caution' : 'low';
        if (worstLevel !== r.level) r.incomplete = true;
      }
    }
    if (failedPads.length > 0) {
      r.evidence.push(`Could not read history on ${failedPads.map((p) => LAUNCHPADS[p].name).join(', ')}.`);
      if (r.level === 'low') r.level = 'caution';
    }
    return r;
  } catch {
    return scoreCreator(null);
  }
}
