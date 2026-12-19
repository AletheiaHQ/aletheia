import type { CreatorOperatorResponse, FirstBuyersResponse, OperatorGroup, ScanReport, Tier, TokenInfo } from '../../src/lib/types';
import type { RadarBackfillStatus } from '../../src/live/radarFilter';
import type { SingleSellQuoteResult } from '../../src/chain/quote';
import { isAddress, normalise } from '../../src/lib/address';
import type { AiClient } from '../ai';
import type { ReportCache } from '../engine/cache';
import type { Watch24Status } from '../engine/watch24';
import type { OperatorHealthStats, RadarOperatorChipInfo } from '../engine/operators';
import type { WalletChainReader } from '../engine/walletProfile';
import type { AppStore, Freshness, ServerConfig } from '../types';
import { BadRequest, UnsupportedMediaType } from '../validate';
import { handleApi } from './api';
import { handleAsk } from './ask';
import { handleAuth } from './auth';
import { handlePulse } from './pulse';
import { handleEngine } from './engine';
import { handleMcp } from './mcp';

export interface RouteCtx {
  config: ServerConfig;
  dbConfigured: boolean;
  store: AppStore;
  ai: AiClient;
  cache: ReportCache;
  scan: (address: string, opts?: { fresh?: boolean }) => Promise<ScanReport | null>;
  refreshExit?: (address: string, current: ScanReport) => Promise<ScanReport>;
  quoteSell?: (token: TokenInfo, usdIn: number) => Promise<SingleSellQuoteResult>;
  readFirstBuyers?: (token: TokenInfo) => Promise<FirstBuyersResponse>;
  refreshFirstBuyers?: (stored: FirstBuyersResponse, token: TokenInfo) => Promise<FirstBuyersResponse>;
  resolveTokenForBuyers?: (address: string) => Promise<TokenInfo>;
  onReportUpdated?: (address: string, report: ScanReport) => void;
  freshness: () => Freshness | null;
  lastTickAgeSec?: () => number | null;
  rpcLatencyMs?: () => number | null;
  watch24Status?: () => Watch24Status | null;
  watch24StoppedToken?: (address: string) => { reason: string; field: string | null; code: string; stoppedAt: number } | null;
  radarBackfillStatus?: () => RadarBackfillStatus | null;
  getCreatorOperator?: (wallet: string, hintBlock?: number | null) => Promise<CreatorOperatorResponse>;
  getOperatorById?: (idOrAlias: string) => Promise<OperatorGroup | null>;
  getCreatorRadarOperator?: (creator: string, token?: string | null) => RadarOperatorChipInfo | null;
  operatorStats?: () => OperatorHealthStats | null;
  readWalletChainState?: WalletChainReader;
  queueInfo: () => { user: number; auto: number; running: number };
  tierOf: (wallet: string) => Promise<Tier>;
  htmlTemplate: () => string;
  clientIp: (req: Request) => string;
  now?: () => number;
}

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });

export const utcDay = (t = Date.now()) => new Date(t).toISOString().slice(0, 10);

export const launched = (cfg: ServerConfig) => !!cfg.tokenAddress && isAddress(cfg.tokenAddress);

export const isOwnToken = (address: string, cfg: ServerConfig): boolean =>
  launched(cfg) && isAddress(address) && normalise(address) === normalise(cfg.tokenAddress);

export function handleParseError(e: unknown): Response | null {
  if (e instanceof UnsupportedMediaType) return json({ error: 'unsupported_media_type', detail: e.message }, 415);
  if (e instanceof BadRequest) return json({ error: 'bad_request', detail: e.message }, 400);
  return null;
}

export async function dispatchRoute(req: Request, ctx: RouteCtx): Promise<Response | null> {
  const url = new URL(req.url);
  const path = url.pathname;
  const method = req.method.toUpperCase();

  const res =
    (await handleMcp(req, url, method, path, ctx)) ??
    (await handleEngine(req, url, method, path, ctx)) ??
    (await handleApi(req, url, method, path, ctx)) ??
    (await handleAsk(req, method, path, ctx)) ??
    (await handlePulse(method, path, ctx)) ??
    (await handleAuth(req, method, path, ctx));

  return res;
}
