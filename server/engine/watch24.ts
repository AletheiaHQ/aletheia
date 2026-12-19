// Stage 2 C1: Shared 24 h activity watcher for Elysium launches.
// Uses ONE shared eth_getLogs reader per PoolManager per block range (never polling per token),
// runs at the lowest RPC priority ('watch24'), splits ranges on -32005 (10,000-log limit),
// retries failed ranges without skipping (recording a watch24_gap only when truly abandoned),
// updates per-log state transactionally after DB writes succeed, and emits deduplicated events.
import type { FirstScoreRecord, Launchpad, ScanReport, TokenEvent, TokenEventType, WatchGap } from '../../src/lib/types';
import {
  INITIALIZE_TOPIC,
  launchpadOfInit,
  POOL_MANAGERS,
  TRANSFER_TOPIC,
  type RpcLog,
} from '../../src/chain/launchpads';
import {
  amountsInRange,
  hypeUsdPrice,
  launchpadPoolKey,
  MODIFY_LIQUIDITY_TOPIC,
  NATIVE_HYPE,
  SWAP_TOPIC,
  USDC_ADDRESS,
  WHYPE_ADDRESS,
} from '../../src/chain/poolState';
import {
  BURN_SET,
  KNOWN_CONTRACTS,
  ZERO_ADDR,
  signed256,
  traceSwapContributors,
  type SwapContributor,
  type TxTransfer,
} from '../../src/chain/swapTrace';
import { blockTimestamp, ethCall, getCode, rpc, RpcError } from '../../src/chain/rpc';
import { headInfo as chainHead } from '../../src/chain/launches';
import { fromWord, isWalletCode, short } from '../../src/lib/address';
import { CURRENT_SCORE_VERSION, LIVE } from '../../src/scan/config';
import { forcedHighList, isReportComplete } from '../../src/scan/score';
import type { HoldersResult } from '../../src/scan/checks/holders';
import type { AppStore, WatchedTokenRow } from '../types';
import { runWithRpcPriority } from './rpcPriority';
export { traceSwapContributors, type SwapContributor, type TxTransfer };

export const WATCH_WINDOW_SEC = 86_400;
/** Rolling aggregation window for split creator_sell / top10_sell events (60 minutes). */
export const SPLIT_SELL_WINDOW_SEC = 3_600;
export const SNIPER_DUMP_WINDOW_SEC = 120;
export const SELL_THRESHOLD_PCT = 1.0;
export const LIQUIDITY_DROP_STEP = 0.30;
export const LIQUIDITY_REARM_RATIO = 0.80;
export const LIQUIDITY_REARM_SEC = 600; // 10 minutes continuously >= 80% of peak
export const MIN_PEAK_QUOTE_USD = 50;
export const FEE_CHANGE_MIN_PPM = 1_000; // 0.1%
export const WASH_WINDOW_SEC = 300; // 5 minutes
export const WASH_COOLDOWN_SEC = 4 * 3_600;
export const DEFAULT_MAX_RANGE_FAIL_MS = 60 * 60 * 1000; // 60 minutes while head still works
export const DEFAULT_MAX_CATCHUP_BLOCKS = 250_000;
export const LIVE_BALANCES_CAP = 200;
export const DUST_BALANCE_PPM = 500; // 0.05% of supply
export const RECENT_BUYS_CAP = 100;

const DYNAMIC_FEE_FLAG = 0x800000;
const USD_STABLES = new Set<string>([USDC_ADDRESS.toLowerCase()]);

const hex = (n: number) => '0x' + n.toString(16);
const isLogLimitErr = (e: unknown): boolean =>
  e instanceof RpcError &&
  (e.code === -32005 || /block range|more than \d+ results|logs count limit|too many|limit exceeded/i.test(e.message));

/** C3.0 #2: PostgreSQL class 22 (data exception) or class 23 (integrity constraint violation) = refused row data, NOT a connection/timeout outage. */
export function isPgDataError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' && /^(22|23)[0-9A-Z]{3}$/i.test(code);
}

/** Extracts the offending field/column/constraint name from a PostgreSQL error when present. */
export function pgErrorField(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null;
  const e = err as { column?: unknown; constraint?: unknown; message?: unknown };
  if (typeof e.column === 'string' && e.column) return e.column;
  if (typeof e.constraint === 'string' && e.constraint) return e.constraint;
  if (typeof e.message === 'string') {
    const mCol = /column "([^"]+)"/i.exec(e.message);
    if (mCol) return mCol[1];
    const mType = /type ([a-z0-9_ ]+):/i.exec(e.message);
    if (mType) return mType[1].trim();
  }
  return null;
}

function fmtPct(pct: number): string {
  const r = Math.round(pct * 10) / 10;
  return Number.isInteger(r) ? String(r) : r.toFixed(1);
}

function fmtFeePct(ppm: number): string {
  const pct = ppm / 10_000;
  const r = Math.round(pct * 100) / 100;
  return Number.isInteger(r) ? String(r) : String(r);
}

export const MULTI_WALLET_REPAIR_KEY = 'watch24_repair_multi_v1';

export interface WatchedPoolState {
  poolId: string;
  poolManager: string;
  currency0: string;
  currency1: string;
  tokenIs1: boolean;
  quoteDecimals: number;
  quoteIsUsdStable: boolean;
  quoteHuman: number;
  activeLiq: string;
  sqrtPriceX96: string;
  lastTick: number | null;
  lastFeePpm: number | null;
  isPrimary: boolean;
}

/** Compact tuple [timestampSec, pctOfSupply] */
type SellTuple = [number, number];
/** Compact tuple [wallet, timestampSec, pctOfSupply] */
type SniperTuple = [string, number, number];
/** Compact tuple [buyTs, buyPpmOfSupply, sellPpmOfSupply] (1 ppm = 0.0001% of supply). */
type RecentBuyTuple = [number, number, number];
/** Compact tuple [wallet, buyTs, sellTs] */
type RoundTripTuple = [string, number, number];

export interface WatchedTokenState {
  supply: string;
  decimals: number;
  pools: WatchedPoolState[];
  /** Capped at 30 launch-block buyers to keep state_json compact. */
  firstBlockBuyers: string[];
  /** Single live EOA balance map (capped at 200 wallets, dropping < 0.05% dust first) used for live top-10 ranking. */
  liveBalances: Record<string, string>;
  /** Peak pool quote depth denominated in native quote currency (HYPE for HYPE/WHYPE pools, USD for USDC pools). */
  peakQuote: number;
  /** Lowest quote depth already reported as liquidity_drop (null until first drop or after 10-min >=80% re-arm). */
  lowAlertQuote: number | null;
  /** Timestamp when quote first stayed >= 80% of peakQuote continuously (resets if quote dips below 80%). */
  rearmSinceTs: number | null;
  peakTick: number | null;
  hadTrades: boolean;
  diedFired: boolean;
  creatorSells: SellTuple[];
  top10Sells: Record<string, SellTuple[]>;
  sniperSells: SniperTuple[];
  lastSniperDumpAt: number | null;
  /** Rolling 5-min buys per wallet: [buyTs, buyWei, sellWei], capped at 25 newest. */
  recentBuys: Record<string, RecentBuyTuple>;
  /** Wallets that bought and sold >= 50% back within the same 5-min window: [wallet, buyTs, sellTs]. */
  roundTrips: RoundTripTuple[];
  washWinStartTs: number | null;
  washWinStartPrice: number | null;
  washWinSwaps: number;
  /** Capped at 4 unique buyers (we only test <= 3). */
  washWinBuyers: string[];
  lastWashAt: number | null;
  /** High-water mark of the last log applied to this token's state (idempotent rewind protection). */
  lastLogBlock: number;
  lastLogIndex: number;
  /** Set when watching stops early because a block gap overlapped this token's watch window (L45.3). */
  gapStopped?: { fromBlock: number; toBlock: number; reason: string } | null;
  /** C3.0 #2: Set when watching stops early for this single token because Postgres refused a data write (class 22/23). */
  dataStopped?: { reason: string; field: string | null; code: string; stoppedAt: number } | null;
  /** C2.3: Exact cumulative creator sells (wei + % + tx hashes) within the first 60 min after launch block. */
  creator1hSoldWei: string;
  creator1hSoldPct: number;
  creator1hTxHashes: string[];
  creator1hForcedFired: boolean;
  /** True from the moment >=50% is crossed until a complete report containing creator_first_hour_dump is saved. */
  creator1hRescoreNeeded?: boolean;
}

interface WatchedTokenMem {
  token: string;
  symbol: string;
  launchpad: Launchpad | null;
  creator: string | null;
  createdBlock: number;
  createdAt: number;
  watchUntil: number;
  watchedFromLaunch: boolean;
  state: WatchedTokenState;
  dirty: boolean;
}

export interface RegisterLaunchInput {
  token: string;
  symbol: string;
  launchpad: Launchpad | null;
  creator: string | null;
  block: number;
  timestamp: number;
  poolId?: string | null;
  poolManager?: string | null;
  currency0?: string | null;
  currency1?: string | null;
  initSqrtPriceX96?: string | null;
  initTick?: number | null;
  initFeePpm?: number | null;
  supply?: string | null;
  decimals?: number;
  firstBlockBuyers?: string[];
  /** Ignored for live top-10 ranking (P8); retained as optional field for caller compatibility. */
  top10?: string[];
  watchedFromLaunch?: boolean;
}

export interface Watch24Status {
  startedAt: number | null;
  firstBlock: number | null;
  lastBlock: number | null;
  watching: number;
  lagBlocks: number;
  lagSec: number;
  behind: boolean;
  consecutiveFailures?: number;
  degraded?: boolean;
  degradedReason?: string | null;
  ticks: number;
  eventsEmitted: number;
  eventsByType: Record<TokenEventType, number>;
  lastError: string | null;
  stateWrites: number;
  stateWriteBytes: number;
}

export interface Watch24Opts {
  store: AppStore;
  intervalMs?: number;
  maxSpan?: number;
  maxRangeFailMs?: number;
  maxCatchupBlocks?: number;
  liveBalancesCap?: number;
  recentBuysCap?: number;
  autostart?: boolean;
  now?: () => number;
  isUserBusy?: () => boolean;
  isOwnToken?: (address: string) => boolean;
  head?: () => Promise<{ head: number; ts: number }>;
  getLogs?: (filter: { address: string | string[]; topics: (string | string[] | null)[]; fromBlock: number; toBlock: number }) => Promise<RpcLog[]>;
  blockTs?: (blockNum: number) => Promise<number>;
  isContract?: (address: string) => Promise<boolean>;
  txFrom?: (txHash: string) => Promise<string | null>;
  hypePriceUsd?: () => Promise<number | null>;
  onEvent?: (ev: TokenEvent, meta?: { symbol: string; creator: string | null }) => void;
  onNewLaunch?: (info: { token: string; creator: string | null; block: number; timestamp: number }) => void;
  onCreatorFirstHourDump?: (info: { token: string; pct: number; txHashes: string[] }) => void;
  onTick?: (info: { from: number; to: number; head: number; watching: number; events: number; ms: number }) => void;
  onError?: (err: unknown) => void;
  onTokenDataError?: (info: { token: string; code: string; field: string | null; reason: string }) => void;
  onDegradedChange?: (info: { degraded: boolean; reason: string | null; lagSec: number; consecutiveFailures: number }) => void;
}

/** Builds a FirstScoreRecord from a complete ScanReport (E7 first bullet, write-once). Uses report.scannedAt for scoredAt (P20). */
export function firstScoreFromReport(report: ScanReport, nowSec = Math.floor(Date.now() / 1000)): FirstScoreRecord | null {
  if (!report.token || !isReportComplete(report)) return null;
  const parsedScanSec = report.scannedAt ? Math.floor(Date.parse(report.scannedAt) / 1000) : NaN;
  const scoredAt = Number.isFinite(parsedScanSec) && parsedScanSec > 0 ? parsedScanSec : nowSec;
  return {
    token: report.token.address.toLowerCase(),
    block: report.readAtBlock ?? null,
    scoredAt,
    scoreVersion: report.scoreVersion ?? CURRENT_SCORE_VERSION,
    band: report.band,
    score: report.score,
    checks: report.checks.map((c) => ({ id: c.id, level: c.level, value: c.value })),
    forcedRules: forcedHighList(report),
  };
}

function emptyState(supply: string, decimals: number, primaryPool: WatchedPoolState | null, firstBlockBuyers: string[] = []): WatchedTokenState {
  return {
    supply,
    decimals,
    pools: primaryPool ? [primaryPool] : [],
    firstBlockBuyers: [...new Set(firstBlockBuyers.map((a) => a.toLowerCase()))].slice(0, 30),
    liveBalances: {},
    peakQuote: 0,
    lowAlertQuote: null,
    rearmSinceTs: null,
    peakTick: primaryPool?.lastTick ?? null,
    hadTrades: false,
    diedFired: false,
    creatorSells: [],
    top10Sells: {},
    sniperSells: [],
    lastSniperDumpAt: null,
    recentBuys: {},
    roundTrips: [],
    washWinStartTs: null,
    washWinStartPrice: null,
    washWinSwaps: 0,
    washWinBuyers: [],
    lastWashAt: null,
    lastLogBlock: 0,
    lastLogIndex: -1,
    creator1hSoldWei: '0',
    creator1hSoldPct: 0,
    creator1hTxHashes: [],
    creator1hForcedFired: false,
    creator1hRescoreNeeded: false,
  };
}

/** Normalizes any persisted state JSON (including older schemas) cleanly into WatchedTokenState. */
function hydratePool(p: Record<string, unknown>, tokenAddr?: string): WatchedPoolState {
  const c0Raw = p.currency0 !== undefined ? String(p.currency0) : p.c0 !== undefined ? String(p.c0) : ZERO_ADDR;
  const fallbackC1 = tokenAddr ? tokenAddr.toLowerCase() : ZERO_ADDR;
  const c1Raw = p.currency1 !== undefined ? String(p.currency1) : p.c1 !== undefined ? String(p.c1) : fallbackC1;
  const decBig = (v: unknown) => {
    if (typeof v !== 'string' || !v) return '0';
    try { return BigInt(v).toString(); } catch { return '0'; }
  };
  return {
    poolId: String(p.poolId ?? p.id ?? '').toLowerCase(),
    poolManager: String(p.poolManager ?? p.pm ?? '').toLowerCase(),
    currency0: c0Raw === '0' ? ZERO_ADDR : c0Raw.toLowerCase(),
    currency1: c1Raw === '0' ? ZERO_ADDR : c1Raw.toLowerCase(),
    tokenIs1: p.tokenIs1 !== undefined ? Boolean(p.tokenIs1) : p.t1 !== undefined ? Boolean(p.t1) : true,
    quoteDecimals: typeof p.quoteDecimals === 'number' ? p.quoteDecimals : typeof p.qd === 'number' ? p.qd : 18,
    quoteIsUsdStable: p.quoteIsUsdStable !== undefined ? Boolean(p.quoteIsUsdStable) : Boolean(p.usd),
    quoteHuman: typeof p.quoteHuman === 'number' ? p.quoteHuman : typeof p.qh === 'number' ? p.qh : 0,
    activeLiq: decBig(p.activeLiq ?? p.liq),
    sqrtPriceX96: decBig(p.sqrtPriceX96 ?? p.sq),
    lastTick: typeof p.lastTick === 'number' ? p.lastTick : typeof p.tk === 'number' ? p.tk : null,
    lastFeePpm: typeof p.lastFeePpm === 'number' ? p.lastFeePpm : typeof p.fee === 'number' ? p.fee : null,
    isPrimary: p.isPrimary !== undefined ? Boolean(p.isPrimary) : p.pri !== undefined ? Boolean(p.pri) : true,
  };
}

function serializePool(p: WatchedPoolState): WatchedPoolState {
  // Fix 1 (rollback safety): always persist ALL 13 C1.1 fields including defaults & nulls
  // so a rollback to fe515d6 reads tokenIs1/currency0/quoteDecimals/etc. identically.
  return {
    poolId: p.poolId,
    poolManager: p.poolManager,
    currency0: p.currency0,
    currency1: p.currency1,
    tokenIs1: p.tokenIs1,
    quoteDecimals: p.quoteDecimals,
    quoteIsUsdStable: p.quoteIsUsdStable,
    quoteHuman: Math.round(p.quoteHuman * 1e6) / 1e6,
    activeLiq: p.activeLiq,
    sqrtPriceX96: p.sqrtPriceX96,
    lastTick: p.lastTick,
    lastFeePpm: p.lastFeePpm,
    isPrimary: p.isPrimary,
  };
}

function hydrateState(raw: Record<string, unknown>, tokenAddr?: string): WatchedTokenState {
  const normSellArr = (arr: unknown): SellTuple[] => {
    if (!Array.isArray(arr)) return [];
    const out: SellTuple[] = [];
    for (const item of arr) {
      if (Array.isArray(item) && item.length >= 2) {
        out.push([Number(item[0]), Number(item[1])]);
      } else if (item && typeof item === 'object' && 'ts' in item && 'pct' in item) {
        out.push([Number((item as { ts: number }).ts), Number((item as { pct: number }).pct)]);
      }
    }
    return out;
  };
  const top10Sells: Record<string, SellTuple[]> = {};
  if (raw.top10Sells && typeof raw.top10Sells === 'object') {
    for (const [k, v] of Object.entries(raw.top10Sells as Record<string, unknown>)) {
      const list = normSellArr(v);
      if (list.length) top10Sells[k.toLowerCase()] = list;
    }
  }
  const sniperSells: SniperTuple[] = [];
  if (Array.isArray(raw.sniperSells)) {
    for (const item of raw.sniperSells) {
      if (Array.isArray(item) && item.length >= 3) {
        sniperSells.push([String(item[0]).toLowerCase(), Number(item[1]), Number(item[2])]);
      } else if (item && typeof item === 'object' && 'wallet' in item) {
        const o = item as { wallet: string; ts: number; pct: number };
        sniperSells.push([o.wallet.toLowerCase(), Number(o.ts), Number(o.pct)]);
      }
    }
  }
  const recentBuys: Record<string, RecentBuyTuple> = {};
  if (raw.recentBuys && typeof raw.recentBuys === 'object') {
    for (const [k, v] of Object.entries(raw.recentBuys as Record<string, unknown>)) {
      if (Array.isArray(v) && v.length >= 3) {
        recentBuys[k.toLowerCase()] = [Number(v[0]), Number(v[1]) || 0, Number(v[2]) || 0];
      }
    }
  }
  const roundTrips: RoundTripTuple[] = [];
  if (Array.isArray(raw.roundTrips)) {
    for (const r of raw.roundTrips) {
      if (Array.isArray(r) && r.length >= 3) {
        roundTrips.push([String(r[0]).toLowerCase(), Number(r[1]), Number(r[2])]);
      }
    }
  }
  const rawSupply = typeof raw.supply === 'string' ? raw.supply : (1_000_000_000n * 10n ** 18n).toString();
  let normSupply = rawSupply;
  try { normSupply = BigInt(rawSupply).toString(); } catch { normSupply = (1_000_000_000n * 10n ** 18n).toString(); }
  const rawC1hWei = typeof raw.creator1hSoldWei === 'string' ? raw.creator1hSoldWei : '0';
  let normC1hWei = '0';
  try { normC1hWei = BigInt(rawC1hWei).toString(); } catch { normC1hWei = '0'; }
  return {
    supply: normSupply,
    decimals: typeof raw.decimals === 'number' ? raw.decimals : 18,
    pools: Array.isArray(raw.pools)
      ? (raw.pools as unknown[])
          .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
          .map((p) => hydratePool(p, tokenAddr))
      : [],
    firstBlockBuyers: Array.isArray(raw.firstBlockBuyers) ? (raw.firstBlockBuyers as string[]).slice(0, 20) : [],
    liveBalances: raw.liveBalances && typeof raw.liveBalances === 'object' ? (raw.liveBalances as Record<string, string>) : {},
    peakQuote: typeof raw.peakQuote === 'number' ? raw.peakQuote : 0,
    lowAlertQuote: typeof raw.lowAlertQuote === 'number' ? raw.lowAlertQuote : null,
    rearmSinceTs: typeof raw.rearmSinceTs === 'number' ? raw.rearmSinceTs : null,
    peakTick: typeof raw.peakTick === 'number' ? raw.peakTick : null,
    hadTrades: Boolean(raw.hadTrades),
    diedFired: Boolean(raw.diedFired),
    creatorSells: normSellArr(raw.creatorSells),
    top10Sells,
    sniperSells,
    lastSniperDumpAt: typeof raw.lastSniperDumpAt === 'number' ? raw.lastSniperDumpAt : null,
    recentBuys,
    roundTrips,
    washWinStartTs: typeof raw.washWinStartTs === 'number' ? raw.washWinStartTs : null,
    washWinStartPrice: typeof raw.washWinStartPrice === 'number' ? raw.washWinStartPrice : null,
    washWinSwaps: typeof raw.washWinSwaps === 'number' ? raw.washWinSwaps : 0,
    washWinBuyers: Array.isArray(raw.washWinBuyers) ? (raw.washWinBuyers as string[]).slice(0, 4) : [],
    lastWashAt: typeof raw.lastWashAt === 'number' ? raw.lastWashAt : null,
    lastLogBlock: typeof raw.lastLogBlock === 'number' ? raw.lastLogBlock : 0,
    lastLogIndex: typeof raw.lastLogIndex === 'number' ? raw.lastLogIndex : -1,
    gapStopped:
      raw.gapStopped && typeof raw.gapStopped === 'object'
        ? (raw.gapStopped as { fromBlock: number; toBlock: number; reason: string })
        : null,
    dataStopped:
      raw.dataStopped && typeof raw.dataStopped === 'object'
        ? (raw.dataStopped as { reason: string; field: string | null; code: string; stoppedAt: number })
        : null,
    creator1hSoldWei: normC1hWei,
    creator1hSoldPct: typeof raw.creator1hSoldPct === 'number' && Number.isFinite(raw.creator1hSoldPct) ? raw.creator1hSoldPct : 0,
    creator1hTxHashes: Array.isArray(raw.creator1hTxHashes)
      ? (raw.creator1hTxHashes as unknown[]).filter((h): h is string => typeof h === 'string').slice(0, 20)
      : [],
    creator1hForcedFired: Boolean(raw.creator1hForcedFired),
    creator1hRescoreNeeded: Boolean(raw.creator1hRescoreNeeded),
  };
}

function defaultPoolForLaunch(input: RegisterLaunchInput): WatchedPoolState | null {
  const tok = input.token.toLowerCase();
  if (input.poolId && input.poolManager) {
    const c0 = (input.currency0 ?? NATIVE_HYPE).toLowerCase();
    const c1 = (input.currency1 ?? tok).toLowerCase();
    const tokenIs1 = c1 === tok;
    const quoteAddr = tokenIs1 ? c0 : c1;
    const quoteIsUsdStable = USD_STABLES.has(quoteAddr);
    return {
      poolId: input.poolId.toLowerCase(),
      poolManager: input.poolManager.toLowerCase(),
      currency0: c0,
      currency1: c1,
      tokenIs1,
      quoteDecimals: quoteIsUsdStable ? 6 : 18,
      quoteIsUsdStable,
      quoteHuman: 0,
      activeLiq: '0',
      sqrtPriceX96: input.initSqrtPriceX96 ?? '0',
      lastTick: input.initTick ?? null,
      lastFeePpm: input.initFeePpm ?? null,
      isPrimary: true,
    };
  }
  if (input.launchpad) {
    const key = launchpadPoolKey(tok, input.launchpad);
    return {
      poolId: key.poolId.toLowerCase(),
      poolManager: key.poolManager.toLowerCase(),
      currency0: key.currency0.toLowerCase(),
      currency1: key.currency1.toLowerCase(),
      tokenIs1: key.tokenIs1,
      quoteDecimals: 18,
      quoteIsUsdStable: false,
      quoteHuman: 0,
      activeLiq: key.defaultLiquidity.toString(),
      sqrtPriceX96: input.initSqrtPriceX96 ?? '0',
      lastTick: input.initTick ?? null,
      lastFeePpm: input.initFeePpm ?? null,
      isPrimary: true,
    };
  }
  return null;
}

function parseInitData(data: string): { feePpm: number | null; sqrtPriceX96: string; tick: number | null } {
  const raw = data.replace(/^0x/, '');
  if (raw.length < 320) return { feePpm: null, sqrtPriceX96: '0', tick: null };
  const feeRaw = Number(BigInt('0x' + raw.slice(0, 64)));
  const feePpm = feeRaw === DYNAMIC_FEE_FLAG ? null : feeRaw;
  const sqrtPriceX96 = BigInt('0x' + raw.slice(192, 256)).toString();
  const tick = Number(signed256(raw.slice(256, 320)));
  return { feePpm, sqrtPriceX96, tick };
}

function tickToPrice(tick: number, tokenIs1: boolean): number {
  return tokenIs1 ? Math.pow(1.0001, -tick) : Math.pow(1.0001, tick);
}

function isQuoteSupported(addr: string): boolean {
  const a = addr.toLowerCase();
  return a === NATIVE_HYPE || a === WHYPE_ADDRESS.toLowerCase() || USD_STABLES.has(a);
}

/** L45.1: Single balance cap shared identically in memory and persisted state.
 *  Keeps up to `cap` wallets (default 200); when over cap, drops balances below 0.05% of supply first. */
function trimLiveBalances(st: WatchedTokenState, cap: number): void {
  const keys = Object.keys(st.liveBalances);
  if (keys.length <= cap) return;
  const entries = keys
    .map((k) => [k, BigInt(st.liveBalances[k])] as const)
    .filter(([, v]) => v > 0n);
  if (entries.length <= cap) {
    st.liveBalances = Object.fromEntries(entries.map(([k, v]) => [k, '0x' + v.toString(16)]));
    return;
  }
  let supply = 0n;
  try { supply = BigInt(st.supply || '0'); } catch { supply = 0n; }
  const dustWei = supply > 0n ? (supply * BigInt(DUST_BALANCE_PPM)) / 1_000_000n : 0n;
  const aboveDust = dustWei > 0n ? entries.filter(([, v]) => v >= dustWei) : entries;
  let kept: readonly (readonly [string, bigint])[];
  if (aboveDust.length >= cap) {
    kept = [...aboveDust].sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : 0)).slice(0, cap);
  } else {
    // Dropped dust first; if still room under cap, keep largest remaining balances in rank order
    const belowDust = dustWei > 0n
      ? entries.filter(([, v]) => v < dustWei).sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : 0))
      : [];
    kept = [...aboveDust, ...belowDust.slice(0, cap - aboveDust.length)];
  }
  st.liveBalances = Object.fromEntries(kept.map(([k, v]) => [k, '0x' + v.toString(16)]));
}

/**
 * Prunes expired rolling windows strictly against `refTs` (the processed block time, NEVER wall clock)
 * and enforces identical caps in memory & saved state (P12, P19, L45.1).
 * When `refTs` is null/0 (e.g. enrichFromReport, markRescoreDone, or empty catch-up range), time-based
 * windows are NOT pruned so catch-up ranges after an outage never lose in-progress windows.
 */
function pruneTransientState(
  st: WatchedTokenState,
  refTs: number | null,
  liveCap = LIVE_BALANCES_CAP,
  recentCap = RECENT_BUYS_CAP,
  createdAt?: number,
): void {
  if (refTs !== null && refTs > 0) {
    if (createdAt !== undefined && refTs > createdAt + LIVE.forcedHighWindowSec && !st.creator1hForcedFired) {
      // First-hour window ended in processed block time without reaching 50%; drop dead first-hour tracking fields
      st.creator1hSoldWei = '0';
      st.creator1hSoldPct = 0;
      st.creator1hTxHashes = [];
    }
    if (st.creatorSells.length) {
      st.creatorSells = st.creatorSells.filter((s) => refTs - s[0] <= SPLIT_SELL_WINDOW_SEC);
    }
    for (const [k, list] of Object.entries(st.top10Sells)) {
      const kept = list.filter((s) => refTs - s[0] <= SPLIT_SELL_WINDOW_SEC);
      if (kept.length) st.top10Sells[k] = kept;
      else delete st.top10Sells[k];
    }
    if (st.sniperSells.length) {
      st.sniperSells = st.sniperSells.filter((s) => refTs - s[1] <= SNIPER_DUMP_WINDOW_SEC);
    }
    if (st.lastWashAt !== null && refTs - st.lastWashAt < WASH_COOLDOWN_SEC - WASH_WINDOW_SEC) {
      // Wash detection is in its 4 h cooldown; no need to persist wash buffers until 5 min before cooldown ends
      st.recentBuys = {};
      st.roundTrips = [];
      st.washWinBuyers = [];
      st.washWinStartTs = null;
      st.washWinStartPrice = null;
      st.washWinSwaps = 0;
    } else {
      const buyEntries = Object.entries(st.recentBuys).filter(([, v]) => refTs - v[0] <= WASH_WINDOW_SEC);
      if (buyEntries.length > recentCap) {
        buyEntries.sort((a, b) => b[1][0] - a[1][0]);
        st.recentBuys = Object.fromEntries(buyEntries.slice(0, recentCap));
      } else {
        st.recentBuys = Object.fromEntries(buyEntries);
      }
      if (st.roundTrips.length) {
        st.roundTrips = st.roundTrips.filter((r) => refTs - r[1] <= WASH_WINDOW_SEC).slice(-10);
      }
      if (st.washWinBuyers.length > 4) {
        st.washWinBuyers = st.washWinBuyers.slice(0, 4);
      }
    }
  } else {
    // Non-time memory caps still apply even when refTs is null
    const buyEntries = Object.entries(st.recentBuys);
    if (buyEntries.length > recentCap) {
      buyEntries.sort((a, b) => b[1][0] - a[1][0]);
      st.recentBuys = Object.fromEntries(buyEntries.slice(0, recentCap));
    }
    if (st.roundTrips.length > 10) st.roundTrips = st.roundTrips.slice(-10);
    if (st.washWinBuyers.length > 4) st.washWinBuyers = st.washWinBuyers.slice(0, 4);
  }
  if (st.firstBlockBuyers.length > 20) {
    st.firstBlockBuyers = st.firstBlockBuyers.slice(0, 20);
  }
  trimLiveBalances(st, liveCap);
  for (const p of st.pools) {
    p.quoteHuman = Math.round(p.quoteHuman * 1e6) / 1e6;
  }
}

/** Strips default/empty top-level fields before JSON persistence while preserving all C1.1 pool fields. */
function serializeState(st: WatchedTokenState): string {
  const out: Record<string, unknown> = {
    supply: st.supply,
    pools: st.pools.map(serializePool),
    peakQuote: Math.round(st.peakQuote * 1e6) / 1e6,
    lastLogBlock: st.lastLogBlock,
    lastLogIndex: st.lastLogIndex,
  };
  if (st.decimals !== 18) out.decimals = st.decimals;
  if (st.firstBlockBuyers.length) out.firstBlockBuyers = st.firstBlockBuyers;
  if (Object.keys(st.liveBalances).length) out.liveBalances = st.liveBalances;
  if (st.lowAlertQuote !== null) out.lowAlertQuote = Math.round(st.lowAlertQuote * 1e6) / 1e6;
  if (st.rearmSinceTs !== null) out.rearmSinceTs = st.rearmSinceTs;
  if (st.peakTick !== null) out.peakTick = st.peakTick;
  if (st.hadTrades) out.hadTrades = true;
  if (st.diedFired) out.diedFired = true;
  if (st.creatorSells.length) out.creatorSells = st.creatorSells;
  if (Object.keys(st.top10Sells).length) out.top10Sells = st.top10Sells;
  if (st.sniperSells.length) out.sniperSells = st.sniperSells;
  if (st.lastSniperDumpAt !== null) out.lastSniperDumpAt = st.lastSniperDumpAt;
  if (Object.keys(st.recentBuys).length) out.recentBuys = st.recentBuys;
  if (st.roundTrips.length) out.roundTrips = st.roundTrips;
  if (st.washWinStartTs !== null) {
    out.washWinStartTs = st.washWinStartTs;
    out.washWinStartPrice = st.washWinStartPrice;
    out.washWinSwaps = st.washWinSwaps;
    if (st.washWinBuyers.length) out.washWinBuyers = st.washWinBuyers;
  }
  if (st.lastWashAt !== null) out.lastWashAt = st.lastWashAt;
  if (st.gapStopped) out.gapStopped = st.gapStopped;
  if (st.dataStopped) out.dataStopped = st.dataStopped;
  if (st.creator1hSoldWei && st.creator1hSoldWei !== '0') {
    out.creator1hSoldWei = st.creator1hSoldWei;
    out.creator1hSoldPct = Math.round(st.creator1hSoldPct * 1000) / 1000;
  }
  if (st.creator1hTxHashes.length) out.creator1hTxHashes = st.creator1hTxHashes.slice(0, 20);
  if (st.creator1hForcedFired) out.creator1hForcedFired = true;
  if (st.creator1hRescoreNeeded) out.creator1hRescoreNeeded = true;
  return JSON.stringify(out);
}

/** Compact post-24h state containing ONLY first-hour creator dump fields (drops pools/balances/wash buffers). */
export function compactPost24hForcedState(st: Pick<WatchedTokenState, 'creator1hSoldWei' | 'creator1hSoldPct' | 'creator1hTxHashes' | 'creator1hForcedFired' | 'creator1hRescoreNeeded'>): string {
  const out: Record<string, unknown> = {
    creator1hSoldWei: st.creator1hSoldWei || '0',
    creator1hSoldPct: Math.round((st.creator1hSoldPct || 0) * 1000) / 1000,
    creator1hTxHashes: (st.creator1hTxHashes ?? []).slice(0, 20),
    creator1hForcedFired: true,
  };
  if (st.creator1hRescoreNeeded) out.creator1hRescoreNeeded = true;
  return JSON.stringify(out);
}

export function createWatch24(opts: Watch24Opts) {
  const intervalMs = opts.intervalMs ?? 15_000;
  const maxSpan = opts.maxSpan ?? 2_000;
  const maxRangeFailMs = opts.maxRangeFailMs ?? DEFAULT_MAX_RANGE_FAIL_MS;
  const maxCatchupBlocks = opts.maxCatchupBlocks ?? DEFAULT_MAX_CATCHUP_BLOCKS;
  const liveCap = opts.liveBalancesCap ?? LIVE_BALANCES_CAP;
  const recentCap = opts.recentBuysCap ?? RECENT_BUYS_CAP;
  const now = opts.now ?? Date.now;
  const headFn = opts.head ?? chainHead;
  const getLogsRaw = opts.getLogs ?? (async (f) =>
    rpc<RpcLog[]>('eth_getLogs', [{
      address: f.address,
      topics: f.topics,
      fromBlock: hex(f.fromBlock),
      toBlock: hex(f.toBlock),
    }], { timeoutMs: 12_000, retries: 2 }));
  const blockTsFn = opts.blockTs ?? blockTimestamp;

  // Bounded caches for VERIFIED contract checks and VERIFIED tx.from lookups (never cache failed reads — P2)
  const codeCache = new Map<string, boolean>();
  const txFromCache = new Map<string, string>();
  let cachedHypeUsd: { price: number; at: number } | null = null;

  const isContractFn = async (addr: string): Promise<boolean> => {
    const a = addr.toLowerCase();
    if (a === ZERO_ADDR || BURN_SET.has(a)) return true;
    if (KNOWN_CONTRACTS.has(a)) return true;
    const hit = codeCache.get(a);
    if (hit !== undefined) return hit;
    // P2: Do NOT swallow RPC errors or cache false on failure — throw so the range is retried.
    const res = opts.isContract
      ? await opts.isContract(a)
      : !isWalletCode(await getCode(a));
    if (codeCache.size > 10_000) codeCache.clear();
    codeCache.set(a, res);
    return res;
  };

  const txFromFn = async (txHash: string): Promise<string> => {
    const h = txHash.toLowerCase();
    const hit = txFromCache.get(h);
    if (hit !== undefined) return hit;
    // P2: Do NOT swallow RPC errors or cache null — throw so the range is retried.
    let from: string | null;
    if (opts.txFrom) {
      from = await opts.txFrom(h);
    } else {
      const tx = await rpc<{ from?: string } | null>('eth_getTransactionByHash', [h], { timeoutMs: 8_000, retries: 1 });
      from = tx?.from ? tx.from.toLowerCase() : null;
    }
    if (!from) {
      throw new RpcError(`eth_getTransactionByHash returned null for ${h}`, 'network');
    }
    const clean = from.toLowerCase();
    if (txFromCache.size > 5_000) txFromCache.clear();
    txFromCache.set(h, clean);
    return clean;
  };

  const getHypeUsd = async (): Promise<number> => {
    const nowMs = now();
    if (cachedHypeUsd && nowMs - cachedHypeUsd.at < 60_000) return cachedHypeUsd.price;
    if (opts.hypePriceUsd) {
      const p = await opts.hypePriceUsd();
      if (p !== null && Number.isFinite(p) && p > 0) {
        cachedHypeUsd = { price: p, at: nowMs };
        return p;
      }
    } else {
      const info = await hypeUsdPrice();
      if (info && Number.isFinite(info.price) && info.price > 0) {
        cachedHypeUsd = { price: info.price, at: nowMs };
        return info.price;
      }
    }
    // P3: Never invent a fallback price (like 60). If we have a recent real price (< 10 min), reuse it; otherwise fail & retry.
    if (cachedHypeUsd && nowMs - cachedHypeUsd.at < 600_000) return cachedHypeUsd.price;
    throw new RpcError('HYPE USD price unavailable', 'network');
  };

  const watched = new Map<string, WatchedTokenMem>();
  const poolIndex = new Map<string, string>(); // `${poolManager}:${poolId}` -> token address
  const stoppedDataTokens = new Map<string, { reason: string; field: string | null; code: string; stoppedAt: number }>();

  let initialized = false;
  let startedAt: number | null = null;
  let firstBlock: number | null = null;
  let lastBlock: number | null = null;
  let pendingRange: { from: number; to: number } | null = null;
  let rangeFirstFailMs: number | null = null;
  let rangeHeadWorkedDuringFail = false;
  let lastHead = 0;
  let lastHeadTs = 0;
  let lastProcessedBlockTs = 0;
  let lastSuccessTs = 0;
  let lastSuccessWallSec = 0;
  let yieldStartMs: number | null = null;
  let consecutiveFailures = 0;
  let wasDegraded = false;
  let lastError: string | null = null;
  let ticks = 0;
  let eventsEmitted = 0;
  let stateWrites = 0;
  let stateWriteBytes = 0;
  const eventsByType: Record<TokenEventType, number> = {
    creator_sell: 0,
    top10_sell: 0,
    sniper_dump: 0,
    liquidity_drop: 0,
    fee_change: 0,
    wash_pattern: 0,
    died: 0,
  };

  let running = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlightTick = false;

  // L45.5: Serialize registerLaunch, enrichFromReport, and tick so concurrent state updates are never overwritten by w.state = draft.
  let opChain: Promise<void> = Promise.resolve();
  function runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = opChain.then(fn, fn);
    opChain = next.then(() => undefined, () => undefined);
    return next;
  }

  const indexTokenPools = (w: WatchedTokenMem) => {
    for (const p of w.state.pools) {
      poolIndex.set(`${p.poolManager}:${p.poolId}`, w.token);
    }
  };

  const removeTokenFromIndex = (w: WatchedTokenMem) => {
    for (const p of w.state.pools) {
      const k = `${p.poolManager}:${p.poolId}`;
      if (poolIndex.get(k) === w.token) poolIndex.delete(k);
    }
  };

  const toRow = (w: WatchedTokenMem, refTs: number | null = null): WatchedTokenRow => {
    pruneTransientState(w.state, refTs, liveCap, recentCap, w.createdAt);
    const stateJson = serializeState(w.state);
    return {
      token: w.token,
      symbol: w.symbol,
      launchpad: w.launchpad,
      creator: w.creator,
      createdBlock: w.createdBlock,
      createdAt: w.createdAt,
      watchUntil: w.watchUntil,
      watchedFromLaunch: w.watchedFromLaunch,
      stateJson,
      updatedAt: Math.floor(now() / 1000),
    };
  };

  const persistWatchedToken = async (w: WatchedTokenMem, refTs: number | null = null): Promise<void> => {
    if (!opts.store.putWatchedToken) return;
    const row = toRow(w, refTs);
    await opts.store.putWatchedToken(row); // P10: never swallow DB write errors
    stateWrites++;
    stateWriteBytes += Buffer.byteLength(row.stateJson, 'utf8');
  };

  /**
   * C3.0 #2: When Postgres refuses a single token's row (SQLSTATE class 22 or 23), set ONLY that token aside,
   * log it with token + code + field, persist a clean "watch stopped" marker when possible, and let every other
   * token in the range continue uninterrupted.
   */
  const quarantineBadToken = async (w: WatchedTokenMem, err: unknown): Promise<void> => {
    const code = String((err as { code?: unknown })?.code ?? '22000');
    const field = pgErrorField(err);
    const reason = String((err as Error)?.message ?? err).slice(0, 160);
    const stoppedAt = Math.floor(now() / 1000);
    const info = { reason, field, code, stoppedAt };
    if (stoppedDataTokens.size > 2_000) {
      const oldest = stoppedDataTokens.keys().next().value;
      if (oldest !== undefined) stoppedDataTokens.delete(oldest);
    }
    stoppedDataTokens.set(w.token, info);
    removeTokenFromIndex(w);
    watched.delete(w.token);
    opts.onTokenDataError?.({ token: w.token, code, field, reason });
    if (opts.store.putWatchedToken) {
      const safeBlock = Number.isFinite(w.createdBlock) && w.createdBlock >= 0 ? Math.trunc(w.createdBlock) : 0;
      const safeCreated = Number.isFinite(w.createdAt) && w.createdAt > 0 ? Math.floor(w.createdAt) : stoppedAt;
      const safeState = JSON.stringify({ dataStopped: info });
      await opts.store
        .putWatchedToken({
          token: w.token,
          symbol: short(w.token),
          launchpad: w.launchpad,
          creator: w.creator,
          createdBlock: safeBlock,
          createdAt: safeCreated,
          watchUntil: Math.min(safeCreated + WATCH_WINDOW_SEC, stoppedAt),
          watchedFromLaunch: w.watchedFromLaunch,
          stateJson: safeState,
          updatedAt: stoppedAt,
        })
        .catch(() => {});
    }
  };

  /** Splits eth_getLogs ranges on -32005 (10,000-log limit) down to single blocks. Never skips a failed range. */
  async function fetchLogsSplit(
    address: string | string[],
    topics: (string | string[] | null)[],
    fromBlock: number,
    toBlock: number,
  ): Promise<RpcLog[]> {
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
  }

  async function init(): Promise<void> {
    const nowSec = Math.floor(now() / 1000);
    // P10: Never swallow DB errors on startup — let caller retry instead of silently continuing with empty state.
    const storedSince = await opts.store.getState('watch24_since');
    if (storedSince !== null && storedSince > 0) {
      startedAt = storedSince;
    } else {
      startedAt = nowSec;
      await opts.store.setState('watch24_since', startedAt);
    }

    const storedBlock = await opts.store.getState('watch24_last_block');
    if (storedBlock !== null && storedBlock > 0) lastBlock = storedBlock;

    const storedFirst = await opts.store.getState('watch24_first_block');
    if (storedFirst !== null && storedFirst > 0) {
      firstBlock = storedFirst;
    } else if (lastBlock !== null) {
      firstBlock = lastBlock + 1;
      await opts.store.setState('watch24_first_block', firstBlock);
    }

    if (opts.store.listActiveWatchedTokens) {
      const rows = await opts.store.listActiveWatchedTokens(nowSec);
      for (const r of rows) {
        const tok = r.token.toLowerCase();
        if (watched.has(tok)) continue;
        try {
          const parsed = hydrateState(JSON.parse(r.stateJson) as Record<string, unknown>, r.token);
          if (parsed.gapStopped || parsed.dataStopped) continue; // L45.3 + C3.0: never resume stopped tokens
          const mem: WatchedTokenMem = {
            token: tok,
            symbol: r.symbol,
            launchpad: r.launchpad,
            creator: r.creator ? r.creator.toLowerCase() : null,
            createdBlock: r.createdBlock,
            createdAt: r.createdAt,
            watchUntil: r.watchUntil,
            watchedFromLaunch: r.watchedFromLaunch,
            state: parsed,
            dirty: false,
          };
          watched.set(mem.token, mem);
          indexTokenPools(mem);
        } catch { /* skip malformed state */ }
      }
    }

    if (lastSuccessWallSec === 0) lastSuccessWallSec = nowSec;
    initialized = true;
  }

  async function registerLaunchInner(input: RegisterLaunchInput): Promise<void> {
    const tok = input.token.toLowerCase();
    if (stoppedDataTokens.has(tok)) return;
    const nowSec = Math.floor(now() / 1000);
    const createdAt = Math.floor(input.timestamp);
    const watchUntil = createdAt + WATCH_WINDOW_SEC;
    if (watchUntil < nowSec) return;
    const existing = watched.get(tok);
    if (existing) {
      if (input.symbol && input.symbol !== short(tok) && existing.symbol !== input.symbol) { existing.symbol = input.symbol; existing.dirty = true; }
      if (input.creator && (!existing.creator || existing.creator !== input.creator.toLowerCase())) {
        existing.creator = input.creator.toLowerCase();
        existing.dirty = true;
      }
      if (input.supply && input.supply !== existing.state.supply) { existing.state.supply = input.supply; existing.dirty = true; }
      if (input.firstBlockBuyers?.length) {
        const s = new Set([...existing.state.firstBlockBuyers, ...input.firstBlockBuyers.map((a) => a.toLowerCase())]);
        existing.state.firstBlockBuyers = [...s].slice(0, 20);
        existing.dirty = true;
      }
      if (existing.dirty) {
        try {
          await persistWatchedToken(existing, createdAt);
          existing.dirty = false;
        } catch (err) {
          if (isPgDataError(err)) {
            await quarantineBadToken(existing, err);
            return;
          }
          throw err;
        }
      }
      return;
    }

    // P6: Compare creation block strictly against watch24_first_block (no -120 s fudge allowance!).
    const watchedFromLaunch =
      input.watchedFromLaunch !== undefined
        ? input.watchedFromLaunch
        : firstBlock !== null
          ? input.block >= firstBlock
          : true;
    if (!watchedFromLaunch) return;

    const primary = defaultPoolForLaunch(input);
    const sup = input.supply && BigInt(input.supply) > 0n ? input.supply : (1_000_000_000n * 10n ** 18n).toString();
    // L45.5: Mark dirty BEFORE initial save so a failed first save still retries on the next tick!
    const mem: WatchedTokenMem = {
      token: tok,
      symbol: input.symbol || short(tok),
      launchpad: input.launchpad,
      creator: input.creator ? input.creator.toLowerCase() : null,
      createdBlock: Math.trunc(input.block),
      createdAt,
      watchUntil,
      watchedFromLaunch: true,
      state: emptyState(sup, input.decimals ?? 18, primary, input.firstBlockBuyers ?? []),
      dirty: true,
    };
    watched.set(tok, mem);
    indexTokenPools(mem);
    try {
      await persistWatchedToken(mem, createdAt);
      mem.dirty = false;
    } catch (err) {
      if (isPgDataError(err)) {
        await quarantineBadToken(mem, err);
        return;
      }
      throw err;
    }
    if (mem.creator) {
      try {
        opts.onNewLaunch?.({
          token: mem.token,
          creator: mem.creator,
          block: mem.createdBlock,
          timestamp: mem.createdAt,
        });
      } catch {
        // Non-fatal: launch-read callback must never interrupt watch24 registration
      }
    }
  }

  function registerLaunch(input: RegisterLaunchInput): Promise<void> {
    return runExclusive(() => registerLaunchInner(input));
  }

  function enrichFromReport(report: ScanReport): Promise<void> {
    return runExclusive(() => enrichFromReportInner(report));
  }

  async function enrichFromReportInner(report: ScanReport): Promise<void> {
    if (!report.token || !isReportComplete(report)) return;
    const tok = report.token.address.toLowerCase();
    const w = watched.get(tok);
    if (!w) return;
    if (report.token.supply) {
      try {
        if (BigInt(report.token.supply) > 0n && report.token.supply !== w.state.supply) {
          w.state.supply = report.token.supply;
          w.dirty = true;
        }
      } catch { /* ignore */ }
    }
    if (typeof report.token.decimals === 'number' && report.token.decimals !== w.state.decimals) {
      w.state.decimals = report.token.decimals;
      w.dirty = true;
    }
    if (report.token.symbol && report.token.symbol !== w.symbol) {
      w.symbol = report.token.symbol;
      w.dirty = true;
    }
    const hc = report.checks.find((c) => c.id === 'holders') as HoldersResult | undefined;
    if (hc?.firstBlockBuyers?.length) {
      const merged = new Set([...w.state.firstBlockBuyers, ...hc.firstBlockBuyers.map((a) => a.toLowerCase())]);
      const next = [...merged].slice(0, 30);
      if (next.length !== w.state.firstBlockBuyers.length) {
        w.state.firstBlockBuyers = next;
        w.dirty = true;
      }
    }
    // P8: Never union stale scan top10 into live ranking! Only register any secondary pools discovered during scan.
    const ensurePool = (p: { poolId: string; poolManager: string; currency0: string; currency1: string }, isPrimary: boolean) => {
      const pid = p.poolId.toLowerCase();
      const pm = p.poolManager.toLowerCase();
      if (w.state.pools.some((x) => x.poolId === pid && x.poolManager === pm)) return;
      const c0 = p.currency0.toLowerCase();
      const c1 = p.currency1.toLowerCase();
      const tokenIs1 = c1 === tok;
      const quoteAddr = tokenIs1 ? c0 : c1;
      const quoteIsUsdStable = USD_STABLES.has(quoteAddr);
      w.state.pools.push({
        poolId: pid,
        poolManager: pm,
        currency0: c0,
        currency1: c1,
        tokenIs1,
        quoteDecimals: quoteIsUsdStable ? 6 : 18,
        quoteIsUsdStable,
        quoteHuman: 0,
        activeLiq: '0',
        sqrtPriceX96: '0',
        lastTick: null,
        lastFeePpm: null,
        isPrimary,
      });
      poolIndex.set(`${pm}:${pid}`, tok);
      w.dirty = true;
    };
    if (report.token.poolId && report.token.poolManager && report.token.currency0 && report.token.currency1) {
      ensurePool(
        {
          poolId: report.token.poolId,
          poolManager: report.token.poolManager,
          currency0: report.token.currency0,
          currency1: report.token.currency1,
        },
        true,
      );
    }
    for (const op of report.token.otherPools ?? []) {
      ensurePool(op, false);
    }
    if (w.dirty) {
      await persistWatchedToken(w).catch(() => {});
      w.dirty = false;
    }
  }

  function makeEvent(
    token: string,
    type: TokenEventType,
    block: number,
    txHash: string,
    logIndex: number,
    eventAt: number,
    sentence: string,
    data: Record<string, unknown>,
  ): TokenEvent {
    const th = txHash.toLowerCase();
    return {
      eventKey: `${token}:${type}:${th}:${logIndex}`,
      token,
      type,
      block,
      txHash: th,
      logIndex,
      eventAt,
      sentence,
      data,
    };
  }

  function isNonHolder(pools: WatchedPoolState[], addr: string): boolean {
    const a = addr.toLowerCase();
    if (a === ZERO_ADDR || BURN_SET.has(a) || KNOWN_CONTRACTS.has(a)) return true;
    if (pools.some((p) => p.poolManager === a)) return true;
    return false;
  }

  /** P8: Single live ranking at the exact moment of the sell (no stale scan union). */
  function liveTop10Set(st: WatchedTokenState, creator: string | null): Set<string> {
    const ranked = Object.entries(st.liveBalances)
      .map(([a, v]) => [a, BigInt(v)] as const)
      .filter(([a, v]) => v > 0n && a !== creator && !isNonHolder(st.pools, a))
      .sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : 0))
      .slice(0, 10);
    return new Set(ranked.map(([a]) => a));
  }

  function updateLiveBalance(st: WatchedTokenState, creator: string | null, wallet: string, delta: bigint) {
    const a = wallet.toLowerCase();
    if (isNonHolder(st.pools, a) || a === creator) return;
    const cur = BigInt(st.liveBalances[a] ?? '0');
    const next = cur + delta;
    if (next <= 0n) {
      delete st.liveBalances[a];
    } else {
      st.liveBalances[a] = '0x' + next.toString(16);
    }
    // L45.1: Exact same balance cap in memory and in persisted state (200 wallets, dropping <0.05% dust first)
    trimLiveBalances(st, liveCap);
  }

  /** P3: Total pool quote depth denominated in primary pool's native quote currency (HYPE, or USD for USDC pools). */
  function totalQuoteNative(st: WatchedTokenState, hypeUsd: number): { quote: number; quoteUsd: number; peakUsd: number } {
    const primaryIsUsd = st.pools[0]?.quoteIsUsdStable ?? false;
    let quote = 0;
    for (const p of st.pools) {
      if (p.quoteIsUsdStable === primaryIsUsd) {
        quote += p.quoteHuman;
      } else {
        quote += primaryIsUsd ? p.quoteHuman * hypeUsd : p.quoteHuman / hypeUsd;
      }
    }
    const quoteUsd = primaryIsUsd ? quote : quote * hypeUsd;
    const peakUsd = primaryIsUsd ? st.peakQuote : st.peakQuote * hypeUsd;
    return { quote, quoteUsd, peakUsd };
  }

  /** Pure evaluation against a draft state; pushes any candidate events into `pending` (P1, P3, P4, P13). */
  function evaluateLiquidityAndDeathDraft(
    token: string,
    st: WatchedTokenState,
    hypeUsd: number,
    block: number,
    txHash: string,
    logIndex: number,
    eventAt: number,
    optsEval: { fromModLiq?: boolean; currentTick?: number | null; tokenIs1?: boolean },
    pending: TokenEvent[],
  ) {
    const { quote: curQuote, quoteUsd: curQuoteUsd } = totalQuoteNative(st, hypeUsd);
    if (curQuote > st.peakQuote) {
      st.peakQuote = curQuote;
    }
    const primaryIsUsd = st.pools[0]?.quoteIsUsdStable ?? false;
    const peakQuoteUsd = primaryIsUsd ? st.peakQuote : st.peakQuote * hypeUsd;

    // P3 & P13: Measure peak & drop in quote currency; alert again only when 30 pts of peak below the lowest level
    // already reported; re-arm ONLY after staying >= 80% of peak continuously for 10 minutes (600 s).
    if (st.peakQuote > 0 && peakQuoteUsd >= MIN_PEAK_QUOTE_USD) {
      if (st.lowAlertQuote !== null) {
        if (curQuote >= st.peakQuote * LIQUIDITY_REARM_RATIO) {
          if (st.rearmSinceTs === null) {
            st.rearmSinceTs = eventAt;
          } else if (eventAt - st.rearmSinceTs >= LIQUIDITY_REARM_SEC) {
            st.lowAlertQuote = null;
            st.rearmSinceTs = null;
          }
        } else {
          st.rearmSinceTs = null;
        }
      }

      const dropFromPeak = Math.max(0, Math.min(1, (st.peakQuote - curQuote) / st.peakQuote));
      const shouldAlert =
        st.lowAlertQuote === null
          ? dropFromPeak >= LIQUIDITY_DROP_STEP
          : curQuote <= st.lowAlertQuote - st.peakQuote * LIQUIDITY_DROP_STEP + 1e-12;

      if (shouldAlert) {
        st.lowAlertQuote = curQuote;
        st.rearmSinceTs = null;
        const dropPct = Math.round(dropFromPeak * 100);
        const sentence = optsEval.fromModLiq
          ? `Liquidity removed without a swap: pool depth fell ${dropPct}% from peak`
          : `Pool liquidity fell ${dropPct}% from peak`;
        pending.push(
          makeEvent(token, 'liquidity_drop', block, txHash, logIndex, eventAt, sentence, {
            dropPct,
            quoteUsd: Math.round(curQuoteUsd),
            peakQuoteUsd: Math.round(peakQuoteUsd),
            viaModifyLiquidity: Boolean(optsEval.fromModLiq),
          }),
        );
      }
    }

    // Died check (traded before, >=90% price drop from peak with <$50 quote, OR active liquidity pulled to 0 leaving <$1)
    if (!st.diedFired && st.hadTrades && st.peakQuote > 0 && peakQuoteUsd >= MIN_PEAK_QUOTE_USD) {
      let dropFromPeakPct: number | null = null;
      if (st.peakTick !== null && optsEval.currentTick !== null && optsEval.currentTick !== undefined) {
        const is1 = optsEval.tokenIs1 ?? true;
        const peakP = tickToPrice(st.peakTick, is1);
        const curP = tickToPrice(optsEval.currentTick, is1);
        if (peakP > 0) dropFromPeakPct = Math.max(0, Math.min(100, (1 - curP / peakP) * 100));
      }
      const totalActiveLiq = st.pools.reduce((acc, p) => acc + BigInt(p.activeLiq || '0'), 0n);
      const diedByPrice = dropFromPeakPct !== null && dropFromPeakPct >= 90 && curQuoteUsd < 50;
      const diedByPull = Boolean(optsEval.fromModLiq) && totalActiveLiq === 0n && curQuoteUsd < 1;
      if (diedByPrice || diedByPull) {
        st.diedFired = true;
        const sentence = diedByPrice
          ? `Pool emptied: price fell ${fmtPct(dropFromPeakPct!)}% from peak with $${Math.round(curQuoteUsd)} quote left`
          : `Pool emptied: liquidity removed with $${Math.round(curQuoteUsd)} quote left`;
        pending.push(
          makeEvent(token, 'died', block, txHash, logIndex, eventAt, sentence, {
            dropFromPeakPct: dropFromPeakPct !== null ? Math.round(dropFromPeakPct * 10) / 10 : null,
            quoteUsd: Math.round(curQuoteUsd),
            peakQuoteUsd: Math.round(peakQuoteUsd),
          }),
        );
      }
    }
  }

  async function processRange(fromBlock: number, toBlock: number, headTs: number): Promise<number> {
    const nowSec = Math.max(headTs, Math.floor(now() / 1000));
    const caughtUp = lastHead > 0 ? toBlock >= lastHead : true;
    // Only evict tokens once processed block time (not wall clock during catch-up!) has passed watchUntil + 300s
    const evictClock = caughtUp ? headTs : lastProcessedBlockTs;
    if (evictClock > 0) {
      for (const [k, w] of watched) {
        if (evictClock > w.watchUntil + 300) {
          if (w.state.creator1hForcedFired && opts.store.putWatchedToken) {
            const compactJson = compactPost24hForcedState(w.state);
            await opts.store.putWatchedToken({
              token: w.token,
              symbol: w.symbol,
              launchpad: w.launchpad,
              creator: w.creator,
              createdBlock: w.createdBlock,
              createdAt: w.createdAt,
              watchUntil: w.watchUntil,
              watchedFromLaunch: w.watchedFromLaunch,
              stateJson: compactJson,
              updatedAt: nowSec,
            }).catch(() => {});
          }
          removeTokenFromIndex(w);
          watched.delete(k);
        }
      }
    }

    // 1) One shared eth_getLogs per PoolManager reading Initialize + Swap + ModifyLiquidity
    const pmLogArrays = await Promise.all(
      POOL_MANAGERS.map((pm) =>
        fetchLogsSplit(pm, [[INITIALIZE_TOPIC, SWAP_TOPIC, MODIFY_LIQUIDITY_TOPIC]], fromBlock, toBlock),
      ),
    );
    const allPmLogs = pmLogArrays
      .flat()
      .sort((a, b) => parseInt(a.blockNumber, 16) - parseInt(b.blockNumber, 16) || parseInt(a.logIndex, 16) - parseInt(b.logIndex, 16));

    const blockTsLocal = new Map<number, number>();
    let rangeMaxTs = 0;
    const getLogTs = async (l: RpcLog): Promise<number> => {
      if (l.blockTimestamp) {
        const parsed = parseInt(l.blockTimestamp, 16);
        if (Number.isFinite(parsed) && parsed > 0) {
          if (parsed > rangeMaxTs) rangeMaxTs = parsed;
          return parsed;
        }
      }
      const blk = parseInt(l.blockNumber, 16);
      const cached = blockTsLocal.get(blk);
      if (cached !== undefined) {
        if (cached > rangeMaxTs) rangeMaxTs = cached;
        return cached;
      }
      const ts = await blockTsFn(blk);
      blockTsLocal.set(blk, ts);
      if (ts > rangeMaxTs) rangeMaxTs = ts;
      return ts;
    };

    // 2) Match Initialize logs first (auto-register new launchpad launches + attach secondary pools + capture sqrtPriceX96/tick)
    const relevantLogs: { kind: 'swap' | 'modliq'; log: RpcLog; token: string; poolId: string; pm: string }[] = [];
    const swapTokens = new Set<string>();
    const swapTxSet = new Set<string>();

    for (const l of allPmLogs) {
      const t0 = l.topics[0];
      const pm = l.address.toLowerCase();
      if (t0 === INITIALIZE_TOPIC && l.topics.length >= 4) {
        const pid = l.topics[1].toLowerCase();
        const c0 = fromWord(l.topics[2]);
        const c1 = fromWord(l.topics[3]);
        const initParsed = parseInitData(l.data);
        const w = watched.get(c0) ?? watched.get(c1);
        if (w) {
          const existingPool = w.state.pools.find((p) => p.poolId === pid && p.poolManager === pm);
          if (existingPool) {
            if (existingPool.sqrtPriceX96 === '0' && initParsed.sqrtPriceX96 !== '0') {
              existingPool.sqrtPriceX96 = initParsed.sqrtPriceX96;
              existingPool.lastTick = initParsed.tick;
              if (existingPool.lastFeePpm === null && initParsed.feePpm !== null) existingPool.lastFeePpm = initParsed.feePpm;
              if (existingPool.isPrimary && w.state.peakTick === null && initParsed.tick !== null) w.state.peakTick = initParsed.tick;
              w.dirty = true;
            }
          } else {
            const tokenIs1 = c1 === w.token;
            const quoteAddr = tokenIs1 ? c0 : c1;
            const quoteIsUsdStable = USD_STABLES.has(quoteAddr);
            w.state.pools.push({
              poolId: pid,
              poolManager: pm,
              currency0: c0,
              currency1: c1,
              tokenIs1,
              quoteDecimals: quoteIsUsdStable ? 6 : 18,
              quoteIsUsdStable,
              quoteHuman: 0,
              activeLiq: '0',
              sqrtPriceX96: initParsed.sqrtPriceX96,
              lastTick: initParsed.tick,
              lastFeePpm: initParsed.feePpm,
              isPrimary: false,
            });
            poolIndex.set(`${pm}:${pid}`, w.token);
            w.dirty = true;
          }
        } else {
          const lp = launchpadOfInit(l);
          if (lp) {
            const tok = isQuoteSupported(c0) ? c1 : isQuoteSupported(c1) ? c0 : null;
            if (tok && !opts.isOwnToken?.(tok)) {
              const initBlk = parseInt(l.blockNumber, 16);
              if (firstBlock === null || initBlk >= firstBlock) {
                const initTs = await getLogTs(l);
                const creator = await txFromFn(l.transactionHash);
                await registerLaunchInner({
                  token: tok,
                  symbol: short(tok),
                  launchpad: lp,
                  creator,
                  block: initBlk,
                  timestamp: initTs,
                  poolId: pid,
                  poolManager: pm,
                  currency0: c0,
                  currency1: c1,
                  initSqrtPriceX96: initParsed.sqrtPriceX96,
                  initTick: initParsed.tick,
                  initFeePpm: initParsed.feePpm,
                  watchedFromLaunch: true,
                });
              }
            }
          }
        }
        continue;
      }
      if ((t0 === SWAP_TOPIC || t0 === MODIFY_LIQUIDITY_TOPIC) && l.topics.length >= 2) {
        const pid = l.topics[1].toLowerCase();
        const tok = poolIndex.get(`${pm}:${pid}`);
        if (!tok) continue;
        const w = watched.get(tok);
        if (!w) continue;
        if (t0 === SWAP_TOPIC) {
          relevantLogs.push({ kind: 'swap', log: l, token: tok, poolId: pid, pm });
          swapTokens.add(tok);
          swapTxSet.add(l.transactionHash.toLowerCase());
        } else {
          relevantLogs.push({ kind: 'modliq', log: l, token: tok, poolId: pid, pm });
        }
      }
    }

    if (relevantLogs.length === 0) {
      // Persist any tokens dirtied by Initialize updates using processed block time (never wall clock during catch-up)
      const rangeEndTs = caughtUp ? Math.max(rangeMaxTs, headTs) : (rangeMaxTs > 0 ? rangeMaxTs : lastProcessedBlockTs);
      const saveRefTs = rangeEndTs > 0 ? rangeEndTs : null;
      for (const w of [...watched.values()]) {
        if (w.dirty) {
          try {
            await persistWatchedToken(w, saveRefTs);
            w.dirty = false;
          } catch (err) {
            if (isPgDataError(err)) {
              await quarantineBadToken(w, err);
              continue;
            }
            throw err;
          }
        }
      }
      if (rangeEndTs > lastProcessedBlockTs) lastProcessedBlockTs = rangeEndTs;
      return 0;
    }

    // 3) Batch-fetch Transfer logs ONLY for tokens that had Swap logs in this range (plain transfers without swaps ignored!)
    const transfersByTxToken = new Map<string, { from: string; to: string; value: bigint; logIndex: number }[]>();
    if (swapTokens.size > 0) {
      const tokList = [...swapTokens];
      for (let i = 0; i < tokList.length; i += 50) {
        const slice = tokList.slice(i, i + 50);
        const trLogs = await fetchLogsSplit(slice, [TRANSFER_TOPIC], fromBlock, toBlock);
        for (const tr of trLogs) {
          const th = tr.transactionHash.toLowerCase();
          if (!swapTxSet.has(th) || tr.topics.length < 3) continue;
          const tok = tr.address.toLowerCase();
          const k = `${th}:${tok}`;
          let arr = transfersByTxToken.get(k);
          if (!arr) { arr = []; transfersByTxToken.set(k, arr); }
          arr.push({
            from: fromWord(tr.topics[1]),
            to: fromWord(tr.topics[2]),
            value: BigInt(tr.data === '0x' ? '0' : tr.data),
            logIndex: parseInt(tr.logIndex, 16),
          });
        }
      }
    }

    // P3: Require a real positive HYPE USD price before processing swaps/liquidity (never invent 60).
    const hypeUsd = await getHypeUsd();
    const beforeEmitted = eventsEmitted;
    const pendingForcedRescores: { token: string; pct: number; txHashes: string[] }[] = [];

    const recordCreatorFirstHourSell = (
      draft: WatchedTokenState,
      w: WatchedTokenMem,
      supply: bigint,
      creatorWei: bigint,
      ts: number,
      txHash: string,
    ): { token: string; pct: number; txHashes: string[] } | null => {
      if (!w.watchedFromLaunch || !w.creator || creatorWei <= 0n || supply <= 0n) return null;
      // C2.3: Count ALL creator sells in the first 60 minutes after the launch block (even <1% micro-sells)
      if (ts < w.createdAt || ts - w.createdAt > LIVE.forcedHighWindowSec) return null;
      let prev = 0n;
      try { prev = BigInt(draft.creator1hSoldWei || '0'); } catch { prev = 0n; }
      const next = prev + creatorWei;
      draft.creator1hSoldWei = next.toString();
      draft.creator1hSoldPct = Number((next * 100_000n) / supply) / 1_000;
      if (!draft.creator1hTxHashes.includes(txHash) && draft.creator1hTxHashes.length < 20) {
        draft.creator1hTxHashes.push(txHash);
      }
      if (draft.creator1hSoldPct >= LIVE.forcedHighCreator1hPct && !draft.creator1hForcedFired) {
        draft.creator1hForcedFired = true;
        draft.creator1hRescoreNeeded = true;
        return { token: w.token, pct: draft.creator1hSoldPct, txHashes: [...draft.creator1hTxHashes] };
      }
      return null;
    };

    for (const item of relevantLogs) {
      const w = watched.get(item.token);
      if (!w) continue;
      const blk = parseInt(item.log.blockNumber, 16);
      const logIdx = parseInt(item.log.logIndex, 16);
      const lastBlk = w.state.lastLogBlock ?? 0;
      const lastIdx = w.state.lastLogIndex ?? -1;
      if (blk < lastBlk || (blk === lastBlk && logIdx <= lastIdx)) {
        continue; // Already applied before rewind/retry
      }
      const txHash = item.log.transactionHash.toLowerCase();
      const ts = await getLogTs(item.log);
      if (ts > w.watchUntil) continue; // Strictly inside first 24 h

      // P1: Work on a deep clone `draft` of token state; commit ONLY after all events for this log are stored!
      const draft = structuredClone(w.state);
      const pool = draft.pools.find((p) => p.poolId === item.poolId && p.poolManager === item.pm);
      if (!pool) continue;
      const pending: TokenEvent[] = [];
      let forcedRescoreItem: { token: string; pct: number; txHashes: string[] } | null = null;

      if (item.kind === 'modliq') {
        const raw = item.log.data.replace(/^0x/, '');
        if (raw.length < 256) continue;
        const tl = Number(signed256(raw.slice(0, 64)));
        const tu = Number(signed256(raw.slice(64, 128)));
        const delta = signed256(raw.slice(128, 192));
        const prevLiq = BigInt(pool.activeLiq || '0');
        const inRange = pool.lastTick !== null && pool.lastTick >= tl && pool.lastTick < tu;
        const quoteSupported = isQuoteSupported(pool.tokenIs1 ? pool.currency0 : pool.currency1);

        if (delta > 0n) {
          if (inRange) pool.activeLiq = (prevLiq + delta).toString();
          if (pool.sqrtPriceX96 !== '0' && quoteSupported) {
            const { amount0, amount1 } = amountsInRange(delta, BigInt(pool.sqrtPriceX96), tl, tu);
            const qRaw = pool.tokenIs1 ? amount0 : amount1;
            const qHuman = qRaw / 10 ** pool.quoteDecimals;
            if (Number.isFinite(qHuman) && qHuman > 0) {
              pool.quoteHuman += qHuman;
              const { quote } = totalQuoteNative(draft, hypeUsd);
              if (quote > draft.peakQuote) draft.peakQuote = quote;
            }
          }
        } else if (delta < 0n) {
          const removed = -delta;
          if (inRange) {
            pool.activeLiq = (prevLiq > removed ? prevLiq - removed : 0n).toString();
          }
          // P4: Use position ticks + amountsInRange to measure real quote removed; out-of-range token-only removals have qHuman = 0!
          let qHuman = 0;
          if (pool.sqrtPriceX96 !== '0' && quoteSupported) {
            const { amount0, amount1 } = amountsInRange(removed, BigInt(pool.sqrtPriceX96), tl, tu);
            const qRaw = pool.tokenIs1 ? amount0 : amount1;
            const calc = qRaw / 10 ** pool.quoteDecimals;
            if (Number.isFinite(calc) && calc > 0) qHuman = calc;
          }
          if (qHuman > 0) {
            pool.quoteHuman = Math.max(0, pool.quoteHuman - qHuman);
          }
          if (qHuman > 0 || inRange) {
            evaluateLiquidityAndDeathDraft(
              w.token,
              draft,
              hypeUsd,
              blk,
              txHash,
              logIdx,
              ts,
              { fromModLiq: true, currentTick: pool.lastTick, tokenIs1: pool.tokenIs1 },
              pending,
            );
          }
        }
      } else {
        // Swap event
        const raw = item.log.data.replace(/^0x/, '');
        if (raw.length < 384) continue;
        const a0 = signed256(raw.slice(0, 64));
        const a1 = signed256(raw.slice(64, 128));
        const sqrtPriceX96 = BigInt('0x' + raw.slice(128, 192));
        const liq = BigInt('0x' + raw.slice(192, 256));
        const tick = Number(signed256(raw.slice(256, 320)));
        const feePpm = Number(BigInt('0x' + raw.slice(320, 384)));

        const tokenDelta = pool.tokenIs1 ? a1 : a0;
        const quoteDelta = pool.tokenIs1 ? a0 : a1;
        const isSell = tokenDelta < 0n;
        const tokenAbs = tokenDelta < 0n ? -tokenDelta : tokenDelta;
        const supply = BigInt(draft.supply || '0');
        const sellPct = supply > 0n ? Number((tokenAbs * 100_000n) / supply) / 1_000 : 0;

        // Resolve real seller(s) / buyer(s) BEFORE mutating/storing events (throws on RPC failure so range retries — P2)
        const swapSender = item.log.topics.length >= 3 ? fromWord(item.log.topics[2]) : null;
        const txTransfers = transfersByTxToken.get(`${txHash}:${w.token}`) ?? [];
        const { contributors: rawContributors, hops } = traceSwapContributors(txTransfers, item.pm, isSell, tokenAbs, logIdx);
        for (const h of hops) codeCache.set(h, true);

        let contributors: SwapContributor[];
        if (rawContributors.length === 0) {
          const fallback = (await txFromFn(txHash)).toLowerCase();
          contributors = [{ wallet: fallback, amount: tokenAbs }];
        } else if (rawContributors.length === 1) {
          let actor = rawContributors[0].wallet;
          const knownC = KNOWN_CONTRACTS.has(actor) || actor === ZERO_ADDR || BURN_SET.has(actor) || codeCache.get(actor) === true;
          if (knownC) {
            actor = await txFromFn(txHash);
          } else {
            const needsCodeCheck = isSell
              ? sellPct >= 0.2 || actor === w.creator || actor === swapSender
              : blk === w.createdBlock || sellPct >= 0.5 || actor === swapSender;
            if (needsCodeCheck && (await isContractFn(actor))) {
              actor = await txFromFn(txHash);
            }
          }
          contributors = [{ wallet: actor.toLowerCase(), amount: tokenAbs }];
        } else {
          contributors = rawContributors;
        }
        const actorLow = contributors[0].wallet;

        // Update pool reserves, price peak, and active liquidity on `draft`
        const quoteAddr = pool.tokenIs1 ? pool.currency0 : pool.currency1;
        if (isQuoteSupported(quoteAddr)) {
          const dqHuman = -Number(quoteDelta) / 10 ** pool.quoteDecimals;
          if (Number.isFinite(dqHuman)) {
            pool.quoteHuman = Math.max(0, pool.quoteHuman + dqHuman);
          }
        }
        pool.activeLiq = liq.toString();
        pool.sqrtPriceX96 = sqrtPriceX96.toString();
        pool.lastTick = tick;
        draft.hadTrades = true;
        if (pool.isPrimary) {
          if (draft.peakTick === null || (pool.tokenIs1 ? tick < draft.peakTick : tick > draft.peakTick)) {
            draft.peakTick = tick;
          }
        }

        // Fee change
        if (pool.lastFeePpm !== null && Math.abs(feePpm - pool.lastFeePpm) >= FEE_CHANGE_MIN_PPM) {
          const fromF = fmtFeePct(pool.lastFeePpm);
          const toF = fmtFeePct(feePpm);
          pending.push(
            makeEvent(
              w.token,
              'fee_change',
              blk,
              txHash,
              logIdx,
              ts,
              `Swap fee changed from ${fromF}% to ${toF}%`,
              { fromFeePpm: pool.lastFeePpm, toFeePpm: feePpm, fromPct: Number(fromF), toPct: Number(toF) },
            ),
          );
        }
        pool.lastFeePpm = feePpm;

        // Prune expired rolling entries on `draft` (P7, P12)
        for (const [bk, bv] of Object.entries(draft.recentBuys)) {
          if (ts - bv[0] > WASH_WINDOW_SEC) delete draft.recentBuys[bk];
        }
        draft.roundTrips = draft.roundTrips.filter((r) => ts - r[1] <= WASH_WINDOW_SEC);
        for (const [tk, list] of Object.entries(draft.top10Sells)) {
          const kept = list.filter((s) => ts - s[0] <= SPLIT_SELL_WINDOW_SEC);
          if (kept.length) draft.top10Sells[tk] = kept;
          else delete draft.top10Sells[tk];
        }

        const amtPpm = supply > 0n ? Math.max(1, Number((tokenAbs * 1_000_000n) / supply)) : 1;
        if (!isSell) {
          for (const c of contributors) {
            const cPpm = supply > 0n ? Math.max(1, Number((c.amount * 1_000_000n) / supply)) : 1;
            updateLiveBalance(draft, w.creator, c.wallet, c.amount);
            if (blk === w.createdBlock && c.wallet !== w.creator && !isNonHolder(draft.pools, c.wallet)) {
              if (!draft.firstBlockBuyers.includes(c.wallet) && draft.firstBlockBuyers.length < 20) {
                draft.firstBlockBuyers.push(c.wallet);
              }
            }
            const prevBuy = draft.recentBuys[c.wallet];
            if (prevBuy && ts - prevBuy[0] <= WASH_WINDOW_SEC) {
              draft.recentBuys[c.wallet] = [prevBuy[0], prevBuy[1] + cPpm, prevBuy[2]];
            } else {
              draft.recentBuys[c.wallet] = [ts, cPpm, 0];
            }
          }
          const rbEntries = Object.entries(draft.recentBuys);
          if (rbEntries.length > recentCap) {
            rbEntries.sort((a, b) => b[1][0] - a[1][0]);
            draft.recentBuys = Object.fromEntries(rbEntries.slice(0, recentCap));
          }
        } else if (sellPct > 0) {
          // P8: Single live top-10 ranking at the exact moment of the sell (before deducting this sell)
          const top10Now = liveTop10Set(draft, w.creator);

          if (contributors.length === 1) {
            // Single-wallet sell (direct or through a router) — exact existing C1.1 behaviour (L49.5)
            updateLiveBalance(draft, w.creator, actorLow, -tokenAbs);

            // P7: Wallet counts as round-trip ONLY if buy & sell are in same 5-min window AND cumulative sold >= 50% of bought
            const bought = draft.recentBuys[actorLow];
            if (bought && ts >= bought[0] && ts - bought[0] <= WASH_WINDOW_SEC) {
              const newSold = bought[2] + amtPpm;
              bought[2] = newSold;
              if (bought[1] > 0 && newSold * 2 >= bought[1]) {
                const idx = draft.roundTrips.findIndex((r) => r[0] === actorLow);
                if (idx >= 0) draft.roundTrips[idx] = [actorLow, bought[0], ts];
                else draft.roundTrips.push([actorLow, bought[0], ts]);
                delete draft.recentBuys[actorLow];
              }
            }

            // 1) creator_sell (rolling 60-min window > 1%) + C2.3 first-hour cumulative sum
            if (w.creator && actorLow === w.creator) {
              const hit = recordCreatorFirstHourSell(draft, w, supply, tokenAbs, ts, txHash);
              if (hit) forcedRescoreItem = hit;
              draft.creatorSells = draft.creatorSells.filter((s) => ts - s[0] <= SPLIT_SELL_WINDOW_SEC);
              const sellPctR = Math.round(sellPct * 100) / 100;
              draft.creatorSells.push([ts, sellPctR]);
              const cumPct = draft.creatorSells.reduce((acc, s) => acc + s[1], 0);
              if (cumPct > SELL_THRESHOLD_PCT) {
                const count = draft.creatorSells.length;
                const sentence = count === 1
                  ? `Creator sold ${fmtPct(cumPct)}% of supply`
                  : `Creator sold ${fmtPct(cumPct)}% of supply across ${count} sells`;
                pending.push(
                  makeEvent(w.token, 'creator_sell', blk, txHash, logIdx, ts, sentence, {
                    pct: Math.round(cumPct * 100) / 100,
                    sells: count,
                    windowSec: SPLIT_SELL_WINDOW_SEC,
                    seller: actorLow,
                  }),
                );
                draft.creatorSells = [];
              }
            } else if (top10Now.has(actorLow)) {
              // 2) top10_sell (rolling 60-min window > 1%)
              const list = (draft.top10Sells[actorLow] ?? []).filter((s) => ts - s[0] <= SPLIT_SELL_WINDOW_SEC);
              const sellPctR = Math.round(sellPct * 100) / 100;
              list.push([ts, sellPctR]);
              const cumPct = list.reduce((acc, s) => acc + s[1], 0);
              if (cumPct > SELL_THRESHOLD_PCT) {
                const count = list.length;
                const sentence = count === 1
                  ? `Top-10 holder ${short(actorLow)} sold ${fmtPct(cumPct)}% of supply`
                  : `Top-10 holder ${short(actorLow)} sold ${fmtPct(cumPct)}% of supply across ${count} sells`;
                pending.push(
                  makeEvent(w.token, 'top10_sell', blk, txHash, logIdx, ts, sentence, {
                    pct: Math.round(cumPct * 100) / 100,
                    sells: count,
                    windowSec: SPLIT_SELL_WINDOW_SEC,
                    seller: actorLow,
                  }),
                );
                delete draft.top10Sells[actorLow];
              } else {
                draft.top10Sells[actorLow] = list;
              }
            }

            // 3) sniper_dump (>= 3 distinct launch-block buyers selling within 2 min)
            if (draft.firstBlockBuyers.includes(actorLow) && actorLow !== w.creator) {
              draft.sniperSells = draft.sniperSells.filter((s) => ts - s[1] <= SNIPER_DUMP_WINDOW_SEC);
              draft.sniperSells.push([actorLow, ts, sellPct]);
              const distinct = new Set(draft.sniperSells.map((s) => s[0]));
              const cooled = draft.lastSniperDumpAt === null || ts - draft.lastSniperDumpAt >= 300;
              if (distinct.size >= 3 && cooled) {
                const totalPct = draft.sniperSells.reduce((acc, s) => acc + s[2], 0);
                pending.push(
                  makeEvent(
                    w.token,
                    'sniper_dump',
                    blk,
                    txHash,
                    logIdx,
                    ts,
                    `${distinct.size} launch-block buyers sold ${fmtPct(totalPct)}% of supply within 2 min`,
                    { wallets: distinct.size, pct: Math.round(totalPct * 100) / 100 },
                  ),
                );
                draft.lastSniperDumpAt = ts;
                draft.sniperSells = [];
              }
            }
          } else {
            // Multi-wallet sell in one transaction (L49.1–4): credit every wallet strictly with its own transfer amount
            const totalAmt = contributors.reduce((acc, c) => acc + c.amount, 0n);
            const totalPct = supply > 0n ? Number((totalAmt * 100_000n) / supply) / 1_000 : 0;
            let anyTop10 = false;
            let creatorOwnAmt = 0n;
            let anySniper = false;

            for (const c of contributors) {
              const ownPct = supply > 0n ? Number((c.amount * 100_000n) / supply) / 1_000 : 0;
              const ownPpm = supply > 0n ? Math.max(1, Number((c.amount * 1_000_000n) / supply)) : 1;
              if (top10Now.has(c.wallet)) anyTop10 = true;
              if (w.creator && c.wallet === w.creator) creatorOwnAmt += c.amount;

              // Lower each wallet's live balance by its OWN sold amount
              updateLiveBalance(draft, w.creator, c.wallet, -c.amount);

              // Round-trip check using this wallet's own sold amount
              const bought = draft.recentBuys[c.wallet];
              if (bought && ts >= bought[0] && ts - bought[0] <= WASH_WINDOW_SEC) {
                const newSold = bought[2] + ownPpm;
                bought[2] = newSold;
                if (bought[1] > 0 && newSold * 2 >= bought[1]) {
                  const idx = draft.roundTrips.findIndex((r) => r[0] === c.wallet);
                  if (idx >= 0) draft.roundTrips[idx] = [c.wallet, bought[0], ts];
                  else draft.roundTrips.push([c.wallet, bought[0], ts]);
                  delete draft.recentBuys[c.wallet];
                }
              }

              // Launch-block buyer sell using this wallet's own sold amount
              if (draft.firstBlockBuyers.includes(c.wallet) && c.wallet !== w.creator && ownPct > 0) {
                draft.sniperSells = draft.sniperSells.filter((s) => ts - s[1] <= SNIPER_DUMP_WINDOW_SEC);
                draft.sniperSells.push([c.wallet, ts, ownPct]);
                anySniper = true;
              }
            }

            // 1) creator_sell using ONLY creator's own amount, next to the multi-wallet row (L49.3) + C2.3 first-hour cumulative sum
            if (w.creator && creatorOwnAmt > 0n) {
              const hit = recordCreatorFirstHourSell(draft, w, supply, creatorOwnAmt, ts, txHash);
              if (hit) forcedRescoreItem = hit;
              const creatorOwnPct = supply > 0n ? Number((creatorOwnAmt * 100_000n) / supply) / 1_000 : 0;
              if (creatorOwnPct > 0) {
                draft.creatorSells = draft.creatorSells.filter((s) => ts - s[0] <= SPLIT_SELL_WINDOW_SEC);
                const ownPctR = Math.round(creatorOwnPct * 100) / 100;
                draft.creatorSells.push([ts, ownPctR]);
                const cumPct = draft.creatorSells.reduce((acc, s) => acc + s[1], 0);
                if (cumPct > SELL_THRESHOLD_PCT) {
                  const count = draft.creatorSells.length;
                  const sentence = count === 1
                    ? `Creator sold ${fmtPct(cumPct)}% of supply`
                    : `Creator sold ${fmtPct(cumPct)}% of supply across ${count} sells`;
                  pending.push(
                    makeEvent(w.token, 'creator_sell', blk, txHash, logIdx, ts, sentence, {
                      pct: Math.round(cumPct * 100) / 100,
                      sells: count,
                      windowSec: SPLIT_SELL_WINDOW_SEC,
                      seller: w.creator,
                    }),
                  );
                  draft.creatorSells = [];
                }
              }
            }

            // 2) One multi-wallet top10_sell row if any contributor is top-10 OR total >= 1% of supply (L49.2)
            if (totalPct >= 0.05 && (anyTop10 || totalPct >= SELL_THRESHOLD_PCT)) {
              pending.push(
                makeEvent(
                  w.token,
                  'top10_sell',
                  blk,
                  txHash,
                  logIdx,
                  ts,
                  `${contributors.length} wallets sold ${fmtPct(totalPct)}% of supply in one transaction`,
                  {
                    wallets: contributors.length,
                    pct: Math.round(totalPct * 100) / 100,
                    sells: 1,
                  },
                ),
              );
            }

            // 3) sniper_dump evaluated once after recording all launch-block contributors in this tx (L49.4)
            if (anySniper) {
              const distinct = new Set(draft.sniperSells.map((s) => s[0]));
              const cooled = draft.lastSniperDumpAt === null || ts - draft.lastSniperDumpAt >= 300;
              if (distinct.size >= 3 && cooled) {
                const sniperTotalPct = draft.sniperSells.reduce((acc, s) => acc + s[2], 0);
                pending.push(
                  makeEvent(
                    w.token,
                    'sniper_dump',
                    blk,
                    txHash,
                    logIdx,
                    ts,
                    `${distinct.size} launch-block buyers sold ${fmtPct(sniperTotalPct)}% of supply within 2 min`,
                    { wallets: distinct.size, pct: Math.round(sniperTotalPct * 100) / 100 },
                  ),
                );
                draft.lastSniperDumpAt = ts;
                draft.sniperSells = [];
              }
            }
          }
        } else if (tokenAbs > 0n && w.creator) {
          // Dust sells (sellPct === 0) count ONLY toward the C2.3 first-hour creator sum — never wash/round-trips/top10/snipers.
          if (contributors.length === 1) {
            if (actorLow === w.creator) {
              const hit = recordCreatorFirstHourSell(draft, w, supply, tokenAbs, ts, txHash);
              if (hit) forcedRescoreItem = hit;
            }
          } else {
            let creatorOwnAmt = 0n;
            for (const c of contributors) {
              if (c.wallet === w.creator) creatorOwnAmt += c.amount;
            }
            if (creatorOwnAmt > 0n) {
              const hit = recordCreatorFirstHourSell(draft, w, supply, creatorOwnAmt, ts, txHash);
              if (hit) forcedRescoreItem = hit;
            }
          }
        }

        // 4) wash_pattern (all >= 10 round-trip buys & sells in ONE 5-min window with >=50% sell-back, OR price >= +50% over >=20 swaps with <=3 buyers)
        const curPrice = tickToPrice(tick, pool.tokenIs1);
        if (draft.washWinStartTs === null || ts - draft.washWinStartTs > 900) {
          draft.washWinStartTs = ts;
          draft.washWinStartPrice = curPrice;
          draft.washWinSwaps = 1;
          draft.washWinBuyers = !isSell ? contributors.map((c) => c.wallet).slice(0, 4) : [];
        } else {
          draft.washWinSwaps++;
          if (!isSell) {
            for (const c of contributors) {
              if (!draft.washWinBuyers.includes(c.wallet) && draft.washWinBuyers.length < 4) {
                draft.washWinBuyers.push(c.wallet);
              }
            }
          }
        }
        const washCooled = draft.lastWashAt === null || ts - draft.lastWashAt >= WASH_COOLDOWN_SEC;
        if (washCooled) {
          if (draft.roundTrips.length >= 10) {
            const n = draft.roundTrips.length;
            pending.push(
              makeEvent(
                w.token,
                'wash_pattern',
                blk,
                txHash,
                logIdx,
                ts,
                `Circular trading pattern: ${n} wallets bought and sold back within 5 min`,
                { roundTripWallets: n },
              ),
            );
            draft.lastWashAt = ts;
            draft.roundTrips = [];
          } else if (
            draft.washWinSwaps >= 20 &&
            draft.washWinStartPrice !== null &&
            draft.washWinStartPrice > 0 &&
            curPrice >= draft.washWinStartPrice * 1.5 &&
            draft.washWinBuyers.length <= 3
          ) {
            const risePct = Math.round(((curPrice - draft.washWinStartPrice) / draft.washWinStartPrice) * 100);
            pending.push(
              makeEvent(
                w.token,
                'wash_pattern',
                blk,
                txHash,
                logIdx,
                ts,
                `Price rose ${risePct}% across ${draft.washWinSwaps} swaps with ${draft.washWinBuyers.length} unique buyers`,
                { risePct, swaps: draft.washWinSwaps, uniqueBuyers: draft.washWinBuyers.length },
              ),
            );
            draft.lastWashAt = ts;
          }
        }

        // 5) liquidity_drop & 6) died
        evaluateLiquidityAndDeathDraft(
          w.token,
          draft,
          hypeUsd,
          blk,
          txHash,
          logIdx,
          ts,
          { fromModLiq: false, currentTick: tick, tokenIs1: pool.tokenIs1 },
          pending,
        );
      }

      // P1: Store ALL events for this log BEFORE committing `draft` to `w.state`!
      // If a connection/timeout DB error happens, `w.state` stays untouched so retrying the range never doubles state.
      // C3.0 #2: If Postgres refuses this token's row (class 22/23), set ONLY this token aside and continue with others.
      const insertedEvents: TokenEvent[] = [];
      let quarantinedHere = false;
      for (const ev of pending) {
        try {
          const inserted = opts.store.putTokenEvent ? await opts.store.putTokenEvent(ev) : true;
          if (inserted) insertedEvents.push(ev);
        } catch (err) {
          if (isPgDataError(err)) {
            await quarantineBadToken(w, err);
            quarantinedHere = true;
            break;
          }
          throw err;
        }
      }
      if (quarantinedHere) continue;
      draft.lastLogBlock = blk;
      draft.lastLogIndex = logIdx;
      w.state = draft;
      w.dirty = true;
      if (forcedRescoreItem) pendingForcedRescores.push(forcedRescoreItem);
      for (const ev of insertedEvents) {
        eventsEmitted++;
        eventsByType[ev.type]++;
        opts.onEvent?.(ev, { symbol: w.symbol, creator: w.creator });
      }
    }

    // P10 + Fix 4 + C3.0 #2: Persist ALL dirty token states using processed block time (NEVER wall clock during catch-up!)
    // Isolate any single token refused by Postgres (class 22/23); let connection/timeout errors abort and retry the range.
    const rangeEndTs = caughtUp ? Math.max(rangeMaxTs, headTs) : (rangeMaxTs > 0 ? rangeMaxTs : lastProcessedBlockTs);
    const saveRefTs = rangeEndTs > 0 ? rangeEndTs : null;
    for (const w of [...watched.values()]) {
      if (w.dirty) {
        try {
          await persistWatchedToken(w, saveRefTs);
          w.dirty = false;
        } catch (err) {
          if (isPgDataError(err)) {
            await quarantineBadToken(w, err);
            continue;
          }
          throw err;
        }
      }
    }
    if (rangeEndTs > lastProcessedBlockTs) lastProcessedBlockTs = rangeEndTs;

    // C2.3: Fire one-time forced-HIGH re-score callbacks AFTER state is persisted so re-scores read exact creator1h data
    for (const item of pendingForcedRescores) {
      opts.onCreatorFirstHourDump?.(item);
    }

    return eventsEmitted - beforeEmitted;
  }

  async function recordGap(fromBlock: number, toBlock: number, reason: string): Promise<void> {
    const gap: WatchGap = { fromBlock, toBlock, reason, recordedAt: Math.floor(now() / 1000) };
    await opts.store.recordWatchGap?.(gap);
  }

  /** L45.3: Record a gap and immediately end watching for every token alive during [fromBlock..toBlock] so stale numbers never emit events. */
  async function recordGapAndStopAffected(fromBlock: number, toBlock: number, reason: string): Promise<void> {
    await recordGap(fromBlock, toBlock, reason);
    const stopAtSec = Math.floor(now() / 1000);
    for (const [tok, w] of [...watched.entries()]) {
      if (w.createdBlock <= toBlock) {
        w.state.gapStopped = { fromBlock, toBlock, reason };
        w.watchUntil = Math.min(w.watchUntil, stopAtSec);
        w.dirty = true;
        await persistWatchedToken(w, null).catch(() => {});
        w.dirty = false;
        removeTokenFromIndex(w);
        watched.delete(tok);
      }
    }
  }

  function tick(): Promise<boolean> {
    if (inFlightTick) return Promise.resolve(false);
    inFlightTick = true;
    return runExclusive(async () => {
      const t0 = now();
      let headWorkedThisTick = false;
      try {
        return await runWithRpcPriority('watch24', async () => {
          if (!initialized) {
            await init();
          }
          const h = await headFn();
          headWorkedThisTick = true;
          lastHead = h.head;
          lastHeadTs = h.ts;
          const nowWallSec = Math.floor(now() / 1000);

          // First start with no stored cursor: start from head (store watch24_first_block = head + 1 — P6)
          if (lastBlock === null) {
            lastBlock = h.head;
            if (firstBlock === null) {
              firstBlock = h.head + 1;
              await opts.store.setState('watch24_first_block', firstBlock);
            }
            await opts.store.setState('watch24_last_block', lastBlock);
            lastSuccessTs = h.ts;
            lastSuccessWallSec = nowWallSec;
            consecutiveFailures = 0;
            lastError = null;
            evaluateDegraded();
            return false;
          }

          // P11 + L45.3: If offline downtime exceeded maxCatchupBlocks, record the missed gap and end affected tokens before resuming
          if (!pendingRange && h.head - lastBlock > maxCatchupBlocks) {
            const skipTo = h.head - maxCatchupBlocks;
            await recordGapAndStopAffected(lastBlock + 1, skipTo, 'offline gap exceeded catch-up window');
            lastBlock = skipTo;
            await opts.store.setState('watch24_last_block', lastBlock);
          }

          let from: number;
          let to: number;
          if (pendingRange) {
            from = pendingRange.from;
            to = pendingRange.to;
            // Head read worked while retrying this pendingRange
            rangeHeadWorkedDuringFail = true;
          } else {
            from = lastBlock + 1;
            if (from > h.head) {
              lastSuccessTs = h.ts;
              lastSuccessWallSec = nowWallSec;
              consecutiveFailures = 0;
              lastError = null;
              evaluateDegraded();
              return false;
            }
            to = Math.min(h.head, from + maxSpan - 1);
            pendingRange = { from, to };
            rangeFirstFailMs = null;
            rangeHeadWorkedDuringFail = false;
          }

          const emittedHere = await processRange(from, to, h.ts);
          pendingRange = null;
          rangeFirstFailMs = null;
          rangeHeadWorkedDuringFail = false;
          lastBlock = Math.max(lastBlock, to);
          await opts.store.setState('watch24_last_block', lastBlock); // P10: never swallow cursor save failure
          lastSuccessTs = h.ts;
          lastSuccessWallSec = Math.floor(now() / 1000);
          consecutiveFailures = 0;
          lastError = null;
          ticks++;
          evaluateDegraded();
          opts.onTick?.({ from, to, head: h.head, watching: watched.size, events: emittedHere, ms: now() - t0 });
          return lastBlock < h.head;
        });
      } catch (e) {
        consecutiveFailures++;
        lastError = String((e as Error)?.message ?? e).slice(0, 180);
        opts.onError?.(e);
        evaluateDegraded();
        // L45.2 & L45.3: Abandon a range ONLY when BOTH are true:
        // (1) the same range has failed for >= 60 min (maxRangeFailMs), AND
        // (2) the head read actually worked in that time (never throw away blocks during a node outage!).
        if (pendingRange && headWorkedThisTick) {
          rangeHeadWorkedDuringFail = true;
          const nowMs = now();
          if (rangeFirstFailMs === null) {
            rangeFirstFailMs = nowMs;
          } else if (rangeHeadWorkedDuringFail && nowMs - rangeFirstFailMs >= maxRangeFailMs) {
            const abandoned = pendingRange;
            try {
              await recordGapAndStopAffected(abandoned.from, abandoned.to, lastError || 'range failed for 60 min');
              pendingRange = null;
              rangeFirstFailMs = null;
              rangeHeadWorkedDuringFail = false;
              lastBlock = Math.max(lastBlock ?? 0, abandoned.to);
              await opts.store.setState('watch24_last_block', lastBlock);
              return lastBlock < lastHead;
            } catch {
              // If DB is also down, keep pendingRange and rethrow
            }
          }
        }
        throw e;
      } finally {
        inFlightTick = false;
      }
    });
  }

  async function loop() {
    if (!running) return;
    // P9: Measure lag against the real wall clock and force a tick after at most 30 s even if visitor scans stay busy
    const nowMs = now();
    const nowSec = Math.floor(nowMs / 1000);
    const wallLagSec = lastSuccessWallSec > 0 ? Math.max(0, nowSec - lastSuccessWallSec) : 0;
    if (opts.isUserBusy?.()) {
      if (yieldStartMs === null) yieldStartMs = nowMs;
      if (wallLagSec < 30 && nowMs - yieldStartMs < 30_000) {
        timer = setTimeout(() => void loop(), 2_000);
        if (typeof timer.unref === 'function') timer.unref();
        return;
      }
      yieldStartMs = null;
    } else {
      yieldStartMs = null;
    }

    let more = false;
    try {
      more = await tick();
    } catch { /* error already reported via onError; pendingRange / init will be retried */ }
    if (!running) return;
    // L45.2: Growing pause up to 60 s during failures; normal 2 s catchup / intervalMs when healthy
    const delay =
      consecutiveFailures > 0
        ? Math.min(60_000, intervalMs * Math.pow(2, Math.min(consecutiveFailures - 1, 3)))
        : more
          ? 2_000
          : intervalMs;
    timer = setTimeout(() => void loop(), delay);
    if (typeof timer.unref === 'function') timer.unref();
  }

  function start() {
    if (running) return;
    running = true;
    const boot = initialized ? Promise.resolve() : init();
    void boot.then(
      () => {
        if (running) void loop();
      },
      (e) => {
        // P10: Report startup load failure, keep initialized = false so behind === true, and retry via loop()!
        consecutiveFailures++;
        lastError = String((e as Error)?.message ?? e).slice(0, 180);
        opts.onError?.(e);
        evaluateDegraded();
        if (running) {
          timer = setTimeout(() => void loop(), Math.min(intervalMs, 5_000));
          if (typeof timer.unref === 'function') timer.unref();
        }
      },
    );
  }

  function stop() {
    running = false;
    if (timer) clearTimeout(timer);
    timer = undefined;
  }

  function evaluateDegraded(): { lagSec: number; degraded: boolean; degradedReason: string | null } {
    const nowSec = Math.floor(now() / 1000);
    const wallLagSec = lastSuccessWallSec > 0 ? Math.max(0, nowSec - lastSuccessWallSec) : 0;
    const chainLagSec = lastHeadTs > 0 && lastSuccessTs > 0 ? Math.max(0, lastHeadTs - lastSuccessTs) : 0;
    const lagSec = Math.max(wallLagSec, chainLagSec);
    const reasons: string[] = [];
    if (lagSec > 300) {
      reasons.push(`watch24 is ${Math.max(5, Math.round(lagSec / 60))} min behind`);
    }
    if (consecutiveFailures >= 5) {
      reasons.push(`watch24 failed ${consecutiveFailures} times in a row`);
    }
    const degraded = reasons.length > 0;
    const degradedReason = degraded ? reasons.join('; ') : null;
    if (degraded !== wasDegraded) {
      wasDegraded = degraded;
      opts.onDegradedChange?.({ degraded, reason: degradedReason, lagSec, consecutiveFailures });
    }
    return { lagSec, degraded, degradedReason };
  }

  function status(): Watch24Status {
    const lagBlocks = lastHead > 0 && lastBlock !== null ? Math.max(0, lastHead - lastBlock) : 0;
    // P9 + C3.0 #3: Measure lag against the real wall clock and detect degraded (>5 min behind or >=5 failures)
    const { lagSec, degraded, degradedReason } = evaluateDegraded();
    const behind = !initialized || (!inFlightTick && pendingRange !== null) || consecutiveFailures > 0 || lagSec > 60 || lagBlocks > 1_000;
    return {
      startedAt,
      firstBlock,
      lastBlock,
      watching: watched.size,
      lagBlocks,
      lagSec,
      behind,
      consecutiveFailures,
      degraded,
      degradedReason,
      ticks,
      eventsEmitted,
      eventsByType: { ...eventsByType },
      lastError,
      stateWrites,
      stateWriteBytes,
    };
  }

  if (opts.autostart !== false) {
    start();
  }

  function markRescoreDone(token: string): Promise<void> {
    const k = token.toLowerCase();
    return runExclusive(async () => {
      const w = watched.get(k);
      if (w) {
        if (!w.state.creator1hRescoreNeeded) return;
        w.state.creator1hRescoreNeeded = false;
        await persistWatchedToken(w);
        w.dirty = false;
        return;
      }
      const row = opts.store.getWatchedToken ? await opts.store.getWatchedToken(k).catch(() => null) : null;
      if (!row || !row.stateJson.includes('"creator1hRescoreNeeded":true')) return;
      try {
        const parsed = JSON.parse(row.stateJson) as Record<string, unknown>;
        delete parsed.creator1hRescoreNeeded;
        await opts.store.putWatchedToken?.({
          ...row,
          stateJson: JSON.stringify(parsed),
          updatedAt: Math.floor(now() / 1000),
        });
      } catch { /* ignore */ }
    });
  }

  return {
    init,
    start,
    stop,
    tick,
    registerLaunch,
    enrichFromReport,
    markRescoreDone,
    recordGap,
    stoppedToken: (token: string) => stoppedDataTokens.get(token.toLowerCase()) ?? null,
    status,
  };
}
export type Watch24 = ReturnType<typeof createWatch24>;

export function hasCreatorFirstHourDump(r: ScanReport | null | undefined): boolean {
  if (!r || !r.token || !isReportComplete(r)) return false;
  const fhs = r.forcedHighs ?? (r.forcedHigh ? [r.forcedHigh] : []);
  return fhs.some((f) => f.code === 'creator_first_hour_dump');
}

export interface ForcedRescoreSchedulerOpts {
  requestAuto: (token: string) => Promise<ScanReport> | null;
  onCleared: (token: string) => Promise<void>;
  retryDelaysMs?: number[];
  log?: (event: string, extra?: Record<string, unknown>) => void;
}

/**
 * Reliable C2.3 re-score scheduler (Letter 55 Fix 1):
 * Retries with backoff if the auto lane is full, if an overlapping pre-dump scan ran, if the scan failed,
 * or if the scan was PARTIAL. Clears creator1hRescoreNeeded ONLY after a complete report containing
 * `creator_first_hour_dump` is saved.
 */
export function createForcedRescoreScheduler(opts: ForcedRescoreSchedulerOpts) {
  const delays = opts.retryDelaysMs ?? [5_000, 15_000, 30_000, 60_000, 120_000];
  const pending = new Map<string, { attempts: number; timer: ReturnType<typeof setTimeout> | null; active: boolean }>();
  let asked = 0;
  let finished = 0;
  let retried = 0;
  let failed = 0;
  let stopped = false;

  const scheduleAttempt = (k: string, delayMs: number) => {
    if (stopped) return;
    const entry = pending.get(k);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      const cur = pending.get(k);
      if (!cur || cur.active || stopped) return;
      cur.timer = null;
      cur.active = true;
      void runOne(k);
    }, delayMs);
    if (typeof entry.timer.unref === 'function') entry.timer.unref();
  };

  const retryOrGiveUp = (k: string, reason: string) => {
    const entry = pending.get(k);
    if (!entry) return;
    entry.active = false;
    const idx = entry.attempts;
    entry.attempts++;
    if (idx < delays.length) {
      retried++;
      opts.log?.('watch24_creator_1h_rescore_retry', { token: k, attempt: entry.attempts, delayMs: delays[idx], reason });
      scheduleAttempt(k, delays[idx]);
    } else {
      failed++;
      pending.delete(k);
      opts.log?.('watch24_creator_1h_rescore_failed', { token: k, attempts: entry.attempts, reason });
    }
  };

  const runOne = async (k: string) => {
    const p = opts.requestAuto(k);
    if (!p) {
      retryOrGiveUp(k, 'auto_lane_full');
      return;
    }
    try {
      const rep = await p;
      if (!pending.has(k)) return;
      if (hasCreatorFirstHourDump(rep)) {
        // Small #3: wait for DB snapshot save + flag clear BEFORE marking finished; retry if clear fails!
        await opts.onCleared(k);
        if (!pending.has(k)) return;
        finished++;
        pending.delete(k);
        opts.log?.('watch24_creator_1h_rescore_done', { token: k, score: rep.score });
      } else {
        const why = !rep?.token ? 'no_token' : !isReportComplete(rep) ? 'partial' : 'missing_forced_high';
        retryOrGiveUp(k, why);
      }
    } catch {
      if (!pending.has(k)) return;
      retryOrGiveUp(k, 'scan_error');
    }
  };

  return {
    enqueue(token: string) {
      if (stopped) return;
      const k = token.toLowerCase();
      if (pending.has(k)) return;
      asked++;
      pending.set(k, { attempts: 0, timer: null, active: false });
      scheduleAttempt(k, 0);
    },
    has(token: string): boolean {
      return pending.has(token.toLowerCase());
    },
    isActive(token: string): boolean {
      return Boolean(pending.get(token.toLowerCase())?.active);
    },
    async markDone(token: string, score: number | null = null): Promise<void> {
      const k = token.toLowerCase();
      const entry = pending.get(k);
      if (entry) {
        try {
          await opts.onCleared(k);
        } catch {
          return;
        }
        if (entry.timer) clearTimeout(entry.timer);
        pending.delete(k);
        finished++;
        opts.log?.('watch24_creator_1h_rescore_done', { token: k, score, via: 'saved' });
      }
    },
    stop() {
      stopped = true;
      for (const e of pending.values()) if (e.timer) clearTimeout(e.timer);
      pending.clear();
    },
    stats() {
      return { asked, finished, retried, failed, pending: pending.size };
    },
  };
}

export interface RepairReceiptLike {
  logs?: Array<{
    address?: string;
    topics?: string[];
    data?: string;
    logIndex?: string;
  }>;
}

export interface RepairMultiWalletOpts {
  store: AppStore;
  getReceipt?: (txHash: string) => Promise<RepairReceiptLike | null>;
  getSupply?: (token: string) => Promise<bigint>;
  limit?: number;
  log?: (event: string, extra?: Record<string, unknown>) => void;
}

export interface RepairMultiWalletResult {
  checked: number;
  repaired: number;
  failed: number;
  completed: boolean;
}

/**
 * Stage 2 C1.1 (L49.7): Idempotent one-time startup repair for already-saved `top10_sell`
 * and `creator_sell` rows caused by multi-wallet batch sell transactions.
 * Runs at low RPC priority (`watch24`). If any receipt or supply lookup fails, leaves that
 * row untouched and withholds the completion marker so the next startup tries again.
 */
export async function repairMultiWalletSellEvents(opts: RepairMultiWalletOpts): Promise<RepairMultiWalletResult> {
  const { store } = opts;
  if (!store.listSellEventsForRepair || !store.updateTokenEvent) {
    return { checked: 0, repaired: 0, failed: 0, completed: true };
  }
  const done = await store.getState(MULTI_WALLET_REPAIR_KEY);
  if (done === 1) {
    return { checked: 0, repaired: 0, failed: 0, completed: true };
  }

  const getReceiptFn =
    opts.getReceipt ??
    ((txHash: string) => rpc<RepairReceiptLike | null>('eth_getTransactionReceipt', [txHash]));
  const getSupplyFn =
    opts.getSupply ??
    (async (tok: string) => BigInt(await ethCall(tok, '0x18160ddd')));

  return runWithRpcPriority('watch24', async () => {
    const rows = await store.listSellEventsForRepair!(opts.limit ?? 5000);
    const candidates = rows.filter(
      (r) =>
        (r.type === 'top10_sell' || r.type === 'creator_sell') &&
        !(typeof r.data?.wallets === 'number' && r.data.wallets > 1),
    );

    const byTx = new Map<string, TokenEvent[]>();
    for (const r of candidates) {
      const th = r.txHash.toLowerCase();
      let list = byTx.get(th);
      if (!list) { list = []; byTx.set(th, list); }
      list.push(r);
    }

    const watchedCache = new Map<string, WatchedTokenRow | null>();
    const supplyCache = new Map<string, bigint>();
    const getWatched = async (tok: string): Promise<WatchedTokenRow | null> => {
      if (watchedCache.has(tok)) return watchedCache.get(tok) ?? null;
      const w = store.getWatchedToken ? await store.getWatchedToken(tok).catch(() => null) : null;
      watchedCache.set(tok, w);
      return w;
    };
    const resolveSupply = async (tok: string, w: WatchedTokenRow | null): Promise<bigint | null> => {
      if (supplyCache.has(tok)) return supplyCache.get(tok)!;
      if (w?.stateJson) {
        try {
          const st = JSON.parse(w.stateJson) as { supply?: string };
          if (st.supply) {
            const s = BigInt(st.supply);
            if (s > 0n) { supplyCache.set(tok, s); return s; }
          }
        } catch { /* fallback below */ }
      }
      try {
        const s = await getSupplyFn(tok);
        if (s > 0n) { supplyCache.set(tok, s); return s; }
      } catch { /* failed */ }
      return null;
    };

    let checked = 0;
    let repaired = 0;
    let failed = 0;

    for (const [txHash, txRows] of byTx) {
      let receipt: RepairReceiptLike | null = null;
      try {
        receipt = await getReceiptFn(txHash);
      } catch {
        receipt = null;
      }
      if (!receipt || !Array.isArray(receipt.logs)) {
        failed += txRows.length;
        continue;
      }

      for (const row of txRows) {
        checked++;
        const tok = row.token.toLowerCase();
        const txTransfers: TxTransfer[] = [];
        for (const l of receipt.logs) {
          if (l.address?.toLowerCase() !== tok) continue;
          if (!Array.isArray(l.topics) || l.topics.length < 3) continue;
          if (l.topics[0]?.toLowerCase() !== TRANSFER_TOPIC) continue;
          txTransfers.push({
            from: fromWord(l.topics[1]),
            to: fromWord(l.topics[2]),
            value: BigInt(!l.data || l.data === '0x' ? '0' : l.data),
            logIndex: parseInt(l.logIndex ?? '0x0', 16),
          });
        }
        if (!txTransfers.length) continue;

        let swapLog = receipt.logs.find(
          (l) =>
            Array.isArray(l.topics) &&
            l.topics[0]?.toLowerCase() === SWAP_TOPIC &&
            parseInt(l.logIndex ?? '0x0', 16) === row.logIndex,
        );
        if (!swapLog) {
          swapLog = receipt.logs.find(
            (l) =>
              Array.isArray(l.topics) &&
              l.topics[0]?.toLowerCase() === SWAP_TOPIC &&
              l.address &&
              txTransfers.some((t) => t.to === l.address!.toLowerCase()),
          );
        }
        if (!swapLog || !swapLog.address) continue;

        const pm = swapLog.address.toLowerCase();
        const raw = (swapLog.data ?? '').replace(/^0x/, '');
        if (raw.length < 128) continue;
        const a0 = signed256(raw.slice(0, 64));
        const a1 = signed256(raw.slice(64, 128));
        const w = await getWatched(tok);
        let tokenAbs = 0n;
        if (w?.stateJson && swapLog.topics?.[1]) {
          try {
            const st = hydrateState(JSON.parse(w.stateJson) as Record<string, unknown>, tok);
            const pid = swapLog.topics[1].toLowerCase();
            const matchedPool = st.pools.find((p) => p.poolId === pid && p.poolManager === pm);
            if (matchedPool) {
              const td = matchedPool.tokenIs1 ? a1 : a0;
              tokenAbs = td < 0n ? -td : td;
            }
          } catch { /* fallback below */ }
        }
        if (tokenAbs === 0n) {
          tokenAbs = a1 < 0n ? -a1 : a0 < 0n ? -a0 : 0n;
        }
        if (tokenAbs <= 0n) continue;

        const { contributors } = traceSwapContributors(txTransfers, pm, true, tokenAbs, row.logIndex);
        if (contributors.length <= 1) continue;

        const supply = await resolveSupply(tok, w);
        if (!supply || supply <= 0n) {
          failed++;
          continue;
        }

        const totalAmt = contributors.reduce((acc, c) => acc + c.amount, 0n);
        const totalPct = Number((totalAmt * 100_000n) / supply) / 1_000;
        const multiSentence = `${contributors.length} wallets sold ${fmtPct(totalPct)}% of supply in one transaction`;
        const multiData: Record<string, unknown> = {
          wallets: contributors.length,
          pct: Math.round(totalPct * 100) / 100,
          sells: 1,
        };

        if (row.type === 'top10_sell') {
          await store.updateTokenEvent!(row.eventKey, multiSentence, multiData);
          repaired++;
        } else if (row.type === 'creator_sell') {
          const creator = (w?.creator ?? (typeof row.data?.seller === 'string' ? row.data.seller : null))?.toLowerCase() ?? null;
          const creatorEntry = creator ? contributors.find((c) => c.wallet === creator) : null;
          if (creatorEntry) {
            const creatorPct = Number((creatorEntry.amount * 100_000n) / supply) / 1_000;
            await store.updateTokenEvent!(row.eventKey, `Creator sold ${fmtPct(creatorPct)}% of supply`, {
              pct: Math.round(creatorPct * 100) / 100,
              sells: 1,
              windowSec: SPLIT_SELL_WINDOW_SEC,
              seller: creatorEntry.wallet,
            });
            repaired++;
            if (totalPct >= SELL_THRESHOLD_PCT && store.putTokenEvent) {
              await store.putTokenEvent({
                eventKey: `${tok}:top10_sell:${txHash}:${row.logIndex}`,
                token: tok,
                type: 'top10_sell',
                block: row.block,
                txHash,
                logIndex: row.logIndex,
                eventAt: row.eventAt,
                sentence: multiSentence,
                data: multiData,
              });
            }
          } else {
            await store.updateTokenEvent!(row.eventKey, multiSentence, multiData);
            repaired++;
          }
        }
      }
    }

    const completed = failed === 0;
    if (completed) {
      await store.setState(MULTI_WALLET_REPAIR_KEY, 1);
    }
    opts.log?.('watch24_repair_multi', { checked, repaired, failed, completed });
    return { checked, repaired, failed, completed };
  });
}
