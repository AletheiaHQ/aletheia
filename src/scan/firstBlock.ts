// B1.1 + V1 + V3: Launch-block net buys from the launch pool's Uniswap v4 Swap logs.
// Counts buys directly from Swap events on the launch pool (net of sells in that same block),
// so moving tokens elsewhere afterwards (e.g. into a second pool) cannot hide first-block buying.
// V1: Never falls back to current supply when historical totalSupply() at createdBlock fails.
// V3: Measures launch age from real block timestamps; forces HIGH only within the first 7 days (or when age is unreadable).
import type { TokenInfo } from '../lib/types';
import type { RpcLog } from '../chain/launchpads';
import { getLogs, ethCall, blockNumber, blockTimestamp, FULL_RANGE } from '../chain/rpc';
import { SWAP_TOPIC } from '../chain/poolState';
import { SCORE } from './config';

export interface FirstBlockBuyResult {
  /** Net % of total supply bought in the launch block (0..100+), or null when not applicable / read failed. */
  pct: number | null;
  /** Net token amount bought in wei, or null when not applicable / read failed. */
  netTokens: bigint | null;
  /** Number of launch-pool Swap logs observed in the launch block. */
  swapCount: number;
  /** Real block-timestamp age of the token in seconds (headTs - launchTs), or null if unreadable / not needed. */
  ageSec?: number | null;
  /** True when reading launch-block Swap logs or launch-block supply failed / truncated — NEVER treated as 0%. */
  incomplete?: boolean;
  /** C3.5: Swap logs from blocks [createdBlock..createdBlock+10] read in the same single RPC call (0 extra RPC!). */
  earlySwaps?: RpcLog[];
  /** C3.5: Historical totalSupply at createdBlock when read. */
  launchSupply?: bigint | null;
}

const ADDR_RE = /^0x[0-9a-f]{40}$/i;
const POOL_ID_RE = /^0x[0-9a-f]{64}$/i;

function signed256(hex64: string): bigint {
  let v = BigInt('0x' + hex64);
  if (v >= 1n << 255n) v -= 1n << 256n;
  return v;
}

function sumNetBuyTokens(swaps: Pick<RpcLog, 'data'>[], tokenIs1: boolean): bigint {
  let net = 0n;
  for (const s of swaps) {
    const raw = s.data.replace(/^0x/, '');
    if (raw.length < 128) continue;
    const a0 = signed256(raw.slice(0, 64));
    const a1 = signed256(raw.slice(64, 128));
    net += tokenIs1 ? a1 : a0;
  }
  return net > 0n ? net : 0n;
}

/**
 * Pure calculator for net first-block buying from Uniswap v4 Swap logs.
 * In PoolManager.Swap(id, sender, int128 amount0, int128 amount1, ...),
 * positive token delta = tokens leaving the pool (buy), negative = tokens entering the pool (sell).
 */
export function computeFirstBlockNetBuy(
  swaps: Pick<RpcLog, 'data'>[],
  tokenIs1: boolean,
  supply: bigint,
): { pct: number; netTokens: bigint } | null {
  if (supply <= 0n) return null;
  const clamped = sumNetBuyTokens(swaps, tokenIs1);
  const pct = Number((clamped * 1_000_000n) / supply) / 10_000;
  return { pct, netTokens: clamped };
}

export function formatFirstBlockPct(pct: number): string {
  const rounded = Math.round(pct * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

export function isFirstBlockForcedHigh(pct: number | null | undefined): boolean {
  return typeof pct === 'number' && Number.isFinite(pct) && pct > SCORE.firstBlockForcedHighPct;
}

/** V3: First-block override applies during the first 7 days after launch, or when launch age cannot be read. */
export function isWithinForcedHighAge(ageSec: number | null | undefined): boolean {
  if (ageSec === null || ageSec === undefined || !Number.isFinite(ageSec) || ageSec < 0) return true;
  return ageSec <= SCORE.firstBlockForcedHighMaxAgeDays * 86_400;
}

/** Reads all Swap logs for the token's launch pool in `createdBlock` (1 single-block RPC call). */
export async function readFirstBlockBuy(
  token: TokenInfo,
  supply: bigint,
  opts: { headBlock?: Promise<number | null> } = {},
): Promise<FirstBlockBuyResult> {
  const pm = token.poolManager;
  const poolId = token.poolId;
  const blk = token.createdBlock;
  if (!pm || !poolId || blk === null || blk === undefined || blk < 0 || supply <= 0n) {
    return { pct: null, netTokens: null, swapCount: 0 };
  }
  if (!ADDR_RE.test(pm) || !POOL_ID_RE.test(poolId)) {
    return { pct: null, netTokens: null, swapCount: 0 };
  }

  try {
    // C3.5: Read [blk..blk+10] (1.1s on Elysium) in ONE single RPC call so block 0 AND first-10-block snipers
    // are captured with 0 extra RPC latency; fall back to [blk..blk] if the 11-block range ever truncates.
    let allLogs: RpcLog[];
    let truncated = false;
    try {
      const wide = await getLogs(
        { address: pm, topics: [SWAP_TOPIC, poolId], fromBlock: blk, toBlock: blk + 10 },
        { chunk: FULL_RANGE, maxLogs: 5_000 },
      );
      if (wide.truncated) {
        const narrow = await getLogs(
          { address: pm, topics: [SWAP_TOPIC, poolId], fromBlock: blk, toBlock: blk },
          { chunk: FULL_RANGE, maxLogs: 5_000 },
        );
        allLogs = narrow.logs;
        truncated = narrow.truncated;
      } else {
        allLogs = wide.logs;
      }
    } catch {
      const narrow = await getLogs(
        { address: pm, topics: [SWAP_TOPIC, poolId], fromBlock: blk, toBlock: blk },
        { chunk: FULL_RANGE, maxLogs: 5_000 },
      );
      allLogs = narrow.logs;
      truncated = narrow.truncated;
    }

    const logs = allLogs.filter((l) => parseInt(l.blockNumber, 16) === blk);
    if (truncated) {
      return { pct: null, netTokens: null, swapCount: logs.length, incomplete: true };
    }
    const addr = token.address.toLowerCase();
    const tokenIs1 = token.currency0?.toLowerCase() === addr
      ? false
      : token.currency1?.toLowerCase() === addr
        ? true
        : true;
    const netTokens = sumNetBuyTokens(logs, tokenIs1);
    if (netTokens <= 0n) {
      return { pct: 0, netTokens: 0n, swapCount: logs.length, earlySwaps: allLogs, launchSupply: supply };
    }

    // V1: Historical totalSupply() at createdBlock is mandatory whenever net buys occurred.
    // Never fall back to current supply, because post-launch burns would inflate the launch share and cause false HIGHs.
    let launchSupply = 0n;
    try {
      const histHex = await ethCall(token.address, '0x18160ddd', blk);
      if (!histHex || histHex === '0x') {
        return { pct: null, netTokens: null, swapCount: logs.length, incomplete: true };
      }
      launchSupply = BigInt(histHex);
    } catch {
      return { pct: null, netTokens: null, swapCount: logs.length, incomplete: true };
    }
    if (launchSupply <= 0n) {
      return { pct: null, netTokens: null, swapCount: logs.length, incomplete: true };
    }

    const pct = Number((netTokens * 1_000_000n) / launchSupply) / 10_000;

    // V3: Only read real block timestamps when the >50% threshold was crossed.
    // If either timestamp fails to read, ageSec stays null (which keeps Forced HIGH).
    let ageSec: number | null = null;
    if (isFirstBlockForcedHigh(pct)) {
      try {
        const launchTsP = typeof token.createdAtTs === 'number' && Number.isFinite(token.createdAtTs) && token.createdAtTs > 0
          ? Promise.resolve(token.createdAtTs)
          : blockTimestamp(blk);
        const headBlkP = opts.headBlock
          ? opts.headBlock.then((n) => (n !== null && n > 0 ? n : blockNumber()))
          : blockNumber();
        const [launchTs, headBlk] = await Promise.all([launchTsP, headBlkP]);
        const headTs = await blockTimestamp(headBlk);
        if (Number.isFinite(launchTs) && Number.isFinite(headTs) && headTs >= launchTs) {
          ageSec = headTs - launchTs;
        }
      } catch {
        ageSec = null;
      }
    }

    return { pct, netTokens, swapCount: logs.length, ageSec, earlySwaps: allLogs, launchSupply };
  } catch {
    return { pct: null, netTokens: null, swapCount: 0, incomplete: true };
  }
}
