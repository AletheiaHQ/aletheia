// B1.2: Secondary Uniswap v4 pool holdings & LP owner attribution.
// Ensures tokens parked in any pool other than the token's own launch pool (on ANY manager,
// including a second pool on the SAME manager) are counted and attributed to their true LP wallet.
import type { PoolDescriptor } from '../lib/types';
import { LAUNCHPADS, BURN_ADDRESSES, type RpcLog } from '../chain/launchpads';
import { rpc, RpcError, getCode, ethCall } from '../chain/rpc';
import { multicall3 } from '../chain/multicall';
import {
  amountsInRange,
  decodeSlot0,
  EXTSLOAD_SELECTOR,
  MODIFY_LIQUIDITY_TOPIC,
  poolBaseSlot,
} from '../chain/poolState';
import { fromWord, isWalletCode, short } from '../lib/address';

/** Known Uniswap v4 PositionManager on Elysium (shared v4 manager). */
export const V4_POSITION_MANAGER = '0x1d1c51b9d07fd27d36412a2b66cc23d19eb3e518';
const OWNER_OF_SELECTOR = '0x6352211e';
const BALANCE_OF_SELECTOR = '0x70a08231';
const KNOWN_LAUNCHPAD_HOOKS = new Set(Object.values(LAUNCHPADS).map((l) => l.hook.toLowerCase()));
const MAX_SECONDARY_POOLS = 40;
const LIQ_RANK_CANDIDATES = 120;
const MAX_MODLIQ_LOGS = 10_000;
const MAX_LOG_CALLS = 12;

function isLogLimitError(e: unknown): boolean {
  return e instanceof RpcError && (e.code === -32005 || /logs count limit|more than \d+ results|too many|limit exceeded/i.test(e.message));
}

function poolLiquiditySlot(poolId: string): `0x${string}` {
  const base = BigInt(poolBaseSlot(poolId));
  return ('0x' + (base + 3n).toString(16).padStart(64, '0')) as `0x${string}`;
}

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
  /** True ONLY when an actual read/RPC failure prevented reading secondary pools (never a fixed coverage cap). */
  incomplete: boolean;
  /** Number of secondary pools actually read/verified. */
  checkedCount: number;
  /** Total secondary pools discovered on watched PoolManagers. */
  totalCount: number;
  /** Number of ModifyLiquidity eth_getLogs calls made for this token. */
  logCalls: number;
  /** Plain-English evidence lines (coverage limits, busy pools, and >=1% unattributed PoolManager balances). */
  notes: string[];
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

async function fetchModLiqBatched(
  pmGroups: { pm: string; pools: PoolDescriptor[] }[],
  enforceBudget: boolean,
  deadline: number,
): Promise<{
  byPool: Map<string, RpcLog[]>;
  readPoolIds: Set<string>;
  failed: boolean;
  busySkipped: number;
  budgetSkipped: number;
  logCalls: number;
}> {
  const byPool = new Map<string, RpcLog[]>();
  const readPoolIds = new Set<string>();
  const queue: { pm: string; pools: PoolDescriptor[] }[] = pmGroups.filter((g) => g.pools.length > 0);
  if (!queue.length) return { byPool, readPoolIds, failed: false, busySkipped: 0, budgetSkipped: 0, logCalls: 0 };

  let failed = false;
  let busySkipped = 0;
  let budgetSkipped = 0;
  let logCalls = 0;
  let active = 0;
  const maxConcurrent = 2;
  const deadlineCtrl = new AbortController();
  const deadlineTimer = setTimeout(() => deadlineCtrl.abort(), Math.max(50, deadline - Date.now()));

  try {
    await new Promise<void>((resolve) => {
      const drain = () => {
        while (active < maxConcurrent && queue.length > 0) {
          if (enforceBudget && logCalls >= MAX_LOG_CALLS) {
            // F1: Remaining unqueried pools exceed the 12-call cap -> coverage limit, NOT a failure
            while (queue.length > 0) {
              const item = queue.shift()!;
              budgetSkipped += item.pools.length;
            }
            break;
          }
          if (Date.now() > deadline || deadlineCtrl.signal.aborted) {
            // F1: Deadline passed before a pool was read -> real failure
            failed = true;
            queue.length = 0;
            break;
          }
          const item = queue.shift()!;
          logCalls++;
          active++;
          void (async () => {
            const { pm, pools } = item;
            const fromBlock = Math.min(...pools.map((p) => p.createdBlock));
            const poolTopic: string | string[] = pools.length === 1 ? pools[0].poolId : pools.map((p) => p.poolId);
            const remainingMs = Math.max(1_000, Math.min(10_000, deadline - Date.now()));
            try {
              // F1: Direct eth_getLogs so -32005 splits by pool list straight away instead of halving block ranges first;
              // deadlineCtrl bounds total wait to the scan budget while keeping normal RPC 429 retries intact.
              const logs = await rpc<RpcLog[]>(
                'eth_getLogs',
                [{ address: pm, topics: [MODIFY_LIQUIDITY_TOPIC, poolTopic], fromBlock: '0x' + fromBlock.toString(16), toBlock: 'latest' }],
                { timeoutMs: remainingMs, signal: deadlineCtrl.signal },
              );
              if (logs.length > MAX_MODLIQ_LOGS) {
                if (pools.length === 1) {
                  // Single pool over 10,000 log limit -> coverage limit, not a failure; do not attribute it
                  busySkipped++;
                } else {
                  const mid = Math.ceil(pools.length / 2);
                  queue.push({ pm, pools: pools.slice(0, mid) }, { pm, pools: pools.slice(mid) });
                }
              } else {
                for (const p of pools) readPoolIds.add(p.poolId.toLowerCase());
                for (const l of logs) {
                  const pid = l.topics[1]?.toLowerCase();
                  if (!pid) continue;
                  let arr = byPool.get(pid);
                  if (!arr) { arr = []; byPool.set(pid, arr); }
                  arr.push(l);
                }
              }
            } catch (e) {
              if (isLogLimitError(e)) {
                if (pools.length === 1) {
                  busySkipped++;
                } else {
                  const mid = Math.ceil(pools.length / 2);
                  queue.push({ pm, pools: pools.slice(0, mid) }, { pm, pools: pools.slice(mid) });
                }
              } else {
                // Real RPC error or timeout -> incomplete
                failed = true;
              }
            } finally {
              active--;
              drain();
            }
          })();
        }
        if (active === 0 && queue.length === 0) resolve();
      };
      drain();
    });
  } finally {
    clearTimeout(deadlineTimer);
  }

  return { byPool, readPoolIds, failed, busySkipped, budgetSkipped, logCalls };
}

/**
 * Reads active token holdings in secondary pools (`otherPools`) via batched `extsload(slot0)` + batched
 * `ModifyLiquidity` logs (up to 40 pools per scan, splitting on truncation), and attributes each active
 * position to its true LP wallet (PositionManager NFT owner or add-tx EOA sender).
 * Coverage caps emit an evidence line instead of marking the report incomplete (D1).
 */
export async function readSecondaryPools(
  tokenAddress: string,
  otherPools: PoolDescriptor[],
  supply: bigint,
  opts: { launchPoolManager?: string | null; launchPoolTokens?: bigint | null; deadlineMs?: number } = {},
): Promise<SecondaryPoolsResult> {
  const totalCount = otherPools.length;
  if (!totalCount || supply <= 0n) {
    return { holdings: [], incomplete: false, checkedCount: 0, totalCount, logCalls: 0, notes: [] };
  }

  const tok = tokenAddress.toLowerCase();
  const launchPm = opts.launchPoolManager?.toLowerCase() ?? null;
  const deadline = opts.deadlineMs ?? Date.now() + 6_500;
  const shareOf = (v: bigint) => Number((v * 1_000_000n) / supply) / 1_000_000;
  const allPms = [...new Set(otherPools.map((p) => p.poolManager.toLowerCase()))];

  // When a quote/ecosystem token (e.g. $KNTQ) is paired against hundreds of other launchpad tokens,
  // prioritize pools without known launchpad hooks (those are other tokens' launch pools, not hidden creator bags).
  const nonLaunchpad = otherPools.filter((p) => !p.hook || !KNOWN_LAUNCHPAD_HOOKS.has(p.hook.toLowerCase()));
  const poolPool = totalCount > MAX_SECONDARY_POOLS && nonLaunchpad.length > 0 ? nonLaunchpad : otherPools;

  // Prioritize secondary pools on a DIFFERENT manager first (e.g. Eleos -> Shared PM), then earliest created.
  const ordered = [...poolPool].sort((a, b) => {
    const aDiff = launchPm && a.poolManager.toLowerCase() !== launchPm ? 0 : 1;
    const bDiff = launchPm && b.poolManager.toLowerCase() !== launchPm ? 0 : 1;
    return aDiff - bDiff || a.createdBlock - b.createdBlock;
  });

  const pmBalance = new Map<string, bigint>();
  const slotByPool = new Map<string, { success: boolean; returnData: string }>();
  let capped: PoolDescriptor[];

  if (ordered.length <= MAX_SECONDARY_POOLS) {
    capped = ordered;
    // ONE Multicall3 reads balanceOf(pm) for all distinct PoolManagers + slot0 for ALL (<=40) pools
    let mcWords: { success: boolean; returnData: string }[] = [];
    try {
      mcWords = await multicall3([
        ...allPms.map((pm) => ({
          target: tok,
          callData: BALANCE_OF_SELECTOR + pm.slice(2).padStart(64, '0'),
        })),
        ...capped.map((p) => ({
          target: p.poolManager,
          callData: EXTSLOAD_SELECTOR + poolBaseSlot(p.poolId).slice(2),
        })),
      ]);
    } catch {
      return { holdings: [], incomplete: true, checkedCount: 0, totalCount, logCalls: 0, notes: [] };
    }
    for (let i = 0; i < allPms.length; i++) {
      const w = mcWords[i];
      if (w?.success && w.returnData && w.returnData.length >= 66) {
        pmBalance.set(allPms[i], BigInt(w.returnData.slice(0, 66)));
      }
    }
    const slotWords = mcWords.slice(allPms.length);
    capped.forEach((p, idx) => slotByPool.set(p.poolId.toLowerCase(), slotWords[idx]));
  } else {
    // >40 candidate pools: 1 Multicall3 reads balanceOf(pm) + active liquidity of up to 120 candidates to rank largest
    // (never skipping active-liquidity=0 pools if they fall within the 40 cap!)
    const rankSlice = ordered.slice(0, LIQ_RANK_CANDIDATES);
    let rankWords: { success: boolean; returnData: string }[] = [];
    try {
      rankWords = await multicall3([
        ...allPms.map((pm) => ({
          target: tok,
          callData: BALANCE_OF_SELECTOR + pm.slice(2).padStart(64, '0'),
        })),
        ...rankSlice.map((p) => ({
          target: p.poolManager,
          callData: EXTSLOAD_SELECTOR + poolLiquiditySlot(p.poolId).slice(2),
        })),
      ]);
    } catch {
      return { holdings: [], incomplete: true, checkedCount: 0, totalCount, logCalls: 0, notes: [] };
    }
    for (let i = 0; i < allPms.length; i++) {
      const w = rankWords[i];
      if (w?.success && w.returnData && w.returnData.length >= 66) {
        pmBalance.set(allPms[i], BigInt(w.returnData.slice(0, 66)));
      }
    }
    const liqWords = rankWords.slice(allPms.length);
    const ranked = rankSlice
      .map((p, i) => {
        const w = liqWords[i];
        let activeLiq = 0n;
        if (w?.success && w.returnData && w.returnData.length >= 66) {
          try { activeLiq = BigInt(w.returnData.slice(0, 66)) & ((1n << 128n) - 1n); } catch { activeLiq = 0n; }
        }
        const diffPm = launchPm && p.poolManager.toLowerCase() !== launchPm ? 0 : 1;
        return { p, activeLiq, diffPm };
      })
      .sort((a, b) => a.diffPm - b.diffPm || (b.activeLiq > a.activeLiq ? 1 : b.activeLiq < a.activeLiq ? -1 : a.p.createdBlock - b.p.createdBlock));
    capped = ranked.slice(0, MAX_SECONDARY_POOLS).map((x) => x.p);

    // ONE Multicall3 reads slot0 for all 40 selected pools
    let slotWords: { success: boolean; returnData: string }[] = [];
    try {
      slotWords = await multicall3(
        capped.map((p) => ({
          target: p.poolManager,
          callData: EXTSLOAD_SELECTOR + poolBaseSlot(p.poolId).slice(2),
        })),
      );
    } catch {
      return { holdings: [], incomplete: true, checkedCount: 0, totalCount, logCalls: 0, notes: [] };
    }
    capped.forEach((p, idx) => slotByPool.set(p.poolId.toLowerCase(), slotWords[idx]));
  }

  // Skip managers holding < 0.01% of supply (e.g. 1 wei rounding dust after LP removal).
  const skippedPm = new Set<string>();
  for (const pm of allPms) {
    const bal = pmBalance.get(pm);
    if (bal !== undefined && shareOf(bal) < 0.0001) skippedPm.add(pm);
  }

  const toCheck = capped.filter((p) => !skippedPm.has(p.poolManager.toLowerCase()));
  let incomplete = false;
  const holdings: SecondaryPoolHolding[] = [];

  // Group pools by PoolManager and read ModifyLiquidity logs in ONE batched eth_getLogs per PM (splitting on truncation)
  const byPm = new Map<string, PoolDescriptor[]>();
  for (const p of toCheck) {
    const pm = p.poolManager.toLowerCase();
    let arr = byPm.get(pm);
    if (!arr) { arr = []; byPm.set(pm, arr); }
    arr.push(p);
  }

  // F1: Budget of at most 12 log calls applies ONLY when >12 other pools exist (never on <=12 pools where hidden bags live)
  const enforceLogBudget = totalCount > MAX_LOG_CALLS;
  const pmGroups = [...byPm.entries()].map(([pm, pools]) => ({ pm, pools }));
  const modLiq = await fetchModLiqBatched(pmGroups, enforceLogBudget, deadline);
  if (modLiq.failed) incomplete = true;
  const logsByPool = modLiq.byPool;

  await Promise.all(
    toCheck
      .filter((p) => modLiq.readPoolIds.has(p.poolId.toLowerCase()))
      .map(async (p) => {
      const pid = p.poolId.toLowerCase();
      const w = slotByPool.get(pid);
      if (!w?.success || !w.returnData || w.returnData.length < 66) {
        incomplete = true;
        return;
      }
      const s0 = decodeSlot0(w.returnData);
      if (!s0) return;

      const logs = logsByPool.get(pid) ?? [];
      if (!logs.length) return;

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
      // Compute token amounts first (including out-of-range one-sided positions!), ignore dust (<0.1% supply), resolve top 8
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
          poolId: pid,
          poolManager: p.poolManager.toLowerCase(),
          tokens,
          owner,
          singleOwner,
        });
      }
    }),
  );

  // D1 + F1: Build evidence notes for coverage limits (NOT incomplete!), busy pools over 10k logs, and >=1% unattributed PM balances
  const notes: string[] = [];
  const skippedZeroPm = capped.length - toCheck.length;
  const checkedCount = skippedZeroPm + modLiq.readPoolIds.size;
  if (totalCount > capped.length || modLiq.budgetSkipped > 0) {
    notes.push(`Checked the ${checkedCount} largest of ${totalCount.toLocaleString('en-US')} other pools.`);
  }
  if (modLiq.busySkipped > 0) {
    notes.push(`${modLiq.busySkipped} ${modLiq.busySkipped === 1 ? 'busy pool has' : 'busy pools have'} too many liquidity changes to attribute.`);
  }

  for (const pm of allPms) {
    const pmBal = pmBalance.get(pm);
    if (pmBal === undefined || pmBal <= 0n) continue;
    const attributed = holdings.filter((h) => h.poolManager === pm).reduce((s, h) => s + h.tokens, 0n);
    let known = attributed;
    if (launchPm && pm === launchPm) {
      if (opts.launchPoolTokens === undefined || opts.launchPoolTokens === null) continue;
      known += opts.launchPoolTokens;
    }
    const unattr = pmBal > known ? pmBal - known : 0n;
    const unattrShare = shareOf(unattr);
    if (unattrShare >= 0.01) {
      const pct = Math.round(unattrShare * 1000) / 10;
      const pctStr = Number.isInteger(pct) ? String(pct) : pct.toFixed(1);
      notes.push(`${pctStr}% of supply sits on pool manager ${short(pm)} outside the checked pools.`);
    }
  }

  return { holdings, incomplete, checkedCount, totalCount, logCalls: modLiq.logCalls, notes };
}
