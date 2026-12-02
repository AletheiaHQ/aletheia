export type Launchpad = 'montra' | 'ascend' | 'eleos';
export type Level = 'low' | 'caution' | 'high' | 'unknown';
export type Band = 'low' | 'caution' | 'high';
export type CheckId = 'creator' | 'holders' | 'liquidity' | 'contract' | 'socials';
export const CHECK_IDS: CheckId[] = ['creator', 'holders', 'liquidity', 'contract', 'socials'];
export interface CheckResult { id: CheckId; level: Level; value: string; evidence: string[] }
export interface TokenInfo { address: string; name: string; symbol: string; launchpad: Launchpad | null; createdBlock: number | null; creator?: string | null;
  /** the Uniswap v4 hook on the token's first pool (null = none), and whether that pool uses a dynamic fee */
  hook?: string | null; dynamicFee?: boolean }
export interface ScanReport {
  token: TokenInfo | null;          // null => not a token
  checks: CheckResult[];            // always 5, in CheckId order
  score: number | null;             // null when < 3 checks known
  band: Band | null;
  scannedAt: string;                // ISO
  durationMs: number;
  /** set when the chain could not be read at all (RPC down or rate-limited); never confused with "not a token" */
  error?: 'unavailable';
}
export interface Launch { token: string; launchpad: Launchpad; creator: string; block: number; timestamp: number }
export type Tier = 'scout' | 'bronze' | 'silver' | 'gold';
export interface Session { wallet: string; tier: Tier; exp: number }
export interface AskReply { answer: string; sources: CheckId[] }
export interface PulseHour { hour: number; launches: number; low: number; caution: number; high: number }
export interface PulseData {
  /** 24 UTC hours, oldest first; hour = unix seconds at the start of the hour; launches from the chain, low/caution/high from scans */
  hours: PulseHour[];
  launches24h: number;
  /** distinct tokens scanned with a score in the last 24 h */
  scanned: number;
  /** the risk split, or null while fewer than 20 tokens were scanned */
  split: { low: number; caution: number; high: number } | null;
  byLaunchpad: { launchpad: Launchpad; launches: number; low: number; caution: number; high: number }[];
  cleanest: { address: string; symbol: string; launchpad: Launchpad | null; score: number }[];
  busiestCreator: { address: string; launches: number; launchpad: Launchpad; lastToken: string } | null;
  /** unix seconds when counting began, if that is inside the 24 h window (fresh deploy) */
  countingSince: number | null;
}
export interface Stats { scansToday: number; recent: { address: string; symbol: string; score: number | null; band: string | null; at: number }[] }
