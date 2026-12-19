// JSON-RPC client for Elysium. No third-party HTTP library; every call has a timeout.
import type { RpcLog } from './launchpads';
export type { RpcLog };

export const RPC_URL = 'https://rpc.elysium.kinetiq.xyz';
export const CHAIN_ID = 99901;

/** Stage 3 D4: Fast in-code rollback switch for JSON-RPC micro-batching (not an env var). */
export const RPC_BATCH_ENABLED = true;
export const RPC_BATCH_WINDOW_MS = 10;
export const RPC_BATCH_MAX_SIZE = 20;

/** Stage 3 D4 Part C: Adaptive pacing thresholds & steps for background paced lanes (never slows user or watch24). */
export const RPC_PACING_HIGH_429_SHARE = 0.15;
export const RPC_PACING_LOW_429_SHARE = 0.08;
export const RPC_PACING_MIN_CALLS = 30;
export const RPC_PACING_STEP_INTERVAL_MS = 30_000;
export const RPC_PACING_STEPS = [1, 1.25, 1.5, 2, 2.5, 3, 4] as const;

export class RpcError extends Error {
  override name = 'RpcError';
  constructor(message: string, public code: number | 'timeout' | 'http' | 'network', public data?: string) { super(message); }
}

export type RpcPriority = 'watcher' | 'user' | 'auto' | 'watch24';
export interface RpcPriorityRef { priority: RpcPriority; paced?: boolean }
export interface RpcWindowCounts { calls: number; r429: number }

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
  batchEnabled: boolean;
  batchWindowMs: number;
  batchMaxSize: number;
  pacingStepIntervalMs: number;
  pacingMinCalls: number;
  publicCuPerSec: number;
  publicCuBurst: number;
} = {
  url: RPC_URL,
  callUrl: null,
  maxInFlight: 4,
  retryBaseMs: 400,
  retries: 5,
  slotWaitMs: 15_000,
  autoPromoteMs: 5_000,
  minCallGapMs: 0,
  logsGapMs: 0,
  batchEnabled: RPC_BATCH_ENABLED,
  batchWindowMs: RPC_BATCH_WINDOW_MS,
  batchMaxSize: RPC_BATCH_MAX_SIZE,
  pacingStepIntervalMs: RPC_PACING_STEP_INTERVAL_MS,
  pacingMinCalls: RPC_PACING_MIN_CALLS,
  publicCuPerSec: 0,
  publicCuBurst: 5,
};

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
let totalRpcHttpRequests = 0;
let cooldownUntil = 0;
let bgCooldownUntil = 0;
let nextCallAt = 0;
let nextLogsAt = 0;
let nextAdaptiveCallAt = 0;
let nextAdaptiveLogsAt = 0;
let pacingStepIndex = 0;
let lastPacingEvalMs = 0;
const callsByPriority: Record<RpcPriority, number> = { watcher: 0, user: 0, auto: 0, watch24: 0 };
const RPC_WINDOW_SEC = 300;
const MAX_METHOD_RINGS = 64;

interface WindowRing {
  sec: Float64Array;
  cnt: Uint32Array;
}

function createWindowRing(): WindowRing {
  return { sec: new Float64Array(RPC_WINDOW_SEC), cnt: new Uint32Array(RPC_WINDOW_SEC) };
}

function bumpRing(ring: WindowRing, nowMs: number, count = 1): void {
  if (count <= 0) return;
  const sec = Math.floor(nowMs / 1000);
  const slotIdx = ((sec % RPC_WINDOW_SEC) + RPC_WINDOW_SEC) % RPC_WINDOW_SEC;
  if (ring.sec[slotIdx] !== sec) {
    ring.sec[slotIdx] = sec;
    ring.cnt[slotIdx] = count;
  } else {
    ring.cnt[slotIdx] += count;
  }
}

function sumRing(ring: WindowRing, nowMs: number): number {
  const nowSec = Math.floor(nowMs / 1000);
  const minSec = nowSec - RPC_WINDOW_SEC + 1;
  let sum = 0;
  for (let i = 0; i < RPC_WINDOW_SEC; i++) {
    const s = ring.sec[i];
    if (s >= minSec && s <= nowSec) sum += ring.cnt[i];
  }
  return sum;
}

const rpcCallRing = createWindowRing();
const rpc429Ring = createWindowRing();
const rpcHttpRing = createWindowRing();
const prioRings: Record<RpcPriority, { calls: WindowRing; r429: WindowRing }> = {
  watcher: { calls: createWindowRing(), r429: createWindowRing() },
  user: { calls: createWindowRing(), r429: createWindowRing() },
  auto: { calls: createWindowRing(), r429: createWindowRing() },
  watch24: { calls: createWindowRing(), r429: createWindowRing() },
};
const methodRings = new Map<string, { calls: WindowRing; r429: WindowRing }>();

function getMethodRing(method: string): { calls: WindowRing; r429: WindowRing } {
  let entry = methodRings.get(method);
  if (!entry) {
    if (methodRings.size >= MAX_METHOD_RINGS) {
      const oldest = methodRings.keys().next().value as string | undefined;
      if (oldest !== undefined) methodRings.delete(oldest);
    }
    entry = { calls: createWindowRing(), r429: createWindowRing() };
    methodRings.set(method, entry);
  }
  return entry;
}

function recordHttpDispatch(nowMs: number, items: ReadonlyArray<{ prio: RpcPriority; method: string }>): void {
  totalRpcHttpRequests++;
  bumpRing(rpcHttpRing, nowMs, 1);
  totalRpcCalls += items.length;
  bumpRing(rpcCallRing, nowMs, items.length);
  for (const it of items) {
    callsByPriority[it.prio]++;
    bumpRing(prioRings[it.prio].calls, nowMs, 1);
    bumpRing(getMethodRing(it.method).calls, nowMs, 1);
  }
}

function recordHttp429(
  nowMs: number,
  items: ReadonlyArray<{ prio: RpcPriority; method: string }>,
  retryAfterHeader: string | null,
): void {
  totalRpc429s += items.length;
  bumpRing(rpc429Ring, nowMs, items.length);
  for (const it of items) {
    bumpRing(prioRings[it.prio].r429, nowMs, 1);
    bumpRing(getMethodRing(it.method).r429, nowMs, 1);
  }
  const raSec = retryAfterHeader ? Number(retryAfterHeader) : NaN;
  const raMs = Number.isFinite(raSec) && raSec > 0 ? Math.ceil(raSec * 1000) : 1_000;
  const sharedMs = rpcConfig.retryBaseMs < 50 ? rpcConfig.retryBaseMs : Math.min(350, raMs);
  const bgMs = rpcConfig.retryBaseMs < 50 ? rpcConfig.retryBaseMs : Math.min(5_000, Math.max(2_500, raMs * 2));
  cooldownUntil = Math.max(cooldownUntil, nowMs + sharedMs);
  bgCooldownUntil = Math.max(bgCooldownUntil, nowMs + bgMs);
  if (rpcConfig.publicCuPerSec > 0) {
    cuTokens = Math.min(cuTokens, 0);
    cuLastRefillMs = nowMs;
  }
}

export function rpcCallCount(): number {
  return totalRpcCalls;
}

export function rpc429Count(): number {
  return totalRpc429s;
}

export function rpcHttpRequestCount(): number {
  return totalRpcHttpRequests;
}

export function rpcCallsLast5Min(nowMs = Date.now()): number {
  return sumRing(rpcCallRing, nowMs);
}

export function rpc429sLast5Min(nowMs = Date.now()): number {
  return sumRing(rpc429Ring, nowMs);
}

export function rpcHttpRequestsLast5Min(nowMs = Date.now()): number {
  return sumRing(rpcHttpRing, nowMs);
}

export function rpcCallCountsByPriority(): Record<RpcPriority, number> {
  return { ...callsByPriority };
}

/** Stage 3 D4 Part A: Per-lane 5-minute rolling call and 429 counts for /health. */
export function rpcByPriorityLast5Min(nowMs = Date.now()): Record<RpcPriority, RpcWindowCounts> {
  return {
    watcher: { calls: sumRing(prioRings.watcher.calls, nowMs), r429: sumRing(prioRings.watcher.r429, nowMs) },
    user: { calls: sumRing(prioRings.user.calls, nowMs), r429: sumRing(prioRings.user.r429, nowMs) },
    auto: { calls: sumRing(prioRings.auto.calls, nowMs), r429: sumRing(prioRings.auto.r429, nowMs) },
    watch24: { calls: sumRing(prioRings.watch24.calls, nowMs), r429: sumRing(prioRings.watch24.r429, nowMs) },
  };
}

/** Stage 3 D4 Part A: Top RPC methods by 5-minute rolling call count with their 429 counts. */
export function rpcByMethodLast5Min(nowMs = Date.now(), limit = 15): Record<string, RpcWindowCounts> {
  const rows: Array<[string, RpcWindowCounts]> = [];
  for (const [method, rings] of methodRings) {
    const calls = sumRing(rings.calls, nowMs);
    const r429 = sumRing(rings.r429, nowMs);
    if (calls > 0 || r429 > 0) rows.push([method, { calls, r429 }]);
  }
  rows.sort((a, b) => b[1].calls - a[1].calls || b[1].r429 - a[1].r429 || a[0].localeCompare(b[0]));
  const out: Record<string, RpcWindowCounts> = {};
  for (const [m, c] of rows.slice(0, Math.max(1, limit))) {
    out[m] = c;
  }
  return out;
}

/**
 * Stage 3 D4 Part C: Adaptive pacing multiplier for background paced lanes (auto rescores, launch reads,
 * deep traces, radar backfill). Steps up when 5-min 429 share > 15% and steps back down when < 8%.
 * User scans and watch24 itself are never slowed by this factor.
 */
export function rpcPacingFactor(nowMs = Date.now()): number {
  const interval = Math.max(0, rpcConfig.pacingStepIntervalMs);
  if (lastPacingEvalMs === 0 || nowMs - lastPacingEvalMs >= interval) {
    const calls5 = rpcCallsLast5Min(nowMs);
    const r429s5 = rpc429sLast5Min(nowMs);
    if (calls5 >= rpcConfig.pacingMinCalls) {
      const share = r429s5 / calls5;
      if (share > RPC_PACING_HIGH_429_SHARE && pacingStepIndex < RPC_PACING_STEPS.length - 1) {
        pacingStepIndex++;
      } else if (share < RPC_PACING_LOW_429_SHARE && pacingStepIndex > 0) {
        pacingStepIndex--;
      }
    } else if (calls5 === 0 && pacingStepIndex > 0) {
      pacingStepIndex--;
    }
    lastPacingEvalMs = nowMs;
  }
  return RPC_PACING_STEPS[pacingStepIndex];
}

/** Resets adaptive pacing state (used by unit tests). */
export function resetRpcPacing(): void {
  pacingStepIndex = 0;
  lastPacingEvalMs = 0;
  nextCallAt = 0;
  nextLogsAt = 0;
  nextAdaptiveCallAt = 0;
  nextAdaptiveLogsAt = 0;
  cooldownUntil = 0;
  bgCooldownUntil = 0;
  cuTokens = Math.max(1, rpcConfig.publicCuBurst);
  cuLastRefillMs = 0;
  cachedBlockNum = null;
  pendingBlockNum = null;
  if (cuRefillTimer && cuQueue.length === 0) {
    clearTimeout(cuRefillTimer);
    cuRefillTimer = null;
  }
}

/** Stage 3 D4: Empirical public-RPC Compute Unit (CU) weight per JSON-RPC method. */
export function rpcMethodCuCost(method: string): number {
  if (method === 'eth_call' || method === 'eth_getLogs') return 1.0;
  if (method === 'eth_getBlockReceipts') return 2.5;
  return 0.15;
}

interface CuWaiter {
  cost: number;
  rank: number;
  queuedAt: number;
  resolve: () => void;
  reject: (e: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
  onAbort?: () => void;
  signal?: AbortSignal;
}

let cuTokens = 5;
let cuLastRefillMs = 0;
let cuRefillTimer: ReturnType<typeof setTimeout> | null = null;
const cuQueue: CuWaiter[] = [];

function cuRankOf(ref: RpcPriorityRef | undefined, queuedAt: number, nowMs: number): number {
  if (ref?.paced) return 4;
  const p = ref?.priority ?? 'user';
  if (p === 'watcher') return 0;
  if (p === 'user') return 1;
  if (p === 'watch24') return 2;
  return nowMs - queuedAt >= rpcConfig.autoPromoteMs ? 1 : 3;
}

function refillCuTokens(nowMs: number): void {
  const rate = rpcConfig.publicCuPerSec;
  const burst = Math.max(1, rpcConfig.publicCuBurst);
  if (rate <= 0) {
    cuTokens = burst;
    cuLastRefillMs = nowMs;
    return;
  }
  if (cuLastRefillMs === 0) {
    cuTokens = burst;
    cuLastRefillMs = nowMs;
    return;
  }
  const elapsedSec = Math.max(0, (nowMs - cuLastRefillMs) / 1000);
  if (elapsedSec > 0) {
    cuTokens = Math.min(burst, cuTokens + elapsedSec * rate);
    cuLastRefillMs = nowMs;
  }
}

function pumpCuQueue(): void {
  if (cuRefillTimer) {
    clearTimeout(cuRefillTimer);
    cuRefillTimer = null;
  }
  if (cuQueue.length === 0) return;
  const rate = rpcConfig.publicCuPerSec;
  if (rate <= 0) {
    while (cuQueue.length > 0) {
      const w = cuQueue.shift()!;
      clearTimeout(w.timer);
      if (w.onAbort) w.signal?.removeEventListener('abort', w.onAbort);
      w.resolve();
    }
    return;
  }
  const nowMs = Date.now();
  refillCuTokens(nowMs);
  const burst = Math.max(1, rpcConfig.publicCuBurst);
  while (cuQueue.length > 0) {
    let bestIdx = 0;
    let bestRank = cuQueue[0].rank;
    let bestAt = cuQueue[0].queuedAt;
    for (let i = 1; i < cuQueue.length; i++) {
      const r = cuQueue[i].rank;
      if (r < bestRank || (r === bestRank && cuQueue[i].queuedAt < bestAt)) {
        bestIdx = i;
        bestRank = r;
        bestAt = cuQueue[i].queuedAt;
      }
    }
    const next = cuQueue[bestIdx];
    const effectiveCost = Math.min(next.cost, burst);
    const reserve = next.rank >= 4 ? Math.min(2, Math.max(0, burst - effectiveCost)) : 0;
    const needTokens = effectiveCost + reserve;
    if (cuTokens >= needTokens) {
      cuTokens -= effectiveCost;
      cuQueue.splice(bestIdx, 1);
      clearTimeout(next.timer);
      if (next.onAbort) next.signal?.removeEventListener('abort', next.onAbort);
      next.resolve();
    } else {
      const deficit = needTokens - cuTokens;
      const waitMs = Math.max(1, Math.ceil((deficit / rate) * 1000));
      cuRefillTimer = setTimeout(() => {
        cuRefillTimer = null;
        pumpCuQueue();
      }, waitMs);
      break;
    }
  }
}

async function acquirePublicCu(
  cost: number,
  ref: RpcPriorityRef | undefined,
  queuedAt: number,
  waitMs: number,
  signal?: AbortSignal,
): Promise<void> {
  if (rpcConfig.publicCuPerSec <= 0 || cost <= 0) return;
  if (signal?.aborted) throw new RpcError('rpc aborted while waiting for rate limit', 'timeout');
  const nowMs = Date.now();
  refillCuTokens(nowMs);
  const burst = Math.max(1, rpcConfig.publicCuBurst);
  const effectiveCost = Math.min(cost, burst);
  const rank = cuRankOf(ref, queuedAt, nowMs);
  const reserve = rank >= 4 ? Math.min(2, Math.max(0, burst - effectiveCost)) : 0;
  const needTokens = effectiveCost + reserve;
  if (cuQueue.length === 0 && cuTokens >= needTokens) {
    cuTokens -= effectiveCost;
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      const i = cuQueue.indexOf(w);
      if (i >= 0) cuQueue.splice(i, 1);
      clearTimeout(w.timer);
      if (w.onAbort) signal?.removeEventListener('abort', w.onAbort);
    };
    const w: CuWaiter = {
      cost: effectiveCost,
      rank,
      queuedAt,
      resolve,
      reject,
      signal,
      timer: setTimeout(() => {
        cleanup();
        pumpCuQueue();
        reject(new RpcError('rpc rate-limit wait timed out', 'timeout'));
      }, Math.max(1, waitMs)),
    };
    if (signal) {
      w.onAbort = () => {
        cleanup();
        pumpCuQueue();
        reject(new RpcError('rpc aborted while waiting for rate limit', 'timeout'));
      };
      signal.addEventListener('abort', w.onAbort, { once: true });
    }
    cuQueue.push(w);
    pumpCuQueue();
  });
}

function priorityRankOf(ref: RpcPriorityRef | undefined, queuedAt: number, nowMs: number): number {
  const p = ref?.priority ?? 'user';
  if (p === 'watcher') return 0;
  if (p === 'user') return 1;
  if (p === 'watch24') return 3;
  return nowMs - queuedAt >= rpcConfig.autoPromoteMs ? 1 : 2;
}

function effectiveRank(w: Waiter, now: number): number {
  return priorityRankOf(w.priorityRef, w.queuedAt, now);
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

async function slot(
  waitMs = rpcConfig.slotWaitMs,
  signal?: AbortSignal,
  priorityRefOverride?: RpcPriorityRef,
  queuedAtOverride?: number,
): Promise<() => void> {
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
        queuedAt: queuedAtOverride ?? Date.now(),
        priorityRef: priorityRefOverride ?? (priorityGetter ? priorityGetter() : undefined),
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
/** JSON-RPC rate-limit errors (e.g. Conduit HTTP 200 batch item code -32017 "Rate Limit Exceeded"). */
function isJsonRpcRateLimit(code: number, message: string): boolean {
  return code === -32017 || code === 429 || /rate limit|too many requests/i.test(message);
}

/** Worth another try: rate limit, server error, network blip. Not a revert, not a bad range, not a timeout. */
const retryable = (e: unknown) => e instanceof RpcError && (e.code === 'network' || (e.code === 'http' && /HTTP (429|5\d\d)/.test(e.message)));

const BATCH_FALLBACK = Symbol('batch_fallback');
let nextId = 1;

class BatchPostError extends RpcError {
  readonly fromMultiBatch = true;
  constructor(message: string, code: number | 'timeout' | 'http' | 'network', data?: string) {
    super(message, code, data);
  }
}

interface BatchItem {
  id: number;
  url: string;
  keyed: boolean;
  method: string;
  params: unknown[];
  prio: RpcPriority;
  priorityRef: RpcPriorityRef | undefined;
  queuedAt: number;
  timeoutMs: number;
  slotWaitMs: number;
  signal?: AbortSignal;
  settled: boolean;
  timer?: ReturnType<typeof setTimeout>;
  onAbort?: () => void;
  onSettled?: () => void;
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
}

interface BatchBuffer {
  items: BatchItem[];
  timer: ReturnType<typeof setTimeout> | null;
}

const batchBuffers = new Map<string, BatchBuffer>();

function settleBatchItemResolve(item: BatchItem, value: unknown): void {
  if (item.settled) return;
  item.settled = true;
  if (item.timer) { clearTimeout(item.timer); item.timer = undefined; }
  if (item.onAbort) { item.signal?.removeEventListener('abort', item.onAbort); item.onAbort = undefined; }
  item.resolve(value);
  item.onSettled?.();
}

function settleBatchItemReject(item: BatchItem, err: unknown): void {
  if (item.settled) return;
  item.settled = true;
  if (item.timer) { clearTimeout(item.timer); item.timer = undefined; }
  if (item.onAbort) { item.signal?.removeEventListener('abort', item.onAbort); item.onAbort = undefined; }
  item.reject(err);
  item.onSettled?.();
}

function batchKeyFor(url: string, prio: RpcPriority): string {
  return `${url}\0${prio}`;
}

function scheduleBatchFlush(bufKey: string, buf: BatchBuffer): void {
  if (buf.timer || buf.items.length === 0) return;
  const windowMs = Math.max(0, rpcConfig.batchWindowMs);
  buf.timer = setTimeout(() => {
    buf.timer = null;
    void flushBatchBuffer(bufKey);
  }, windowMs);
}

function enqueueBatchCall<T>(paramsIn: {
  url: string;
  keyed: boolean;
  method: string;
  params: unknown[];
  prio: RpcPriority;
  priorityRef: RpcPriorityRef | undefined;
  timeoutMs: number;
  slotWaitMs: number;
  signal?: AbortSignal;
}): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (paramsIn.signal?.aborted) {
      reject(new RpcError(`${paramsIn.method} timed out`, 'timeout'));
      return;
    }
    const bufKey = batchKeyFor(paramsIn.url, paramsIn.prio);
    let buf = batchBuffers.get(bufKey);
    if (!buf) {
      buf = { items: [], timer: null };
      batchBuffers.set(bufKey, buf);
    }
    const item: BatchItem = {
      id: nextId++,
      url: paramsIn.url,
      keyed: paramsIn.keyed,
      method: paramsIn.method,
      params: paramsIn.params,
      prio: paramsIn.prio,
      priorityRef: paramsIn.priorityRef,
      queuedAt: Date.now(),
      timeoutMs: paramsIn.timeoutMs,
      slotWaitMs: paramsIn.slotWaitMs,
      signal: paramsIn.signal,
      settled: false,
      resolve: (v) => resolve(v as T),
      reject,
    };
    const removeFromBuffer = () => {
      const idx = buf!.items.indexOf(item);
      if (idx >= 0) buf!.items.splice(idx, 1);
      if (buf!.items.length === 0 && buf!.timer) {
        clearTimeout(buf!.timer);
        buf!.timer = null;
      }
    };
    const failTimeout = () => {
      removeFromBuffer();
      settleBatchItemReject(item, new RpcError(`${item.method} timed out`, 'timeout'));
    };
    item.timer = setTimeout(failTimeout, item.timeoutMs);
    if (item.signal) {
      item.onAbort = failTimeout;
      item.signal.addEventListener('abort', failTimeout, { once: true });
    }
    buf.items.push(item);
    const maxSize = Math.max(1, rpcConfig.batchMaxSize);
    const maxBatchCu = Math.min(Math.max(1, rpcConfig.publicCuBurst), 3);
    const hitCuCap =
      !item.keyed &&
      rpcConfig.publicCuPerSec > 0 &&
      buf.items.reduce((s, it) => s + rpcMethodCuCost(it.method), 0) >= maxBatchCu;
    if (buf.items.length >= maxSize || hitCuCap) {
      if (buf.timer) { clearTimeout(buf.timer); buf.timer = null; }
      void flushBatchBuffer(bufKey);
    } else {
      scheduleBatchFlush(bufKey, buf);
    }
  });
}

async function flushBatchBuffer(bufKey: string): Promise<void> {
  const buf = batchBuffers.get(bufKey);
  if (!buf || buf.items.length === 0) return;
  const maxSize = Math.max(1, rpcConfig.batchMaxSize);
  const nowMs = Date.now();
  const live = buf.items.filter((it) => !it.settled);
  if (live.length > maxSize) {
    live.sort(
      (a, b) =>
        priorityRankOf(a.priorityRef, a.queuedAt, nowMs) - priorityRankOf(b.priorityRef, b.queuedAt, nowMs) ||
        a.queuedAt - b.queuedAt,
    );
  }
  const useCuCap = live.length > 0 && !live[0].keyed && rpcConfig.publicCuPerSec > 0;
  const maxBatchCu = Math.min(Math.max(1, rpcConfig.publicCuBurst), 3);
  let takeCount = 0;
  let takeCu = 0;
  for (let i = 0; i < live.length && takeCount < maxSize; i++) {
    const c = rpcMethodCuCost(live[i].method);
    if (useCuCap && takeCount > 0 && takeCu + c > maxBatchCu) break;
    takeCount++;
    takeCu += c;
  }
  const batch = live.slice(0, takeCount);
  buf.items = live.slice(takeCount);
  if (buf.items.length > 0) {
    const nextCuFull =
      useCuCap && buf.items.reduce((s, it) => s + rpcMethodCuCost(it.method), 0) >= maxBatchCu;
    if (buf.items.length >= maxSize || nextCuFull) {
      void flushBatchBuffer(bufKey);
    } else {
      scheduleBatchFlush(bufKey, buf);
    }
  } else if (buf.timer) {
    clearTimeout(buf.timer);
    buf.timer = null;
  }
  if (batch.length === 0) return;

  const url = batch[0].url;
  let bestRef = batch[0].priorityRef;
  let bestRank = priorityRankOf(batch[0].priorityRef, batch[0].queuedAt, nowMs);
  let earliestQueuedAt = batch[0].queuedAt;
  let maxSlotWait = batch[0].slotWaitMs;
  for (let i = 1; i < batch.length; i++) {
    const r = priorityRankOf(batch[i].priorityRef, batch[i].queuedAt, nowMs);
    if (r < bestRank) {
      bestRank = r;
      bestRef = batch[i].priorityRef;
    }
    if (batch[i].queuedAt < earliestQueuedAt) earliestQueuedAt = batch[i].queuedAt;
    if (batch[i].slotWaitMs > maxSlotWait) maxSlotWait = batch[i].slotWaitMs;
  }

  const batchCtrl = new AbortController();
  let resolveAllSettled!: () => void;
  const allSettledPromise = new Promise<void>((r) => {
    resolveAllSettled = r;
  });
  const checkAllSettled = () => {
    if (batch.every((it) => it.settled)) {
      if (!batchCtrl.signal.aborted) batchCtrl.abort();
      resolveAllSettled();
    }
  };
  for (const it of batch) it.onSettled = checkAllSettled;
  checkAllSettled();

  let release: (() => void) | null = null;
  try {
    if (!batch[0].keyed && rpcConfig.publicCuPerSec > 0) {
      const batchCu = batch.reduce((s, it) => s + rpcMethodCuCost(it.method), 0);
      await acquirePublicCu(batchCu, bestRef, earliestQueuedAt, maxSlotWait, batchCtrl.signal);
    }
    release = await slot(maxSlotWait, batchCtrl.signal, bestRef, earliestQueuedAt);
  } catch (e) {
    for (const it of batch) settleBatchItemReject(it, e);
    return;
  }

  try {
    const keyed = batch[0].keyed;
    if (!keyed && cooldownUntil > Date.now()) {
      const rem = cooldownUntil - Date.now();
      if (rem > 0) {
        await Promise.race([
          sleep(rem + (rpcConfig.retryBaseMs < 50 ? 0 : Math.floor(Math.random() * 120))),
          allSettledPromise,
        ]);
      }
    }
    const active = batch.filter((it) => !it.settled);
    if (active.length === 0) return;

    const t0 = Date.now();
    recordHttpDispatch(t0, active);

    const isSingle = active.length === 1;
    const payload = isSingle
      ? { jsonrpc: '2.0', id: active[0].id, method: active[0].method, params: active[0].params }
      : active.map((it) => ({ jsonrpc: '2.0', id: it.id, method: it.method, params: it.params }));

    const work = (async () => {
      let res: Response;
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
          signal: batchCtrl.signal,
        });
      } catch (e) {
        const msg = (e as Error)?.message ?? String(e);
        for (const it of active) {
          if (batchCtrl.signal.aborted) settleBatchItemReject(it, new RpcError(`${it.method} timed out`, 'timeout'));
          else if (!isSingle) settleBatchItemReject(it, new BatchPostError(`${it.method} failed: ${msg}`, 'network'));
          else settleBatchItemReject(it, new RpcError(`${it.method} failed: ${msg}`, 'network'));
        }
        return;
      }

      if (!res.ok) {
        if (res.status === 429) {
          recordHttp429(Date.now(), active, res.headers.get('retry-after'));
          for (const it of active) {
            settleBatchItemReject(it, new RpcError(`${it.method} HTTP ${res.status}`, 'http'));
          }
        } else {
          for (const it of active) {
            settleBatchItemReject(
              it,
              isSingle
                ? new RpcError(`${it.method} HTTP ${res.status}`, 'http')
                : new BatchPostError(`${it.method} HTTP ${res.status}`, 'http'),
            );
          }
        }
        return;
      }

      let body: unknown;
      try {
        body = await res.json();
      } catch (e) {
        const msg = (e as Error)?.message ?? String(e);
        for (const it of active) {
          if (isSingle) settleBatchItemReject(it, new RpcError(`${it.method} invalid response: ${msg}`, 'network'));
          else settleBatchItemReject(it, BATCH_FALLBACK);
        }
        return;
      }

      recordLatency(Date.now() - t0);

      if (isSingle) {
        const it = active[0];
        const obj = body as { result?: unknown; error?: { code: number; message: string; data?: unknown } } | null;
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
          settleBatchItemReject(it, new RpcError(`${it.method} invalid response`, 'network'));
          return;
        }
        if (obj.error) {
          if (isJsonRpcRateLimit(obj.error.code, obj.error.message)) {
            recordHttp429(Date.now(), [it], res.headers.get('retry-after'));
            settleBatchItemReject(it, new RpcError(`${it.method} HTTP 429 (${obj.error.message})`, 'http'));
            return;
          }
          const errData = typeof obj.error.data === 'string' ? obj.error.data : undefined;
          settleBatchItemReject(it, new RpcError(obj.error.message, obj.error.code, errData));
          return;
        }
        settleBatchItemResolve(it, obj.result);
        return;
      }

      if (!Array.isArray(body)) {
        for (const it of active) settleBatchItemReject(it, BATCH_FALLBACK);
        return;
      }

      const byId = new Map<number, Record<string, unknown>>();
      for (const entry of body) {
        if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
          const rec = entry as Record<string, unknown>;
          if (typeof rec.id === 'number' && !byId.has(rec.id)) {
            byId.set(rec.id, rec);
          }
        }
      }

      const rateLimited: Array<{ item: BatchItem; message: string }> = [];
      for (const it of active) {
        const rec = byId.get(it.id);
        if (!rec) {
          settleBatchItemReject(it, BATCH_FALLBACK);
          continue;
        }
        if (rec.error !== undefined && rec.error !== null) {
          const err = rec.error as Record<string, unknown>;
          if (typeof err === 'object' && typeof err.message === 'string' && typeof err.code === 'number') {
            if (isJsonRpcRateLimit(err.code, err.message)) {
              rateLimited.push({ item: it, message: err.message });
              continue;
            }
            const errData = typeof err.data === 'string' ? err.data : undefined;
            settleBatchItemReject(it, new RpcError(err.message, err.code, errData));
          } else {
            settleBatchItemReject(it, BATCH_FALLBACK);
          }
          continue;
        }
        if (Object.prototype.hasOwnProperty.call(rec, 'result')) {
          settleBatchItemResolve(it, rec.result);
          continue;
        }
        settleBatchItemReject(it, BATCH_FALLBACK);
      }
      if (rateLimited.length > 0) {
        recordHttp429(
          Date.now(),
          rateLimited.map((r) => r.item),
          res.headers.get('retry-after'),
        );
        for (const rl of rateLimited) {
          settleBatchItemReject(rl.item, new RpcError(`${rl.item.method} HTTP 429 (${rl.message})`, 'http'));
        }
      }
    })();

    work.catch(() => {});
    await Promise.race([work, allSettledPromise]);
  } finally {
    release();
  }
}

export async function rpc<T>(method: string, params: unknown[], opts: { timeoutMs?: number; signal?: AbortSignal; retries?: number; slotWaitMs?: number } = {}): Promise<T> {
  const retries = opts.retries ?? rpcConfig.retries;
  let forceSingle = false;
  let fallbackUsed = false;
  for (let attempt = 0; ; attempt++) {
    // first try on the keyed endpoint (if any, and not for logs); every retry goes to the public one
    const keyed = attempt === 0 && !fallbackUsed && !!rpcConfig.callUrl && method !== 'eth_getLogs';
    const prioRef = priorityGetter?.();
    const prio: RpcPriority = prioRef?.priority ?? 'user';
    // C3.8.1 + D4 Part C:
    // - Never pace visitor scans (`user`), `watcher`, or routine/urgent live auto scans.
    // - `watch24` itself (`prio === 'watch24' && !prioRef?.paced`) uses base gaps (1x) and is NEVER slowed by adaptive pacing.
    // - Adaptive-paced background lanes (`prioRef?.paced === true`: auto rescores, launch reads, deep traces, radar backfill)
    //   scale their pacing gap by `rpcPacingFactor()` on a separate clock so they never delay `watch24`.
    const isAdaptivePaced = Boolean(prioRef?.paced);
    const isWatch24Base = prio === 'watch24' && !isAdaptivePaced;
    if (!keyed) {
      if (isAdaptivePaced) {
        const nowMs = Date.now();
        const factor = rpcPacingFactor(nowMs);
        const effMinGap = rpcConfig.minCallGapMs > 0 ? Math.round(rpcConfig.minCallGapMs * factor) : 0;
        const effLogsGap = method === 'eth_getLogs' && rpcConfig.logsGapMs > 0 ? Math.round(rpcConfig.logsGapMs * factor) : 0;
        if (effMinGap > 0 || effLogsGap > 0 || bgCooldownUntil > nowMs) {
          let sendAt = Math.max(nowMs, cooldownUntil, bgCooldownUntil);
          if (effMinGap > 0) {
            sendAt = Math.max(sendAt, nextAdaptiveCallAt);
            nextAdaptiveCallAt = sendAt + effMinGap;
          }
          if (effLogsGap > 0) {
            sendAt = Math.max(sendAt, nextAdaptiveLogsAt);
            nextAdaptiveLogsAt = sendAt + effLogsGap;
            if (effMinGap > 0 && nextAdaptiveCallAt < sendAt + effMinGap) {
              nextAdaptiveCallAt = sendAt + effMinGap;
            }
          }
          const waitMs = sendAt - nowMs;
          if (waitMs > 0) {
            if (opts.signal?.aborted) throw new RpcError(`${method} timed out`, 'timeout');
            await sleep(waitMs);
            if (opts.signal?.aborted) throw new RpcError(`${method} timed out`, 'timeout');
          }
        }
      } else if (isWatch24Base && (rpcConfig.minCallGapMs > 0 || (method === 'eth_getLogs' && rpcConfig.logsGapMs > 0) || bgCooldownUntil > Date.now())) {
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

    const url = keyed ? rpcConfig.callUrl! : rpcConfig.url;
    const canBatch = rpcConfig.batchEnabled && rpcConfig.batchMaxSize > 1 && method !== 'eth_getLogs' && !forceSingle;
    let was429 = false;
    if (canBatch) {
      try {
        const curRef = priorityGetter?.() ?? prioRef;
        const curPrio: RpcPriority = curRef?.priority ?? prio;
        return await enqueueBatchCall<T>({
          url,
          keyed,
          method,
          params,
          prio: curPrio,
          priorityRef: curRef,
          timeoutMs: opts.timeoutMs ?? 8000,
          slotWaitMs: opts.slotWaitMs ?? rpcConfig.slotWaitMs,
          signal: opts.signal,
        });
      } catch (e) {
        if (e === BATCH_FALLBACK) {
          if (!fallbackUsed) {
            fallbackUsed = true;
            forceSingle = true;
            attempt--;
            continue;
          }
          throw new RpcError(`${method} invalid batch response`, 'network');
        }
        if (e instanceof BatchPostError) {
          forceSingle = true;
        }
        was429 = e instanceof RpcError && e.code === 'http' && /HTTP 429/.test(e.message);
        if (keyed && !(e instanceof RpcError && /revert/i.test(e.message)) && !opts.signal?.aborted) continue;
        if (attempt >= retries || !retryable(e) || opts.signal?.aborted) throw e;
      }
    } else {
      if (!keyed && rpcConfig.publicCuPerSec > 0) {
        const curRef = priorityGetter?.() ?? prioRef;
        await acquirePublicCu(
          rpcMethodCuCost(method),
          curRef,
          Date.now(),
          opts.slotWaitMs ?? rpcConfig.slotWaitMs,
          opts.signal,
        );
      }
      const release = await slot(opts.slotWaitMs ?? rpcConfig.slotWaitMs, opts.signal);
      try {
        // Brief shared 429 backoff with small stagger so queued callers don't stampede into a 429 window
        if (!keyed && cooldownUntil > Date.now()) {
          if (opts.signal?.aborted) throw new RpcError(`${method} timed out`, 'timeout');
          const rem = cooldownUntil - Date.now();
          if (rem > 0) await sleep(rem + (rpcConfig.retryBaseMs < 50 ? 0 : Math.floor(Math.random() * 120)));
          if (opts.signal?.aborted) throw new RpcError(`${method} timed out`, 'timeout');
        }
        const t0 = Date.now();
        const curPrio: RpcPriority = priorityGetter?.()?.priority ?? prio;
        recordHttpDispatch(t0, [{ prio: curPrio, method }]);
        const out = await rpcOnce<T>(url, method, params, opts, curPrio);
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
    }
    // Avoid double-sleeping when Retry-After cooldownUntil already covers the backoff window
    if (was429 && cooldownUntil > Date.now()) {
      await sleep(Math.max(0, cooldownUntil - Date.now()) + Math.random() * Math.min(200, rpcConfig.retryBaseMs));
    } else {
      await sleep(Math.min(6000, rpcConfig.retryBaseMs * 2 ** attempt) + Math.random() * rpcConfig.retryBaseMs * .6);
    }
  }
}

async function rpcOnce<T>(
  url: string,
  method: string,
  params: unknown[],
  opts: { timeoutMs?: number; signal?: AbortSignal },
  prio: RpcPriority,
): Promise<T> {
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
        recordHttp429(Date.now(), [{ prio, method }], res.headers.get('retry-after'));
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
      if (isJsonRpcRateLimit(body.error.code, body.error.message)) {
        recordHttp429(Date.now(), [{ prio, method }], res.headers.get('retry-after'));
        throw new RpcError(`${method} HTTP 429 (${body.error.message})`, 'http');
      }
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
const BLOCK_NUM_CACHE_TTL_MS = 1_000;
let cachedBlockNum: { url: string; value: number; at: number } | null = null;
let pendingBlockNum: { url: string; promise: Promise<number> } | null = null;

export const blockNumber = async (): Promise<number> => {
  if (rpcConfig.publicCuPerSec <= 0) {
    return parseInt(await rpc<string>('eth_blockNumber', []), 16);
  }
  const url = rpcConfig.callUrl ?? rpcConfig.url;
  const nowMs = Date.now();
  if (cachedBlockNum && cachedBlockNum.url === url && nowMs - cachedBlockNum.at < BLOCK_NUM_CACHE_TTL_MS) {
    return cachedBlockNum.value;
  }
  if (pendingBlockNum && pendingBlockNum.url === url) {
    return pendingBlockNum.promise;
  }
  const p = rpc<string>('eth_blockNumber', [])
    .then((res) => {
      const val = parseInt(res, 16);
      cachedBlockNum = { url, value: val, at: Date.now() };
      return val;
    })
    .finally(() => {
      if (pendingBlockNum?.promise === p) pendingBlockNum = null;
    });
  pendingBlockNum = { url, promise: p };
  return p;
};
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
