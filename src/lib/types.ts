export type Launchpad = 'montra' | 'ascend' | 'eleos';
export type Level = 'low' | 'caution' | 'high' | 'unknown';
export type Band = 'low' | 'caution' | 'high';
export type CheckId = 'creator' | 'holders' | 'liquidity' | 'contract' | 'socials';
export const CHECK_IDS: CheckId[] = ['creator', 'holders', 'liquidity', 'contract', 'socials'];
export interface CheckResult { id: CheckId; level: Level; value: string; evidence: string[]; incomplete?: boolean }
export interface ForcedHigh {
  code: 'first_block_snipe' | 'cannot_sell' | 'transfers_blocked';
  reason: string;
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
  /** on-chain pool identifiers & market snapshot (Stage 0) */
  poolId?: string | null; poolManager?: string | null; currency0?: string | null; currency1?: string | null;
  initTick?: number | null; initTxHash?: string | null;
  /** Launch block timestamp in epoch seconds when available (V3) */
  createdAtTs?: number | null;
  /** Any secondary Uniswap v4 pools for this token across all watched PoolManagers (B1.2) */
  otherPools?: PoolDescriptor[];
  priceUsd?: number | null; marketCapUsd?: number | null; quoteLiquidityUsd?: number | null; twoSidedLiquidityUsd?: number | null;
}
export interface ScanReport {
  token: TokenInfo | null;          // null => not a token
  checks: CheckResult[];            // always 5 in B1, in CheckId order
  score: number | null;             // null when < 3 checks known (unless forcedHigh is set)
  band: Band | null;
  /** Forced HIGH override (B1.3): score is max(score, 65) and reason is displayed under the score on every surface */
  forcedHigh?: ForcedHigh | null;
  /** Net % of total supply bought in the launch pool's creation block (B1.1), or null when unreadable / non-pool */
  firstBlockBuyPct?: number | null;
  /** True when the launch-block Swap log read failed (B1.1: incomplete, never 0%) */
  firstBlockIncomplete?: boolean;
  /** Scoring schema version (B1.4) so old and new scores never mix in Pulse / stats */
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
