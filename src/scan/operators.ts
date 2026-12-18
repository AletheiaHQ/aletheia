// Stage 3 Part D1: Operator wallet funding-chain discovery and factual linking engine.
// Pure on-chain facts ("linked by funding transfers", no accusatory labels). Evidence-only: zero score/weight changes.
import type {
  CreatorOperatorResponse,
  FirstFunderRecord,
  Launchpad,
  OperatorGroup,
  OperatorGroupKind,
  OperatorLink,
  OperatorTokenOutcome,
  OperatorTokenSummary,
} from '../lib/types';
import { BURN_ADDRESSES, LAUNCHPADS } from '../chain/launchpads';
import { MULTICALL3 } from '../chain/multicall';
import { blockNumber, FULL_RANGE, getCode, getLogs, rpc, rpcConfig } from '../chain/rpc';
import { fromWord, pad32 } from '../lib/address';
import { V4_POSITION_MANAGER } from './otherPools';
import { CREATOR } from './config';

/** Stage 3 D1 / D1.1 / D1.2 / D1.3 operator linking and tracing thresholds */
export const OPERATOR_RULES = {
  /** Minimum % of funder's pre-tx balance moved to create a strong money-chain link. */
  moneyChainMinPct: 80,
  /** Non-creator wallet with > 300 transactions is treated as an exchange / bridge / busy wallet and never links creators. */
  busyFunderMaxNonce: 300,
  /** Maximum JSON-RPC batch size (full blocks: 20 blocks/batch avoids truncated batch answers). */
  rpcBatchSize: 20,
  /** Time window (sec) for shared-funder "same minute" second signal. */
  sameMinuteWindowSec: 60,
  /** Value tolerance (fraction) for shared-funder "same minute" similar funding amount. */
  sameAmountTolerance: 0.15,
  /** Minimum distinct unrelated creators before a non-creator funder without second signal is considered a shared exchange/dispenser. */
  unrelatedRecipientWarn: 10,
  /** Maximum refresh frequency (sec) for a candidate funder's all-time on-chain launch count (1 day). */
  launchCountRefreshSec: 86_400,
  /** Initial fast hops returned on first lookup before deep background continuation takes over. */
  initialAutoHops: 12,
  /** Maximum total hops for deep background chain tracing (resumable across restarts). */
  maxDeepTraceHops: 200,
  /** Maximum RPC calls per minute budget for background deep tracing (~1 call/sec). */
  deepTraceMaxRpcPerMin: 60,
} as const;

/** Infrastructure contracts (launchers, hooks, pool managers, routers, bridges, predeploys) that NEVER form operator links. */
export const EXCLUDED_INFRA_ADDRESSES: Set<string> = new Set(
  [
    ...Object.values(LAUNCHPADS).flatMap((l) => [l.launcher, l.hook, l.poolManager]),
    ...BURN_ADDRESSES,
    MULTICALL3,
    V4_POSITION_MANAGER,
    // OP-Stack / EVM standard bridge & system predeploys
    '0x4200000000000000000000000000000000000006', // WETH / WHYPE predeploy
    '0x4200000000000000000000000000000000000007', // L2CrossDomainMessenger
    '0x4200000000000000000000000000000000000010', // L2StandardBridge
    '0x4200000000000000000000000000000000000015', // GasPriceOracle
    '0x4200000000000000000000000000000000000016', // L2ToL1MessagePasser
  ].map((a) => a.toLowerCase()),
);

const hex = (n: number) => '0x' + Math.max(0, Math.trunc(n)).toString(16);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, Math.max(0, ms)));

export interface RpcBlockTx {
  hash: string;
  from: string;
  to: string | null;
  value: string;
  input?: string;
}

export interface RpcFullBlock {
  number: string;
  timestamp: string;
  transactions: RpcBlockTx[];
}

export interface BatchCallItem {
  method: string;
  params: unknown[];
}

/**
 * Sends JSON-RPC requests in batches of at most 20 (`OPERATOR_RULES.rpcBatchSize`), retrying HTTP 429s
 * and individually retrying any dropped/missing items (Conduit truncates larger batches).
 */
export async function batchRpc<T = unknown>(
  calls: BatchCallItem[],
  opts: {
    batchSize?: number;
    url?: string;
    retries?: number;
    retryBaseMs?: number;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
  } = {},
): Promise<(T | null)[]> {
  if (!calls.length) return [];
  const batchSize = Math.max(1, Math.min(OPERATOR_RULES.rpcBatchSize, opts.batchSize ?? OPERATOR_RULES.rpcBatchSize));
  const url = opts.url ?? rpcConfig.url;
  const retries = opts.retries ?? 5;
  const retryBaseMs = opts.retryBaseMs ?? Math.max(400, rpcConfig.retryBaseMs);
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;

  const out: (T | null)[] = new Array(calls.length).fill(null);

  for (let start = 0; start < calls.length; start += batchSize) {
    const slice = calls.slice(start, start + batchSize);
    let pending = slice.map((c, idx) => ({ globalIdx: start + idx, id: start + idx + 1, ...c }));

    for (let attempt = 0; attempt <= retries && pending.length > 0; attempt++) {
      if (opts.signal?.aborted) break;
      try {
        const payload = pending.map((p) => ({ jsonrpc: '2.0', id: p.id, method: p.method, params: p.params }));
        const res = await fetchFn(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
          signal: opts.signal,
        });
        if (res.status === 429 || res.status >= 500) {
          const ra = Number(res.headers.get('retry-after') ?? '');
          const waitMs = Number.isFinite(ra) && ra > 0 ? Math.ceil(ra * 1000) + 150 : retryBaseMs * (attempt + 1);
          await sleep(Math.min(6_000, waitMs));
          continue;
        }
        if (!res.ok) {
          await sleep(retryBaseMs * (attempt + 1));
          continue;
        }
        const body = (await res.json()) as unknown;
        const arr = Array.isArray(body) ? body : [body];
        const byId = new Map<number, { result?: T; error?: unknown }>();
        for (const item of arr) {
          if (item && typeof item === 'object' && 'id' in item) {
            byId.set(Number((item as { id: number }).id), item as { result?: T; error?: unknown });
          }
        }
        const stillMissing: typeof pending = [];
        for (const p of pending) {
          const hit = byId.get(p.id);
          if (hit && !hit.error && hit.result !== undefined) {
            out[p.globalIdx] = hit.result;
          } else {
            stillMissing.push(p);
          }
        }
        pending = stillMissing;
        if (pending.length > 0 && attempt < retries) {
          await sleep(Math.min(4_000, retryBaseMs * (attempt + 1)));
        }
      } catch {
        if (attempt < retries) await sleep(Math.min(4_000, retryBaseMs * (attempt + 1)));
      }
    }
  }
  return out;
}

/** Fetches full blocks in batches of 20 with automatic retry for any missing blocks. */
export async function batchGetBlocks(
  blocks: number[],
  opts: { url?: string; fetchImpl?: typeof fetch; signal?: AbortSignal; retries?: number; retryBaseMs?: number } = {},
): Promise<Map<number, RpcFullBlock>> {
  const unique = [...new Set(blocks.filter((b) => Number.isFinite(b) && b >= 0).map((b) => Math.trunc(b)))];
  const results = await batchRpc<RpcFullBlock>(
    unique.map((b) => ({ method: 'eth_getBlockByNumber', params: [hex(b), true] })),
    opts,
  );
  const out = new Map<number, RpcFullBlock>();
  for (let i = 0; i < unique.length; i++) {
    const blk = results[i];
    if (blk && blk.transactions) out.set(unique[i], blk);
  }
  return out;
}

export interface FindFirstFunderOpts {
  /** Launch block (or earliest known active block) to start stepping back from (cuts RPC calls from ~50 to ~22). */
  hintBlock?: number | null;
  /** Optional pre-fetched head block to avoid an extra eth_blockNumber call. */
  headBlock?: number | null;
  /** Optional custom RPC caller for tests/harness. */
  rpcCall?: <T>(method: string, params: unknown[]) => Promise<T>;
  /** Optional custom code reader for tests. */
  getCodeFn?: (addr: string) => Promise<string>;
  /** Optional all-time launch count reader for candidate funders (Montra + Eleos + Ascend). */
  getLaunchCountFn?: (addr: string) => Promise<number | null>;
  /** Optional current epoch seconds provider. */
  nowSec?: () => number;
  /** Optional cooperative yield/rate-limit hook called before every RPC step (`calls` = expected RPC calls). */
  beforeStep?: (calls?: number) => Promise<void>;
}

export interface AllTimeLaunchEntry {
  token: string;
  launchpad: 'montra' | 'eleos';
  creator: string;
  block: number;
  timestamp: number;
}

export interface AllTimeLaunchesResult {
  count: number;
  launches: AllTimeLaunchEntry[];
}

const ASCEND_CACHE_TTL_SEC = 600;
const ASCEND_MAX_LOGS = 5_000;
const ASCEND_DEADLINE_MS = 4_000;

let ascendCreatorCountsCache: { at: number; counts: Map<string, number> } | null = null;
const funderLaunchCountCache = new Map<string, { count: number; launches: AllTimeLaunchEntry[]; readAt: number }>();

export function clearOperatorCaches(): void {
  ascendCreatorCountsCache = null;
  funderLaunchCountCache.clear();
}

/**
 * Reads a wallet's all-time launch count & Montra/Eleos launch entries using the exact same
 * on-chain launch-event reader as the Creator check (Montra/Eleos topic 2; Ascend dataWord 0).
 * Cached per wallet for at most once-a-day refresh (`OPERATOR_RULES.launchCountRefreshSec`).
 */
export async function readFunderAllTimeLaunches(
  funder: string,
  opts: { beforeStep?: (calls?: number) => Promise<void>; nowSec?: () => number; forceRefresh?: boolean; headBlock?: number } = {},
): Promise<AllTimeLaunchesResult | null> {
  const w = funder.toLowerCase();
  const nowS = Math.floor((opts.nowSec ?? (() => Math.floor(Date.now() / 1000)))());

  if (!opts.forceRefresh) {
    const cached = funderLaunchCountCache.get(w);
    if (cached && nowS - cached.readAt < OPERATOR_RULES.launchCountRefreshSec) {
      return { count: cached.count, launches: cached.launches };
    }
  }

  if (opts.beforeStep) await opts.beforeStep(2);

  const toBlk: number | 'latest' = opts.headBlock && opts.headBlock > 0 ? Math.trunc(opts.headBlock) : 'latest';
  const readTopicPad = async (pad: 'montra' | 'eleos'): Promise<AllTimeLaunchEntry[]> => {
    const lp = LAUNCHPADS[pad];
    const topicIdx = 'topic' in lp.creatorIn ? lp.creatorIn.topic : 2;
    const tokIdx = lp.tokenIn ? lp.tokenIn.topic : 1;
    const topics: (string | null)[] = [lp.launchTopic];
    for (let i = 1; i < topicIdx; i++) topics.push(null);
    topics.push(pad32(w));
    const { logs } = await getLogs(
      { address: lp.launcher, topics, fromBlock: 0, toBlock: toBlk },
      { chunk: FULL_RANGE },
    );
    const out: AllTimeLaunchEntry[] = [];
    const seen = new Set<string>();
    for (const l of logs) {
      if (l.address.toLowerCase() !== lp.launcher || l.topics.length <= tokIdx) continue;
      const token = fromWord(l.topics[tokIdx]).toLowerCase();
      if (seen.has(token)) continue;
      seen.add(token);
      out.push({
        token,
        launchpad: pad,
        creator: w,
        block: parseInt(l.blockNumber, 16),
        timestamp: l.blockTimestamp ? parseInt(l.blockTimestamp, 16) : 0,
      });
    }
    return out;
  };

  const readAscend = async (): Promise<number> => {
    if (ascendCreatorCountsCache && nowS - ascendCreatorCountsCache.at < ASCEND_CACHE_TTL_SEC) {
      return ascendCreatorCountsCache.counts.get(w) ?? 0;
    }
    const lp = LAUNCHPADS.ascend;
    const { logs } = await getLogs(
      { address: lp.launcher, topics: [lp.launchTopic], fromBlock: 0, toBlock: 'latest' },
      { chunk: FULL_RANGE, maxLogs: ASCEND_MAX_LOGS, deadline: Date.now() + ASCEND_DEADLINE_MS },
    );
    const wordIdx = 'dataWord' in lp.creatorIn ? lp.creatorIn.dataWord : 0;
    const counts = new Map<string, number>();
    for (const l of logs) {
      if (l.address.toLowerCase() !== lp.launcher || l.data.length < 2 + 64 * (wordIdx + 1)) continue;
      const cr = fromWord(l.data.slice(2 + 64 * wordIdx, 2 + 64 * (wordIdx + 1))).toLowerCase();
      counts.set(cr, (counts.get(cr) ?? 0) + 1);
    }
    ascendCreatorCountsCache = { at: nowS, counts };
    return counts.get(w) ?? 0;
  };

  const [mRes, eRes] = await Promise.allSettled([
    readTopicPad('montra'),
    readTopicPad('eleos'),
  ]);

  const montraOk = mRes.status === 'fulfilled';
  const eleosOk = eRes.status === 'fulfilled';
  const launches: AllTimeLaunchEntry[] = [
    ...(montraOk ? mRes.value : []),
    ...(eleosOk ? eRes.value : []),
  ];

  // Skip an uncached full-range Ascend scan when Montra/Eleos already confirmed this wallet is a creator
  let ascendCount = 0;
  if (ascendCreatorCountsCache && nowS - ascendCreatorCountsCache.at < ASCEND_CACHE_TTL_SEC) {
    ascendCount = ascendCreatorCountsCache.counts.get(w) ?? 0;
  } else if (launches.length === 0) {
    ascendCount = await readAscend().catch(() => 0);
  }
  const total = launches.length + ascendCount;

  // If both primary topic-indexed launchpads failed, treat as unreadable (null) rather than falsely caching 0
  if (!montraOk && !eleosOk) return null;
  if ((!montraOk || !eleosOk) && total === 0) return null;

  if (funderLaunchCountCache.size > 10_000) funderLaunchCountCache.clear();
  funderLaunchCountCache.set(w, { count: total, launches, readAt: nowS });
  return { count: total, launches };
}

/** Convenience count-only wrapper over `readFunderAllTimeLaunches` (same 24 h cache, zero extra RPC calls). */
export async function readFunderAllTimeLaunchCount(
  funder: string,
  opts: { beforeStep?: (calls?: number) => Promise<void>; nowSec?: () => number; forceRefresh?: boolean; headBlock?: number } = {},
): Promise<number | null> {
  const res = await readFunderAllTimeLaunches(funder, opts);
  return res ? res.count : null;
}

/**
 * Finds the first block where `wallet` had balance > 0 or nonce > 0 by stepping backwards from `hintBlock`
 * and binary-searching on archive balance + nonce, then reads the full block to identify the direct first funder,
 * tx hash, value, funder's balance at `block - 1` (for the >= 80% money-chain check), funder's current nonce, and code.
 */
export async function findFirstFunder(wallet: string, opts: FindFirstFunderOpts = {}): Promise<FirstFunderRecord> {
  const w = wallet.toLowerCase();
  const call = opts.rpcCall ?? (<T>(m: string, p: unknown[]) => rpc<T>(m, p));
  const readCode = opts.getCodeFn ?? getCode;
  const readAt = Math.floor((opts.nowSec ?? (() => Math.floor(Date.now() / 1000)))());

  const stepYield = async (calls = 1) => {
    if (opts.beforeStep) await opts.beforeStep(calls);
  };

  try {
    await stepYield();
    let hi =
      opts.hintBlock !== null && opts.hintBlock !== undefined && opts.hintBlock > 0
        ? Math.trunc(opts.hintBlock)
        : opts.headBlock !== null && opts.headBlock !== undefined && opts.headBlock > 0
          ? Math.trunc(opts.headBlock)
          : await blockNumber();

    const hasBal = async (b: number): Promise<boolean> => {
      await stepYield();
      const balHex = await call<string>('eth_getBalance', [w, hex(b)]);
      return BigInt(balHex || '0x0') > 0n;
    };

    const hasNonce = async (b: number): Promise<boolean> => {
      await stepYield();
      const nonceHex = await call<string>('eth_getTransactionCount', [w, hex(b)]);
      return parseInt(nonceHex || '0x0', 16) > 0;
    };

    const touchedFull = async (b: number): Promise<boolean> => {
      if (await hasBal(b)) return true;
      return hasNonce(b);
    };

    // Fast path when bal(hi) > 0: binary search strictly on eth_getBalance (1 RPC call/step),
    // then verify nonce(firstBalBlock - 1) === 0 ONCE. Because EVM nonce is monotonically non-decreasing,
    // nonce(firstBalBlock - 1) === 0 proves nonce(b) === 0 for all b < firstBalBlock with zero extra calls.
    // If the wallet was ever emptied to exact 0 wei and refunded later (nonce > 0 before firstBalBlock),
    // we seamlessly continue backwards with full (bal > 0 || nonce > 0) search.
    let hiHasBal = await hasBal(hi);
    let hiTouched = hiHasBal || (await hasNonce(hi));

    // If hintBlock itself isn't touched yet (e.g. slightly early hint), widen to head
    if (!hiTouched) {
      const head = opts.headBlock ?? (await blockNumber());
      if (head <= hi) {
        return {
          wallet: w,
          funder: null,
          txHash: null,
          block: null,
          blockTs: null,
          valueWei: null,
          valueHype: null,
          funderBalBeforeWei: null,
          funderPctMoved: null,
          funderNonceNow: null,
          funderIsContract: null,
          status: 'not_direct',
          readAt,
        };
      }
      hiHasBal = await hasBal(head);
      hiTouched = hiHasBal || (await hasNonce(head));
      if (!hiTouched) {
        return {
          wallet: w,
          funder: null,
          txHash: null,
          block: null,
          blockTs: null,
          valueWei: null,
          valueHype: null,
          funderBalBeforeWei: null,
          funderPctMoved: null,
          funderNonceNow: null,
          funderIsContract: null,
          status: 'not_direct',
          readAt,
        };
      }
      hi = head;
    }

    const searchFrom = async (startHi: number, probe: (b: number) => Promise<boolean>): Promise<number> => {
      let curHi = startHi;
      let step = 4_096;
      let lo = 0;
      for (;;) {
        lo = Math.max(0, curHi - step);
        if (lo === 0 || !(await probe(lo))) break;
        curHi = lo;
        step *= 4;
      }
      while (curHi - lo > 1) {
        const mid = Math.floor((lo + curHi) / 2);
        if (await probe(mid)) curHi = mid;
        else lo = mid;
      }
      return curHi;
    };

    if (hiHasBal) {
      const firstBalBlock = await searchFrom(hi, hasBal);
      if (firstBalBlock > 0 && (await hasNonce(firstBalBlock - 1))) {
        // Rare case: wallet had earlier activity, drained to 0 wei, then received funds again at firstBalBlock
        hi = await searchFrom(firstBalBlock - 1, touchedFull);
      } else {
        hi = firstBalBlock;
      }
    } else {
      hi = await searchFrom(hi, touchedFull);
    }

    await stepYield();
    const blk = await call<RpcFullBlock | null>('eth_getBlockByNumber', [hex(hi), true]);
    if (!blk || !Array.isArray(blk.transactions)) {
      return {
        wallet: w,
        funder: null,
        txHash: null,
        block: hi,
        blockTs: null,
        valueWei: null,
        valueHype: null,
        funderBalBeforeWei: null,
        funderPctMoved: null,
        funderNonceNow: null,
        funderIsContract: null,
        status: 'not_read',
        readAt,
      };
    }

    const blockTs = blk.timestamp ? parseInt(blk.timestamp, 16) : null;
    const direct = blk.transactions.find((tx) => tx.to?.toLowerCase() === w && BigInt(tx.value || '0x0') > 0n);

    if (!direct || !direct.from) {
      return {
        wallet: w,
        funder: null,
        txHash: null,
        block: hi,
        blockTs,
        valueWei: null,
        valueHype: null,
        funderBalBeforeWei: null,
        funderPctMoved: null,
        funderNonceNow: null,
        funderIsContract: null,
        status: 'not_direct',
        readAt,
      };
    }

    const funder = direct.from.toLowerCase();
    const txHash = direct.hash.toLowerCase();
    const valueWei = BigInt(direct.value || '0x0');
    const valueHype = Math.round((Number(valueWei) / 1e18) * 1e6) / 1e6;

    // Read funder's balance right BEFORE this block (hi - 1), current nonce, and contract code in parallel
    await stepYield(3);
    const prevBlock = Math.max(0, hi - 1);
    const [balBeforeHex, nonceNowHex, funderCode] = await Promise.all([
      call<string>('eth_getBalance', [funder, hex(prevBlock)]).catch(() => null),
      call<string>('eth_getTransactionCount', [funder, 'latest']).catch(() => null),
      readCode(funder).catch(() => null),
    ]);

    let balBeforeWei = balBeforeHex ? BigInt(balBeforeHex) : null;
    let funderPctMoved: number | null = null;
    if (balBeforeWei !== null && balBeforeWei > 0n) {
      const rawPct = Number((valueWei * 10_000n) / balBeforeWei) / 100;
      funderPctMoved = Math.min(100, Math.round(rawPct * 100) / 100);
    } else if (balBeforeWei === 0n && valueWei > 0n) {
      // Funder received and forwarded HYPE in the exact same block: reconstruct pre-send balance from post-block balance
      const balAfterHex = await call<string>('eth_getBalance', [funder, hex(hi)]).catch(() => null);
      if (balAfterHex !== null) {
        const approxTotal = valueWei + BigInt(balAfterHex);
        if (approxTotal > 0n) {
          balBeforeWei = approxTotal;
          const rawPct = Number((valueWei * 10_000n) / approxTotal) / 100;
          funderPctMoved = Math.min(100, Math.round(rawPct * 100) / 100);
        }
      }
    }
    const funderNonceNow = nonceNowHex ? parseInt(nonceNowHex, 16) : null;
    const funderIsContract = funderCode !== null ? funderCode !== '0x' && funderCode.length > 2 : null;

    // D1.1: For every candidate funder that passes infra and contract checks, read its all-time launch count on chain.
    let funderLaunchCount: number | null = null;
    let funderLaunchCountAt: number | null = null;
    if (!EXCLUDED_INFRA_ADDRESSES.has(funder) && funderIsContract !== true) {
      if (opts.getLaunchCountFn) {
        await stepYield();
        funderLaunchCount = await opts.getLaunchCountFn(funder).catch(() => null);
      } else if (!opts.rpcCall) {
        funderLaunchCount = await readFunderAllTimeLaunchCount(funder, {
          beforeStep: stepYield,
          nowSec: opts.nowSec,
        }).catch(() => null);
      }
      if (funderLaunchCount !== null) funderLaunchCountAt = readAt;
    }

    return {
      wallet: w,
      funder,
      txHash,
      block: hi,
      blockTs,
      valueWei: valueWei.toString(),
      valueHype,
      funderBalBeforeWei: balBeforeWei !== null ? balBeforeWei.toString() : null,
      funderPctMoved,
      funderNonceNow,
      funderIsContract,
      funderLaunchCount,
      funderLaunchCountAt,
      status: 'found',
      readAt,
    };
  } catch {
    return {
      wallet: w,
      funder: null,
      txHash: null,
      block: null,
      blockTs: null,
      valueWei: null,
      valueHype: null,
      funderBalBeforeWei: null,
      funderPctMoved: null,
      funderNonceNow: null,
      funderIsContract: null,
      status: 'not_read',
      readAt,
    };
  }
}

/**
 * Exchange / bridge / router / busy-wallet guard.
 * Returns a plain factual reason string if `funder` must NEVER link creators, or `null` if allowed.
 */
export function excludedFunderReason(
  funder: string | null | undefined,
  opts: {
    nonceNow?: number | null;
    isCreator?: boolean;
    isContract?: boolean | null;
  } = {},
): string | null {
  if (!funder) return null;
  const f = funder.toLowerCase();
  if (EXCLUDED_INFRA_ADDRESSES.has(f)) {
    return 'Excluded: launchpad, hook, pool manager, router, or bridge contract.';
  }
  if (opts.isContract && !opts.isCreator) {
    return 'Excluded: contract wallet (bridge, router, or dispenser), not a creator EOA.';
  }
  if (
    opts.nonceNow !== null &&
    opts.nonceNow !== undefined &&
    opts.nonceNow > OPERATOR_RULES.busyFunderMaxNonce &&
    !opts.isCreator
  ) {
    return `Excluded: busy shared wallet (${opts.nonceNow.toLocaleString('en-US')} transactions, not a creator).`;
  }
  return null;
}

/** Deterministic neutral operator ID (`Operator #A3F2`) from a canonical anchor wallet address (browser + Node safe). */
export function neutralOperatorId(anchorWallet: string): string {
  const s = anchorWallet.toLowerCase().trim();
  // FNV-1a 32-bit mixed hash -> stable 4 uppercase hex digits
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  const hex4 = ((h >>> 0) & 0xffff).toString(16).toUpperCase().padStart(4, '0');
  return `Operator #${hex4}`;
}

export function normalizeOperatorId(raw: string): string {
  const clean = raw.trim().replace(/^operator\s*#?/i, '').replace(/^#/, '').toUpperCase();
  return `Operator #${clean}`;
}

/** Classifies a token launched by an operator as alive / dead / emptied / unknown using stored on-chain facts. */
export function classifyOperatorTokenOutcome(input: {
  liquidityUsd?: number | null;
  quoteLiquidityUsd?: number | null;
  hasDiedEvent?: boolean;
  hasEmptiedEvent?: boolean;
}): OperatorTokenOutcome {
  if (input.hasEmptiedEvent) return 'emptied';
  if (input.hasDiedEvent) return 'dead';
  if (input.quoteLiquidityUsd !== null && input.quoteLiquidityUsd !== undefined && input.quoteLiquidityUsd < 1) {
    return 'emptied';
  }
  if (input.liquidityUsd !== null && input.liquidityUsd !== undefined) {
    if (input.liquidityUsd < 1) return 'emptied';
    if (input.liquidityUsd < CREATOR.deadLiquidityUsd) return 'dead';
    if (
      input.quoteLiquidityUsd !== null &&
      input.quoteLiquidityUsd !== undefined &&
      input.quoteLiquidityUsd < CREATOR.deadQuoteUsd
    ) {
      return 'dead';
    }
    return 'alive';
  }
  return 'unknown';
}

export interface CreatorLaunchInfo {
  token: string;
  symbol: string;
  launchpad: Launchpad;
  creator: string;
  block: number;
  timestamp: number;
  score?: number | null;
  band?: 'low' | 'caution' | 'high' | null;
  liquidityUsd?: number | null;
  quoteLiquidityUsd?: number | null;
  hasDiedEvent?: boolean;
  hasEmptiedEvent?: boolean;
  sellRecipients?: string[];
}

export interface EvaluateOperatorsInput {
  funders: FirstFunderRecord[];
  launches: CreatorLaunchInfo[];
  /** Existing groups (optional) so merging two existing groups keeps ALL old neutral IDs in `aliases`. */
  existingGroups?: Array<{ id: string; aliases?: string[]; anchorWallet: string; wallets: string[] }>;
  /** Existing aliases map (aliasId -> canonicalId). */
  existingAliases?: Map<string, string>;
  nowSec?: number;
}

export interface EvaluateOperatorsOutput {
  links: OperatorLink[];
  groups: OperatorGroup[];
  walletToGroup: Map<string, OperatorGroup>;
  aliases: Map<string, string>;
}

const normalizeSymbol = (s: string): string =>
  s.toLowerCase().replace(/[^a-z0-9]/g, '').trim();

/**
 * Pure deterministic operator linking & grouping engine implementing Stage 3 D1 rules:
 * 1. Money chain: A first-funded B, both A & B are creators, A not excluded, >=80% of A's balance moved -> strong link.
 * 2. Shared first funder: non-excluded funder F first-funded creators B1 & B2 AND they share a second signal
 *    (same minute + similar amount, same normalized symbol >=3 chars, or shared sell recipient) -> link.
 * 3. Busy/exchange/bridge/router/launcher/hook funders NEVER link anybody.
 * 4. Neutral stable IDs (`Operator #XXXX`) stay valid via `aliases` whenever groups merge.
 */
export function evaluateOperators(input: EvaluateOperatorsInput): EvaluateOperatorsOutput {
  const nowSec = Math.floor(input.nowSec ?? Date.now() / 1000);

  // Map creator -> launches
  const launchesByCreator = new Map<string, CreatorLaunchInfo[]>();
  for (const l of input.launches) {
    if (!l.creator) continue;
    const c = l.creator.toLowerCase();
    const arr = launchesByCreator.get(c) ?? [];
    arr.push({ ...l, token: l.token.toLowerCase(), creator: c });
    launchesByCreator.set(c, arr);
  }
  const creatorSet = new Set(launchesByCreator.keys());

  const funderByWallet = new Map<string, FirstFunderRecord>();
  // D1.1: All-time on-chain creator status — includes both window launches AND funders with on-chain funderLaunchCount > 0.
  const allTimeCreatorSet = new Set<string>(creatorSet);
  for (const f of input.funders) {
    const rec: FirstFunderRecord = {
      ...f,
      wallet: f.wallet.toLowerCase(),
      funder: f.funder ? f.funder.toLowerCase() : null,
      txHash: f.txHash ? f.txHash.toLowerCase() : null,
    };
    funderByWallet.set(rec.wallet, rec);
    if (rec.funder && (rec.funderLaunchCount ?? 0) > 0) {
      allTimeCreatorSet.add(rec.funder);
    }
  }

  const linkMap = new Map<string, OperatorLink>();
  const addLink = (lnk: OperatorLink) => {
    if (lnk.fromWallet === lnk.toWallet) return;
    const prev = linkMap.get(lnk.linkKey);
    if (!prev || (prev.rule === 'shared_funder' && lnk.rule === 'money_chain')) {
      linkMap.set(lnk.linkKey, lnk);
    }
  };

  // Rule 1: Money chain (A first-funded B, both launched tokens all-time, A not excluded, >=80% of A's balance moved)
  for (const [wallet, rec] of funderByWallet) {
    if (rec.status !== 'found' || !rec.funder || !rec.txHash || rec.block === null) continue;
    if (!allTimeCreatorSet.has(wallet)) continue;
    const funder = rec.funder;
    const funderIsCreator = allTimeCreatorSet.has(funder);
    if (!funderIsCreator) continue;
    const excl = excludedFunderReason(funder, {
      nonceNow: rec.funderNonceNow,
      isCreator: funderIsCreator,
      isContract: rec.funderIsContract,
    });
    if (excl) continue;
    if (rec.funderPctMoved === null || rec.funderPctMoved < OPERATOR_RULES.moneyChainMinPct) continue;
    const key = `mc:${funder}:${wallet}:${rec.txHash}`;
    addLink({
      linkKey: key,
      fromWallet: funder,
      toWallet: wallet,
      rule: 'money_chain',
      txHash: rec.txHash,
      block: rec.block,
      blockTs: rec.blockTs,
      valueHype: rec.valueHype,
      pctMoved: rec.funderPctMoved,
      secondSignal: null,
      createdAt: nowSec,
    });
  }

  // Rule 2: Shared first funder (ONLY with a second independent signal, NEVER through busy/exchange/bridge/infra wallets)
  const recipientsByFunder = new Map<string, FirstFunderRecord[]>();
  for (const [wallet, rec] of funderByWallet) {
    if (rec.status !== 'found' || !rec.funder || !rec.txHash || rec.block === null) continue;
    if (!allTimeCreatorSet.has(wallet)) continue;
    const funder = rec.funder;
    const funderIsCreator = allTimeCreatorSet.has(funder);
    const excl = excludedFunderReason(funder, {
      nonceNow: rec.funderNonceNow,
      isCreator: funderIsCreator,
      isContract: rec.funderIsContract,
    });
    if (excl) continue;
    const arr = recipientsByFunder.get(funder) ?? [];
    arr.push(rec);
    recipientsByFunder.set(funder, arr);
  }

  for (const [funder, recs] of recipientsByFunder) {
    if (recs.length < 2) continue;
    // Extra safety guard: busy wallet (nonce > 300) AND not an all-time creator -> refused
    const funderIsCreator = allTimeCreatorSet.has(funder);
    const maxNonceSeen = Math.max(...recs.map((r) => r.funderNonceNow ?? 0));
    if (!funderIsCreator && maxNonceSeen > OPERATOR_RULES.busyFunderMaxNonce) continue;

    // Sort chronologically so links are deterministic
    const sorted = [...recs].sort((a, b) => (a.block ?? 0) - (b.block ?? 0) || a.wallet.localeCompare(b.wallet));

    // Precompute symbols & sell recipients per creator
    const symsOf = (w: string): Set<string> => {
      const s = new Set<string>();
      for (const l of launchesByCreator.get(w) ?? []) {
        const n = normalizeSymbol(l.symbol);
        if (n.length >= 3) s.add(n);
      }
      return s;
    };
    const sellsOf = (w: string): Set<string> => {
      const s = new Set<string>();
      for (const l of launchesByCreator.get(w) ?? []) {
        for (const r of l.sellRecipients ?? []) {
          const low = r.toLowerCase();
          if (!EXCLUDED_INFRA_ADDRESSES.has(low) && low !== w) s.add(low);
        }
      }
      return s;
    };

    for (let i = 0; i < sorted.length; i++) {
      const a = sorted[i];
      const symsA = symsOf(a.wallet);
      const sellsA = sellsOf(a.wallet);
      for (let j = i + 1; j < sorted.length; j++) {
        const b = sorted[j];
        let signal: string | null = null;

        // Second signal 1: funded within same minute (<= 60s) AND similar HYPE amount (within 15%)
        if (
          a.blockTs !== null &&
          b.blockTs !== null &&
          Math.abs(a.blockTs - b.blockTs) <= OPERATOR_RULES.sameMinuteWindowSec &&
          a.valueHype !== null &&
          b.valueHype !== null &&
          a.valueHype > 0 &&
          Math.abs(a.valueHype - b.valueHype) / Math.max(a.valueHype, b.valueHype) <= OPERATOR_RULES.sameAmountTolerance
        ) {
          signal = 'same_minute_funding';
        }

        // Second signal 2: identical normalized token symbol (>= 3 chars)
        if (!signal && symsA.size > 0) {
          for (const sym of symsOf(b.wallet)) {
            if (symsA.has(sym)) {
              signal = `same_symbol:${sym}`;
              break;
            }
          }
        }

        // Second signal 3: shared sell destination wallet
        if (!signal && sellsA.size > 0) {
          for (const dst of sellsOf(b.wallet)) {
            if (sellsA.has(dst)) {
              signal = `same_sell_recipient:${dst.slice(0, 10)}`;
              break;
            }
          }
        }

        if (!signal) continue;

        // Link b to a (keeping b's funding txHash from the shared funder as on-chain proof)
        const key = `sf:${a.wallet}:${b.wallet}:${b.txHash}`;
        addLink({
          linkKey: key,
          fromWallet: a.wallet,
          toWallet: b.wallet,
          rule: 'shared_funder',
          txHash: b.txHash!,
          block: b.block!,
          blockTs: b.blockTs,
          valueHype: b.valueHype,
          pctMoved: b.funderPctMoved,
          secondSignal: `${signal} via ${funder}`,
          createdAt: nowSec,
        });
      }
    }
  }

  // Union-Find connected components across all linked wallets
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    let r = x;
    while (parent.has(r) && parent.get(r) !== r) r = parent.get(r)!;
    let cur = x;
    while (parent.has(cur) && parent.get(cur) !== r) {
      const nxt = parent.get(cur)!;
      parent.set(cur, r);
      cur = nxt;
    }
    return r;
  };
  const union = (a: string, b: string) => {
    if (!parent.has(a)) parent.set(a, a);
    if (!parent.has(b)) parent.set(b, b);
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  };

  const links = [...linkMap.values()].sort((a, b) => a.block - b.block || a.linkKey.localeCompare(b.linkKey));
  for (const lnk of links) {
    union(lnk.fromWallet, lnk.toWallet);
  }

  const comps = new Map<string, Set<string>>();
  for (const w of parent.keys()) {
    const r = find(w);
    const set = comps.get(r) ?? new Set<string>();
    set.add(w);
    comps.set(r, set);
  }

  const firstActivityBlock = (w: string): number => {
    const fBlk = funderByWallet.get(w)?.block;
    const ls = launchesByCreator.get(w) ?? [];
    const minLaunch = ls.length ? Math.min(...ls.map((x) => x.block)) : Number.MAX_SAFE_INTEGER;
    return Math.min(fBlk ?? Number.MAX_SAFE_INTEGER, minLaunch);
  };

  const aliases = new Map<string, string>(input.existingAliases ?? []);
  const groups: OperatorGroup[] = [];
  const walletToGroup = new Map<string, OperatorGroup>();

  for (const wSet of comps.values()) {
    if (wSet.size < 2) continue;
    const wallets = [...wSet].sort((a, b) => firstActivityBlock(a) - firstActivityBlock(b) || a.localeCompare(b));
    const anchorWallet = wallets[0];
    let canonicalId = neutralOperatorId(anchorWallet);
    const groupAliasSet = new Set<string>();

    // Preserve older IDs when previously separate groups merge!
    if (input.existingGroups?.length) {
      const overlapping = input.existingGroups.filter((eg) => eg.wallets.some((w) => wSet.has(w.toLowerCase())));
      if (overlapping.length > 0) {
        // Pick the chronologically oldest overlapping group's ID (by anchorWallet activity block) as canonical
        overlapping.sort((a, b) => firstActivityBlock(a.anchorWallet.toLowerCase()) - firstActivityBlock(b.anchorWallet.toLowerCase()) || a.id.localeCompare(b.id));
        canonicalId = overlapping[0].id;
        for (const og of overlapping) {
          if (og.id !== canonicalId) groupAliasSet.add(og.id);
          for (const al of og.aliases ?? []) {
            if (al !== canonicalId) groupAliasSet.add(al);
          }
        }
      }
    }
    const derivedAnchorId = neutralOperatorId(anchorWallet);
    if (derivedAnchorId !== canonicalId) groupAliasSet.add(derivedAnchorId);

    // Update global alias map (including chaining any existing alias pointing to an absorbed ID)
    for (const al of groupAliasSet) {
      aliases.set(al, canonicalId);
    }
    for (const [k, v] of aliases) {
      if (groupAliasSet.has(v)) aliases.set(k, canonicalId);
    }

    const groupLinks = links.filter((l) => wSet.has(l.fromWallet) && wSet.has(l.toWallet));
    const seenTokens = new Set<string>();
    const tokens: OperatorTokenSummary[] = [];
    for (const w of wallets) {
      for (const l of launchesByCreator.get(w) ?? []) {
        if (seenTokens.has(l.token)) continue;
        seenTokens.add(l.token);
        const outcome = classifyOperatorTokenOutcome({
          liquidityUsd: l.liquidityUsd,
          quoteLiquidityUsd: l.quoteLiquidityUsd,
          hasDiedEvent: l.hasDiedEvent,
          hasEmptiedEvent: l.hasEmptiedEvent,
        });
        tokens.push({
          token: l.token,
          symbol: l.symbol,
          launchpad: l.launchpad,
          creator: l.creator,
          block: l.block,
          timestamp: l.timestamp,
          score: l.score ?? null,
          band: l.band ?? null,
          liquidityUsd: l.liquidityUsd ?? null,
          quoteLiquidityUsd: l.quoteLiquidityUsd ?? null,
          outcome,
        });
      }
    }
    tokens.sort((a, b) => b.block - a.block || a.token.localeCompare(b.token));

    let deadTokens = 0;
    let emptiedTokens = 0;
    let aliveTokens = 0;
    let unknownTokens = 0;
    for (const t of tokens) {
      if (t.outcome === 'dead') deadTokens++;
      else if (t.outcome === 'emptied') emptiedTokens++;
      else if (t.outcome === 'alive') aliveTokens++;
      else unknownTokens++;
    }

    const grp: OperatorGroup = {
      id: canonicalId,
      aliases: [...groupAliasSet].sort(),
      anchorWallet,
      wallets,
      links: groupLinks,
      tokens,
      totalTokens: tokens.length,
      deadTokens,
      emptiedTokens,
      aliveTokens,
      unknownTokens,
      updatedAt: nowSec,
    };
    groups.push(grp);
    for (const w of wallets) walletToGroup.set(w, grp);
  }

  groups.sort((a, b) => b.totalTokens - a.totalTokens || a.id.localeCompare(b.id));
  return { links, groups, walletToGroup, aliases };
}

/**
 * D1.1: Human-readable wallet age wording:
 * - under 60 min -> "N minute(s)"
 * - under 48 h -> "N hour(s)" (e.g. 490 min -> "8 hours")
 * - 48 h and above -> "N days"
 */
export function formatWalletAge(ageMinutes: number | null | undefined): string | null {
  if (ageMinutes === null || ageMinutes === undefined || !Number.isFinite(ageMinutes)) return null;
  const mins = Math.max(0, Math.round(ageMinutes));
  if (mins < 60) {
    return `${mins} ${mins === 1 ? 'minute' : 'minutes'}`;
  }
  if (mins < 48 * 60) {
    const hours = Math.min(47, Math.max(1, Math.round(mins / 60)));
    return `${hours} ${hours === 1 ? 'hour' : 'hours'}`;
  }
  const days = Math.max(2, Math.round(mins / (24 * 60)));
  return `${days.toLocaleString('en-US')} days`;
}

/**
 * Classifies an OperatorGroup's link structure for exact factual copy (D1.2):
 * - `money_chain`: linked only by money-chain sweeps (>=80% transfers).
 * - `shared_funder`: linked only by shared-funder transfers (with a second signal).
 * - `mixed`: contains both money-chain sweeps and shared-funder transfers.
 */
export function classifyOperatorGroupStructure(
  operator: Pick<OperatorGroup, 'wallets' | 'links'>,
): {
  groupKind: OperatorGroupKind;
  moneyChainCreatorCount: number;
  sharedFunderOtherCount: number;
} {
  const moneyWallets = new Set<string>();
  const sharedWallets = new Set<string>();
  let hasMoney = false;
  let hasShared = false;
  for (const l of operator.links) {
    if (l.rule === 'money_chain') {
      hasMoney = true;
      moneyWallets.add(l.fromWallet.toLowerCase());
      moneyWallets.add(l.toWallet.toLowerCase());
    } else if (l.rule === 'shared_funder') {
      hasShared = true;
      sharedWallets.add(l.fromWallet.toLowerCase());
      sharedWallets.add(l.toWallet.toLowerCase());
    }
  }
  if (hasMoney && hasShared) {
    let extraShared = 0;
    for (const w of operator.wallets) {
      if (!moneyWallets.has(w.toLowerCase())) extraShared++;
    }
    if (extraShared === 0) {
      // All wallets also participated in money-chain links; count distinct shared-funder peers
      extraShared = Math.max(1, sharedWallets.size - 1);
    }
    return {
      groupKind: 'mixed',
      moneyChainCreatorCount: Math.max(1, moneyWallets.size),
      sharedFunderOtherCount: extraShared,
    };
  }
  if (hasShared) {
    return {
      groupKind: 'shared_funder',
      moneyChainCreatorCount: 0,
      sharedFunderOtherCount: Math.max(1, operator.wallets.length - 1),
    };
  }
  return {
    groupKind: 'money_chain',
    moneyChainCreatorCount: Math.max(1, operator.wallets.length),
    sharedFunderOtherCount: 0,
  };
}

/**
 * Returns true ONLY when a deep-trace stop reason proves the funding chain actually ended:
 * 1. No direct funder (`chain_end:not_direct` / `no_funder`)
 * 2. Earlier funder is not a creator (`non_creator_funder`)
 * 3. Funding transfer was under 80% of funder balance (`pct_below_...`)
 * 4. Excluded funder (infra / contract / busy non-creator wallet: `Excluded:...`)
 * Any other stop reason (including `max_hops_200`) means the trace stopped before the chain ended.
 */
export function isCompleteChainEndStopReason(stopReason: string | null | undefined): boolean {
  if (!stopReason) return false;
  const r = stopReason.trim();
  if (r === 'chain_end:not_direct' || r === 'no_funder') return true;
  if (r === 'non_creator_funder') return true;
  if (/^pct_below_\d+/.test(r)) return true;
  if (r.startsWith('Excluded:')) return true;
  return false;
}

/** True when a stored stop reason indicates the trace stopped early (e.g. `max_hops_200`) and the chain continues. */
export function isTraceStopTruncated(stopReason: string | null | undefined): boolean {
  return Boolean(stopReason && !isCompleteChainEndStopReason(stopReason));
}

/** Formats a factual OperatorCard notice explaining why a completed deep trace stopped. */
export function formatOperatorTraceStopNote(stopReason: string | null | undefined, walletCount: number): string | null {
  if (!stopReason) return null;
  const r = stopReason.trim();
  if (isTraceStopTruncated(r)) {
    if (/^max_hops_\d+$/.test(r)) {
      return `Trace stopped at ${walletCount} wallets; the chain continues.`;
    }
    return `Trace stopped at ${walletCount} wallets (${r}); the chain continues.`;
  }
  if (r === 'chain_end:not_direct' || r === 'no_funder') {
    return 'Trace reached chain end: first funding was not a direct transfer.';
  }
  if (r === 'non_creator_funder') {
    return 'Trace reached chain end: earlier funder has not launched tokens.';
  }
  if (/^pct_below_\d+/.test(r)) {
    return 'Trace reached chain end: funding transfer was under 80% of funder balance.';
  }
  if (r.startsWith('Excluded:')) {
    const clean = r.replace(/^Excluded:\s*/i, '').replace(/\.$/, '');
    return `Trace stopped at excluded funder (${clean}).`;
  }
  return null;
}

/**
 * Formats the exact factual evidence line for the Creator check row (no points, no weight, score version stays 3).
 * Stage 3 D1 / D1.1 / D1.2 / D1.3 factual copy:
 * - money_chain: "This wallet is 9 hours old. Its HYPE came through N creator wallets that launched T tokens, D died."
 *   - While tracing: "Its HYPE came through N+ creator wallets that launched T tokens, D died. Still tracing."
 *   - Stopped at cap (e.g. 200 hops): "Its HYPE came through N+ creator wallets that launched T tokens, D died." (keeps "+", drops "Still tracing.")
 * - shared_funder: "This wallet is 9 days old. It was funded by the same wallet, within a minute, as N other creator wallets. Together they launched T tokens, D died."
 * - mixed: money-chain sentence + "M more wallets were funded the same way."
 * - All variants append " Still tracing." while background tracing is queued or running.
 */
export function formatCreatorOperatorLine(
  resp: Pick<
    CreatorOperatorResponse,
    | 'walletAgeMinutes'
    | 'fundingStatus'
    | 'operator'
    | 'chainCreatorCount'
    | 'traceInProgress'
    | 'traceTruncated'
    | 'traceStopReason'
    | 'groupKind'
    | 'moneyChainCreatorCount'
    | 'sharedFunderOtherCount'
  >,
): string | null {
  if (resp.fundingStatus === 'pending') return null;
  if (resp.fundingStatus === 'not_read') return 'Funding not read.';
  const ageText = formatWalletAge(resp.walletAgeMinutes);
  const agePhrase = ageText ? `This wallet is ${ageText} old.` : 'Wallet age not read.';
  if (!resp.operator) {
    if (resp.fundingStatus === 'not_direct') {
      return `${agePhrase} First funding was not a direct transfer.`;
    }
    return `${agePhrase} No funding links to other creator wallets were found.`;
  }
  const struct = classifyOperatorGroupStructure(resp.operator);
  const kind = resp.groupKind ?? struct.groupKind;
  const t = resp.operator.totalTokens;
  const died = resp.operator.deadTokens + resp.operator.emptiedTokens;
  const tokPhrase = `${t} ${t === 1 ? 'token' : 'tokens'}`;
  const tracing = Boolean(resp.traceInProgress);
  const stopReason = resp.traceStopReason ?? resp.operator.traceStopReason ?? null;
  const truncated = !tracing && Boolean(resp.traceTruncated ?? resp.operator.traceTruncated ?? isTraceStopTruncated(stopReason));
  const showPlus = tracing || truncated;
  const trailing = tracing ? ' Still tracing.' : '';

  if (kind === 'shared_funder') {
    const others = Math.max(1, resp.sharedFunderOtherCount ?? struct.sharedFunderOtherCount);
    return `${agePhrase} It was funded by the same wallet, within a minute, as ${others} other creator ${others === 1 ? 'wallet' : 'wallets'}. Together they launched ${tokPhrase}, ${died} died.${trailing}`;
  }

  const mcCount = Math.max(
    1,
    kind === 'mixed'
      ? (resp.moneyChainCreatorCount ?? struct.moneyChainCreatorCount)
      : (resp.chainCreatorCount || resp.moneyChainCreatorCount || struct.moneyChainCreatorCount),
  );
  const mcWalletPhrase = showPlus
    ? `${mcCount}+ creator wallets`
    : `${mcCount} creator ${mcCount === 1 ? 'wallet' : 'wallets'}`;
  const base = `${agePhrase} Its HYPE came through ${mcWalletPhrase} that launched ${tokPhrase}, ${died} died.`;

  if (kind === 'mixed') {
    const more = Math.max(1, resp.sharedFunderOtherCount ?? struct.sharedFunderOtherCount);
    return `${base} ${more} more ${more === 1 ? 'wallet was' : 'wallets were'} funded the same way.${trailing}`;
  }
  return `${base}${trailing}`;
}
