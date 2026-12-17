// Shared Uniswap v4 swap participant & wallet tracer used by BOTH `watch24` and `firstBuyers`.
// Single source of truth for wallet-vs-contract attribution, multi-hop router tracing, and non-buyer exclusions.
import { BURN_ADDRESSES, LAUNCHPADS, POOL_MANAGERS } from './launchpads';

export const ZERO_ADDR = '0x0000000000000000000000000000000000000000';
const V4_POS_MGR = '0xbd216513d74c8cf14cf4747e6aaa6420ff64ee9e';
export const BURN_SET = new Set(BURN_ADDRESSES.map((a) => a.toLowerCase()));
export const KNOWN_CONTRACTS = new Set<string>([
  ...POOL_MANAGERS.map((a) => a.toLowerCase()),
  V4_POS_MGR,
  ...Object.values(LAUNCHPADS).flatMap((l) => [l.poolManager, l.hook, l.launcher].map((a) => a.toLowerCase())),
]);

export function signed256(hex64: string): bigint {
  let v = BigInt('0x' + hex64);
  if (v >= 1n << 255n) v -= 1n << 256n;
  return v;
}

export interface TxTransfer {
  from: string;
  to: string;
  value: bigint;
  logIndex: number;
}

export interface SwapContributor {
  wallet: string;
  amount: bigint;
}

/**
 * Pure transfer-graph tracer for a Uniswap v4 swap touching `pm`.
 * Traces back (for sells, `isSell = true`) or forward (for buys, `isSell = false`) across up to 3
 * intermediate router/collector hops, collecting EVERY distinct contributing wallet with its own
 * transfer amount (so multi-wallet batch swaps / bundles attribute every wallet cleanly).
 */
export function traceSwapContributors(
  txTransfers: TxTransfer[],
  pm: string,
  isSell: boolean,
  tokenAbs: bigint,
  swapLogIndex?: number,
): { contributors: SwapContributor[]; hops: string[] } {
  const pmLow = pm.toLowerCase();
  const pmTransfers = txTransfers.filter((t) => t.value > 0n && (isSell ? t.to === pmLow : t.from === pmLow));
  if (!pmTransfers.length) return { contributors: [], hops: [] };

  let seeds: TxTransfer[] = [];
  const exactMatches = pmTransfers.filter((t) => t.value === tokenAbs);
  if (exactMatches.length === 1) {
    seeds = [exactMatches[0]];
  } else if (exactMatches.length > 1) {
    const sorted = [...exactMatches].sort((a, b) => {
      if (swapLogIndex === undefined) return a.logIndex - b.logIndex;
      const aAfter = a.logIndex >= swapLogIndex ? 0 : 1;
      const bAfter = b.logIndex >= swapLogIndex ? 0 : 1;
      if (aAfter !== bAfter) return aAfter - bAfter;
      return Math.abs(a.logIndex - swapLogIndex) - Math.abs(b.logIndex - swapLogIndex);
    });
    seeds = [sorted[0]];
  } else if (pmTransfers.length > 1 && tokenAbs > 0n) {
    const allLess = pmTransfers.every((t) => t.value < tokenAbs);
    const totalPm = pmTransfers.reduce((acc, t) => acc + t.value, 0n);
    const diff = totalPm > tokenAbs ? totalPm - tokenAbs : tokenAbs - totalPm;
    if (allLess && diff * 100n <= tokenAbs * 5n) {
      seeds = pmTransfers;
    } else {
      let best = pmTransfers[0];
      let bestDiff = best.value > tokenAbs ? best.value - tokenAbs : tokenAbs - best.value;
      for (const cand of pmTransfers.slice(1)) {
        const d = cand.value > tokenAbs ? cand.value - tokenAbs : tokenAbs - cand.value;
        if (
          d < bestDiff ||
          (d === bestDiff &&
            swapLogIndex !== undefined &&
            Math.abs(cand.logIndex - swapLogIndex) < Math.abs(best.logIndex - swapLogIndex))
        ) {
          best = cand;
          bestDiff = d;
        }
      }
      seeds = [best];
    }
  } else {
    seeds = [pmTransfers[0]];
  }

  // Avoid walking back through a buy-leg router in same-tx arbitrage (pm -> router -> bot -> router2 -> pm)
  const isPoolFunded = (addr: string, beforeIdx: number): boolean =>
    txTransfers.some((t) => t.from === pmLow && t.to === addr && t.value > 0n && t.logIndex < beforeIdx);
  const isPoolDrained = (addr: string, afterIdx: number): boolean =>
    txTransfers.some((t) => t.from === addr && t.to === pmLow && t.value > 0n && t.logIndex > afterIdx);

  const byWallet = new Map<string, bigint>();
  const hops = new Set<string>();
  const seedSet = new Set<TxTransfer>(seeds);

  const addWallet = (w: string, amt: bigint) => {
    if (!w || w === ZERO_ADDR || w === pmLow || amt <= 0n) return;
    byWallet.set(w, (byWallet.get(w) ?? 0n) + amt);
  };

  const expand = (node: string, amount: bigint, edgeIdx: number, depth: number, path: Set<string>) => {
    if (!node || node === ZERO_ADDR || node === pmLow || amount <= 0n) return;
    if (depth < 3) {
      const nextEdges = txTransfers.filter((t) => {
        if (seedSet.has(t) || t.value <= 0n) return false;
        if (isSell) {
          return (
            t.to === node &&
            t.from !== pmLow &&
            t.from !== ZERO_ADDR &&
            !BURN_SET.has(t.from) &&
            !path.has(t.from) &&
            t.logIndex <= edgeIdx &&
            !isPoolFunded(t.from, t.logIndex)
          );
        }
        return (
          t.from === node &&
          t.to !== pmLow &&
          t.to !== ZERO_ADDR &&
          !BURN_SET.has(t.to) &&
          !path.has(t.to) &&
          t.logIndex >= edgeIdx &&
          !isPoolDrained(t.to, t.logIndex)
        );
      });

      if (nextEdges.length > 0) {
        hops.add(node);
        const nextPath = new Set(path);
        nextPath.add(node);
        const totalIn = nextEdges.reduce((acc, t) => acc + t.value, 0n);
        if (totalIn > 0n) {
          for (const t of nextEdges) {
            const share = totalIn > amount ? (t.value * amount) / totalIn : t.value;
            const nextNode = isSell ? t.from : t.to;
            expand(nextNode, share, t.logIndex, depth + 1, nextPath);
          }
          // Credit node with non-trivial pre-existing balance (>5%) if feeders alone didn't supply the swap
          if (totalIn < amount && (amount - totalIn) * 100n > amount * 5n) {
            addWallet(node, amount - totalIn);
          }
          return;
        }
      }
    }
    addWallet(node, amount);
  };

  for (const seed of seeds) {
    const startNode = isSell ? seed.from : seed.to;
    expand(startNode, seed.value, seed.logIndex, 0, new Set([pmLow]));
  }

  const contributors: SwapContributor[] = [...byWallet.entries()]
    .filter(([, amount]) => amount > 0n)
    .map(([wallet, amount]) => ({ wallet, amount }));
  return { contributors, hops: [...hops] };
}

/**
 * Shared contract-or-EOA wallet resolution rule used by both `watch24` and `firstBuyers`:
 * If a traced swap recipient/sender is a router or contract, fall back to `tx.from`;
 * always exclude burn addresses, zero address, pool managers, hooks, and launchers.
 */
export async function resolveSwapActors(opts: {
  rawContributors: SwapContributor[];
  tokenAbs: bigint;
  txHash: string;
  isContract: (address: string) => Promise<boolean>;
  txFrom: (txHash: string) => Promise<string>;
  extraExcluded?: Set<string>;
  /** Optional hint to skip getCode on obviously-EOA small swaps (used by watch24 for low-RPC streaming). */
  shouldCheckContract?: (wallet: string) => boolean;
}): Promise<SwapContributor[]> {
  const { rawContributors, tokenAbs, txHash, isContract, txFrom, extraExcluded, shouldCheckContract } = opts;
  const isExcludedProtocol = (a: string) =>
    a === ZERO_ADDR || BURN_SET.has(a) || KNOWN_CONTRACTS.has(a) || Boolean(extraExcluded?.has(a));

  if (rawContributors.length === 0) {
    const fallback = (await txFrom(txHash)).toLowerCase();
    if (!fallback || isExcludedProtocol(fallback)) return [];
    return [{ wallet: fallback, amount: tokenAbs }];
  }

  let cachedFrom: string | null = null;
  const getFrom = async () => {
    if (cachedFrom === null) cachedFrom = (await txFrom(txHash)).toLowerCase();
    return cachedFrom;
  };

  const merged = new Map<string, bigint>();
  const add = (w: string, amt: bigint) => {
    if (!w || amt <= 0n || isExcludedProtocol(w)) return;
    merged.set(w, (merged.get(w) ?? 0n) + amt);
  };

  for (const c of rawContributors) {
    const w = c.wallet.toLowerCase();
    if (w === ZERO_ADDR || BURN_SET.has(w)) continue;
    let resolved = w;
    if (KNOWN_CONTRACTS.has(w) || extraExcluded?.has(w)) {
      resolved = await getFrom();
    } else if (!shouldCheckContract || shouldCheckContract(w)) {
      if (await isContract(w)) {
        resolved = await getFrom();
      }
    }
    add(resolved, rawContributors.length === 1 ? tokenAbs : c.amount);
  }

  return [...merged.entries()].map(([wallet, amount]) => ({ wallet, amount }));
}
