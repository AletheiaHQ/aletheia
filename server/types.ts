import type { Band, FirstBuyersResponse, FirstFunderRecord, FirstScoreRecord, Launch, Launchpad, OperatorGroup, OperatorLink, OperatorTraceJob, RugFeedItem, ScanReport, TokenEvent, TrackRecordMiss, TrackRecordOutcome, WalletEarlyBuy, WatchGap } from '../src/lib/types';
import type { RadarCursor, RadarFilters, RadarLaunchItem } from '../src/live/radarFilter';
import type { CreatorLaunchInfo } from '../src/scan/operators';

export const REPORT_SNAPSHOT_MAX_ROWS = 5_000;
export const REPORT_SNAPSHOT_TTL_MS = 30 * 86_400 * 1000;
export const FIRST_BUYERS_MAX_ROWS = 5_000;
export const FIRST_BUYERS_TTL_SEC = 30 * 86_400;

export type ScanSource = 'user' | 'auto';

export interface ScanRow {
  address: string;
  symbol: string;
  score: number | null;
  band: string | null;
  at: number;
  launchpad?: string | null;
  source?: ScanSource;
  scoreVersion?: number | null;
}

export interface LaunchRow extends Launch {
  symbol: string;
}

export interface Freshness {
  head: number;
  indexed: number;
  ts: number;
}

export interface ChainLaunch {
  launchpad: Launchpad;
  block: number;
  timestamp?: number;
  creator: string | null;
  token: string | null;
}

export interface CountRow {
  hour: number;
  launchpad: Launchpad;
  n: number;
}

export interface CreatorRow {
  creator: string;
  launchpad: Launchpad;
  last_token: string;
  n: number;
}

export interface PulseScan {
  address: string;
  symbol: string;
  score: number | null;
  band: string | null;
  launchpad: string | null;
  at: number;
  scoreVersion?: number | null;
}

export interface CreatorHourRow {
  hour: number;
  creator: string;
  n: number;
}

export interface PulseBatch {
  counts: CountRow[];
  creatorsByDay: { day: string; rows: CreatorRow[] }[];
  creatorHours?: CreatorHourRow[];
  fromBlock?: number;
  lastBlock: number;
  since?: number;
}

export interface PulseBatchResult {
  applied: boolean;
  lastBlock: number;
}

export interface WatchedTokenRow {
  token: string;
  symbol: string;
  launchpad: Launchpad | null;
  creator: string | null;
  createdBlock: number;
  createdAt: number;
  watchUntil: number;
  watchedFromLaunch: boolean;
  stateJson: string;
  updatedAt: number;
}

/** Stage 3 D6: Read-only input row assembled from stored tables for 24-hour track-record evaluation. */
export interface TrackRecordSourceToken {
  firstScore: FirstScoreRecord;
  symbol: string;
  launchpad: Launchpad | null;
  creator: string | null;
  createdBlock: number | null;
  createdAt: number | null;
  watchUntil: number | null;
  watchedFromLaunch: boolean;
  watchedStateJson: string | null;
  radarLaunchFarm: boolean;
  firstBuyers: FirstBuyersResponse | null;
}

export interface TokenOutcomeRow {
  token: string;
  symbol: string;
  band: Band;
  score: number;
  scoreVersion: number;
  launchpad: Launchpad | null;
  launchFarm: boolean;
  createdAt: number | null;
  scoredAt: number;
  outcome: TrackRecordOutcome;
  reason: string;
  decidedAt: number;
}

export interface TrackRecordBatchBundle {
  tokens: TrackRecordSourceToken[];
  eventsByToken: Map<string, TokenEvent[]>;
  gaps: WatchGap[];
  operatorGroups: OperatorGroup[];
  readyPendingBeforeBatch: number;
  waitingCount: number;
}

export interface TrackRecordAggregateRow {
  band: Band;
  launchpad: Launchpad | null;
  launchFarm: boolean;
  scoreVersion: number;
  tokens: number;
  died: number;
  alive: number;
  notChecked: number;
}

export interface TrackRecordAggregateBundle {
  groups: TrackRecordAggregateRow[];
  lowDied: TrackRecordMiss[];
  highAlive: TrackRecordMiss[];
  scoredLate: number;
  decidedTotal: number;
  backlog: number;
  waiting: number;
}

/** Stage 3 D7: Stored-DB facts bundle loaded for GET /v1/wallet/:address. */
export interface WalletProfileLaunchDbRow {
  token: string;
  symbol: string;
  launchpad: Launchpad | null;
  createdBlock: number | null;
  createdAt: number | null;
  radarLaunchFarm: boolean;
  firstScore: number | null;
  firstBand: Band | null;
  firstScoredAt: number | null;
  scoreVersion: number | null;
  outcome: TrackRecordOutcome | null;
  outcomeReason: string | null;
  outcomeLaunchFarm: boolean;
}

export interface WalletProfileDbBundle {
  launches: WalletProfileLaunchDbRow[];
  radarFarmMarked: boolean;
  firstFunder: FirstFunderRecord | null;
  directFundedLinks: OperatorLink[];
  fundedByMeRecords: FirstFunderRecord[];
  sharedFunderLinks: OperatorLink[];
  fundedCreatorLaunchCounts: Map<string, number>;
  operatorGroups: OperatorGroup[];
  earlyBuys: WalletEarlyBuy[];
}

export interface AppStore {
  getSummary(address: string): Promise<{ text: string; at: number } | null>;
  putSummary(address: string, text: string, at: number): Promise<void>;
  hit(key: string, minute: number): Promise<number>;
  takeAiCall(day: string, max: number): Promise<boolean>;
  asksToday(who: string, day: string): Promise<number>;
  takeAsk(who: string, day: string, limit: number): Promise<{ allowed: boolean; used: number }>;
  uncountAsk(who: string, day: string): Promise<void>;
  offTopicToday(who: string, day: string): Promise<number>;
  takeOffTopic(who: string, day: string, max: number): Promise<boolean>;
  logScan(row: ScanRow): Promise<void>;
  /** Visitor-opened scans (`source = 'user'`) since epoch ms */
  scansSince(at: number): Promise<number>;
  /** Engine auto-scanned launches (`source = 'auto'`) since epoch ms (7.5 / B19) */
  autoScansSince?(at: number): Promise<number>;
  /** Recent visitor-opened scans (`source = 'user'`), deduplicated with non-null scores; filtered by `scoreVersion` when given (B1.4). */
  recent(n: number, scoreVersion?: number): Promise<ScanRow[]>;
  /** Most recent scan for an address across both user and auto sources; filtered by `scoreVersion` when given (V4). */
  lastScan(address: string, scoreVersion?: number): Promise<ScanRow | null>;
  /** A5: Last complete report snapshot of a visitor-scanned token (current scoreVersion only, max 5,000 rows, 30 days). */
  putReportSnapshot?(address: string, scoreVersion: number, report: ScanReport, at: number): Promise<void>;
  getReportSnapshot?(address: string, scoreVersion: number): Promise<ScanReport | null>;
  getReportSnapshotsByTokens?(addresses: string[], scoreVersion: number): Promise<Map<string, ScanReport>>;
  ping(): Promise<boolean>;

  // Pulse
  getState(k: string): Promise<number | null>;
  setState(k: string, v: number): Promise<void>;
  recordPulseBatch(batch: PulseBatch): Promise<PulseBatchResult>;
  counts(sinceHour: number): Promise<CountRow[]>;
  pulseScansSince(at: number, scoreVersion?: number): Promise<PulseScan[]>;
  busiest(day: string): Promise<CreatorRow | null>;
  /** Total launches on `day` from creators with >= minLaunches launches (launch farms — 7.3) */
  farmLaunchesOnDay?(day: string, minLaunches: number): Promise<number>;
  /** Total launches since `sinceHour` (rolling 24h) from creators with >= minLaunches launches (M7) */
  farmLaunchesSince?(sinceHour: number, minLaunches: number): Promise<number>;
  /** Per-creator launch totals since `sinceHour` (rolling 24h) */
  creatorCountsSince?(sinceHour: number): Promise<Map<string, number>>;
  /** Per-(hour, creator) launch rows since `sinceHour` for rolling 24h startup hydration (R3) */
  creatorHourCountsSince?(sinceHour: number): Promise<CreatorHourRow[]>;

  // Auth & Watchlist
  putNonce(nonce: string, at: number): Promise<void>;
  takeNonce(nonce: string): Promise<number | null>;
  getWatch(wallet: string): Promise<string[] | null>;
  putWatch(wallet: string, tokens: string[], at: number): Promise<void>;

  // Stage 2 C1: 24h watcher events, watched token state, gaps, and write-once first scores
  putTokenEvent?(ev: TokenEvent): Promise<boolean>;
  getTokenEvents?(token: string, top10Limit?: number): Promise<TokenEvent[]>;
  getTokenEventsPage?(token: string, top10Limit?: number): Promise<{ events: TokenEvent[]; total: number }>;
  listSellEventsForRepair?(limit?: number): Promise<TokenEvent[]>;
  updateTokenEvent?(eventKey: string, sentence: string, data: Record<string, unknown>): Promise<void>;
  /** Stage 2 C2.1: Paginated Rug feed query (already filtered by isRugFeedEvent, enriched with symbol/creator/saved score). */
  listFeedEvents?(opts: {
    limit: number;
    before?: { eventAt: number; block: number; logIndex: number; eventKey?: string } | null;
  }): Promise<{
    items: RugFeedItem[];
    hasMore: boolean;
    nextCursor?: { eventAt: number; block: number; logIndex: number; eventKey: string } | null;
  }>;
  /** Stage 2 C2.4: Away catch-up events for watched tokens (feed + any top10_sell) and watched creators (feed). Never logged/stored. */
  listWatchedEventsSince?(opts: {
    tokens: string[];
    creators: string[];
    since: number;
    limit: number;
  }): Promise<RugFeedItem[]>;
  putWatchedToken?(row: WatchedTokenRow): Promise<void>;
  getWatchedToken?(token: string): Promise<WatchedTokenRow | null>;
  listActiveWatchedTokens?(nowSec: number): Promise<WatchedTokenRow[]>;
  /** Stage 2 C2.3: Returns watched tokens whose creator1hRescoreNeeded flag is still open (survives restarts & 24h expiry). */
  listPendingForcedRescores?(): Promise<WatchedTokenRow[]>;
  putFirstScore?(rec: FirstScoreRecord): Promise<boolean>;
  getFirstScore?(token: string): Promise<FirstScoreRecord | null>;
  recordWatchGap?(gap: WatchGap): Promise<void>;
  getWatchGaps?(sinceBlock?: number, limit?: number): Promise<WatchGap[]>;

  // Stage 2 C3.3: Stored first-70 buyers lists (written once when complete, pruned by max rows + 30 d TTL)
  getFirstBuyers?(token: string): Promise<FirstBuyersResponse | null>;
  putFirstBuyers?(data: FirstBuyersResponse, nowSec?: number): Promise<void>;

  // Stage 2 C3.6: Server-side 24 h Radar launches with full tie-break cursor paging & filtering
  upsertRadarLaunches?(items: RadarLaunchItem[]): Promise<void>;
  updateRadarLaunchFromReport?(token: string, report: ScanReport): Promise<void>;
  markCreatorFarmInRadar?(creator: string, count24h: number, isFarm: boolean, nowSec?: number): Promise<void>;
  /** Stage 2 C3.8: Recomputes creator_launches_24h & launch_farm across all rows in the 24 h window. */
  recomputeRadarFarms?(threshold: number, nowSec?: number): Promise<void>;
  /** Stage 2 C3.8: Lists newest unscored non-farm launches within [minAgeSec..maxAgeSec]. */
  listUnscoredNonFarmLaunches?(opts: { minAgeSec: number; maxAgeSec: number; limit: number; nowSec?: number }): Promise<string[]>;
  queryRadarLaunches?(opts: {
    filters: RadarFilters;
    limit: number;
    before?: RadarCursor | null;
    nowSec?: number;
  }): Promise<{
    items: RadarLaunchItem[];
    hasMore: boolean;
    nextCursor: RadarCursor | null;
    totalMatching: number;
    hiddenFarmsCount: number;
    missingDataCount: number;
    total24h: number;
  }>;

  // Stage 3 D1: Operators (wallet first funders, tx-proven links, neutral groups + merge aliases)
  getFirstFunder?(wallet: string): Promise<FirstFunderRecord | null>;
  putFirstFunder?(rec: FirstFunderRecord): Promise<void>;
  listFirstFunders?(wallets?: string[]): Promise<FirstFunderRecord[]>;
  putOperatorLinks?(links: OperatorLink[]): Promise<void>;
  listOperatorLinks?(): Promise<OperatorLink[]>;
  saveOperatorGroups?(groups: OperatorGroup[], aliases: Map<string, string>): Promise<void>;
  getOperatorGroup?(idOrAlias: string): Promise<OperatorGroup | null>;
  listOperatorGroups?(): Promise<OperatorGroup[]>;
  listOperatorAliases?(): Promise<Map<string, string>>;
  listCreatorLaunchesForOperators?(creators?: string[]): Promise<CreatorLaunchInfo[]>;
  // Stage 3 D1.2 / D1.3: Persistent resumable deep-trace progress & operator-discovered creator launches
  upsertOperatorTraceJob?(job: OperatorTraceJob): Promise<void>;
  listRunningOperatorTraceJobs?(): Promise<OperatorTraceJob[]>;
  listAllOperatorTraceJobs?(): Promise<OperatorTraceJob[]>;
  getOperatorTraceJob?(rootWallet: string): Promise<OperatorTraceJob | null>;
  upsertOperatorCreatorLaunches?(launches: CreatorLaunchInfo[]): Promise<void>;
  /** Stage 3 D2: Lists tokens launched by `creators` whose first scan occurred at or after `sinceSec`. */
  listCreatorTokensFirstScannedSince?(creators: string[], sinceSec: number): Promise<Array<{ creator: string; token: string }>>;

  /** Stage 3 D6.1 / D6.3: Loads up to `limit` (<= 500) READY undecided first-scored tokens with ONLY their events & overlapping block-range gaps. */
  loadTrackRecordPendingBatch?(opts: {
    cutoffSec: number;
    nowSec: number;
    watch24LastBlockTs: number | null;
    limit: number;
    excludeToken?: string | null;
  }): Promise<TrackRecordBatchBundle>;
  /** Stage 3 D6.1: Write-once insert of decided 24-hour outcomes into `token_outcomes` (ON CONFLICT DO NOTHING). */
  insertTokenOutcomes?(rows: TokenOutcomeRow[]): Promise<number>;
  /** Stage 3 D6.1 / D6.3: Aggregates `token_outcomes` in SQL GROUP BY (no row limit) + 2 LIMIT 20 misses queries + decided/backlog/waiting counts. */
  queryTrackRecordAggregates?(opts: {
    minScoredAt: number | null;
    cutoffSec: number;
    nowSec: number;
    watch24LastBlockTs: number | null;
    excludeToken?: string | null;
  }): Promise<TrackRecordAggregateBundle>;

  /** Stage 3 D7: Loads all stored DB facts for a single wallet address (launches, funding, operator groups, early buys). */
  loadWalletProfileData?(opts: {
    address: string;
    excludeToken?: string | null;
  }): Promise<WalletProfileDbBundle>;

  // Maintenance
  prune(nowMs: number): Promise<void>;
  close(): Promise<void>;
}

export interface ServerConfig {
  port: number;
  databaseUrl: string;
  aiApiKey: string;
  aiBaseUrl: string;
  aiModels: string[];
  aiDailyCalls: number;
  rpcUrl: string;
  rpcCallUrl: string | null;
  siteDomain: string;
  trustProxyHops: number;
  autoScan: boolean;
  concurrency: number;
  tokenAddress: string;
  sessionSecret: string;
  tierThresholds: string;
  treasuryAddress: string;
  tokenFeeBps: number;
  wcProjectId: string;
}

function parseNumEnv(raw: string | undefined, fallback: number, min = 0): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.max(min, n) : fallback;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const modelsRaw = (env.AI_MODELS ?? 'llama-3.1-8b-instant,llama-3.3-70b-versatile')
    .split(',').map((s) => s.trim()).filter(Boolean);
  return {
    port: parseNumEnv(env.PORT, 8080, 1),
    databaseUrl: (env.DATABASE_URL ?? '').trim(),
    aiApiKey: (env.AI_API_KEY ?? '').trim(),
    aiBaseUrl: (env.AI_BASE_URL ?? 'https://api.groq.com/openai/v1').trim().replace(/\/+$/, ''),
    aiModels: modelsRaw.length ? modelsRaw : ['llama-3.1-8b-instant'],
    aiDailyCalls: parseNumEnv(env.AI_DAILY_CALLS, 500, 0),
    rpcUrl: (env.RPC_URL ?? 'https://rpc.elysium.kinetiq.xyz').trim(),
    rpcCallUrl: (env.RPC_CALL_URL ?? '').trim() || null,
    siteDomain: (env.SITE_DOMAIN ?? '').trim(),
    trustProxyHops: parseNumEnv(env.TRUST_PROXY_HOPS, 1, 0),
    autoScan: env.AUTO_SCAN !== '0',
    // B22: default to 1 concurrent scan on public RPC so scans do not starve each other into 15s timeouts; 3 when a keyed RPC_CALL_URL is configured
    concurrency: parseNumEnv(env.CONCURRENCY, (env.RPC_CALL_URL ?? '').trim() ? 3 : 1, 1),
    tokenAddress: (env.TOKEN_ADDRESS ?? '').trim(),
    sessionSecret: (env.SESSION_SECRET ?? '').trim(),
    tierThresholds: (env.TIER_THRESHOLDS ?? '').trim(),
    treasuryAddress: (env.TREASURY_ADDRESS ?? '').trim(),
    tokenFeeBps: parseNumEnv(env.TOKEN_FEE_BPS, 300, 0),
    wcProjectId: (env.WC_PROJECT_ID ?? '').trim(),
  };
}
