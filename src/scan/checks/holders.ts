import type { CheckResult, TokenInfo } from '../../lib/types';
import { HOLDERS, usd } from '../config';
import { rpc, getLogs, getLogsBackwardWithStatus, ethCall, blockNumber, type Deadline, type RpcLog } from '../../chain/rpc';
import { balancesOf } from '../../chain/multicall';
import { TRANSFER_TOPIC, BURN_ADDRESSES, LAUNCHPADS } from '../../chain/launchpads';
import { fromWord, short } from '../../lib/address';
import type { DexPair } from '../../chain/dex';
import type { OnChainMarket } from '../../chain/poolState';
import { floatToWei } from '../../chain/quote';
import { readSecondaryPools, V4_POSITION_MANAGER, type SecondaryPoolHolding } from '../otherPools';
import { computeSniperAndBundleFromLogs, type SniperBundleStats } from '../firstBuyers';

const BURN_SET = new Set(BURN_ADDRESSES.map((a) => a.toLowerCase()));
const MIN_TRUNCATED_SAMPLE = 100;

/**
 * B1.2: Only the manager of the token's OWN launch pool (plus its hook/launcher and burn addresses)
 * counts as "the pool" / non-holder. Other PoolManagers are NOT excluded so hidden bags parked in
 * a second pool on another manager (e.g. Eleos token parked in Shared PM) remain visible.
 */
export function launchPoolExclusions(token: TokenInfo): string[] {
  const out = new Set<string>(BURN_ADDRESSES.map((a) => a.toLowerCase()));
  if (token.poolManager && /^0x[0-9a-f]{40}$/i.test(token.poolManager)) {
    out.add(token.poolManager.toLowerCase());
  }
  if (token.hook && /^0x[0-9a-f]{40}$/i.test(token.hook)) {
    out.add(token.hook.toLowerCase());
  }
  if (token.launchpad) {
    const lp = LAUNCHPADS[token.launchpad];
    if (!token.poolManager || !/^0x[0-9a-f]{40}$/i.test(token.poolManager)) out.add(lp.poolManager.toLowerCase());
    out.add(lp.hook.toLowerCase());
    out.add(lp.launcher.toLowerCase());
  }
  return [...out];
}

export interface Transfer { from: string; to: string; value: bigint; block: number; txHash?: string; logIndex?: number }
export interface MarketContext {
  volume24hUsd?: number | null;
  liquidityUsd?: number | null;
  quoteLiquidityUsd?: number | null;
}
export interface HoldersResult extends CheckResult {
  /** wallets sorted by share, largest first (non-holders left out; secondary-pool unknown owners carry `label`) */
  holders?: { address: string; share: number; label?: string }[];
  /** wallets that received tokens in the creation block (excluding non-holders) */
  firstBlockBuyers?: string[];
  /** wallets that received tokens straight from the creator */
  fromCreator?: string[];
  /** share held by the launch pool (excluded non-burn contracts), 0..1 */
  poolShare?: number;
  /** share sitting in standard burn addresses (0x0, 0x...0001, 0x...dead), 0..1 */
  burnShare?: number;
  /** false when wash-trading / circular-volume signals fired (7.6 / B5) */
  organicVolume?: boolean;
  /** wallets that bought and sold back within minutes (7.6) */
  roundTripWallets?: number;
  /** total transfer count observed */
  transferCount?: number;
  /** C3.5: First-10-block sniper & same-tx bundle facts (informational only in C3; does not alter level/score). */
  sniperStats?: SniperBundleStats;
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
  secondaryPools?: SecondaryPoolHolding[];
  secondaryPoolManagers?: string[];
  secondaryIncomplete?: boolean;
  secondaryNotes?: string[];
  /** G1: dedicated launch-block Transfer logs (fromBlock === toBlock === createdBlock). */
  launchBlockTransfers?: Transfer[];
  /** G1: true when the dedicated launch-block Transfer read failed. */
  launchBlockFailed?: boolean;
  /** G1: true when truncated early/recent sampling was cut short (empty early after retry or <100 wallets due to deadline). */
  samplingIncomplete?: boolean;
  samplingNotes?: string[];
  /** C3.5: First-10-block sniper & same-tx bundle facts to append as factual Holders evidence (no level/score change). */
  sniperStats?: SniperBundleStats | null;
}): HoldersResult {
  const ex = new Set(input.exclude.map((a) => a.toLowerCase()));
  const secondaryPms = new Set([
    ...(input.secondaryPools ?? []).map((sp) => sp.poolManager.toLowerCase()),
    ...(input.secondaryPoolManagers ?? []).map((a) => a.toLowerCase()),
  ]);
  const creator = input.creator?.toLowerCase();

  // G1: Always derive firstBlockBuyers from dedicated launch-block logs when provided (else fallback to transfers)
  const firstBlock = new Set<string>();
  const firstBlockSource = input.launchBlockTransfers ?? input.transfers;
  for (const t of firstBlockSource) {
    const to = t.to.toLowerCase();
    if (t.block === input.createdBlock && !ex.has(to) && !secondaryPms.has(to) && to !== creator) firstBlock.add(to);
  }
  const provenFirstBlockHigh = firstBlock.size > HOLDERS.maxFirstBlockBuyers;
  const anyIncomplete = Boolean(input.secondaryIncomplete || input.launchBlockFailed || input.samplingIncomplete);

  const firstBlockLabel = (n: number) =>
    `${n} ${n === 1 ? 'wallet' : 'wallets'} received tokens in the launch block`;

  const sniperEvidenceLines = (): string[] => {
    const s = input.sniperStats;
    if (!s) return [];
    const out: string[] = [];
    if (s.sniperBuyers > 0 && s.sniperPct > 0) {
      out.push(`Snipers (first 10 blocks): ${s.sniperBuyers} ${s.sniperBuyers === 1 ? 'buyer' : 'buyers'} took ${s.sniperPct}% of supply.`);
    }
    if (s.bundleTxs > 0 && s.bundlePct > 0) {
      out.push(`Bundled buys (3+ buyers in one tx): ${s.bundleBuyers} buyers took ${s.bundlePct}% of supply across ${s.bundleTxs} ${s.bundleTxs === 1 ? 'transaction' : 'transactions'}.`);
    }
    return out;
  };

  const unreadableResult = (fallbackValue: string, extraEv: string[] = []): HoldersResult => {
    // G1.4: An incomplete Holders result keeps a HIGH it has already proven (e.g. >20 first-block buyers)
    if (provenFirstBlockHigh) {
      return {
        id: 'holders',
        level: 'high',
        value: firstBlockLabel(firstBlock.size),
        evidence: [firstBlockLabel(firstBlock.size), ...sniperEvidenceLines(), ...extraEv],
        firstBlockBuyers: [...firstBlock],
        ...(input.sniperStats ? { sniperStats: input.sniperStats } : {}),
        incomplete: true,
      };
    }
    return { id: 'holders', level: 'unknown', value: fallbackValue, evidence: [...sniperEvidenceLines(), ...extraEv], incomplete: true };
  };

  if (input.truncated && !input.balances) return unreadableResult('too many transfers to read in time');
  // F2: sampled/truncated history with zero readable balances or zero sampled wallets is unreadable, never 0 holders
  if (input.balances && (input.balances.size === 0 || input.sampled === 0)) {
    return unreadableResult('holders unreadable right now');
  }
  if (input.supply <= 0n) return unreadableResult('supply unreadable');

  const bal = new Map<string, bigint>();
  const holderLabels = new Map<string, string>();
  const fromCreator = new Set<string>();
  for (const t of input.transfers) {
    const from = t.from.toLowerCase(), to = t.to.toLowerCase();
    if (!input.balances) {
      bal.set(from, (bal.get(from) ?? 0n) - t.value);
      bal.set(to, (bal.get(to) ?? 0n) + t.value);
    }
    if (creator && from === creator && !ex.has(to) && !secondaryPms.has(to)) fromCreator.add(to);
  }
  if (input.launchBlockTransfers) {
    for (const t of input.launchBlockTransfers) {
      const from = t.from.toLowerCase(), to = t.to.toLowerCase();
      if (creator && from === creator && !ex.has(to) && !secondaryPms.has(to)) fromCreator.add(to);
    }
  }
  if (input.balances) for (const [a, v] of input.balances) bal.set(a.toLowerCase(), v);
  const share = (v: bigint) => Number((v * 1_000_000n) / input.supply) / 1_000_000;

  // B1.2: Reattribute tokens parked in any secondary pool (on the SAME manager or ANOTHER manager)
  // out of that PoolManager's balance and onto the resolved LP wallet (or a single unknown-owner holder).
  const secondaryEvidence: string[] = [];
  for (const sp of input.secondaryPools ?? []) {
    if (sp.tokens <= 0n || share(sp.tokens) < 0.0001) continue;
    const pm = sp.poolManager.toLowerCase();
    const curPmBal = bal.get(pm) ?? 0n;
    let moved = sp.tokens;
    if (curPmBal > 0n) {
      const deduct = sp.tokens > curPmBal ? curPmBal : sp.tokens;
      let rem = curPmBal - deduct;
      // Absorb tiny (<0.01% supply) float64/v4 rounding residual on a non-launch PoolManager so it never becomes a phantom holder.
      if (!ex.has(pm) && rem > 0n && share(rem) < 0.0001) {
        moved += rem;
        rem = 0n;
      }
      bal.set(pm, rem);
    }
    const spShare = share(moved);
    const spPct = Math.round(spShare * 100);
    const spPctText = spPct === 0 ? '<1' : String(spPct);
    if (sp.owner) {
      const owner = sp.owner.toLowerCase();
      bal.set(owner, (bal.get(owner) ?? 0n) + moved);
      if (creator && owner === creator) {
        secondaryEvidence.push(`${spPctText}% of supply sits in a second pool opened by the creator.`);
      } else {
        secondaryEvidence.push(`${spPctText}% of supply sits in a second pool held by ${short(owner)}.`);
      }
    } else {
      const syntheticKey = `second-pool:${sp.poolId.slice(0, 10)}`;
      bal.set(syntheticKey, (bal.get(syntheticKey) ?? 0n) + moved);
      holderLabels.set(syntheticKey, 'held in a second pool, owner unknown');
      secondaryEvidence.push(`${spPctText}% of supply sits in a second pool (held in a second pool, owner unknown).`);
    }
  }
  // Clear sub-0.01% v4 rounding dust (e.g. 1 wei left in Shared PM after LP removal) on known secondary PoolManagers.
  // Any meaningful unattributed balance (>=0.01% of supply) on another PoolManager remains visible as a holder.
  for (const pm of secondaryPms) {
    if (ex.has(pm)) continue;
    const rem = bal.get(pm) ?? 0n;
    if (rem > 0n && share(rem) < 0.0001) bal.set(pm, 0n);
  }
  if (input.secondaryNotes?.length) {
    secondaryEvidence.push(...input.secondaryNotes);
  }
  if (input.samplingNotes?.length) {
    secondaryEvidence.push(...input.samplingNotes);
  }
  if (input.launchBlockFailed) {
    secondaryEvidence.push('Launch-block transfers could not be read.');
  }
  if (input.secondaryIncomplete) {
    secondaryEvidence.push('Could not read all secondary pools for this token.');
  }

  const holders = [...bal.entries()]
    .filter(([a, v]) => v > 0n && !ex.has(a) && !BURN_SET.has(a))
    .sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : 0))
    .map(([address, v]) => {
      const label = holderLabels.get(address);
      return label ? { address, share: share(v), label } : { address, share: share(v) };
    });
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
    const evidence = [headline, ...sniperEvidenceLines(), ...secondaryEvidence];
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
      ...(input.sniperStats ? { sniperStats: input.sniperStats } : {}),
      ...(anyIncomplete ? { incomplete: true } : {}),
    };
  }

  if (holders.length === 0) {
    // F2 + G1.4: "too early: 0 holders" is ONLY allowed after a full, untruncated transfer history; keep proven HIGH if any
    if (input.truncated || input.balances !== undefined) {
      return unreadableResult('holders unreadable right now', secondaryEvidence);
    }
    if (provenFirstBlockHigh) {
      return {
        id: 'holders',
        level: 'high',
        value: firstBlockLabel(firstBlock.size),
        evidence: [firstBlockLabel(firstBlock.size), ...sniperEvidenceLines(), ...secondaryEvidence],
        holders,
        firstBlockBuyers: [...firstBlock],
        fromCreator: [...fromCreator],
        poolShare: pool,
        burnShare: burn,
        organicVolume: true,
        roundTripWallets: roundTrips,
        transferCount: txCount,
        ...(input.sniperStats ? { sniperStats: input.sniperStats } : {}),
        ...(anyIncomplete ? { incomplete: true } : {}),
      };
    }
    return {
      id: 'holders',
      level: 'unknown',
      value: 'too early: 0 holders',
      evidence: ['Every token sits in the pool or burn addresses; no wallet holds any yet.', ...sniperEvidenceLines(), ...secondaryEvidence],
      holders,
      firstBlockBuyers: [...firstBlock],
      fromCreator: [...fromCreator],
      poolShare: pool,
      burnShare: burn,
      organicVolume: true,
      roundTripWallets: roundTrips,
      transferCount: txCount,
      ...(input.sniperStats ? { sniperStats: input.sniperStats } : {}),
      ...(anyIncomplete ? { incomplete: true } : {}),
    };
  }

  const evidence = [`Top 10 wallets hold ${pctText}% of the supply (pool and burn addresses left out).`,
    input.balances
      ? `Busy token: balances were read for ${input.sampled ?? holders.length} wallets from its earliest and latest transfers, so a quiet large holder could be missed.`
      : `${holders.length} ${holders.length === 1 ? 'wallet holds' : 'wallets hold'} the token.`,
    ...secondaryEvidence];
  if (burn >= 0.01) evidence.push(`${Math.round(burn * 100)}% of the supply sits in burn addresses.`);
  if (firstBlock.size) evidence.push(firstBlockLabel(firstBlock.size));
  evidence.push(...sniperEvidenceLines());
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

  // G1.4: An incomplete Holders result keeps a proven HIGH (and caution) but must NEVER turn into a clean LOW
  if (anyIncomplete && level === 'low') {
    level = 'unknown';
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
    ...(input.sniperStats ? { sniperStats: input.sniperStats } : {}),
    ...(anyIncomplete ? { incomplete: true } : {}),
  };
}

const toTransfers = (logs: { topics: string[]; data: string; blockNumber: string; transactionHash?: string; logIndex?: string }[]): Transfer[] => logs.filter((l) => l.topics.length === 3).map((l) => ({
  from: fromWord(l.topics[1]),
  to: fromWord(l.topics[2]),
  value: BigInt(l.data === '0x' ? 0 : l.data),
  block: parseInt(l.blockNumber, 16),
  ...(l.transactionHash ? { txHash: l.transactionHash.toLowerCase() } : {}),
  ...(l.logIndex ? { logIndex: parseInt(l.logIndex, 16) } : {}),
}));

export async function readTransfers(token: string, fromBlock: number, maxLogs = HOLDERS.exactLogs, deadline?: Deadline): Promise<{ transfers: Transfer[]; rawLogs: RpcLog[]; truncated: boolean; timedOut: boolean }> {
  const { logs, truncated, timedOut } = await getLogs({ address: token, topics: [TRANSFER_TOPIC], fromBlock, toBlock: 'latest' }, { maxLogs, chunk: 500_000, deadline });
  return { transfers: toTransfers(logs), rawLogs: logs, truncated, timedOut };
}

export async function runHolders(
  token: TokenInfo,
  opts: {
    pairs?: Promise<DexPair[]>;
    onChainMarket?: Promise<OnChainMarket | null>;
    /** C3.5: First-10-block Swap logs + launch supply already read by readFirstBlockBuy (0 extra RPC). */
    earlySwaps?: Promise<{ swaps: RpcLog[]; launchSupply: bigint | null } | null>;
    /** G2: fired as soon as early or recent transfers yield candidate recipients (newest first, without waiting for pool reads). */
    onCandidates?: (candidates: string[]) => void;
    deadlineMs?: number;
  } = {},
): Promise<HoldersResult> {
  const exclude = launchPoolExclusions(token);
  const skipCand = new Set<string>([
    ...exclude,
    V4_POSITION_MANAGER.toLowerCase(),
    ...(token.otherPools ?? []).map((p) => p.poolManager.toLowerCase()),
    ...(token.creator ? [token.creator.toLowerCase()] : []),
  ]);
  let candidatesEmitted = false;
  const emitCandidatesFrom = (ts: Transfer[]) => {
    if (candidatesEmitted || !opts.onCandidates || !ts.length) return;
    const out: string[] = [];
    const seen = new Set<string>();
    for (let i = ts.length - 1; i >= 0 && out.length < 24; i--) {
      const to = ts[i].to.toLowerCase();
      if (skipCand.has(to) || seen.has(to)) continue;
      seen.add(to);
      out.push(to);
    }
    if (out.length > 0) {
      candidatesEmitted = true;
      opts.onCandidates(out);
    }
  };
  const finishCandidates = () => {
    if (!candidatesEmitted) {
      candidatesEmitted = true;
      opts.onCandidates?.([]);
    }
  };

  try {
    const t0 = Date.now(), from = token.createdBlock ?? 0;
    const scanDeadline = opts.deadlineMs ?? t0 + 13_500;
    const budgetScale = Math.max(1, Math.min(2.2, (scanDeadline - t0) / 13_500));
    const sleep = (ms: number) => new Promise<null>((r) => setTimeout(() => r(null), Math.max(0, ms)));

    // G1.1: Dedicated launch-block Transfer read (fromBlock === toBlock === createdBlock), independent of early deadline
    const launchBlockP: Promise<{ transfers: Transfer[]; rawLogs: RpcLog[]; failed: boolean }> =
      token.createdBlock !== null && token.createdBlock !== undefined
        ? rpc<RpcLog[]>('eth_getLogs', [{
            address: token.address,
            topics: [TRANSFER_TOPIC],
            fromBlock: '0x' + token.createdBlock.toString(16),
            toBlock: '0x' + token.createdBlock.toString(16),
          }])
            .then((logs) => ({ transfers: toTransfers(logs), rawLogs: logs, failed: false }))
            .catch(() => ({ transfers: [] as Transfer[], rawLogs: [] as RpcLog[], failed: true }))
        : Promise.resolve({ transfers: [] as Transfer[], rawLogs: [] as RpcLog[], failed: false });

    // the full history if it is short; a busy token stops at exactLogs or at the deadline, whichever comes first
    let earlyDone = false, earlyDeadline = t0 + Math.round(3_000 * budgetScale);
    const early = readTransfers(token.address, from, HOLDERS.exactLogs, () => earlyDeadline)
      .then((res) => {
        // G2: On full untruncated history, early.transfers ends at head (newest), so emit immediately!
        // On truncated busy history, wait for recentP (~0.5-1.5s) so Exit tests CURRENT holders instead of stale launch-day buyers.
        if (!res.truncated) emitCandidatesFrom(res.transfers);
        return { ...res, failed: false };
      })
      .catch(() => ({ transfers: [] as Transfer[], rawLogs: [] as RpcLog[], truncated: true, timedOut: true, failed: true }))
      .finally(() => { earlyDone = true; });
    const supplyP = ethCall(token.address, '0x18160ddd');
    supplyP.catch(() => {});
    // busy check: hundreds of transfers in the last 5 minutes means a full replay can't finish in time
    const busyP = blockNumber()
      .then((head) => getLogs({ address: token.address, topics: [TRANSFER_TOPIC], fromBlock: Math.max(from, head - 3000), toBlock: head }, { maxLogs: HOLDERS.busyProbe, chunk: 3000 }))
      .then((r) => r.truncated).catch(() => false);
    const recentP: Promise<{ transfers: Transfer[]; timedOut: boolean; failed: boolean }> = (async () => {
      const busy = await Promise.race([busyP, sleep(1_200)]);
      if (busy === true) earlyDeadline = Math.min(earlyDeadline, Date.now() + Math.round(2_200 * budgetScale)); // give early enough time for -32005 halvings
      else {
        // quiet (or no answer yet): give the full replay until 1.2 s; if it finished, nothing more is needed
        await Promise.race([early.catch(() => null), sleep(t0 + 1_200 - Date.now())]);
        const eRes = earlyDone ? await early : null;
        if (eRes && !eRes.truncated && !eRes.failed) return { transfers: [], timedOut: false, failed: false };
      }
      try {
        const res = await getLogsBackwardWithStatus(
          { address: token.address, topics: [TRANSFER_TOPIC] },
          { maxLogs: HOLDERS.recentLogs, chunk: 3_000, maxChunk: 48_000, stopAt: from, deadline: Math.min(Date.now() + Math.round(3_200 * budgetScale), scanDeadline - 2_000) },
        );
        const ts = toTransfers(res.logs);
        emitCandidatesFrom(ts);
        return { transfers: ts, timedOut: res.timedOut, failed: false };
      } catch {
        return { transfers: [], timedOut: true, failed: true };
      }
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

    const secondaryP = token.otherPools?.length
      ? Promise.all([
          supplyP,
          opts.onChainMarket ? opts.onChainMarket.catch(() => null) : Promise.resolve(null),
        ])
          .then(([h, oc]) => {
            const launchPoolTokens = oc && Number.isFinite(oc.tokenHuman) && oc.tokenHuman >= 0
              ? floatToWei(oc.tokenHuman, token.decimals ?? 18)
              : null;
            return readSecondaryPools(token.address, token.otherPools!, BigInt(h), {
              launchPoolManager: token.poolManager,
              launchPoolTokens,
              deadlineMs: Math.min(t0 + Math.round(12_000 * budgetScale), scanDeadline),
            });
          })
          .catch(() => ({ holdings: [] as SecondaryPoolHolding[], incomplete: true, checkedCount: 0, totalCount: token.otherPools!.length, logCalls: 0, notes: [] as string[] }))
      : Promise.resolve({ holdings: [] as SecondaryPoolHolding[], incomplete: false, checkedCount: 0, totalCount: 0, logCalls: 0, notes: [] as string[] });

    // Await early & launchBlock before waiting on secondary so G2 candidates & G1.2 retry never stall on secondary pools
    const [earlyInit, launchBlockRes] = await Promise.all([early, launchBlockP]);
    let transfers = earlyInit.transfers;
    let earlyRawLogs = earlyInit.rawLogs;
    const truncated = earlyInit.truncated;
    let earlyTimedOut = earlyInit.timedOut;
    let earlyFailed = earlyInit.failed;

    // G1.2: When history is cut off and early read returned nothing, give it ONE targeted retry inside scan budget
    if (truncated && transfers.length === 0) {
      const retryBudgetMs = Math.min(Math.round(2_500 * budgetScale), scanDeadline - Date.now() - 1_500);
      if (retryBudgetMs > 300) {
        try {
          const retryRes = await getLogs(
            { address: token.address, topics: [TRANSFER_TOPIC], fromBlock: from, toBlock: 'latest' },
            { maxLogs: 2_000, chunk: 2_000, deadline: Date.now() + retryBudgetMs },
          );
          const retryTs = toTransfers(retryRes.logs);
          if (retryTs.length > 0) {
            transfers = retryTs;
            earlyRawLogs = retryRes.logs;
            earlyTimedOut = retryRes.timedOut;
            earlyFailed = false;
          } else {
            earlyFailed = true;
            earlyTimedOut = true;
          }
        } catch {
          earlyFailed = true;
          earlyTimedOut = true;
        }
      } else {
        earlyFailed = true;
        earlyTimedOut = true;
      }
    }

    // Wait for recentP on truncated tokens (fast: ~0.5-1.5s) and emit Exit candidates BEFORE waiting on secondaryP!
    const recentRes = truncated ? await recentP : { transfers: [] as Transfer[], timedOut: false, failed: false };
    emitCandidatesFrom(recentRes.transfers);
    emitCandidatesFrom(transfers);
    emitCandidatesFrom(launchBlockRes.transfers);
    finishCandidates();

    const earlySwapsP = opts.earlySwaps ? opts.earlySwaps.catch(() => null) : Promise.resolve(null);
    const resolveSniperStats = (earlySwapsRes: { swaps: RpcLog[]; launchSupply: bigint | null } | null, fallbackSupply: bigint): SniperBundleStats | null => {
      if (!earlySwapsRes || !earlySwapsRes.swaps.length || !token.poolManager || token.createdBlock === null || token.createdBlock === undefined) {
        return null;
      }
      const sup = earlySwapsRes.launchSupply && earlySwapsRes.launchSupply > 0n ? earlySwapsRes.launchSupply : fallbackSupply;
      if (sup <= 0n) return null;
      const tokenIs1 = token.currency0?.toLowerCase() === token.address.toLowerCase() ? false : true;
      const seenKey = new Set<string>();
      const early10Logs: RpcLog[] = [];
      for (const l of [...launchBlockRes.rawLogs, ...earlyRawLogs]) {
        const b = parseInt(l.blockNumber, 16);
        if (b < token.createdBlock || b > token.createdBlock + 10) continue;
        const k = `${l.transactionHash.toLowerCase()}:${l.logIndex}`;
        if (seenKey.has(k)) continue;
        seenKey.add(k);
        early10Logs.push(l);
      }
      return computeSniperAndBundleFromLogs({
        swaps: earlySwapsRes.swaps,
        transfers: early10Logs,
        createdBlock: token.createdBlock,
        poolManager: token.poolManager,
        tokenIs1,
        launchSupply: sup,
        extraExcluded: new Set(exclude.map((a) => a.toLowerCase())),
      });
    };

    if (!truncated && !earlyFailed) {
      recentP.catch(() => {});
      const [supplyHex, market, secondary, earlySwapsRes] = await Promise.all([supplyP, marketP, secondaryP, earlySwapsP]);
      const supply = BigInt(supplyHex);
      return scoreHolders({
        createdBlock: token.createdBlock ?? -1,
        exclude,
        supply,
        creator: token.creator,
        market,
        secondaryPools: secondary.holdings,
        secondaryPoolManagers: (token.otherPools ?? []).map((p) => p.poolManager),
        secondaryIncomplete: secondary.incomplete,
        secondaryNotes: secondary.notes,
        launchBlockTransfers: token.createdBlock !== null && token.createdBlock !== undefined ? launchBlockRes.transfers : undefined,
        launchBlockFailed: launchBlockRes.failed,
        sniperStats: resolveSniperStats(earlySwapsRes, supply),
        transfers,
        truncated: false,
        totalTransfers: transfers.length,
      });
    }

    // Busy token: start balancesOf IN PARALLEL with secondaryP (no longer serialized after up to 10s of secondary pools!)
    const recent = recentRes.transfers;
    const samplingNotes: string[] = [];
    if (earlyFailed) samplingNotes.push('Early transfer history could not be read.');
    if (recentRes.failed) samplingNotes.push('Recent transfer history could not be read.');

    const sampledWallets = new Set<string>();
    const take = (ts: Transfer[], cap: number) => {
      for (const t of ts) {
        for (const w of [t.to, t.from]) {
          const low = w.toLowerCase();
          if (low === '0x0000000000000000000000000000000000000000') continue;
          if (sampledWallets.size < cap) sampledWallets.add(low);
        }
      }
    };
    take(launchBlockRes.transfers, Math.floor(HOLDERS.maxSampled * 0.2));
    take(transfers, Math.floor(HOLDERS.maxSampled * 0.4));
    take([...recent].reverse(), HOLDERS.maxSampled);

    const exSet = new Set([
      ...exclude.map((a) => a.toLowerCase()),
      ...(token.otherPools ?? []).map((p) => p.poolManager.toLowerCase()),
    ]);
    let sampledHolderWallets = 0;
    for (const w of sampledWallets) if (!exSet.has(w)) sampledHolderWallets++;

    const seen = new Set<string>(sampledWallets);
    for (const e of exclude) seen.add(e.toLowerCase());
    for (const p of token.otherPools ?? []) seen.add(p.poolManager.toLowerCase());
    if (token.creator) seen.add(token.creator.toLowerCase());
    seen.delete('0x0000000000000000000000000000000000000000');

    const balancesP = sampledWallets.size > 0
      ? balancesOf(token.address, [...seen])
      : Promise.resolve(new Map<string, bigint>());
    balancesP.catch(() => {});

    const [supplyHex, market, secondary, balances, earlySwapsRes] = await Promise.all([supplyP, marketP, secondaryP, balancesP, earlySwapsP]);

    // Fetch balanceOf for any secondary pool LP owner not already in `balances` (typically 0-2 wallets)
    const missingOwners = [...new Set(
      secondary.holdings
        .map((sp) => sp.owner?.toLowerCase())
        .filter((o): o is string => !!o && !balances.has(o)),
    )];
    if (missingOwners.length > 0 && Date.now() < scanDeadline) {
      const extra = await balancesOf(token.address, missingOwners).catch(() => new Map<string, bigint>());
      for (const [k, v] of extra) balances.set(k, v);
    }

    const supply = BigInt(supplyHex);
    const base = {
      createdBlock: token.createdBlock ?? -1,
      exclude,
      supply,
      creator: token.creator,
      market,
      secondaryPools: secondary.holdings,
      secondaryPoolManagers: (token.otherPools ?? []).map((p) => p.poolManager),
      secondaryIncomplete: secondary.incomplete,
      secondaryNotes: secondary.notes,
      launchBlockTransfers: token.createdBlock !== null && token.createdBlock !== undefined ? launchBlockRes.transfers : undefined,
      launchBlockFailed: launchBlockRes.failed,
      sniperStats: resolveSniperStats(earlySwapsRes, supply),
    };

    // F2 + G1.4: history was cut off and no wallet could be sampled from transfers
    if (sampledWallets.size === 0) {
      return scoreHolders({
        ...base,
        transfers: [],
        truncated: true,
        balances: new Map(),
        sampled: 0,
        samplingIncomplete: true,
        samplingNotes,
      });
    }

    let succeededSampled = 0;
    for (const w of sampledWallets) if (balances.has(w)) succeededSampled++;

    // F2 + G1.4: sampled wallets exist but none of their balanceOf calls succeeded
    if (balances.size === 0 || succeededSampled === 0) {
      return scoreHolders({
        ...base,
        transfers: [...transfers, ...recent],
        truncated: true,
        balances: new Map(),
        sampled: 0,
        samplingIncomplete: true,
        samplingNotes,
      });
    }

    // G1.3: On truncated history, <100 sampled wallets is incomplete unless both reads finished without hitting their deadline
    const underMinSample = sampledHolderWallets < MIN_TRUNCATED_SAMPLE && (earlyTimedOut || recentRes.timedOut || earlyFailed || recentRes.failed);
    if (underMinSample) {
      samplingNotes.push(`Only ${sampledHolderWallets} wallets could be sampled before the transfer read deadline.`);
    }
    const samplingIncomplete = earlyFailed || recentRes.failed || underMinSample;

    const combinedTx = transfers.length + recent.length;
    return scoreHolders({
      ...base,
      transfers: [...transfers, ...recent],
      truncated: true,
      balances,
      sampled: succeededSampled,
      totalTransfers: combinedTx,
      samplingIncomplete,
      samplingNotes,
    });
  } catch {
    return { id: 'holders', level: 'unknown', value: 'holders unreadable right now', evidence: [], incomplete: true };
  } finally {
    finishCandidates();
  }
}
