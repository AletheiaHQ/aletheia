// Stage 2 C3.1 & C3.2: First 70 buyers from the launch pool, with tags and proven current status.
// Reuses the shared `swapTrace` wallet/router rules used by `watch24` (never a third algorithm).
// Never called during `scanToken` — runs on demand via GET /v1/buyers/:address at visitor priority.
import type {
  FirstBuyerEntry,
  FirstBuyersReadStatus,
  FirstBuyersResponse,
  FirstBuyersSummary,
  FirstBuyerStatus,
  FirstBuyerTag,
  TokenInfo,
} from '../lib/types';
import { BLOCK_TIME_S, LAUNCHPADS, POOL_MANAGERS, TRANSFER_TOPIC, type RpcLog } from '../chain/launchpads';
import { SWAP_TOPIC } from '../chain/poolState';
import { balancesOf as defaultBalancesOf } from '../chain/multicall';
import { blockTimestamp, ethCall, getCode, rpc, RpcError } from '../chain/rpc';
import { headInfo as defaultHeadInfo } from '../chain/launches';
import {
  BURN_SET,
  KNOWN_CONTRACTS,
  ZERO_ADDR,
  resolveSwapActors,
  signed256,
  traceSwapContributors,
  type TxTransfer,
} from '../chain/swapTrace';
import { fromWord, isWalletCode, pad32 } from '../lib/address';

export const FIRST_BUYERS_TARGET = 70;
export const FIRST_BUYERS_WINDOW_SEC = 86_400;
export const SNIPER_MAX_BLOCKS = 10;
export const BUNDLE_MIN_BUYERS = 3;
const GROW_STEPS = [1, 10, 100, 1_000, 10_000, 50_000, 150_000, 300_000, 500_000];
const DEFAULT_DEADLINE_MS = 22_000;
const MAX_RECEIPT_PROBES = 24;

const hex = (n: number) => '0x' + n.toString(16);
const round2 = (n: number) => Math.round(n * 100) / 100;
const round1 = (n: number) => Math.round(n * 10) / 10;
const isLogLimitErr = (e: unknown): boolean =>
  e instanceof RpcError &&
  (e.code === -32005 || /block range|more than \d+ results|logs count limit|too many|limit exceeded/i.test(e.message));

export interface FirstBuyersDeps {
  head?: () => Promise<{ head: number; ts: number }>;
  blockTs?: (blockNum: number) => Promise<number>;
  launchSupply?: (token: string, createdBlock: number) => Promise<bigint>;
  getLogs?: (filter: {
    address: string | string[];
    topics: (string | string[] | null)[];
    fromBlock: number;
    toBlock: number;
  }) => Promise<RpcLog[]>;
  isContract?: (address: string) => Promise<boolean>;
  txFrom?: (txHash: string) => Promise<string>;
  getReceipt?: (txHash: string) => Promise<{ logs?: RpcLog[] } | null>;
  balancesOf?: (token: string, wallets: string[], block: number) => Promise<Map<string, bigint>>;
  deadlineMs?: number;
}

export interface SniperBundleStats {
  sniperBuyers: number;
  sniperPct: number;
  bundleBuyers: number;
  bundlePct: number;
  bundleTxs: number;
}

/**
 * C3.5: Pure calculator for first-10-block sniper share and same-tx bundle share (>= 3 distinct buyers in one tx),
 * using the exact same `traceSwapContributors` rules as `watch24` and `readFirstBuyers`. Zero RPC calls.
 */
export function computeSniperAndBundleFromLogs(input: {
  swaps: RpcLog[];
  transfers: RpcLog[];
  createdBlock: number;
  poolManager: string;
  tokenIs1: boolean;
  launchSupply: bigint;
  extraExcluded?: Set<string>;
}): SniperBundleStats {
  const { swaps, transfers, createdBlock, poolManager, tokenIs1, launchSupply, extraExcluded } = input;
  if (launchSupply <= 0n || !swaps.length) {
    return { sniperBuyers: 0, sniperPct: 0, bundleBuyers: 0, bundlePct: 0, bundleTxs: 0 };
  }
  const pmLow = poolManager.toLowerCase();
  const isExcluded = (a: string) =>
    !a || a === ZERO_ADDR || BURN_SET.has(a) || KNOWN_CONTRACTS.has(a) || a === pmLow || Boolean(extraExcluded?.has(a));

  const trByTx = new Map<string, TxTransfer[]>();
  for (const l of transfers) {
    if (l.topics.length < 3) continue;
    const th = l.transactionHash.toLowerCase();
    let arr = trByTx.get(th);
    if (!arr) { arr = []; trByTx.set(th, arr); }
    arr.push({
      from: fromWord(l.topics[1]),
      to: fromWord(l.topics[2]),
      value: BigInt(!l.data || l.data === '0x' ? '0' : l.data),
      logIndex: parseInt(l.logIndex, 16),
    });
  }

  const sniperWalletSet = new Set<string>();
  let sniperWei = 0n;
  const txBuyers = new Map<string, Map<string, bigint>>();

  for (const s of swaps) {
    const blk = parseInt(s.blockNumber, 16);
    if (blk < createdBlock || blk > createdBlock + SNIPER_MAX_BLOCKS) continue;
    const raw = s.data.replace(/^0x/, '');
    if (raw.length < 128) continue;
    const a0 = signed256(raw.slice(0, 64));
    const a1 = signed256(raw.slice(64, 128));
    const tokenDelta = tokenIs1 ? a1 : a0;
    if (tokenDelta <= 0n) continue; // Only buys (tokens leaving pool)

    const th = s.transactionHash.toLowerCase();
    const logIdx = parseInt(s.logIndex, 16);
    const txTrs = trByTx.get(th) ?? [];
    const { contributors } = traceSwapContributors(txTrs, pmLow, false, tokenDelta, logIdx);
    const valid = contributors.filter((c) => !isExcluded(c.wallet));

    sniperWei += tokenDelta;
    let map = txBuyers.get(th);
    if (!map) { map = new Map(); txBuyers.set(th, map); }
    for (const c of valid) {
      sniperWalletSet.add(c.wallet);
      map.set(c.wallet, (map.get(c.wallet) ?? 0n) + c.amount);
    }
  }

  const bundleWalletSet = new Set<string>();
  let bundleWei = 0n;
  let bundleTxs = 0;
  for (const buyersMap of txBuyers.values()) {
    if (buyersMap.size >= BUNDLE_MIN_BUYERS) {
      bundleTxs++;
      for (const [w, amt] of buyersMap) {
        bundleWalletSet.add(w);
        bundleWei += amt;
      }
    }
  }

  const pctOf = (wei: bigint) => Math.min(100, round1(Number((wei * 100_000n) / launchSupply) / 1_000));
  return {
    sniperBuyers: sniperWalletSet.size,
    sniperPct: pctOf(sniperWei),
    bundleBuyers: bundleWalletSet.size,
    bundlePct: pctOf(bundleWei),
    bundleTxs,
  };
}

function makeRpcHelpers(deps: FirstBuyersDeps) {
  const deadline = deps.deadlineMs ?? Date.now() + DEFAULT_DEADLINE_MS;
  const checkDeadline = () => {
    if (Date.now() > deadline) throw new RpcError('first buyers deadline exceeded', 'timeout');
  };

  const getLogsRaw =
    deps.getLogs ??
    (async (f) =>
      rpc<RpcLog[]>(
        'eth_getLogs',
        [{ address: f.address, topics: f.topics, fromBlock: hex(f.fromBlock), toBlock: hex(f.toBlock) }],
        { timeoutMs: 10_000, retries: 2 },
      ));

  const fetchLogsSplit = async (
    address: string | string[],
    topics: (string | string[] | null)[],
    fromBlock: number,
    toBlock: number,
  ): Promise<RpcLog[]> => {
    checkDeadline();
    try {
      return await getLogsRaw({ address, topics, fromBlock, toBlock });
    } catch (e) {
      if (isLogLimitErr(e) && toBlock > fromBlock) {
        const mid = Math.floor((fromBlock + toBlock) / 2);
        const left = await fetchLogsSplit(address, topics, fromBlock, mid);
        const right = await fetchLogsSplit(address, topics, mid + 1, toBlock);
        return [...left, ...right];
      }
      throw e;
    }
  };

  const codeCache = new Map<string, boolean>();
  const isContractFn = async (addr: string): Promise<boolean> => {
    const a = addr.toLowerCase();
    if (a === ZERO_ADDR || BURN_SET.has(a) || KNOWN_CONTRACTS.has(a)) return true;
    const hit = codeCache.get(a);
    if (hit !== undefined) return hit;
    const res = deps.isContract ? await deps.isContract(a) : !isWalletCode(await getCode(a));
    if (codeCache.size > 5_000) codeCache.clear();
    codeCache.set(a, res);
    return res;
  };

  const txFromCache = new Map<string, string>();
  const txFromFn = async (txHash: string): Promise<string> => {
    const h = txHash.toLowerCase();
    const hit = txFromCache.get(h);
    if (hit !== undefined) return hit;
    let from: string | null;
    if (deps.txFrom) {
      from = await deps.txFrom(h);
    } else {
      const tx = await rpc<{ from?: string } | null>('eth_getTransactionByHash', [h], { timeoutMs: 8_000, retries: 1 });
      from = tx?.from ? tx.from.toLowerCase() : null;
    }
    if (!from) throw new RpcError(`eth_getTransactionByHash returned null for ${h}`, 'network');
    const clean = from.toLowerCase();
    if (txFromCache.size > 2_000) txFromCache.clear();
    txFromCache.set(h, clean);
    return clean;
  };

  const getReceiptFn =
    deps.getReceipt ??
    ((h: string) => rpc<{ logs?: RpcLog[] } | null>('eth_getTransactionReceipt', [h], { timeoutMs: 8_000, retries: 1 }));

  const blockTsCache = new Map<number, number>();
  const blockTsFn = async (blk: number): Promise<number> => {
    const hit = blockTsCache.get(blk);
    if (hit !== undefined) return hit;
    const ts = deps.blockTs ? await deps.blockTs(blk) : await blockTimestamp(blk);
    blockTsCache.set(blk, ts);
    return ts;
  };

  const headFn = deps.head ?? defaultHeadInfo;
  const balancesFn =
    deps.balancesOf ??
    ((tok: string, ws: string[], blk: number) => defaultBalancesOf(tok, ws, 250, blk));

  const launchSupplyFn =
    deps.launchSupply ??
    (async (tok: string, blk: number): Promise<bigint> => {
      const raw = await ethCall(tok, '0x18160ddd', blk);
      return raw && raw !== '0x' ? BigInt(raw) : 0n;
    });

  return {
    deadline,
    checkDeadline,
    fetchLogsSplit,
    isContractFn,
    txFromFn,
    getReceiptFn,
    blockTsFn,
    headFn,
    balancesFn,
    launchSupplyFn,
    codeCache,
  };
}

function buildExtraExcluded(token: TokenInfo): Set<string> {
  const s = new Set<string>();
  if (token.poolManager) s.add(token.poolManager.toLowerCase());
  if (token.hook) s.add(token.hook.toLowerCase());
  if (token.launchpad && LAUNCHPADS[token.launchpad]) {
    const lp = LAUNCHPADS[token.launchpad];
    s.add(lp.poolManager.toLowerCase());
    s.add(lp.hook.toLowerCase());
    s.add(lp.launcher.toLowerCase());
  }
  for (const op of token.otherPools ?? []) {
    if (op.poolManager) s.add(op.poolManager.toLowerCase());
    if (op.hook) s.add(op.hook.toLowerCase());
  }
  return s;
}

export function summarizeFirstBuyers(buyers: FirstBuyerEntry[]): FirstBuyersSummary {
  let totalPctSupply = 0;
  let sniperCount = 0;
  let sniperPctSupply = 0;
  let bundleCount = 0;
  let bundlePctSupply = 0;
  let launchBlockBuyerCount = 0;
  let launchBlockBuyPct = 0;
  let holding = 0;
  let soldPart = 0;
  let soldAll = 0;
  let movedOut = 0;
  let notRead = 0;

  for (const b of buyers) {
    totalPctSupply += b.pctSupply;
    if (b.tags.includes('sniper')) {
      sniperCount++;
      sniperPctSupply += b.pctSupply;
    }
    if (b.tags.includes('bundle')) {
      bundleCount++;
      bundlePctSupply += b.pctSupply;
    }
    if (b.blocksAfterLaunch === 0) {
      launchBlockBuyerCount++;
      launchBlockBuyPct += b.pctSupply;
    }
    if (b.status === 'holding') holding++;
    else if (b.status === 'sold_part') soldPart++;
    else if (b.status === 'sold_all') soldAll++;
    else if (b.status === 'moved_out') movedOut++;
    else notRead++;
  }

  return {
    buyerCount: buyers.length,
    totalPctSupply: round2(totalPctSupply),
    sniperCount,
    sniperPctSupply: round2(sniperPctSupply),
    bundleCount,
    bundlePctSupply: round2(bundlePctSupply),
    launchBlockBuyerCount,
    launchBlockBuyPct: round2(launchBlockBuyPct),
    holding,
    soldPart,
    soldAll,
    movedOut,
    notRead,
  };
}

function emptyResponse(
  token: TokenInfo,
  readStatus: FirstBuyersReadStatus,
  extra: Partial<FirstBuyersResponse> = {},
): FirstBuyersResponse {
  return {
    token: token.address.toLowerCase(),
    symbol: token.symbol || null,
    launchpad: token.launchpad ?? null,
    createdBlock: token.createdBlock ?? null,
    createdAtTs: token.createdAtTs ?? null,
    launchSupply: token.supply ?? null,
    readStatus,
    complete: false,
    windowEndBlock: null,
    windowEndTs: null,
    balancesBlock: null,
    balancesBlockTs: null,
    summary: summarizeFirstBuyers([]),
    buyers: [],
    ...extra,
  };
}

/**
 * C3.2: Refreshes current balances (1 pinned Multicall3 call at a single block) and proves
 * sold_all / sold_part vs moved_out (plain transfers without a swap) for every buyer below 90% held.
 * Can be called directly on a stored complete FirstBuyersResponse without re-reading the 24 h buy history!
 */
export async function refreshFirstBuyerStatuses(
  base: FirstBuyersResponse,
  tokenMeta: Pick<TokenInfo, 'address' | 'poolId' | 'poolManager' | 'currency0' | 'currency1' | 'otherPools'>,
  deps: FirstBuyersDeps = {},
): Promise<FirstBuyersResponse> {
  const tok = base.token.toLowerCase();
  const buyers = base.buyers.map((b) => ({ ...b, tags: [...b.tags] }));
  if (buyers.length === 0) {
    return { ...base, buyers, summary: summarizeFirstBuyers(buyers) };
  }

  const h = makeRpcHelpers(deps);
  const { head: balancesBlock, ts: headTs } = await h.headFn();
  const balancesBlockTs = Number.isFinite(headTs) && headTs > 0 ? Math.floor(headTs) : Math.floor(await h.blockTsFn(balancesBlock));

  const wallets = buyers.map((b) => b.wallet.toLowerCase());
  let balances: Map<string, bigint>;
  try {
    balances = await h.balancesFn(tok, wallets, balancesBlock);
  } catch {
    for (const b of buyers) {
      b.status = 'not_read';
      b.pctLeft = null;
      b.soldPct = null;
      b.movedPct = null;
    }
    return {
      ...base,
      balancesBlock,
      balancesBlockTs,
      buyers,
      summary: summarizeFirstBuyers(buyers),
    };
  }

  const reduced: FirstBuyerEntry[] = [];
  for (const b of buyers) {
    const w = b.wallet.toLowerCase();
    const cur = balances.get(w);
    if (cur === undefined) {
      b.status = 'not_read';
      b.pctLeft = null;
      b.soldPct = null;
      b.movedPct = null;
      continue;
    }
    const bought = BigInt(b.amountBoughtWei || '0');
    if (bought <= 0n) {
      b.status = 'not_read';
      b.pctLeft = null;
      b.soldPct = null;
      b.movedPct = null;
      continue;
    }
    const pctLeft = round2(Number((cur * 100_000n) / bought) / 1_000);
    b.pctLeft = pctLeft;
    if (cur * 100n >= bought * 90n) {
      b.status = 'holding';
      b.soldPct = 0;
      b.movedPct = 0;
      b.statusTxHashes = undefined;
    } else {
      reduced.push(b);
    }
  }

  if (reduced.length === 0) {
    return {
      ...base,
      balancesBlock,
      balancesBlockTs,
      buyers,
      summary: summarizeFirstBuyers(buyers),
    };
  }

  // Classify outflows ONLY for buyers holding < 90% of what they bought:
  // Proven sell = Transfer into a PoolManager in a Swap transaction (traced via shared swapTrace).
  // Plain transfer out (no Swap into PoolManager) = moved_out (NEVER called "sold").
  const minBuyBlock = Math.min(...reduced.map((b) => b.firstBuyBlock));
  const reducedSet = new Set(reduced.map((b) => b.wallet.toLowerCase()));
  const reducedTopics = [...reducedSet].map((w) => pad32(w));

  let outflowLogs: RpcLog[] = [];
  let outflowFailed = false;
  try {
    outflowLogs = await h.fetchLogsSplit(tok, [TRANSFER_TOPIC, reducedTopics], minBuyBlock, balancesBlock);
  } catch {
    outflowFailed = true;
  }

  if (outflowFailed) {
    for (const b of reduced) {
      b.status = 'not_read';
      b.soldPct = null;
      b.movedPct = null;
    }
    return {
      ...base,
      balancesBlock,
      balancesBlockTs,
      buyers,
      summary: summarizeFirstBuyers(buyers),
    };
  }

  // Index outgoing transfers by txHash
  interface OutTransfer {
    from: string;
    to: string;
    value: bigint;
    block: number;
    logIndex: number;
    txHash: string;
  }
  const outByTx = new Map<string, OutTransfer[]>();
  const outBlocks: number[] = [];
  for (const l of outflowLogs) {
    if (l.topics.length < 3) continue;
    const from = fromWord(l.topics[1]);
    if (!reducedSet.has(from)) continue;
    const to = fromWord(l.topics[2]);
    const value = BigInt(!l.data || l.data === '0x' ? '0' : l.data);
    if (value <= 0n) continue;
    const blk = parseInt(l.blockNumber, 16);
    const th = l.transactionHash.toLowerCase();
    const item: OutTransfer = { from, to, value, block: blk, logIndex: parseInt(l.logIndex, 16), txHash: th };
    let arr = outByTx.get(th);
    if (!arr) { arr = []; outByTx.set(th, arr); }
    arr.push(item);
    outBlocks.push(blk);
  }

  // Known pool managers + poolIds for this token
  const pmSet = new Set<string>(POOL_MANAGERS.map((a) => a.toLowerCase()));
  if (tokenMeta.poolManager) pmSet.add(tokenMeta.poolManager.toLowerCase());
  for (const op of tokenMeta.otherPools ?? []) {
    if (op.poolManager) pmSet.add(op.poolManager.toLowerCase());
  }

  const tokenIs1Map = new Map<string, boolean>();
  const primaryPoolId = tokenMeta.poolId?.toLowerCase() ?? null;
  const primaryPm = tokenMeta.poolManager?.toLowerCase() ?? null;
  const primaryTokenIs1 = tokenMeta.currency0?.toLowerCase() === tok ? false : true;
  if (primaryPoolId && primaryPm) tokenIs1Map.set(`${primaryPm}:${primaryPoolId}`, primaryTokenIs1);
  for (const op of tokenMeta.otherPools ?? []) {
    tokenIs1Map.set(`${op.poolManager.toLowerCase()}:${op.poolId.toLowerCase()}`, op.currency0.toLowerCase() !== tok);
  }

  // Read Swap logs for token's known pool(s) across [minOutBlock..maxOutBlock] + token transfers INTO PoolManagers
  interface SellSwapInfo {
    pm: string;
    tokenAbs: bigint;
    logIndex: number;
  }
  const sellSwapsByTx = new Map<string, SellSwapInfo[]>();
  const pmInTransfersByTx = new Map<string, TxTransfer[]>();
  let swapReadFailed = false;

  if (outBlocks.length > 0) {
    const minOutBlock = Math.min(...outBlocks);
    const maxOutBlock = Math.max(...outBlocks);
    try {
      // Query ONLY the PoolManager(s) that actually own this token's pool(s) (saves unnecessary RPC calls)
      const poolsByPm = new Map<string, Set<string>>();
      if (primaryPm && primaryPoolId) {
        poolsByPm.set(primaryPm, new Set([primaryPoolId]));
      }
      for (const op of tokenMeta.otherPools ?? []) {
        const opPm = op.poolManager.toLowerCase();
        let set = poolsByPm.get(opPm);
        if (!set) { set = new Set(); poolsByPm.set(opPm, set); }
        set.add(op.poolId.toLowerCase());
      }
      const pmList = [...pmSet];
      const pmTopics = pmList.map((a) => pad32(a));

      const [swapArrays, pmInLogs] = await Promise.all([
        poolsByPm.size > 0
          ? Promise.all(
              [...poolsByPm.entries()].map(([pm, pids]) => {
                const arr = [...pids];
                return h.fetchLogsSplit(
                  pm,
                  [SWAP_TOPIC, arr.length === 1 ? arr[0] : arr],
                  minOutBlock,
                  maxOutBlock,
                );
              }),
            )
          : Promise.resolve([] as RpcLog[][]),
        h.fetchLogsSplit(tok, [TRANSFER_TOPIC, null, pmTopics], minOutBlock, maxOutBlock),
      ]);

      for (const s of swapArrays.flat()) {
        const th = s.transactionHash.toLowerCase();
        if (!outByTx.has(th)) continue;
        const raw = s.data.replace(/^0x/, '');
        if (raw.length < 128) continue;
        const pm = s.address.toLowerCase();
        const pid = s.topics[1]?.toLowerCase() ?? '';
        const t1 = tokenIs1Map.get(`${pm}:${pid}`) ?? primaryTokenIs1;
        const a0 = signed256(raw.slice(0, 64));
        const a1 = signed256(raw.slice(64, 128));
        const tokenDelta = t1 ? a1 : a0;
        if (tokenDelta >= 0n) continue; // Only sells (tokens entering PM)
        let list = sellSwapsByTx.get(th);
        if (!list) { list = []; sellSwapsByTx.set(th, list); }
        list.push({ pm, tokenAbs: -tokenDelta, logIndex: parseInt(s.logIndex, 16) });
      }

      for (const l of pmInLogs) {
        const th = l.transactionHash.toLowerCase();
        if (!outByTx.has(th) || l.topics.length < 3) continue;
        const to = fromWord(l.topics[2]);
        if (!pmSet.has(to)) continue;
        let arr = pmInTransfersByTx.get(th);
        if (!arr) { arr = []; pmInTransfersByTx.set(th, arr); }
        arr.push({
          from: fromWord(l.topics[1]),
          to,
          value: BigInt(!l.data || l.data === '0x' ? '0' : l.data),
          logIndex: parseInt(l.logIndex, 16),
        });
      }
    } catch {
      swapReadFailed = true;
    }
  }

  if (swapReadFailed) {
    for (const b of reduced) {
      b.status = 'not_read';
      b.soldPct = null;
      b.movedPct = null;
    }
    return {
      ...base,
      balancesBlock,
      balancesBlockTs,
      buyers,
      summary: summarizeFirstBuyers(buyers),
    };
  }

  const soldByWallet = new Map<string, bigint>();
  const movedByWallet = new Map<string, bigint>();
  const sellTxsByWallet = new Map<string, string[]>();
  const moveTxsByWallet = new Map<string, string[]>();
  const unreadableWallets = new Set<string>();
  let receiptProbes = 0;

  const pushTx = (map: Map<string, string[]>, w: string, th: string) => {
    let arr = map.get(w);
    if (!arr) { arr = []; map.set(w, arr); }
    if (!arr.includes(th) && arr.length < 5) arr.push(th);
  };

  for (const [th, outs] of outByTx) {
    const swapsInTx = sellSwapsByTx.get(th) ?? [];
    const pmInsInTx = pmInTransfersByTx.get(th) ?? [];

    // Build combined transfer list for this tx (buyer outgoing + PM incoming)
    const txTransferList: TxTransfer[] = [];
    const seenIdx = new Set<number>();
    for (const o of outs) {
      seenIdx.add(o.logIndex);
      txTransferList.push({ from: o.from, to: o.to, value: o.value, logIndex: o.logIndex });
    }
    for (const p of pmInsInTx) {
      if (!seenIdx.has(p.logIndex)) {
        seenIdx.add(p.logIndex);
        txTransferList.push(p);
      }
    }

    // If a tx has PM incoming transfers OR sell swaps AND a buyer sent tokens to an intermediate contract,
    // check if multi-hop tracing needs the full receipt logs (e.g. buyer -> router1 -> router2 -> PM or unknown secondary pool Swap)
    const needsReceipt =
      (swapsInTx.length > 0 && outs.some((o) => !pmSet.has(o.to))) ||
      (swapsInTx.length === 0 && pmInsInTx.length > 0);

    let effectiveSwaps = swapsInTx;
    let effectiveTransfers = txTransferList;

    if (needsReceipt) {
      // Check first if 1-hop already connects every non-PM transfer to a PM swap
      let allConnected = swapsInTx.length > 0;
      if (allConnected) {
        for (const o of outs) {
          if (pmSet.has(o.to)) continue;
          const directlyForwarded = pmInsInTx.some((p) => p.from === o.to && p.logIndex >= o.logIndex);
          if (!directlyForwarded) { allConnected = false; break; }
        }
      }
      if (!allConnected && receiptProbes < MAX_RECEIPT_PROBES) {
        receiptProbes++;
        try {
          const rc = await h.getReceiptFn(th);
          if (rc?.logs) {
            const fullTrs: TxTransfer[] = [];
            const fullSwaps: SellSwapInfo[] = [];
            for (const rl of rc.logs) {
              const rAddr = rl.address?.toLowerCase() ?? '';
              if (rAddr === tok && rl.topics?.[0]?.toLowerCase() === TRANSFER_TOPIC && rl.topics.length >= 3) {
                fullTrs.push({
                  from: fromWord(rl.topics[1]),
                  to: fromWord(rl.topics[2]),
                  value: BigInt(!rl.data || rl.data === '0x' ? '0' : rl.data),
                  logIndex: parseInt(rl.logIndex ?? '0x0', 16),
                });
              } else if (pmSet.has(rAddr) && rl.topics?.[0]?.toLowerCase() === SWAP_TOPIC && rl.topics.length >= 2) {
                const raw = (rl.data ?? '').replace(/^0x/, '');
                if (raw.length >= 128) {
                  const pid = rl.topics[1].toLowerCase();
                  const t1 = tokenIs1Map.get(`${rAddr}:${pid}`) ?? primaryTokenIs1;
                  const a0 = signed256(raw.slice(0, 64));
                  const a1 = signed256(raw.slice(64, 128));
                  const td = t1 ? a1 : a0;
                  if (td < 0n) {
                    fullSwaps.push({ pm: rAddr, tokenAbs: -td, logIndex: parseInt(rl.logIndex ?? '0x0', 16) });
                  }
                }
              }
            }
            if (fullTrs.length) effectiveTransfers = fullTrs;
            if (fullSwaps.length) effectiveSwaps = fullSwaps;
          }
        } catch {
          // Receipt failed for an ambiguous router/PM tx -> mark affected wallets unreadable rather than guessing
          for (const o of outs) unreadableWallets.add(o.from);
          continue;
        }
      } else if (!allConnected && receiptProbes >= MAX_RECEIPT_PROBES) {
        // Too many ambiguous router txs to prove within budget -> mark unreadable honestly
        for (const o of outs) unreadableWallets.add(o.from);
        continue;
      }
    }

    // Attribute proven sells per wallet in this tx using shared traceSwapContributors!
    const txSoldByWallet = new Map<string, bigint>();
    for (const sw of effectiveSwaps) {
      const { contributors } = traceSwapContributors(effectiveTransfers, sw.pm, true, sw.tokenAbs, sw.logIndex);
      for (const c of contributors) {
        if (reducedSet.has(c.wallet)) {
          txSoldByWallet.set(c.wallet, (txSoldByWallet.get(c.wallet) ?? 0n) + c.amount);
        }
      }
    }

    // Compare each buyer's total outgoing amount in this tx against proven swap sells in this tx
    const txOutByWallet = new Map<string, bigint>();
    for (const o of outs) {
      txOutByWallet.set(o.from, (txOutByWallet.get(o.from) ?? 0n) + o.value);
    }

    for (const [w, totalOut] of txOutByWallet) {
      const rawSold = txSoldByWallet.get(w) ?? 0n;
      const provenSold = rawSold > totalOut ? totalOut : rawSold;
      const plainMoved = totalOut - provenSold;
      if (provenSold > 0n) {
        soldByWallet.set(w, (soldByWallet.get(w) ?? 0n) + provenSold);
        pushTx(sellTxsByWallet, w, th);
      }
      if (plainMoved > 0n) {
        movedByWallet.set(w, (movedByWallet.get(w) ?? 0n) + plainMoved);
        pushTx(moveTxsByWallet, w, th);
      }
    }
  }

  for (const b of reduced) {
    const w = b.wallet.toLowerCase();
    const cur = balances.get(w)!;
    const bought = BigInt(b.amountBoughtWei || '0');
    if (unreadableWallets.has(w)) {
      b.status = 'not_read';
      b.soldPct = null;
      b.movedPct = null;
      continue;
    }
    const soldWei = soldByWallet.get(w) ?? 0n;
    const movedWei = movedByWallet.get(w) ?? 0n;
    if (soldWei === 0n && movedWei === 0n) {
      b.status = 'not_read';
      b.soldPct = null;
      b.movedPct = null;
      continue;
    }
    const soldPct = Math.min(100, round1(Number((soldWei * 100_000n) / bought) / 1_000));
    const movedPct = Math.min(100, round1(Number((movedWei * 100_000n) / bought) / 1_000));
    b.soldPct = soldPct;
    b.movedPct = movedPct;

    if (soldWei >= movedWei && soldWei > 0n) {
      // C3.2: Sold all = < 1% of bought amount left; sold part = 1%..90% left
      b.status = cur * 100n < bought ? 'sold_all' : 'sold_part';
      b.statusTxHashes = (sellTxsByWallet.get(w) ?? []).slice(0, 3);
    } else {
      // C3.2: Tokens left without a sale (or more moved out than sold) -> moved_out (NEVER called "sold")
      b.status = 'moved_out';
      b.statusTxHashes = (moveTxsByWallet.get(w) ?? []).slice(0, 3);
    }
  }

  return {
    ...base,
    balancesBlock,
    balancesBlockTs,
    buyers,
    summary: summarizeFirstBuyers(buyers),
  };
}

/**
 * C3.1 & C3.2: Reads up to the first 70 distinct wallets that bought `token` from its launch pool
 * within the first 24 h after launch, tags creator / sniper / bundle / from_creator, and classifies
 * current status at one pinned block via Multicall3 + proven swap sells vs plain transfers out.
 */
export async function readFirstBuyers(token: TokenInfo, deps: FirstBuyersDeps = {}): Promise<FirstBuyersResponse> {
  const tok = token.address.toLowerCase();
  const pm = token.poolManager?.toLowerCase();
  const poolId = token.poolId?.toLowerCase();
  const createdBlock = token.createdBlock;

  if (!pm || !poolId || createdBlock === null || createdBlock === undefined || createdBlock < 0) {
    return emptyResponse(token, 'no_pool');
  }

  const h = makeRpcHelpers(deps);
  let head: number;
  let headTs: number;
  let launchTs: number;
  let launchSupply: bigint;

  try {
    const [headObj, lTs, lSup] = await Promise.all([
      h.headFn(),
      typeof token.createdAtTs === 'number' && Number.isFinite(token.createdAtTs) && token.createdAtTs > 0
        ? Promise.resolve(Math.floor(token.createdAtTs))
        : h.blockTsFn(createdBlock).then((t) => Math.floor(t)),
      h.launchSupplyFn(tok, createdBlock).catch(() => (token.supply ? BigInt(token.supply) : 0n)),
    ]);
    head = headObj.head;
    headTs = Math.floor(headObj.ts);
    launchTs = lTs;
    launchSupply = lSup > 0n ? lSup : token.supply ? BigInt(token.supply) : 0n;
  } catch (e) {
    return emptyResponse(token, 'not_read', {
      unreadableFromBlock: createdBlock,
      unreadableReason: String((e as Error)?.message ?? e).slice(0, 140),
    });
  }

  if (launchSupply <= 0n) {
    return emptyResponse(token, 'not_read', {
      createdAtTs: launchTs,
      unreadableFromBlock: createdBlock,
      unreadableReason: 'Launch supply could not be read',
    });
  }

  const cutoffTs = launchTs + FIRST_BUYERS_WINDOW_SEC;
  const tokenIs1 = token.currency0?.toLowerCase() === tok ? false : true;
  const creatorLow = token.creator ? token.creator.toLowerCase() : null;
  const extraExcluded = buildExtraExcluded(token);

  // Estimated 24 h block upper bound (we still verify real timestamps and continue if block time was faster)
  const est24hSpan = Math.ceil(FIRST_BUYERS_WINDOW_SEC / BLOCK_TIME_S) + 20_000;
  let targetEndBlock = headTs <= cutoffTs ? head : Math.min(head, createdBlock + est24hSpan);

  interface BuyerAcc {
    rank: number;
    wallet: string;
    firstBuyBlock: number;
    firstBuyTx: string;
    amountBoughtWei: bigint;
    buyCount: number;
    tags: Set<FirstBuyerTag>;
  }

  const buyersByWallet = new Map<string, BuyerAcc>();
  const buyersOrder: BuyerAcc[] = [];
  const fromCreatorSet = new Set<string>();
  let curFrom = createdBlock;
  let stepIdx = 0;
  let lastReadBlock = createdBlock - 1;
  let lastReadTs = launchTs;
  let hit70 = false;
  let hit24h = false;
  let unreadableFromBlock: number | null = null;
  let unreadableReason: string | null = null;

  const getLogTs = async (l: RpcLog): Promise<number> => {
    if (l.blockTimestamp) {
      const parsed = parseInt(l.blockTimestamp, 16);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
    return h.blockTsFn(parseInt(l.blockNumber, 16));
  };

  while (curFrom <= targetEndBlock && !hit70 && !hit24h) {
    const stepSize = GROW_STEPS[Math.min(stepIdx, GROW_STEPS.length - 1)];
    const curTo = Math.min(targetEndBlock, curFrom + stepSize - 1);
    stepIdx++;

    let swaps: RpcLog[];
    try {
      swaps = await h.fetchLogsSplit(pm, [SWAP_TOPIC, poolId], curFrom, curTo);
    } catch (e) {
      unreadableFromBlock = curFrom;
      unreadableReason = String((e as Error)?.message ?? e).slice(0, 140);
      break;
    }

    // Filter to buy swaps (tokenDelta > 0) in strict chain order
    const buySwaps: { log: RpcLog; block: number; logIndex: number; txHash: string; tokenDelta: bigint }[] = [];
    for (const s of swaps) {
      const raw = s.data.replace(/^0x/, '');
      if (raw.length < 128) continue;
      const a0 = signed256(raw.slice(0, 64));
      const a1 = signed256(raw.slice(64, 128));
      const td = tokenIs1 ? a1 : a0;
      if (td <= 0n) continue;
      buySwaps.push({
        log: s,
        block: parseInt(s.blockNumber, 16),
        logIndex: parseInt(s.logIndex, 16),
        txHash: s.transactionHash.toLowerCase(),
        tokenDelta: td,
      });
    }
    buySwaps.sort((a, b) => a.block - b.block || a.logIndex - b.logIndex);

    if (buySwaps.length > 0) {
      const swapTxSet = new Set(buySwaps.map((s) => s.txHash));
      let trLogs: RpcLog[];
      try {
        trLogs = await h.fetchLogsSplit(tok, [TRANSFER_TOPIC], curFrom, curTo);
      } catch (e) {
        unreadableFromBlock = curFrom;
        unreadableReason = String((e as Error)?.message ?? e).slice(0, 140);
        break;
      }

      const trByTx = new Map<string, TxTransfer[]>();
      for (const tr of trLogs) {
        if (tr.topics.length < 3) continue;
        const from = fromWord(tr.topics[1]);
        const to = fromWord(tr.topics[2]);
        if (creatorLow && from === creatorLow && !extraExcluded.has(to) && !BURN_SET.has(to) && to !== ZERO_ADDR) {
          fromCreatorSet.add(to);
        }
        const th = tr.transactionHash.toLowerCase();
        if (!swapTxSet.has(th)) continue;
        let arr = trByTx.get(th);
        if (!arr) { arr = []; trByTx.set(th, arr); }
        arr.push({
          from,
          to,
          value: BigInt(!tr.data || tr.data === '0x' ? '0' : tr.data),
          logIndex: parseInt(tr.logIndex, 16),
        });
      }

      // Group buy swaps by txHash in chain order so same-tx bundles (>= 3 distinct buyers in 1 tx) are detected cleanly
      const txOrder: string[] = [];
      const swapsByTx = new Map<string, typeof buySwaps>();
      for (const bs of buySwaps) {
        let arr = swapsByTx.get(bs.txHash);
        if (!arr) {
          arr = [];
          swapsByTx.set(bs.txHash, arr);
          txOrder.push(bs.txHash);
        }
        arr.push(bs);
      }

      // Pre-warm isContract for candidate buy recipients in parallel (batches of 12) so 70-buyer chunks never wait serially
      const prewarmAddrs = new Set<string>();
      for (const th of txOrder) {
        const txSwaps = swapsByTx.get(th)!;
        const txTr = trByTx.get(th) ?? [];
        for (const bs of txSwaps) {
          const { contributors: rawC, hops } = traceSwapContributors(txTr, pm, false, bs.tokenDelta, bs.logIndex);
          for (const hop of hops) h.codeCache.set(hop, true);
          for (const c of rawC) {
            const w = c.wallet.toLowerCase();
            if (!h.codeCache.has(w) && !extraExcluded.has(w) && !BURN_SET.has(w) && !KNOWN_CONTRACTS.has(w) && w !== ZERO_ADDR) {
              prewarmAddrs.add(w);
            }
          }
        }
      }
      if (prewarmAddrs.size > 1) {
        const list = [...prewarmAddrs];
        for (let i = 0; i < list.length; i += 12) {
          if (Date.now() > h.deadline) break;
          await Promise.all(list.slice(i, i + 12).map((a) => h.isContractFn(a).catch(() => false)));
        }
      }

      let failedDuringTx = false;
      for (const th of txOrder) {
        const txSwaps = swapsByTx.get(th)!;
        const firstSwap = txSwaps[0];
        let ts: number;
        try {
          ts = await getLogTs(firstSwap.log);
        } catch (e) {
          unreadableFromBlock = firstSwap.block;
          unreadableReason = String((e as Error)?.message ?? e).slice(0, 140);
          failedDuringTx = true;
          break;
        }
        if (ts > cutoffTs) {
          hit24h = true;
          lastReadTs = cutoffTs;
          break;
        }
        lastReadTs = Math.max(lastReadTs, ts);

        const txTransfers = trByTx.get(th) ?? [];
        const txResolved = new Map<string, bigint>();

        try {
          for (const bs of txSwaps) {
            const { contributors: rawC, hops } = traceSwapContributors(txTransfers, pm, false, bs.tokenDelta, bs.logIndex);
            for (const hop of hops) h.codeCache.set(hop, true);
            const actors = await resolveSwapActors({
              rawContributors: rawC,
              tokenAbs: bs.tokenDelta,
              txHash: th,
              isContract: h.isContractFn,
              txFrom: h.txFromFn,
              extraExcluded,
            });
            for (const a of actors) {
              txResolved.set(a.wallet, (txResolved.get(a.wallet) ?? 0n) + a.amount);
            }
          }
        } catch (e) {
          unreadableFromBlock = firstSwap.block;
          unreadableReason = String((e as Error)?.message ?? e).slice(0, 140);
          failedDuringTx = true;
          break;
        }

        const isBundleTx = txResolved.size >= BUNDLE_MIN_BUYERS;
        const blocksAfterLaunch = Math.max(0, firstSwap.block - createdBlock);

        for (const [wallet, amt] of txResolved) {
          const existing = buyersByWallet.get(wallet);
          if (existing) {
            existing.amountBoughtWei += amt;
            existing.buyCount++;
            if (isBundleTx) existing.tags.add('bundle');
            continue;
          }
          if (buyersOrder.length >= FIRST_BUYERS_TARGET) {
            hit70 = true;
            continue;
          }
          const tags = new Set<FirstBuyerTag>();
          if (creatorLow && wallet === creatorLow) tags.add('creator');
          if (blocksAfterLaunch <= SNIPER_MAX_BLOCKS) tags.add('sniper');
          if (isBundleTx) tags.add('bundle');
          const acc: BuyerAcc = {
            rank: buyersOrder.length + 1,
            wallet,
            firstBuyBlock: firstSwap.block,
            firstBuyTx: th,
            amountBoughtWei: amt,
            buyCount: 1,
            tags,
          };
          buyersByWallet.set(wallet, acc);
          buyersOrder.push(acc);
        }

        lastReadBlock = firstSwap.block;
        if (buyersOrder.length >= FIRST_BUYERS_TARGET) {
          hit70 = true;
          break;
        }
      }

      if (failedDuringTx) break;
    }

    if (!hit70 && !hit24h) {
      lastReadBlock = curTo;
      if (curTo >= targetEndBlock) {
        if (curTo >= head) {
          lastReadTs = headTs;
          if (headTs >= cutoffTs) hit24h = true;
          break;
        }
        // Verify whether curTo actually reached cutoffTs on chain (never assume fixed 0.1 s blocks!)
        try {
          const endTs = await h.blockTsFn(curTo);
          lastReadTs = Math.max(lastReadTs, endTs);
          if (endTs >= cutoffTs) {
            hit24h = true;
            break;
          }
          // Chain produced faster blocks than estimated -> extend targetEndBlock toward head
          targetEndBlock = Math.min(head, targetEndBlock + 200_000);
        } catch (e) {
          unreadableFromBlock = curTo;
          unreadableReason = String((e as Error)?.message ?? e).slice(0, 140);
          break;
        }
      }
      curFrom = curTo + 1;
    }
  }

  // Also check direct creator -> buyer Transfers across the read range (1 targeted RPC call) for `from_creator` tag
  if (creatorLow && buyersOrder.length > 0 && lastReadBlock >= createdBlock) {
    try {
      const creatorTrs = await h.fetchLogsSplit(tok, [TRANSFER_TOPIC, pad32(creatorLow)], createdBlock, head);
      for (const tr of creatorTrs) {
        if (tr.topics.length < 3) continue;
        const to = fromWord(tr.topics[2]);
        if (buyersByWallet.has(to)) fromCreatorSet.add(to);
      }
    } catch {
      // Non-fatal: we already captured creator transfers seen inside buy-swap ranges
    }
  }

  for (const acc of buyersOrder) {
    if (fromCreatorSet.has(acc.wallet) && acc.wallet !== creatorLow) {
      acc.tags.add('from_creator');
    }
  }

  const TAG_ORDER: FirstBuyerTag[] = ['creator', 'sniper', 'bundle', 'from_creator'];
  const entries: FirstBuyerEntry[] = buyersOrder.map((acc) => ({
    rank: acc.rank,
    wallet: acc.wallet,
    blocksAfterLaunch: Math.max(0, acc.firstBuyBlock - createdBlock),
    firstBuyBlock: acc.firstBuyBlock,
    firstBuyTx: acc.firstBuyTx,
    amountBoughtWei: acc.amountBoughtWei.toString(),
    pctSupply: round2(Number((acc.amountBoughtWei * 1_000_000n) / launchSupply) / 10_000),
    buyCount: acc.buyCount,
    tags: TAG_ORDER.filter((t) => acc.tags.has(t)),
    status: 'not_read',
    pctLeft: null,
    soldPct: null,
    movedPct: null,
  }));

  let readStatus: FirstBuyersReadStatus;
  let complete = false;
  if (unreadableFromBlock !== null) {
    readStatus = entries.length > 0 ? 'partial' : 'not_read';
  } else if (hit70) {
    readStatus = 'complete_70';
    complete = true;
  } else if (hit24h) {
    readStatus = 'complete_24h';
    complete = true;
  } else {
    readStatus = 'young';
  }

  const base: FirstBuyersResponse = {
    token: tok,
    symbol: token.symbol || null,
    launchpad: token.launchpad ?? null,
    createdBlock,
    createdAtTs: launchTs,
    launchSupply: launchSupply.toString(),
    readStatus,
    complete,
    windowEndBlock: lastReadBlock >= createdBlock ? lastReadBlock : createdBlock,
    windowEndTs: lastReadTs,
    ...(unreadableFromBlock !== null ? { unreadableFromBlock, unreadableReason } : {}),
    balancesBlock: null,
    balancesBlockTs: null,
    summary: summarizeFirstBuyers(entries),
    buyers: entries,
  };

  if (entries.length === 0) {
    return base;
  }

  return refreshFirstBuyerStatuses(base, token, deps);
}
