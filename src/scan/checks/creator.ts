import type { CheckResult, Launchpad, TokenInfo } from '../../lib/types';
import { CREATOR } from '../config';
import { LAUNCHPADS } from '../../chain/launchpads';
import { getLogs, FULL_RANGE } from '../../chain/rpc';
import { dexPairsMany, type DexPair } from '../../chain/dex';
import { pad32, fromWord, short } from '../../lib/address';
import { tokenOfLaunchTx } from '../launchInfo';

export interface PrevLaunch { token: string; liquidityUsd: number | null }
export interface CreatorLaunchEntry { token: string; block: number; launchpad: Launchpad }

const ALL_PADS: Launchpad[] = ['montra', 'eleos', 'ascend'];
const ASCEND_DEADLINE_MS = 4_000;
const ASCEND_MAX_LOGS = 5_000;

/** prev = earlier launches whose liquidity could be read; total = all earlier launches found (some may be unreadable). */
export function scoreCreator(prev: PrevLaunch[] | null, total = prev?.length ?? 0): CheckResult {
  if (prev === null) return { id: 'creator', level: 'unknown', value: 'creator history unavailable', evidence: [] };
  if (prev.length === 0) return { id: 'creator', level: 'caution', value: 'first launch', evidence: ['No earlier launches from this wallet on Montra, Ascend or Eleos.'] };
  const isDead = (p: PrevLaunch) => p.liquidityUsd === null || p.liquidityUsd < CREATOR.deadLiquidityUsd;
  const dead = prev.filter(isDead).length;
  const serial = total >= CREATOR.serialLaunches;
  const level = dead >= 2 ? 'high' : dead === 1 || serial ? 'caution' : 'low';
  const evidence = prev.map((p) => `${short(p.token)}: ${p.liquidityUsd === null ? 'no pool left' : isDead(p) ? `liquidity $${Math.round(p.liquidityUsd)}` : 'still trading'}`);
  if (serial) evidence.unshift(`Serial launcher: ${total}${total >= CREATOR.maxHistory ? ' or more' : ''} earlier tokens from this wallet.`);
  return { id: 'creator', level, value: serial ? `serial launcher · ${dead} of ${prev.length} rugged` : `${dead} of ${prev.length} rugged`, evidence };
}

async function launchesOnPad(pad: Launchpad, creator: string, self: string, limit: number): Promise<CreatorLaunchEntry[]> {
  const lp = LAUNCHPADS[pad];
  if ('topic' in lp.creatorIn && lp.tokenIn) {
    const topics: (string | null)[] = [lp.launchTopic];
    for (let i = 1; i < lp.creatorIn.topic; i++) topics.push(null);
    topics.push(pad32(creator));
    const { logs } = await getLogs({ address: lp.launcher, topics, fromBlock: 0, toBlock: 'latest' }, { chunk: FULL_RANGE });
    const ti = lp.tokenIn.topic;
    return logs
      .filter((l) => l.address.toLowerCase() === lp.launcher && l.topics.length > ti)
      .map((l) => ({ token: fromWord(l.topics[ti]), block: parseInt(l.blockNumber, 16), launchpad: pad }))
      .filter((x) => x.token !== self);
  }
  const { logs } = await getLogs(
    { address: lp.launcher, topics: [lp.launchTopic], fromBlock: 0, toBlock: 'latest' },
    { chunk: FULL_RANGE, maxLogs: ASCEND_MAX_LOGS, deadline: Date.now() + ASCEND_DEADLINE_MS },
  );
  const w = 'dataWord' in lp.creatorIn ? lp.creatorIn.dataWord : 0;
  const mine = logs
    .filter((l) => l.address.toLowerCase() === lp.launcher && l.data.length >= 2 + 64 * (w + 1))
    .filter((l) => fromWord(l.data.slice(2 + 64 * w, 2 + 64 * (w + 1))) === creator)
    .reverse()
    .slice(0, limit);
  const resolved = await Promise.all(
    mine.map(async (l) => {
      const t = await tokenOfLaunchTx(l.transactionHash).catch(() => null);
      return t && t !== self ? { token: t, block: parseInt(l.blockNumber, 16), launchpad: pad } : null;
    }),
  );
  return resolved.filter((x): x is CreatorLaunchEntry => x !== null);
}

async function readCreatorLaunches(token: TokenInfo, limit: number): Promise<{ launches: CreatorLaunchEntry[]; failedPads: Launchpad[] } | null> {
  if (!token.creator) return null;
  const self = token.address.toLowerCase();
  const creator = token.creator.toLowerCase();

  const settled = await Promise.allSettled(ALL_PADS.map((pad) => launchesOnPad(pad, creator, self, limit)));
  const failedPads: Launchpad[] = [];
  const byToken = new Map<string, CreatorLaunchEntry>();

  settled.forEach((res, idx) => {
    const pad = ALL_PADS[idx];
    if (res.status === 'rejected') {
      failedPads.push(pad);
      return;
    }
    for (const entry of res.value) {
      const prev = byToken.get(entry.token);
      if (!prev || entry.block > prev.block) byToken.set(entry.token, entry);
    }
  });

  // Never report "first launch" or drop rugs when the token's own launchpad failed or all found results are empty under partial failure
  if (failedPads.length === ALL_PADS.length) return null;
  if (token.launchpad && failedPads.includes(token.launchpad)) return null;
  if (failedPads.length > 0 && byToken.size === 0) return null;

  return { launches: [...byToken.values()].sort((a, b) => b.block - a.block).slice(0, limit), failedPads };
}

/** Earlier launches by the same creator across Montra, Eleos, and Ascend, newest first, excluding this token. */
export async function creatorLaunches(token: TokenInfo, opts: { limit?: number } = {}): Promise<CreatorLaunchEntry[] | null> {
  const res = await readCreatorLaunches(token, opts.limit ?? CREATOR.maxHistory);
  return res ? res.launches : null;
}

export async function runCreator(token: TokenInfo): Promise<CheckResult> {
  try {
    const read = await readCreatorLaunches(token, CREATOR.maxHistory);
    if (read === null) return scoreCreator(null);
    const { launches, failedPads } = read;
    if (launches.length === 0) return scoreCreator([]);

    const all: Map<string, DexPair[]> | null = await dexPairsMany(launches.map((l) => l.token)).catch(() => null);
    if (all === null) return scoreCreator(null);

    const prev: PrevLaunch[] = [];
    let skipped = 0;
    for (const l of launches) {
      const reported = (all.get(l.token.toLowerCase()) ?? []).map((p) => p.liquidityUsd).filter((x): x is number => x !== null);
      if (reported.length) prev.push({ token: l.token, liquidityUsd: Math.max(...reported) }); else skipped++;
    }
    if (prev.length === 0) {
      if (launches.length >= CREATOR.serialLaunches) {
        return {
          id: 'creator',
          level: 'caution',
          value: `serial launcher · ${launches.length} launches · uncheckable`,
          evidence: [
            `Serial launcher: ${launches.length}${launches.length >= CREATOR.maxHistory ? ' or more' : ''} earlier tokens from this wallet.`,
            'DexScreener reports no liquidity for any of them.',
          ],
        };
      }
      return { id: 'creator', level: 'unknown', value: `${launches.length} earlier launches · not checkable`, evidence: ['DexScreener reports no liquidity for any of them.'] };
    }
    const r = scoreCreator(prev, launches.length);
    if (skipped) {
      if (!r.value.startsWith('serial')) r.value = `${r.value} · ${launches.length} launches`;
      r.evidence.push(`${skipped} earlier tokens left out: DexScreener reports no liquidity for them.`);
      if (r.level === 'low' && skipped >= CREATOR.uncheckableCaution) r.level = 'caution';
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
