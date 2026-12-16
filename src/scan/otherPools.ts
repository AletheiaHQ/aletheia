// B1.2: Secondary Uniswap v4 pool holdings & LP owner attribution.
// Ensures tokens parked in any pool other than the token's own launch pool (on ANY manager,
// including a second pool on the SAME manager) are counted and attributed to their true LP wallet.
import type { PoolDescriptor } from '../lib/types';
import { LAUNCHPADS, BURN_ADDRESSES } from '../chain/launchpads';
import { rpc, getLogs, getCode, ethCall, FULL_RANGE } from '../chain/rpc';
import { multicall3 } from '../chain/multicall';
import {
  amountsInRange,
  decodeSlot0,
  EXTSLOAD_SELECTOR,
  MODIFY_LIQUIDITY_TOPIC,
  poolBaseSlot,
} from '../chain/poolState';
import { fromWord, isWalletCode } from '../lib/address';

/** Known Uniswap v4 PositionManager on Elysium (shared v4 manager). */
export const V4_POSITION_MANAGER = '0x1d1c51b9d07fd27d36412a2b66cc23d19eb3e518';
const OWNER_OF_SELECTOR = '0x6352211e';
const BALANCE_OF_SELECTOR = '0x70a08231';
const KNOWN_LAUNCHPAD_HOOKS = new Set(Object.values(LAUNCHPADS).map((l) => l.hook.toLowerCase()));

const INFRA_CONTRACTS = new Set([
  V4_POSITION_MANAGER,
  ...BURN_ADDRESSES.map((a) => a.toLowerCase()),
  ...Object.values(LAUNCHPADS).flatMap((l) => [l.poolManager, l.hook, l.launcher].map((a) => a.toLowerCase())),
]);

export interface SecondaryPoolHolding {
  poolId: string;
  poolManager: string;
  /** Current token balance held by this secondary pool position(s), in raw token wei. */
  tokens: bigint;
  /** Resolved EOA owner wallet (lowercase), or null if owner cannot be determined. */
  owner: string | null;
  /** True when every active position in this secondary pool belongs to a single known wallet. */
  singleOwner: boolean;
}

export interface SecondaryPoolsResult {
  holdings: SecondaryPoolHolding[];
  /** True if any secondary pool's state or ModifyLiquidity history could not be read. */
  incomplete: boolean;
}

function signed256(hex64: string): bigint {
  let v = BigInt('0x' + hex64);
  if (v >= 1n << 255n) v -= 1n << 256n;
  return v;
}

function toSafeTokenWei(amount: number, maxSupply: bigint): bigint {
  if (!Number.isFinite(amount) || amount <= 0) return 0n;
  if (amount >= Number(maxSupply)) return maxSupply;
  return BigInt(Math.round(amount));
}

async function resolvePositionOwner(sender: string, saltHex: string, addTxHash: string): Promise<string | null> {
  const s = sender.toLowerCase();
  if (INFRA_CONTRACTS.has(s) && s !== V4_POSITION_MANAGER) {
    // Non-PositionManager infra contract: try tx.from below
  } else if (s !== V4_POSITION_MANAGER) {
    try {
      const code = await getCode(s);
      if (isWalletCode(code)) return s;
    } catch {
      return null;
    }
  }

  // Contract sender (e.g. PositionManager): first try ERC-721 ownerOf(uint256(salt))
  const saltClean = saltHex.replace(/^0x/, '').padStart(64, '0');
  try {
    if (BigInt('0x' + saltClean) > 0n) {
      const raw = await ethCall(s, OWNER_OF_SELECTOR + saltClean);
      if (raw && raw.length >= 66) {
        const nftOwner = fromWord(raw);
        if (!/^0x0{40}$/.test(nftOwner) && !INFRA_CONTRACTS.has(nftOwner)) {
          return nftOwner;
        }
      }
    }
  } catch {
    // Not an ERC-721 PositionManager or tokenId burned/non-existent — fall back to add tx sender
  }

  // Fallback: sender of the add-liquidity transaction, ONLY if it is a normal wallet (not a contract)
  if (addTxHash) {
    try {
      const tx = await rpc<{ from?: string } | null>('eth_getTransactionByHash', [addTxHash]);
      const from = tx?.from?.toLowerCase();
      if (from && /^0x[0-9a-f]{40}$/.test(from) && !INFRA_CONTRACTS.has(from)) {
        const fromCode = await getCode(from);
        if (isWalletCode(fromCode)) return from;
      }
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Reads active token holdings in every secondary pool (`otherPools`) via `extsload(slot0)` + `ModifyLiquidity` logs,
 * and attributes each active position to its true LP wallet (PositionManager NFT owner or add-tx EOA sender).
 */
export async function readSecondaryPools(
  tokenAddress: string,
  otherPools: PoolDescriptor[],
  supply: bigint,
  opts: { launchPoolManager?: string | null } = {},
): Promise<SecondaryPoolsResult> {
  if (!otherPools.length || supply <= 0n) return { holdings: [], incomplete: false };

  const tok = tokenAddress.toLowerCase();
  const launchPm = opts.launchPoolManager?.toLowerCase() ?? null;
  const shareOf = (v: bigint) => Number((v * 1_000_000n) / supply) / 1_000_000;

  // When a quote/ecosystem token (e.g. $MONTRA) is paired against hundreds of other launchpad tokens,
  // exclude pools carrying known launchpad hooks (those are other tokens' launch pools, not hidden creator bags).
  const filtered = otherPools.length > 12
    ? otherPools.filter((p) => !p.hook || !KNOWN_LAUNCHPAD_HOOKS.has(p.hook.toLowerCase()))
    : otherPools;
  if (!filtered.length) return { holdings: [], incomplete: false };

  // Prioritize secondary pools on a DIFFERENT manager first (e.g. Eleos -> Shared PM), then earliest created.
  const ordered = [...filtered].sort((a, b) => {
    const aDiff = launchPm && a.poolManager.toLowerCase() !== launchPm ? 0 : 1;
    const bDiff = launchPm && b.poolManager.toLowerCase() !== launchPm ? 0 : 1;
    return aDiff - bDiff || a.createdBlock - b.createdBlock;
  });

  const uniquePms = [...new Set(ordered.map((p) => p.poolManager.toLowerCase()))];
  const capped = ordered.slice(0, 12);

  // Batch-read ERC-20 balanceOf(pm) per distinct PoolManager + slot0 for up to 12 candidate pools in ONE Multicall3 call.
  let mcWords: { success: boolean; returnData: string }[] = [];
  try {
    mcWords = await multicall3([
      ...uniquePms.map((pm) => ({
        target: tok,
        callData: BALANCE_OF_SELECTOR + pm.slice(2).padStart(64, '0'),
      })),
      ...capped.map((p) => ({
        target: p.poolManager,
        callData: EXTSLOAD_SELECTOR + poolBaseSlot(p.poolId).slice(2),
      })),
    ]);
  } catch {
    return { holdings: [], incomplete: true };
  }

  const pmBalance = new Map<string, bigint>();
  for (let i = 0; i < uniquePms.length; i++) {
    const w = mcWords[i];
    if (w?.success && w.returnData && w.returnData.length >= 66) {
      pmBalance.set(uniquePms[i], BigInt(w.returnData.slice(0, 66)));
    }
  }
  const slotWords = mcWords.slice(uniquePms.length);

  // Skip managers holding < 0.01% of supply (e.g. 1 wei rounding dust after LP removal),
  // and skip scanning >12 quote-currency pools on the token's own launch manager when ALL pools on it combined hold < 10%.
  const countByPm = new Map<string, number>();
  for (const p of ordered) {
    const pm = p.poolManager.toLowerCase();
    countByPm.set(pm, (countByPm.get(pm) ?? 0) + 1);
  }
  const skippedPm = new Set<string>();
  for (const pm of uniquePms) {
    const bal = pmBalance.get(pm);
    if (bal === undefined) continue;
    const sh = shareOf(bal);
    if (sh < 0.0001) skippedPm.add(pm);
    else if (launchPm && pm === launchPm && (countByPm.get(pm) ?? 0) > 12 && sh < 0.10) skippedPm.add(pm);
  }

  const remainingOrdered = ordered.filter((p) => !skippedPm.has(p.poolManager.toLowerCase()));
  let incomplete = remainingOrdered.length > 12;

  const holdings: SecondaryPoolHolding[] = [];

  await Promise.all(
    capped.map(async (p, idx) => {
      if (skippedPm.has(p.poolManager.toLowerCase())) return;
      const w = slotWords[idx];
      if (!w?.success || !w.returnData || w.returnData.length < 66) {
        incomplete = true;
        return;
      }
      const s0 = decodeSlot0(w.returnData);
      if (!s0) return;

      let logs;
      let truncated = false;
      try {
        const res = await getLogs(
          { address: p.poolManager, topics: [MODIFY_LIQUIDITY_TOPIC, p.poolId], fromBlock: p.createdBlock, toBlock: 'latest' },
          { chunk: FULL_RANGE, maxLogs: 2_000 },
        );
        logs = res.logs;
        truncated = res.truncated;
      } catch {
        incomplete = true;
        return;
      }
      if (truncated) incomplete = true;

      // Aggregate net liquidity per (sender, tickLower, tickUpper, salt) position
      const positions = new Map<string, { sender: string; tl: number; tu: number; salt: string; liq: bigint; addTx: string }>();
      for (const l of logs) {
        const raw = l.data.replace(/^0x/, '');
        if (raw.length < 256 || l.topics.length < 3) continue;
        const sender = fromWord(l.topics[2]);
        const tl = Number(signed256(raw.slice(0, 64)));
        const tu = Number(signed256(raw.slice(64, 128)));
        const delta = signed256(raw.slice(128, 192));
        const salt = '0x' + raw.slice(192, 256).toLowerCase();
        const pk = `${sender}:${tl}:${tu}:${salt}`;
        const prev = positions.get(pk);
        if (prev) {
          prev.liq += delta;
          if (!prev.addTx && delta > 0n) prev.addTx = l.transactionHash;
        } else {
          positions.set(pk, { sender, tl, tu, salt, liq: delta, addTx: delta > 0n ? l.transactionHash : '' });
        }
      }

      const tokenIs1 = p.currency0.toLowerCase() === tok ? false : true;
      // Compute token amounts first, ignore dust positions (<0.1% supply), and resolve top 8 largest positions.
      const sized = [...positions.values()]
        .filter((pos) => pos.liq > 0n)
        .map((pos) => {
          const { amount0, amount1 } = amountsInRange(pos.liq, s0.sqrtPriceX96, pos.tl, pos.tu);
          return { pos, tokWei: toSafeTokenWei(tokenIs1 ? amount1 : amount0, supply) };
        })
        .filter((x) => x.tokWei > 0n && shareOf(x.tokWei) >= 0.001)
        .sort((a, b) => (b.tokWei > a.tokWei ? 1 : b.tokWei < a.tokWei ? -1 : 0))
        .slice(0, 8);
      if (!sized.length) return;

      const byOwner = new Map<string | null, bigint>();
      await Promise.all(
        sized.map(async ({ pos, tokWei }) => {
          const owner = await resolvePositionOwner(pos.sender, pos.salt, pos.addTx);
          byOwner.set(owner, (byOwner.get(owner) ?? 0n) + tokWei);
        }),
      );

      const nonZero = [...byOwner.entries()].filter(([, v]) => v > 0n);
      if (!nonZero.length) return;
      const singleOwner = nonZero.length === 1 && nonZero[0][0] !== null;
      for (const [owner, tokens] of nonZero) {
        holdings.push({
          poolId: p.poolId.toLowerCase(),
          poolManager: p.poolManager.toLowerCase(),
          tokens,
          owner,
          singleOwner,
        });
      }
    }),
  );

  return { holdings, incomplete };
}
