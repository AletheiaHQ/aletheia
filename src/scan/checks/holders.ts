import type { CheckResult, TokenInfo } from '../../lib/types';
import { HOLDERS, usd } from '../config';
import { getLogs, getLogsBackward, ethCall, blockNumber, type Deadline } from '../../chain/rpc';
import { balancesOf } from '../../chain/multicall';
import { TRANSFER_TOPIC, NON_HOLDER_ADDRESSES, BURN_ADDRESSES, LAUNCHPADS } from '../../chain/launchpads';
import { fromWord } from '../../lib/address';
import type { DexPair } from '../../chain/dex';
import type { OnChainMarket } from '../../chain/poolState';

const BURN_SET = new Set(BURN_ADDRESSES.map((a) => a.toLowerCase()));

export interface Transfer { from: string; to: string; value: bigint; block: number }
export interface MarketContext {
  volume24hUsd?: number | null;
  liquidityUsd?: number | null;
  quoteLiquidityUsd?: number | null;
}
export interface HoldersResult extends CheckResult {
  /** wallets sorted by share, largest first (non-holders left out) */
  holders?: { address: string; share: number }[];
  /** wallets that received tokens in the creation block (excluding non-holders) */
  firstBlockBuyers?: string[];
  /** wallets that received tokens straight from the creator */
  fromCreator?: string[];
  /** share held by the pool (excluded non-burn contracts), 0..1 */
  poolShare?: number;
  /** share sitting in standard burn addresses (0x0, 0x...0001, 0x...dead), 0..1 */
  burnShare?: number;
  /** false when wash-trading / circular-volume signals fired (7.6 / B5) */
  organicVolume?: boolean;
  /** wallets that bought and sold back within minutes (7.6) */
  roundTripWallets?: number;
  /** total transfer count observed */
  transferCount?: number;
}

/** Counts wallets that received tokens and sent them back out within maxBlocks (~5 min). */
export function countRoundTripWallets(transfers: Transfer[], exclude: Set<string>, maxBlocks = HOLDERS.roundTripMaxBlocks): number {
  const firstIn = new Map<string, number>();
  const roundTrips = new Set<string>();
  for (const t of transfers) {
    const from = t.from.toLowerCase();
    const to = t.to.toLowerCase();
    if (!exclude.has(to) && !BURN_SET.has(to)) {
      const prev = firstIn.get(to);
      if (prev === undefined || t.block < prev) firstIn.set(to, t.block);
    }
    if (!exclude.has(from) && !BURN_SET.has(from)) {
      const boughtAt = firstIn.get(from);
      if (boughtAt !== undefined && t.block >= boughtAt && t.block - boughtAt <= maxBlocks) {
        roundTrips.add(from);
      }
    }
  }
  return roundTrips.size;
}

/**
 * Holder concentration & organic volume check. Normally balances come from replaying every transfer since creation.
 * For a busy token `balances` holds real balanceOf readings for the wallets seen in its earliest and latest transfers
 * instead (`sampled` = how many wallets were read); `transfers` then holds only the earliest ones.
 */
export function scoreHolders(input: {
  transfers: Transfer[];
  truncated: boolean;
  createdBlock: number;
  exclude: string[];
  supply: bigint;
  creator?: string | null;
  balances?: Map<string, bigint>;
  sampled?: number;
  market?: MarketContext;
  totalTransfers?: number;
}): HoldersResult {
  if (input.truncated && !input.balances) return { id: 'holders', level: 'unknown', value: 'too many transfers to read in time', evidence: [], incomplete: true };
  if (input.supply <= 0n) return { id: 'holders', level: 'unknown', value: 'supply unreadable', evidence: [], incomplete: true };
  const ex = new Set(input.exclude.map((a) => a.toLowerCase()));
  const bal = new Map<string, bigint>();
  const firstBlock = new Set<string>(), fromCreator = new Set<string>();
  const creator = input.creator?.toLowerCase();
  for (const t of input.transfers) {
    const from = t.from.toLowerCase(), to = t.to.toLowerCase();
    if (!input.balances) {
      bal.set(from, (bal.get(from) ?? 0n) - t.value);
      bal.set(to, (bal.get(to) ?? 0n) + t.value);
    }
    if (t.block === input.createdBlock && !ex.has(to) && to !== creator) firstBlock.add(to);
    if (creator && from === creator && !ex.has(to)) fromCreator.add(to);
  }
  if (input.balances) for (const [a, v] of input.balances) bal.set(a.toLowerCase(), v);
  const share = (v: bigint) => Number((v * 1_000_000n) / input.supply) / 1_000_000;
  const holders = [...bal.entries()]
    .filter(([a, v]) => v > 0n && !ex.has(a) && !BURN_SET.has(a))
    .sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : 0))
    .map(([address, v]) => ({ address, share: share(v) }));
  const burn = [...BURN_SET].reduce((s, a) => s + (bal.get(a) && bal.get(a)! > 0n ? share(bal.get(a)!) : 0), 0);
  const pool = [...ex].filter((a) => !BURN_SET.has(a)).reduce((s, a) => s + (bal.get(a) && bal.get(a)! > 0n ? share(bal.get(a)!) : 0), 0);
  const nonPoolShare = holders.reduce((s, h) => s + h.share, 0);
  const top10 = holders.slice(0, 10).reduce((s, h) => s + h.share, 0);
  const pct = Math.round(top10 * 100);
  const pctText = top10 > 0 && pct === 0 ? '<1' : String(pct);
  const txCount = input.totalTransfers ?? input.transfers.length;
  const roundTrips = countRoundTripWallets(input.transfers, ex);

  // 7.6 / B5: Organic volume / wash-trading signals
  const vol = input.market?.volume24hUsd ?? null;
  const liq = input.market?.liquidityUsd ?? null;
  const volToLiq = vol !== null && liq !== null && liq > 0 ? vol / liq : null;
  const extremeVolLiq = volToLiq !== null && volToLiq > HOLDERS.washVolToLiq;
  const dustWithHeavyTx = nonPoolShare < HOLDERS.washMaxNonPoolShare && txCount >= HOLDERS.washMinTransfers;
  const heavyRoundTrips = roundTrips >= HOLDERS.roundTripMinWallets && (volToLiq !== null && volToLiq > 10 || (nonPoolShare < 0.01 && txCount >= 200));
  const nonOrganic = extremeVolLiq || dustWithHeavyTx || heavyRoundTrips;

  if (nonOrganic) {
    const nonPoolPct = (nonPoolShare * 100).toFixed(nonPoolShare < 0.0001 ? 4 : 3).replace(/0+$/, '').replace(/\.$/, '');
    const headline = vol !== null && liq !== null && liq > 0
      ? `Volume ${usd(vol)} on ${usd(liq)} liquidity · holders outside the pool own ${nonPoolPct}% · volume looks circular.`
      : `Holders outside the pool own ${nonPoolPct}% across ${txCount.toLocaleString('en-US')} transfers · volume looks circular.`;
    const evidence = [headline];
    if (roundTrips > 0) evidence.push(`${roundTrips} wallets bought and sold back within minutes.`);
    evidence.push(`${holders.length} ${holders.length === 1 ? 'wallet holds' : 'wallets hold'} the token outside the pool.`);
    return {
      id: 'holders',
      level: 'high',
      value: 'volume not organic',
      evidence,
      holders,
      firstBlockBuyers: [...firstBlock],
      fromCreator: [...fromCreator],
      poolShare: pool,
      burnShare: burn,
      organicVolume: false,
      roundTripWallets: roundTrips,
      transferCount: txCount,
    };
  }

  if (holders.length === 0) {
    return {
      id: 'holders',
      level: 'unknown',
      value: 'too early: 0 holders',
      evidence: ['Every token sits in the pool or burn addresses; no wallet holds any yet.'],
      holders,
      firstBlockBuyers: [...firstBlock],
      fromCreator: [...fromCreator],
      poolShare: pool,
      burnShare: burn,
      organicVolume: true,
      roundTripWallets: roundTrips,
      transferCount: txCount,
    };
  }

  const evidence = [`Top 10 wallets hold ${pctText}% of the supply (pool and burn addresses left out).`,
    input.balances
      ? `Busy token: balances were read for ${input.sampled ?? holders.length} wallets from its earliest and latest transfers, so a quiet large holder could be missed.`
      : `${holders.length} ${holders.length === 1 ? 'wallet holds' : 'wallets hold'} the token.`];
  if (burn >= 0.01) evidence.push(`${Math.round(burn * 100)}% of the supply sits in burn addresses.`);
  if (firstBlock.size) evidence.push(`${firstBlock.size} buyers in the first block`);
  if (fromCreator.size) evidence.push(`${fromCreator.size} wallets received tokens straight from the creator`);
  if (roundTrips >= HOLDERS.roundTripMinWallets) evidence.push(`${roundTrips} wallets bought and sold back within minutes.`);
  // the creator still sitting on a big share can sell it into the pool at any time
  const creatorShare = creator ? holders.find((h) => h.address === creator)?.share ?? 0 : 0;
  const creatorPct = Math.round(creatorShare * 1000) / 10;
  if (creatorShare >= HOLDERS.creatorNote) evidence.unshift(`The creator wallet still holds ${creatorPct}% of the supply.`);
  let level: HoldersResult['level'] =
    top10 > HOLDERS.highTop10 || firstBlock.size > HOLDERS.maxFirstBlockBuyers || creatorShare >= HOLDERS.creatorHigh
      ? 'high'
      : top10 > HOLDERS.lowTop10 || creatorShare >= HOLDERS.creatorNote
        ? 'caution'
        : 'low';
  let value = `top 10 · ${input.balances && pctText !== '<1' ? '≈' : ''}${pctText}%` + (creatorShare >= HOLDERS.creatorNote ? ` · creator ${creatorPct}%` : '');

  // B21: a brand-new token with only a handful of exact holders must never read LOW
  if (!input.balances && holders.length < HOLDERS.minHoldersForLow && level === 'low') {
    level = 'unknown';
    value = `too early: ${holders.length} ${holders.length === 1 ? 'holder' : 'holders'}`;
    evidence.unshift(`Only ${holders.length} ${holders.length === 1 ? 'wallet holds' : 'wallets hold'} this token outside the pool — too early to score holder spread.`);
  }

  return {
    id: 'holders',
    level,
    value,
    evidence,
    holders,
    firstBlockBuyers: [...firstBlock],
    fromCreator: [...fromCreator],
    poolShare: pool,
    burnShare: burn,
    organicVolume: true,
    roundTripWallets: roundTrips,
    transferCount: txCount,
  };
}

const toTransfers = (logs: { topics: string[]; data: string; blockNumber: string }[]): Transfer[] => logs.filter((l) => l.topics.length === 3).map((l) => ({
  from: fromWord(l.topics[1]), to: fromWord(l.topics[2]), value: BigInt(l.data === '0x' ? 0 : l.data), block: parseInt(l.blockNumber, 16),
}));

export async function readTransfers(token: string, fromBlock: number, maxLogs = HOLDERS.exactLogs, deadline?: Deadline): Promise<{ transfers: Transfer[]; truncated: boolean }> {
  const { logs, truncated } = await getLogs({ address: token, topics: [TRANSFER_TOPIC], fromBlock, toBlock: 'latest' }, { maxLogs, chunk: 500_000, deadline });
  return { transfers: toTransfers(logs), truncated };
}

export async function runHolders(
  token: TokenInfo,
  opts: { pairs?: Promise<DexPair[]>; onChainMarket?: Promise<OnChainMarket | null> } = {},
): Promise<HoldersResult> {
  try {
    const t0 = Date.now(), from = token.createdBlock ?? 0;
    const sleep = (ms: number) => new Promise<null>((r) => setTimeout(() => r(null), Math.max(0, ms)));
    // the full history if it is short; a busy token stops at exactLogs or at the deadline, whichever comes first
    let earlyDone = false, earlyDeadline = t0 + 3_000;
    const early = readTransfers(token.address, from, HOLDERS.exactLogs, () => earlyDeadline).finally(() => { earlyDone = true; });
    const supplyP = ethCall(token.address, '0x18160ddd');
    // busy check: hundreds of transfers in the last 5 minutes means a full replay can't finish in time
    const busyP = blockNumber()
      .then((head) => getLogs({ address: token.address, topics: [TRANSFER_TOPIC], fromBlock: Math.max(from, head - 3000), toBlock: head }, { maxLogs: HOLDERS.busyProbe, chunk: 3000 }))
      .then((r) => r.truncated).catch(() => false);
    const recentP = (async () => {
      const busy = await Promise.race([busyP, sleep(1_200)]);
      if (busy === true) earlyDeadline = Math.min(earlyDeadline, Date.now() + 1_000); // the early read only needs the first buyers
      else {
        // quiet (or no answer yet): give the full replay until 1.2 s; if it finished, nothing more is needed
        await Promise.race([early.catch(() => null), sleep(t0 + 1_200 - Date.now())]);
        if (earlyDone && !(await early).truncated) return [];
      }
      return toTransfers(await getLogsBackward({ address: token.address, topics: [TRANSFER_TOPIC] }, { maxLogs: HOLDERS.recentLogs, chunk: 3000, stopAt: from, deadline: Date.now() + 2_500 }));
    })();
    recentP.catch(() => {});

    const marketP: Promise<MarketContext> = (async () => {
      const [ps, oc] = await Promise.all([
        opts.pairs ? opts.pairs.catch(() => [] as DexPair[]) : Promise.resolve([] as DexPair[]),
        opts.onChainMarket ? opts.onChainMarket.catch(() => null) : Promise.resolve(null),
      ]);
      const self = token.address.toLowerCase();
      const ownPairs = ps.filter((p) => !p.baseToken?.address || p.baseToken.address.toLowerCase() === self);
      const top = ownPairs[0] ?? ps[0];
      return {
        volume24hUsd: top?.volume24h ?? null,
        liquidityUsd: oc?.twoSidedLiquidityUsd ?? top?.liquidityUsd ?? null,
        quoteLiquidityUsd: oc?.quoteLiquidityUsd ?? null,
      };
    })();

    const [{ transfers, truncated }, supplyHex, market] = await Promise.all([early, supplyP, marketP]);
    const exclude = [...NON_HOLDER_ADDRESSES, ...(token.launchpad ? [LAUNCHPADS[token.launchpad].poolManager] : [])];
    const base = { createdBlock: token.createdBlock ?? -1, exclude, supply: BigInt(supplyHex), creator: token.creator, market };
    if (!truncated) { recentP.catch(() => {}); return scoreHolders({ ...base, transfers, truncated: false, totalTransfers: transfers.length }); }
    // busy token: read real balances for the wallets in its earliest and newest transfers
    const recent = await recentP;
    // early buyers first (a share of the slots), then the newest wallets, so neither crowds the other out
    const seen = new Set<string>();
    const take = (ts: Transfer[], cap: number) => { for (const t of ts) for (const w of [t.to, t.from]) if (seen.size < cap) seen.add(w.toLowerCase()); };
    take(transfers, Math.floor(HOLDERS.maxSampled * 0.4));
    take([...recent].reverse(), HOLDERS.maxSampled);
    for (const e of exclude) seen.add(e.toLowerCase());
    if (token.creator) seen.add(token.creator.toLowerCase()); // always read the creator's own balance
    seen.delete('0x0000000000000000000000000000000000000000');
    const balances = await balancesOf(token.address, [...seen]);
    const combinedTx = transfers.length + recent.length;
    return scoreHolders({ ...base, transfers: [...transfers, ...recent], truncated: false, balances, sampled: seen.size, totalTransfers: combinedTx });
  } catch {
    return { id: 'holders', level: 'unknown', value: 'holders unreadable right now', evidence: [], incomplete: true };
  }
}
