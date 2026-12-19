// JSON-RPC client for Elysium. No third-party HTTP library; every call has a timeout.
import type { RpcLog } from './launchpads';
export type { RpcLog };

export const RPC_URL = 'https://rpc.elysium.kinetiq.xyz';
export const CHAIN_ID = 99901;

export class RpcError extends Error {
  override name = 'RpcError';
  constructor(message: string, public code: number | 'timeout' | 'http' | 'network', public data?: string) { super(message); }
}

export type RpcPriority = 'watcher' | 'user' | 'auto' | 'watch24';
export interface RpcPriorityRef { priority: RpcPriority; paced?: boolean }

/**
 * Settings. The browser uses the public RPC with at most 4 requests in flight (it answers HTTP 429 when hit too hard).
 * The engine (server) may raise maxInFlight and set callUrl: a keyed endpoint for everything except eth_getLogs
 * (free keyed plans cap log ranges). A failed call retries on the public url. Tests shorten retryBaseMs.
 */
export const rpcConfig: {
  url: string;
  callUrl: string | null;
  maxInFlight: number;
  retryBaseMs: number;
  retries: number;
  slotWaitMs: number;
  autoPromoteMs: number;
  minCallGapMs: number;
  logsGapMs: number;
} = { url: RPC_URL, callUrl: null, maxInFlight: 4, retryBaseMs: 400, retries: 5, slotWaitMs: 15_000, autoPromoteMs: 5_000, minCallGapMs: 0, logsGapMs: 0 };

let inFlight = 0;
let priorityGetter: (() => RpcPriorityRef | undefined) | null = null;
export function setRpcPriorityContext(fn: (() => RpcPriorityRef | undefined) | null): void {
  priorityGetter = fn;
}

interface Waiter {
  resolve: () => void;
  timer: ReturnType<typeof setTimeout>;
  queuedAt: number;
  priorityRef: RpcPriorityRef | undefined;
}
const queue: Waiter[] = [];
const recentLatencies: number[] = [];
let totalRpcCalls = 0;
let totalRpc429s = 0;
let cooldownUntil = 0;
let bgCooldownUntil = 0;
let nextCallAt = 0;
let nextLogsAt = 0;
const callsByPriority: Record<RpcPriority, number> = { watcher: 0, user: 0, auto: 0, watch24: 0 };
const RPC_WINDOW_SEC = 300;
const rpcCallBucketSec = new Float64Array(RPC_WINDOW_SEC);
const rpcCallBucketCnt = new Uint32Array(RPC_WINDOW_SEC);
const rpc429BucketSec = new Float64Array(RPC_WINDOW_SEC);
const rpc429BucketCnt = new Uint32Array(RPC_WINDOW_SEC);

function bumpWindowBucket(secArr: Float64Array, cntArr: Uint32Array, nowMs: number): void {
  const sec = Math.floor(nowMs / 1000);
  const slot = ((sec % RPC_WINDOW_SEC) + RPC_WINDOW_SEC) % RPC_WINDOW_SEC;
  if (secArr[slot] !== sec) {
    secArr[slot] = sec;
    cntArr[slot] = 1;
  } else {
    cntArr[slot]++;
  }
}

function sumWindowBucket(secArr: Float64Array, cntArr: Uint32Array, nowMs: number): number {
  const nowSec = Math.floor(nowMs / 1000);
  const minSec = nowSec - RPC_WINDOW_SEC + 1;
  let sum = 0;
  for (let i = 0; i < RPC_WINDOW_SEC; i++) {
    const s = secArr[i];
    if (s >= minSec && s <= nowSec) sum += cntArr[i];
  }
  return sum;
}

export function rpcCallCount(): number {
  return totalRpcCalls;
}

export function rpc429Count(): number {
  return totalRpc429s;
}

export function rpcCallsLast5Min(nowMs = Date.now()): number {
  return sumWindowBucket(rpcCallBucketSec, rpcCallBucketCnt, nowMs);
}

export function rpc429sLast5Min(nowMs = Date.now()): number {
  return sumWindowBucket(rpc429BucketSec, rpc429BucketCnt, nowMs);
}

export function rpcCallCountsByPriority(): Record<RpcPriority, number> {
  return { ...callsByPriority };
}

function effectiveRank(w: Waiter, now: number): number {
  const p = w.priorityRef?.priority ?? 'user';
  if (p === 'watcher') return 0;
  if (p === 'user') return 1;
  if (p === 'watch24') return 3;
  return now - w.queuedAt >= rpcConfig.autoPromoteMs ? 1 : 2;
}

function takeNextWaiter(): Waiter | undefined {
  if (queue.length === 0) return undefined;
  const now = Date.now();
  let bestIdx = 0;
  let bestRank = effectiveRank(queue[0], now);
  let bestAt = queue[0].queuedAt;
  for (let i = 1; i < queue.length; i++) {
    const r = effectiveRank(queue[i], now);
    if (r < bestRank || (r === bestRank && queue[i].queuedAt < bestAt)) {
      bestIdx = i;
      bestRank = r;
      bestAt = queue[i].queuedAt;
    }
  }
  return queue.splice(bestIdx, 1)[0];
}

export function rpcStats(): { inFlight: number; queued: number; maxInFlight: number } {
  return { inFlight, queued: queue.length, maxInFlight: rpcConfig.maxInFlight };
}

export function rpcLatencyMs(): number | null {
  if (!recentLatencies.length) return null;
  const sorted = [...recentLatencies].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function recordLatency(ms: number) {
  recentLatencies.push(ms);
  if (recentLatencies.length > 25) recentLatencies.shift();
}

async function slot(waitMs = rpcConfig.slotWaitMs, signal?: AbortSignal): Promise<() => void> {
  if (inFlight >= rpcConfig.maxInFlight) {
    if (signal?.aborted) throw new RpcError('rpc aborted while waiting for slot', 'timeout');
    await new Promise<void>((resolve, reject) => {
      const w: Waiter = {
        resolve: () => {
          clearTimeout(w.timer);
          signal?.removeEventListener('abort', onAbort);
          resolve();
        },
        timer: setTimeout(() => {
          const i = queue.indexOf(w);
          if (i >= 0) queue.splice(i, 1);
          signal?.removeEventListener('abort', onAbort);
          reject(new RpcError('rpc slot wait timed out', 'timeout'));
        }, waitMs),
        queuedAt: Date.now(),
        priorityRef: priorityGetter ? priorityGetter() : undefined,
      };
      const onAbort = () => {
        const i = queue.indexOf(w);
        if (i >= 0) queue.splice(i, 1);
        clearTimeout(w.timer);
        reject(new RpcError('rpc aborted while waiting for slot', 'timeout'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      queue.push(w);
    });
  }
  inFlight++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    inFlight = Math.max(0, inFlight - 1);
    takeNextWaiter()?.resolve();
  };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Worth another try: rate limit, server error, network blip. Not a revert, not a bad range, not a timeout. */
const retryable = (e: unknown) => e instanceof RpcError && (e.code === 'network' || (e.code === 'http' && /HTTP (429|5\d\d)/.test(e.message)));

export async function rpc<T>(method: string, params: unknown[], opts: { timeoutMs?: number; signal?: AbortSignal; retries?: number; slotWaitMs?: number } = {}): Promise<T> {
  const retries = opts.retries ?? rpcConfig.retries;
  for (let attempt = 0; ; attempt++) {
    // first try on the keyed endpoint (if any, and not for logs); every retry goes to the public one
    const keyed = attempt === 0 && !!rpcConfig.callUrl && method !== 'eth_getLogs';
    const prioRef = priorityGetter?.();
    const prio: RpcPriority = prioRef?.priority ?? 'user';
    // C3.8.1: Never pace visitor scans (`user`), `watcher`, or routine/urgent live auto scans.
    // Pace ONLY `watch24` (backfill + watch24) and sweeper-started auto scans (`paced: true`), BEFORE acquiring an RPC slot so paced callers never hold slots while sleeping.
    const paced = prio === 'watch24' || Boolean(prioRef?.paced);
    if (!keyed) {
      if (paced && (rpcConfig.minCallGapMs > 0 || (method === 'eth_getLogs' && rpcConfig.logsGapMs > 0) || bgCooldownUntil > Date.now())) {
        const nowMs = Date.now();
        let sendAt = Math.max(nowMs, cooldownUntil, bgCooldownUntil);
        if (rpcConfig.minCallGapMs > 0) {
          sendAt = Math.max(sendAt, nextCallAt);
          nextCallAt = sendAt + rpcConfig.minCallGapMs;
        }
        if (method === 'eth_getLogs' && rpcConfig.logsGapMs > 0) {
          sendAt = Math.max(sendAt, nextLogsAt);
          nextLogsAt = sendAt + rpcConfig.logsGapMs;
          if (rpcConfig.minCallGapMs > 0 && nextCallAt < sendAt + rpcConfig.minCallGapMs) {
            nextCallAt = sendAt + rpcConfig.minCallGapMs;
          }
        }
        const waitMs = sendAt - nowMs;
        if (waitMs > 0) {
          if (opts.signal?.aborted) throw new RpcError(`${method} timed out`, 'timeout');
          await sleep(waitMs);
          if (opts.signal?.aborted) throw new RpcError(`${method} timed out`, 'timeout');
        }
      } else if (cooldownUntil > Date.now()) {
        // Real HTTP 429 Retry-After cooldown backs everybody off cleanly (with small jitter so callers don't stampede)
        if (opts.signal?.aborted) throw new RpcError(`${method} timed out`, 'timeout');
        const rem = cooldownUntil - Date.now();
        if (rem > 0) await sleep(rem);
        if (opts.signal?.aborted) throw new RpcError(`${method} timed out`, 'timeout');
      }
    }
    const release = await slot(opts.slotWaitMs ?? rpcConfig.slotWaitMs, opts.signal);
    let was429 = false;
    try {
      // Brief shared 429 backoff with small stagger so queued callers don't stampede into a 429 window
      if (!keyed && cooldownUntil > Date.now()) {
        if (opts.signal?.aborted) throw new RpcError(`${method} timed out`, 'timeout');
        const rem = cooldownUntil - Date.now();
        if (rem > 0) await sleep(rem + (rpcConfig.retryBaseMs < 50 ? 0 : Math.floor(Math.random() * 120)));
        if (opts.signal?.aborted) throw new RpcError(`${method} timed out`, 'timeout');
      }
      const t0 = Date.now();
      totalRpcCalls++;
      bumpWindowBucket(rpcCallBucketSec, rpcCallBucketCnt, t0);
      const curPrio: RpcPriority = priorityGetter?.()?.priority ?? prio;
      callsByPriority[curPrio]++;
      const out = await rpcOnce<T>(keyed ? rpcConfig.callUrl! : rpcConfig.url, method, params, opts);
      recordLatency(Date.now() - t0);
      return out;
    } catch (e) {
      was429 = e instanceof RpcError && e.code === 'http' && /HTTP 429/.test(e.message);
      // a keyed endpoint failing for any reason but a real revert: try the public one straight away
      if (keyed && !(e instanceof RpcError && /revert/i.test(e.message)) && !opts.signal?.aborted) continue;
      if (attempt >= retries || !retryable(e) || opts.signal?.aborted) throw e;
    } finally {
      release();
    }
    // Avoid double-sleeping when Retry-After cooldownUntil already covers the backoff window
    if (was429 && cooldownUntil > Date.now()) {
      await sleep(Math.max(0, cooldownUntil - Date.now()) + Math.random() * Math.min(200, rpcConfig.retryBaseMs));
    } else {
      await sleep(Math.min(6000, rpcConfig.retryBaseMs * 2 ** attempt) + Math.random() * rpcConfig.retryBaseMs * .6);
    }
  }
}

let nextId = 1;
async function rpcOnce<T>(url: string, method: string, params: unknown[], opts: { timeoutMs?: number; signal?: AbortSignal }): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 8000;
  const ctrl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onOuter: (() => void) | undefined;

  const hardTimeout = new Promise<never>((_res, rej) => {
    const fail = () => {
      ctrl.abort();
      rej(new RpcError(`${method} timed out`, 'timeout'));
    };
    timer = setTimeout(fail, timeoutMs);
    onOuter = fail;
    if (opts.signal?.aborted) fail();
    else opts.signal?.addEventListener('abort', fail, { once: true });
  });

  const work = (async (): Promise<T> => {
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
        signal: ctrl.signal,
      });
    } catch (e) {
      if (ctrl.signal.aborted) throw new RpcError(`${method} timed out`, 'timeout');
      throw new RpcError(`${method} failed: ${(e as Error).message}`, 'network');
    }
    if (!res.ok) {
      if (res.status === 429) {
        const nowMs = Date.now();
        totalRpc429s++;
        bumpWindowBucket(rpc429BucketSec, rpc429BucketCnt, nowMs);
        const raRaw = res.headers.get('retry-after');
        const raSec = raRaw ? Number(raRaw) : NaN;
        const raMs = Number.isFinite(raSec) && raSec > 0 ? Math.ceil(raSec * 1000) : 1_000;
        const sharedMs = rpcConfig.retryBaseMs < 50 ? rpcConfig.retryBaseMs : Math.min(350, raMs);
        const bgMs = rpcConfig.retryBaseMs < 50 ? rpcConfig.retryBaseMs : Math.min(5_000, Math.max(2_500, raMs * 2));
        cooldownUntil = Math.max(cooldownUntil, nowMs + sharedMs);
        bgCooldownUntil = Math.max(bgCooldownUntil, nowMs + bgMs);
      }
      throw new RpcError(`${method} HTTP ${res.status}`, 'http');
    }
    let body: { result?: T; error?: { code: number; message: string; data?: unknown } };
    try {
      body = (await res.json()) as { result?: T; error?: { code: number; message: string; data?: unknown } };
    } catch (e) {
      if (ctrl.signal.aborted) throw new RpcError(`${method} timed out`, 'timeout');
      throw new RpcError(`${method} invalid response: ${(e as Error).message}`, 'network');
    }
    if (body.error) {
      const errData = typeof body.error.data === 'string' ? body.error.data : undefined;
      throw new RpcError(body.error.message, body.error.code, errData);
    }
    return body.result as T;
  })();

  try {
    return await Promise.race([work, hardTimeout]);
  } finally {
    clearTimeout(timer);
    if (onOuter) opts.signal?.removeEventListener('abort', onOuter);
    work.catch(() => {});
  }
}

const blockTsCache = new Map<number, number>();
export async function blockTimestamp(blockNum: number): Promise<number> {
  const hit = blockTsCache.get(blockNum);
  if (hit !== undefined) return hit;
  const b = await rpc<{ timestamp: string } | null>('eth_getBlockByNumber', ['0x' + blockNum.toString(16), false]);
  if (!b?.timestamp) throw new RpcError(`block ${blockNum} missing timestamp`, 'network');
  const ts = parseInt(b.timestamp, 16);
  if (blockTsCache.size > 5_000) blockTsCache.clear();
  blockTsCache.set(blockNum, ts);
  return ts;
}

/** Linear timestamp interpolation using real timestamps at both ends of a block range (never a fixed block time). */
export function interpolateBlockTs(block: number, fromBlock: number, fromTs: number, toBlock: number, toTs: number): number {
  if (toBlock <= fromBlock) return toTs;
  const frac = (block - fromBlock) / (toBlock - fromBlock);
  return Math.round(fromTs + frac * (toTs - fromTs));
}

const hex = (n: number) => '0x' + n.toString(16);
export const blockNumber = async (): Promise<number> => parseInt(await rpc<string>('eth_blockNumber', []), 16);
export const getCode = (addr: string): Promise<string> => rpc<string>('eth_getCode', [addr, 'latest']);
export const getStorageAt = (addr: string, slot: string): Promise<string> => rpc<string>('eth_getStorageAt', [addr, slot, 'latest']);
export const ethCall = (to: string, data: string, block: string | number = 'latest'): Promise<string> =>
  rpc<string>('eth_call', [{ to, data }, typeof block === 'number' ? hex(block) : block]);
export const ethCallTx = (
  tx: { from?: string; to: string; data: string },
  block: string | number = 'latest',
  opts: { timeoutMs?: number; signal?: AbortSignal; retries?: number } = {},
): Promise<string> => rpc<string>('eth_call', [tx, typeof block === 'number' ? hex(block) : block], opts);

/** Errors that mean "ask for a smaller block range". The RPC caps answers at 10,000 logs (-32005). */
const isRangeError = (e: unknown): boolean =>
  e instanceof RpcError && (e.code === -32005 || /block range|range|too many|limit exceeded/i.test(e.message));

const MIN_SPAN = 1000;

/** A time limit in ms since 1970, or a function returning one (so a caller can shorten it while a read runs). */
export type Deadline = number | (() => number);
const passed = (d?: Deadline) => d !== undefined && Date.now() > (typeof d === 'function' ? d() : d);

/** For narrow filters (one token, one creator, one wallet): ask for the whole chain at once. The RPC answers that in
 *  one call (~0.3 s vs ~0.8 s in 4M-block chunks); if it ever refuses the range, getLogs splits it by itself. */
export const FULL_RANGE = 100_000_000;

export interface LogFilter { address?: string | string[]; topics?: (string | string[] | null)[]; fromBlock: number; toBlock: number | 'latest' }

/**
 * eth_getLogs over any range: walks it in chunks, halves a chunk the RPC refuses (down to 1,000 blocks),
 * and stops once more than maxLogs logs were read (truncated: true). Logs come back in block order.
 */
export async function getLogs(filter: LogFilter, opts: { maxLogs?: number; chunk?: number; signal?: AbortSignal; deadline?: Deadline } = {}): Promise<{ logs: RpcLog[]; truncated: boolean; timedOut: boolean }> {
  const maxLogs = opts.maxLogs ?? 50_000, chunk = opts.chunk ?? 100_000;
  const to = filter.toBlock === 'latest' ? await blockNumber() : filter.toBlock;
  const out: RpcLog[] = [];
  const base = { address: filter.address, topics: filter.topics };
  let late = false;
  const over = () => (passed(opts.deadline) ? (late = true) : false);
  async function span(a: number, b: number): Promise<void> {
    if (out.length > maxLogs || over()) return;
    try {
      const logs = await rpc<RpcLog[]>('eth_getLogs', [{ ...base, fromBlock: hex(a), toBlock: hex(b) }], { signal: opts.signal });
      out.push(...logs);
    } catch (e) {
      if (!isRangeError(e) || b - a + 1 <= MIN_SPAN) throw e;
      const m = Math.floor((a + b) / 2);
      await span(a, m);
      await span(m + 1, b);
    }
  }
  for (let a = filter.fromBlock; a <= to && out.length <= maxLogs && !late; a += chunk) await span(a, Math.min(to, a + chunk - 1));
  // past the deadline the read stops where it is and says so (truncated + timedOut), so callers can use what they have
  return { logs: out, truncated: out.length > maxLogs || late, timedOut: late };
}

/**
 * The newest logs first, reporting whether the deadline cut the read short (`timedOut`).
 */
export async function getLogsBackwardWithStatus(
  filter: Omit<LogFilter, 'fromBlock' | 'toBlock'>,
  opts: { maxLogs: number; chunk: number; maxChunk?: number; stopAt?: number; signal?: AbortSignal; deadline?: Deadline },
): Promise<{ logs: RpcLog[]; timedOut: boolean }> {
  const head = await blockNumber(), stop = Math.max(0, opts.stopAt ?? 0);
  const parts: RpcLog[][] = []; let n = 0; let timedOut = false;
  let step = Math.max(MIN_SPAN, opts.chunk);
  const maxStep = Math.max(step, opts.maxChunk ?? step);
  for (let b = head; b >= stop && n <= opts.maxLogs; ) {
    if (passed(opts.deadline)) { timedOut = true; break; }
    const a = Math.max(stop, b - step + 1);
    const { logs, timedOut: chunkTimedOut } = await getLogs(
      { ...filter, fromBlock: a, toBlock: b },
      { chunk: step, signal: opts.signal, deadline: opts.deadline },
    );
    parts.unshift(logs); n += logs.length;
    if (chunkTimedOut) { timedOut = true; break; }
    b = a - 1;
    // Widen chunk on sparse ranges so quiet tokens gather enough recent wallets without 15 tiny RPC hops
    if (logs.length < 150 && step < maxStep) {
      step = Math.min(maxStep, step * 4);
    }
  }
  return { logs: parts.flat(), timedOut };
}

/**
 * The newest logs first: walks back from the head in chunks until more than maxLogs logs were read or stopAt is reached.
 * Used for busy tokens, where reading every log since creation would take too long. Returned in block order.
 */
export async function getLogsBackward(filter: Omit<LogFilter, 'fromBlock' | 'toBlock'>, opts: { maxLogs: number; chunk: number; stopAt?: number; signal?: AbortSignal; deadline?: Deadline }): Promise<RpcLog[]> {
  return (await getLogsBackwardWithStatus(filter, opts)).logs;
}
