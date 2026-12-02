import type { Launch, Launchpad } from '../src/lib/types';

export type ScanSource = 'user' | 'auto';

export interface ScanRow {
  address: string;
  symbol: string;
  score: number | null;
  band: string | null;
  at: number;
  launchpad?: string | null;
  source?: ScanSource;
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
}

export interface PulseBatch {
  counts: CountRow[];
  creatorsByDay: { day: string; rows: CreatorRow[] }[];
  lastBlock: number;
  since?: number;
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
  /** Recent visitor-opened scans (`source = 'user'`) */
  recent(n: number): Promise<ScanRow[]>;
  /** Most recent scan for an address across both user and auto sources */
  lastScan(address: string): Promise<ScanRow | null>;
  ping(): Promise<boolean>;

  // Pulse
  getState(k: string): Promise<number | null>;
  setState(k: string, v: number): Promise<void>;
  recordPulseBatch(batch: PulseBatch): Promise<void>;
  counts(sinceHour: number): Promise<CountRow[]>;
  pulseScansSince(at: number): Promise<PulseScan[]>;
  busiest(day: string): Promise<CreatorRow | null>;

  // Auth & Watchlist
  putNonce(nonce: string, at: number): Promise<void>;
  takeNonce(nonce: string): Promise<number | null>;
  getWatch(wallet: string): Promise<string[] | null>;
  putWatch(wallet: string, tokens: string[], at: number): Promise<void>;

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
    concurrency: parseNumEnv(env.CONCURRENCY, 3, 1),
    tokenAddress: (env.TOKEN_ADDRESS ?? '').trim(),
    sessionSecret: (env.SESSION_SECRET ?? '').trim(),
    tierThresholds: (env.TIER_THRESHOLDS ?? '').trim(),
    treasuryAddress: (env.TREASURY_ADDRESS ?? '').trim(),
    tokenFeeBps: parseNumEnv(env.TOKEN_FEE_BPS, 300, 0),
    wcProjectId: (env.WC_PROJECT_ID ?? '').trim(),
  };
}
