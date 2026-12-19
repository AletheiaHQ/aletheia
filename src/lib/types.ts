export type Launchpad = 'montra' | 'ascend' | 'eleos';
export type Level = 'low' | 'caution' | 'high' | 'unknown';
export type Band = 'low' | 'caution' | 'high';
export type CheckId = 'creator' | 'holders' | 'exit' | 'liquidity' | 'contract' | 'socials' | 'live';
export const CHECK_IDS: CheckId[] = ['creator', 'holders', 'exit', 'liquidity', 'contract', 'socials', 'live'];
export interface CheckResult { id: CheckId; level: Level; value: string; evidence: string[]; incomplete?: boolean; watchUntil?: number; operatorFloor?: boolean }
export interface ForcedHigh {
  code: 'first_block_snipe' | 'cannot_sell' | 'transfers_blocked' | 'creator_first_hour_dump';
  reason: string;
  txHashes?: string[];
}
export interface HookPermission {
  bit: number;
  name: string;
  label: string;
}
export interface HookXRay {
  address: string | null;
  name: string;
  isCustom: boolean;
  permissions: HookPermission[];
  dynamicFee: boolean;
  upgradeable: boolean | null;
  upgradeableKind?: 'eip1967' | 'beacon' | 'delegatecall' | null;
  upgradeableTarget?: string | null;
  measuredSellFeePct: number | null;
  lockSummary: string;
}
export type ExitSizeStatus = 'quoted' | 'exceeds_pool' | 'contract_revert' | 'error';
export interface ExitSizeQuote {
  usdIn: number;
  status: ExitSizeStatus;
  usdOut: number | null;
  impactPct: number | null;
  tokensIn?: string;
  quoteOut?: string;
  reason?: string;
}
export type ExitState = 'quoted' | 'no_buyers' | 'pool_empty' | 'cannot_sell' | 'transfers_blocked' | 'unsupported' | 'failed';
export interface ExitSimulation {
  state: ExitState;
  sizes: ExitSizeQuote[];
  feePct: number | null;
  maxImpactPct: number | null;
  transferBlocked: boolean | null;
  transferTestedCount?: number;
  transferPassedCount?: number;
  transferRevertedCount?: number;
  transferTaxUnmeasured?: boolean;
  probeError?: boolean;
  simulatedBlock: number | null;
  simulatedBlockTs: number | null;
  simulatedAt: number;
  reason?: string;
  controlVerified?: boolean;
  confirmedBlock2?: number | null;
  rawRevert?: string;
}
export interface PoolDescriptor {
  poolId: string;
  poolManager: string;
  currency0: string;
  currency1: string;
  createdBlock: number;
  hook: string | null;
  initTxHash: string;
}
export interface TokenInfo {
  address: string; name: string; symbol: string; launchpad: Launchpad | null; createdBlock: number | null; creator?: string | null;
  /** the Uniswap v4 hook on the token's first pool (null = none), and whether that pool uses a dynamic fee */
  hook?: string | null; dynamicFee?: boolean;
  /** on-chain pool identifiers & market snapshot (Stage 0 / B2) */
  poolId?: string | null; poolManager?: string | null; currency0?: string | null; currency1?: string | null;
  fee?: number | null; tickSpacing?: number | null;
  initTick?: number | null; initTxHash?: string | null;
  /** ERC-20 total supply (raw decimal string) and decimals for on-demand exit refresh & quotes */
  supply?: string | null; decimals?: number;
  /** Launch block timestamp in epoch seconds when available (V3) */
  createdAtTs?: number | null;
  /** Any secondary Uniswap v4 pools for this token across all watched PoolManagers (B1.2) */
  otherPools?: PoolDescriptor[];
  priceUsd?: number | null; marketCapUsd?: number | null; quoteLiquidityUsd?: number | null; twoSidedLiquidityUsd?: number | null;
}
export interface ScanReport {
  token: TokenInfo | null;          // null => not a token
  checks: CheckResult[];            // always 7 in Stage 2 C2, in CheckId order
  score: number | null;             // null when < 3 checks known (unless forcedHigh is set)
  band: Band | null;
  /** Most serious Forced HIGH override (backwards-compatible singular field) */
  forcedHigh?: ForcedHigh | null;
  /** All applicable Forced HIGH overrides, ordered most serious first (cannot_sell, transfers_blocked, first_block_snipe) */
  forcedHighs?: ForcedHigh[];
  /** Exit simulation details for the Exit row, Refresh Exit and Ask (B2) */
  exit?: ExitSimulation | null;
  /** Hook X-ray details for the Contract + hook expandable panel (B2) */
  hookXRay?: HookXRay | null;
  /** Net % of total supply bought in the launch pool's creation block (B1.1), or null when unreadable / non-pool */
  firstBlockBuyPct?: number | null;
  /** True when the launch-block Swap log read failed (B1.1: incomplete, never 0%) */
  firstBlockIncomplete?: boolean;
  /** Scoring schema version (B1.4 / B2 = 2) so old and new scores never mix in Pulse / stats */
  scoreVersion?: number;
  /** Top 2 check reasons driving the score (7.7.2) */
  why?: string[];
  /** Content hash binding this exact report to AI summary, Ask, OG image and Share (B2 / E0.2) */
  reportHash?: string;
  /** Elysium head block at which this report was read */
  readAtBlock?: number | null;
  scannedAt: string;                // ISO
  durationMs: number;
  /** set when the chain could not be read at all (RPC down or rate-limited); never confused with "not a token" */
  error?: 'unavailable';
}
export interface Launch { token: string; launchpad: Launchpad; creator: string; block: number; timestamp: number; launchFarm?: boolean; creatorLaunches24h?: number }
export type Tier = 'scout' | 'bronze' | 'silver' | 'gold';
export interface Session { wallet: string; tier: Tier; exp: number }
export interface AskReply { answer: string; sources: CheckId[] }
export interface PulseHour { hour: number; launches: number; low: number; caution: number; high: number }
export interface PulseData {
  /** 24 UTC hours, oldest first; hour = unix seconds at the start of the hour; launches from the chain, low/caution/high from scans */
  hours: PulseHour[];
  launches24h: number;
  /** Rolling last-60-minute launch count (M7) */
  launchesLastHour?: number;
  /** distinct tokens scanned with a score in the last 24 h */
  scanned: number;
  /** the risk split, or null while fewer than 20 tokens were scanned */
  split: { low: number; caution: number; high: number } | null;
  byLaunchpad: { launchpad: Launchpad; launches: number; low: number; caution: number; high: number }[];
  cleanest: { address: string; symbol: string; launchpad: Launchpad | null; score: number }[];
  busiestCreator: { address: string; launches: number; launchpad: Launchpad; lastToken: string } | null;
  /** launches in 24h from creators with >= 20 launches/day (launch farms) */
  farmLaunches24h?: number;
  farmSharePct?: number | null;
  /** unix seconds when counting began, if that is inside the 24 h window (fresh deploy) */
  countingSince: number | null;
}
export interface Stats { scansToday: number; autoScansToday?: number; recent: { address: string; symbol: string; score: number | null; band: string | null; at: number }[] }

export type TokenEventType =
  | 'creator_sell'
  | 'top10_sell'
  | 'sniper_dump'
  | 'liquidity_drop'
  | 'fee_change'
  | 'wash_pattern'
  | 'died';

export interface TokenEvent {
  eventKey: string;
  token: string;
  type: TokenEventType;
  block: number;
  txHash: string;
  logIndex: number;
  /** Real block timestamp in Unix seconds. */
  eventAt: number;
  /** Plain factual sentence (never "scam" or "rug"). */
  sentence: string;
  data: Record<string, unknown>;
}

export interface WatchGap {
  fromBlock: number;
  toBlock: number;
  reason: string;
  recordedAt: number;
}

export type TokenTimelineStatus = 'starting' | 'watching' | 'ended' | 'not_watched_from_launch' | 'unavailable';

export interface TokenEventsResponse {
  token: string;
  status: TokenTimelineStatus;
  watchedFromLaunch: boolean;
  watchStartAt: number | null;
  watchUntilAt: number | null;
  watcherStartedAt: number | null;
  watcherBehind: boolean;
  watcherLagSec: number | null;
  gaps: WatchGap[];
  /** Present when watching stopped early for this token because a block range during its 24 h window could not be read. */
  stoppedGap?: { fromBlock: number; toBlock: number; reason: string } | null;
  /** C3.0: Present when watching stopped early for this single token because Postgres refused a data row (class 22/23). */
  stoppedData?: { reason: string; field: string | null; code: string; stoppedAt: number } | null;
  events: TokenEvent[];
  /** Real total number of stored events for this token (events may cap top10_sell to newest 100 while always returning all other types). */
  total?: number;
}

export interface FirstScoreRecord {
  token: string;
  block: number | null;
  scoredAt: number;
  scoreVersion: number;
  band: Band | null;
  score: number | null;
  checks: { id: CheckId; level: Level; value: string }[];
  forcedRules: ForcedHigh[];
}

export interface RugFeedItem extends TokenEvent {
  symbol: string;
  creator?: string | null;
  score: number | null;
  band: Band | null;
  scoreVersion?: number | null;
}

export interface RugFeedResponse {
  items: RugFeedItem[];
  nextCursor: string | null;
  watcherBehind: boolean;
  watcherLagSec: number | null;
}

export interface WatchedEventsResponse {
  items: RugFeedItem[];
}

export type FirstBuyerTag = 'creator' | 'sniper' | 'bundle' | 'from_creator';
export type FirstBuyerStatus = 'holding' | 'sold_part' | 'sold_all' | 'moved_out' | 'not_read';

export interface FirstBuyerEntry {
  rank: number;
  wallet: string;
  blocksAfterLaunch: number;
  firstBuyBlock: number;
  firstBuyTx: string;
  /** Raw wei string summed across buys by this wallet inside the read window. */
  amountBoughtWei: string;
  /** % of launch supply bought inside the read window (e.g. 2.45 = 2.45%). */
  pctSupply: number;
  buyCount: number;
  tags: FirstBuyerTag[];
  status: FirstBuyerStatus;
  /** % of bought amount still held at balancesBlock (0..100+), or null if not read. */
  pctLeft: number | null;
  /** Proven % of bought amount sold into a pool manager in a swap tx (null when not checked/read). */
  soldPct: number | null;
  /** % of bought amount moved out without a proven swap sale (null when not checked/read). */
  movedPct: number | null;
  /** Sample tx hash(es) proving the sell or move-out (up to 3). */
  statusTxHashes?: string[];
}

export type FirstBuyersReadStatus = 'complete_70' | 'complete_24h' | 'young' | 'partial' | 'not_read' | 'no_pool';

export interface FirstBuyersSummary {
  buyerCount: number;
  totalPctSupply: number;
  sniperCount: number;
  sniperPctSupply: number;
  bundleCount: number;
  bundlePctSupply: number;
  launchBlockBuyerCount: number;
  launchBlockBuyPct: number;
  holding: number;
  soldPart: number;
  soldAll: number;
  movedOut: number;
  notRead: number;
}

export interface FirstBuyersResponse {
  token: string;
  symbol: string | null;
  launchpad: Launchpad | null;
  createdBlock: number | null;
  createdAtTs: number | null;
  launchSupply: string | null;
  readStatus: FirstBuyersReadStatus;
  complete: boolean;
  windowEndBlock: number | null;
  windowEndTs: number | null;
  unreadableFromBlock?: number | null;
  unreadableReason?: string | null;
  balancesBlock: number | null;
  balancesBlockTs: number | null;
  summary: FirstBuyersSummary;
  buyers: FirstBuyerEntry[];
  cached?: boolean;
  balancesAgeSec?: number;
}

// Stage 3 D1: Operators (linked by funding transfers, evidence-only, score version unchanged)
export type FirstFunderStatus = 'found' | 'not_direct' | 'not_read';

export interface FirstFunderRecord {
  wallet: string;
  funder: string | null;
  txHash: string | null;
  block: number | null;
  blockTs: number | null;
  valueWei: string | null;
  valueHype: number | null;
  funderBalBeforeWei: string | null;
  funderPctMoved: number | null;
  funderNonceNow: number | null;
  funderIsContract?: boolean | null;
  /** All-time launch count of `funder` across Montra, Eleos, and Ascend (null = unread or skipped for infra/contract). */
  funderLaunchCount?: number | null;
  /** Unix epoch seconds when `funderLaunchCount` was last read on chain (refreshed at most once per day). */
  funderLaunchCountAt?: number | null;
  status: FirstFunderStatus;
  readAt: number;
}

export type OperatorLinkRule = 'money_chain' | 'shared_funder';

export interface OperatorLink {
  linkKey: string;
  fromWallet: string;
  toWallet: string;
  rule: OperatorLinkRule;
  txHash: string;
  block: number;
  blockTs: number | null;
  valueHype: number | null;
  pctMoved: number | null;
  secondSignal?: string | null;
  createdAt: number;
}

export type OperatorTokenOutcome = 'alive' | 'dead' | 'emptied' | 'unknown';

export interface OperatorTokenSummary {
  token: string;
  symbol: string;
  launchpad: Launchpad;
  creator: string;
  block: number;
  timestamp: number;
  score: number | null;
  band: Band | null;
  liquidityUsd: number | null;
  quoteLiquidityUsd?: number | null;
  outcome: OperatorTokenOutcome;
}

export interface OperatorGroup {
  id: string;
  aliases: string[];
  anchorWallet: string;
  wallets: string[];
  links: OperatorLink[];
  tokens: OperatorTokenSummary[];
  totalTokens: number;
  deadTokens: number;
  emptiedTokens: number;
  aliveTokens: number;
  unknownTokens: number;
  updatedAt: number;
  /** Stored stop reason once a background deep trace completes (e.g. `max_hops_200`, `non_creator_funder`). */
  traceStopReason?: string | null;
  /** True when the trace stopped at a cap/incomplete reason rather than a complete chain end. */
  traceTruncated?: boolean;
}

export type OperatorGroupKind = 'money_chain' | 'shared_funder' | 'mixed';

export interface OperatorTraceJob {
  rootWallet: string;
  nextWallet: string;
  hintBlock: number | null;
  hopsDone: number;
  maxHops: number;
  status: 'queued' | 'running' | 'done';
  stopReason: string | null;
  createdAt?: number;
  updatedAt: number;
}

export interface CreatorOperatorResponse {
  wallet: string;
  walletAgeMinutes: number | null;
  fundingStatus: FirstFunderStatus | 'pending';
  firstFunder: FirstFunderRecord | null;
  operator: OperatorGroup | null;
  chainCreatorCount: number;
  summaryLine: string | null;
  excludedFunderReason: string | null;
  /** True while the background deep chain trace (up to 200 hops) is queued or running for this operator. */
  traceInProgress?: boolean;
  /** True when a completed deep trace hit a cap (e.g. `max_hops_200`) rather than a natural chain end. */
  traceTruncated?: boolean;
  /** Stored stop reason for a completed deep trace. */
  traceStopReason?: string | null;
  /** Structural link kind of the operator group (`money_chain` | `shared_funder` | `mixed`). */
  groupKind?: OperatorGroupKind | null;
  /** Number of creator wallets linked by money-chain sweeps. */
  moneyChainCreatorCount?: number;
  /** Number of other creator wallets linked via shared-funder transfers. */
  sharedFunderOtherCount?: number;
}

// Stage 3 D5: Operators directory (/v1/operators & /operators)
export type OperatorDirectorySort = 'active' | 'tokens' | 'wallets' | 'recent';
export type OperatorTraceState = 'done' | 'still_tracing' | 'capped';

export interface OperatorDirectoryRow {
  id: string;
  code: string;
  wallets: number;
  walletsDisplay: string;
  walletsCapped: boolean;
  /** Up to 3 representative member wallet addresses for directory wallet links (/wallet/:address). */
  sampleWallets?: string[];
  tokens: number;
  died: number;
  alive: number;
  unknown: number;
  checked: number;
  diedShare: number | null;
  launchpads: Partial<Record<Launchpad, number>>;
  firstLaunchAt: number | null;
  lastLaunchAt: number | null;
  launchesLast60m: number;
  launchesLast24h: number;
  linkRules: {
    money_chain: number;
    shared_funder: number;
  };
  traceState: OperatorTraceState;
  traceStopReason: string | null;
}

export interface OperatorsDirectoryTotals {
  operators: number;
  wallets: number;
  walletsHasCapped: boolean;
  tokens: number;
  died: number;
  alive: number;
  unknown: number;
  checked: number;
  activeLast60m: number;
}

export interface OperatorsDirectoryResponse {
  sort: OperatorDirectorySort;
  limit: number;
  builtAtMs: number;
  cached: boolean;
  totals: OperatorsDirectoryTotals;
  activeNow: OperatorDirectoryRow[];
  operators: OperatorDirectoryRow[];
  hasMore: boolean;
  nextCursor: string | null;
}

export interface OperatorsDirectoryHealth {
  rows: number;
  builtAtMs: number | null;
  buildMs: number | null;
}

// Stage 3 D6: Public Track record (/v1/track-record & /track-record)
export type TrackRecordWindow = '7d' | '30d' | 'all';
export type TrackRecordOutcome = 'died' | 'alive' | 'not_checked' | 'scored_late';

export interface TrackRecordBandRow {
  band: Band;
  tokens: number;
  died: number;
  alive: number;
  notChecked: number;
  checked: number;
  /** Died % of checked (0..100, 1 decimal), or null when checked < 20 (minSampleForShare). */
  diedShare: number | null;
}

export interface TrackRecordBandTable {
  rows: TrackRecordBandRow[];
  totals: {
    tokens: number;
    died: number;
    alive: number;
    notChecked: number;
    checked: number;
    diedShare: number | null;
  };
}

export interface TrackRecordLaunchpadSplit {
  launchpad: Launchpad | 'other';
  label: string;
  table: TrackRecordBandTable;
}

export interface TrackRecordFarmSplit {
  kind: 'not_farm' | 'launch_farm';
  label: string;
  table: TrackRecordBandTable;
}

export interface TrackRecordVersionSplit {
  scoreVersion: number;
  label: string;
  current: boolean;
  table: TrackRecordBandTable;
}

export interface TrackRecordMiss {
  token: string;
  symbol: string;
  launchpad: Launchpad | null;
  firstScore: number;
  band: Band;
  scoreVersion: number;
  scoredAt: number;
  reason: string;
}

export interface TrackRecordResponse {
  window: TrackRecordWindow;
  windowDays: number | null;
  minSampleForShare: number;
  builtAtMs: number;
  cached: boolean;
  backlog: number;
  scoredLate: number;
  overall: TrackRecordBandTable;
  byLaunchpad: TrackRecordLaunchpadSplit[];
  byFarm: TrackRecordFarmSplit[];
  byScoreVersion: TrackRecordVersionSplit[];
  misses: {
    lowDied: TrackRecordMiss[];
    highAlive: TrackRecordMiss[];
  };
}

export interface TrackRecordHealth {
  decided: number;
  backlog: number;
  waiting: number;
  lastBatchMs: number | null;
  builtAtMs: number | null;
  buildMs: number | null;
}

// Stage 3 D7: Wallet profile (/v1/wallet/:address & /wallet/:address)
export type WalletLabelKind =
  | 'creator'
  | 'launch_farm'
  | 'operator_member'
  | 'funder_of_creators'
  | 'early_buyer';

export interface WalletLabel {
  kind: WalletLabelKind;
  text: string;
  href?: string;
}

export type WalletLaunchOutcome = 'died' | 'alive' | 'not_checked' | 'scored_late' | 'in_window';

export interface WalletLaunchRow {
  token: string;
  symbol: string;
  launchpad: Launchpad | null;
  launchedAt: number | null;
  createdBlock: number | null;
  firstScore: number | null;
  firstBand: Band | null;
  scoreVersion: number | null;
  outcome: WalletLaunchOutcome;
  outcomeReason: string | null;
}

export interface WalletFirstFunderInfo {
  funder: string;
  valueHype: number | null;
  pctMoved: number | null;
  block: number | null;
  blockTs: number | null;
  txHash: string | null;
}

export interface WalletFundedCreator {
  wallet: string;
  launchCount: number;
  rule: 'money_chain' | 'shared_funder';
  valueHype: number | null;
  pctMoved: number | null;
  block: number | null;
  blockTs: number | null;
  txHash: string | null;
}

export interface WalletEarlyBuy {
  token: string;
  symbol: string;
  launchpad: Launchpad | null;
  launchedAt: number | null;
  rank: number;
  blocksAfterLaunch: number;
  firstBuyBlock: number;
  firstBuyTx: string;
  pctSupply: number;
  buyCount: number;
  tags: FirstBuyerTag[];
  status: FirstBuyerStatus;
  pctLeft: number | null;
  soldPct: number | null;
  movedPct: number | null;
}

export interface WalletChainState {
  status: 'ok' | 'unavailable';
  balanceHype: number | null;
  txCount: number | null;
  cached: boolean;
}

export interface WalletSummary {
  tokens: number;
  died: number;
  alive: number;
  notChecked: number;
  scoredLate: number;
  inWindow: number;
  checked: number;
  diedShare: number | null;
}

export interface WalletOperatorInfo {
  id: string;
  code: string;
  rules: Array<'money_chain' | 'shared_funder'>;
  wallets: number;
  walletsCapped: boolean;
}

export interface WalletProfileResponse {
  address: string;
  builtAtMs: number;
  cached: boolean;
  hasStoredActivity: boolean;
  chain: WalletChainState;
  labels: WalletLabel[];
  operator: WalletOperatorInfo | null;
  summary: WalletSummary;
  launches: {
    items: WalletLaunchRow[];
    total: number;
    hasMore: boolean;
    nextCursor: string | null;
  };
  funding: {
    firstFunder: WalletFirstFunderInfo | null;
    fundedCreators: WalletFundedCreator[];
  };
  earlyBuys: {
    items: WalletEarlyBuy[];
    total: number;
  };
}
