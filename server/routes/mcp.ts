// Stage 3 D8: Stateless Streamable HTTP MCP endpoint (POST /mcp, JSON-RPC 2.0).
// Hand-written stateless JSON-RPC 2.0 subset (initialize, notifications/*, ping, tools/list, tools/call)
// wrapping Aletheia's existing read-only engine paths and rate limits with zero added dependencies.
import { isAddress, normalise } from '../../src/lib/address';
import { isTraceStopTruncated } from '../../src/scan/operators';
import type {
  OperatorGroup,
  OperatorsDirectoryResponse,
  ScanReport,
  TrackRecordResponse,
  WalletProfileResponse,
} from '../../src/lib/types';
import type { RadarQueryResponse } from '../../src/live/radarFilter';
import { extractOperatorCode } from '../engine/operatorDirectory';
import { getMcpHealth, recordMcpCall, recordMcpError, resetMcpStats } from '../engine/mcpStats';
import { handleEngine } from './engine';
import { json, type RouteCtx } from './context';

export { getMcpHealth, resetMcpStats };

export const MCP_PROTOCOL_VERSION = '2025-03-26';
const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2025-03-26', '2024-11-05']);
export const MCP_PER_MINUTE = 30;
export const MCP_MAX_BODY_BYTES = 16 * 1024;
export const MCP_DISCLAIMER = 'A score is a signal, not a guarantee. Not financial advice.';

const MCP_SERVER_INFO = {
  name: 'aletheia',
  version: '0.1.0',
} as const;

export interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: {
    readOnlyHint: true;
    destructiveHint: false;
    idempotentHint: boolean;
    openWorldHint: false;
  };
}

export const MCP_TOOLS: ReadonlyArray<McpToolDef> = [
  {
    name: 'scan_token',
    description:
      'Read an on-chain risk report summary for an Elysium (chain 99901) token: score, band, the 7 check levels and values, forced rules, linked operator line, scan timestamp, and report URL. Uses cached reports by default; set fresh=true to request a new chain read (subject to the 10/min fresh-scan limit).',
    inputSchema: {
      type: 'object',
      properties: {
        address: {
          type: 'string',
          description: 'Elysium token contract address (0x followed by 40 hex characters).',
        },
        fresh: {
          type: 'boolean',
          description: 'If true, force a live re-read instead of returning a cached report (default false).',
        },
      },
      required: ['address'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'get_operator',
    description:
      'Look up a funding-linked Elysium creator network by neutral operator ID (for example "B017" or "Operator #B017"). Resolves historical merged aliases and returns wallet counts, token fate counts, and recent tokens.',
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: 'Operator ID or hex code (for example "B017" or "Operator #B017").',
        },
      },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'get_wallet',
    description:
      'Read stored Aletheia activity and current Elysium balance/transaction count for a wallet address: proven labels, launched tokens and 24 h outcomes, native HYPE funding links, and early participation records.',
    inputSchema: {
      type: 'object',
      properties: {
        address: {
          type: 'string',
          description: 'Elysium wallet address (0x followed by 40 hex characters).',
        },
      },
      required: ['address'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'list_operators',
    description:
      'List funding-linked creator networks from Aletheia\'s operators directory sorted by recent activity, token count, wallet count, or most recent launch.',
    inputSchema: {
      type: 'object',
      properties: {
        sort: {
          type: 'string',
          enum: ['active', 'tokens', 'wallets', 'recent'],
          description: 'Sort order (default "active").',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          description: 'Number of operators to return, 1 to 50 (default 20).',
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'recent_launches',
    description:
      'List recent Elysium launchpad tokens from Live Radar across Montra, Ascend, and Eleos, with risk scores, bands, and launch-farm status.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          description: 'Number of launches to return, 1 to 50 (default 20).',
        },
        hideFarms: {
          type: 'boolean',
          description: 'Exclude wallets flagged under the 24 h launch-farm rule (default true).',
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'track_record',
    description:
      'Read Aletheia\'s public track record comparing tokens\' first risk scores against their 24-hour on-chain outcomes, broken down by band, launchpad, and launch-farm status.',
    inputSchema: {
      type: 'object',
      properties: {
        window: {
          type: 'string',
          enum: ['7d', '30d', 'all'],
          description: 'Lookback window (default "all").',
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

type JsonRpcId = string | number | null;

function rpcOk(id: JsonRpcId, result: unknown, status = 200): Response {
  return json({ jsonrpc: '2.0', id, result }, status);
}

function rpcErr(
  id: JsonRpcId,
  code: number,
  message: string,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return json({ jsonrpc: '2.0', id, error: { code, message } }, status, headers);
}

function withDisclaimer(payload: unknown): string {
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2);
  return `${body}\n\n${MCP_DISCLAIMER}`;
}

function toolOk(data: Record<string, unknown>) {
  return {
    content: [{ type: 'text' as const, text: withDisclaimer(data) }],
    structuredContent: { ...data, disclaimer: MCP_DISCLAIMER },
    isError: false,
  };
}

function toolErr(message: string) {
  return {
    content: [{ type: 'text' as const, text: withDisclaimer(`Error: ${message}`) }],
    isError: true,
  };
}

function siteOrigin(url: URL, ctx: RouteCtx): string {
  return ctx.config.siteDomain ? `https://${ctx.config.siteDomain}` : url.origin;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

async function invokeEngineGet(
  url: URL,
  innerPathAndQuery: string,
  callerIp: string,
  ctx: RouteCtx,
): Promise<{ status: number; body: Record<string, unknown> | null }> {
  const innerUrl = new URL(innerPathAndQuery, url.origin);
  const innerReq = new Request(innerUrl.href, { method: 'GET' });
  const innerCtx: RouteCtx = { ...ctx, clientIp: () => callerIp };
  const res = await handleEngine(innerReq, innerUrl, 'GET', innerUrl.pathname, innerCtx);
  if (!res) return { status: 404, body: null };
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = (await res.json()) as Record<string, unknown>;
  } catch {
    parsed = null;
  }
  return { status: res.status, body: parsed };
}

function resolveOperatorLine(report: ScanReport, ctx: RouteCtx): string | null {
  const creatorCheck = report.checks.find((c) => c.id === 'creator');
  if (creatorCheck?.value && /Operator\s+#[0-9a-fA-F]{4,8}/.test(creatorCheck.value)) {
    const idx = creatorCheck.value.indexOf('funding-linked to Operator #');
    if (idx >= 0) return creatorCheck.value.slice(idx);
    const opIdx = creatorCheck.value.indexOf('Operator #');
    if (opIdx >= 0) return creatorCheck.value.slice(opIdx);
  }
  const creator = report.token?.creator?.toLowerCase();
  if (!creator) return null;
  const chip = ctx.getCreatorRadarOperator?.(creator, report.token?.address ?? null);
  if (chip?.operatorId) return `Funding-linked to ${chip.operatorId}`;
  return null;
}

const CHECK_ORDER = ['creator', 'holders', 'exit', 'liquidity', 'contract', 'socials', 'live'] as const;

async function runTool(
  name: string,
  args: Record<string, unknown>,
  url: URL,
  callerIp: string,
  ctx: RouteCtx,
): Promise<
  | { kind: 'invalid_params'; message: string }
  | { kind: 'ok'; result: ReturnType<typeof toolOk> }
  | { kind: 'tool_error'; result: ReturnType<typeof toolErr> }
> {
  const origin = siteOrigin(url, ctx);

  if (name === 'scan_token') {
    if (typeof args.address !== 'string' || !isAddress(args.address)) {
      return { kind: 'invalid_params', message: 'address must be a valid 0x Elysium token address.' };
    }
    if (args.fresh !== undefined && typeof args.fresh !== 'boolean') {
      return { kind: 'invalid_params', message: 'fresh must be a boolean when provided.' };
    }
    const addr = normalise(args.address);
    const fresh = args.fresh === true;
    const { status, body } = await invokeEngineGet(
      url,
      `/v1/scan/${addr}${fresh ? '?fresh=1' : ''}`,
      callerIp,
      ctx,
    );
    if (status === 429) {
      return {
        kind: 'tool_error',
        result: toolErr(
          fresh
            ? 'Fresh scan rate limit exceeded (10 fresh scans per minute). Retry shortly or call without fresh=true to read the cached report.'
            : 'Scan rate limit exceeded (20 uncached scans per minute). Retry shortly.',
        ),
      };
    }
    if (status >= 400 || !body) {
      return {
        kind: 'tool_error',
        result: toolErr(
          typeof body?.error === 'string' ? `Scan failed (${body.error}).` : `Scan unavailable (HTTP ${status}).`,
        ),
      };
    }
    if (body.ownToken === true) {
      return {
        kind: 'ok',
        result: toolOk({
          address: addr,
          ownToken: true,
          score: null,
          band: null,
          note: 'Aletheia does not score its own token.',
          reportUrl: `${origin}/scan/${addr}`,
        }),
      };
    }
    const report = body.report as ScanReport | null;
    if (!report || !report.token) {
      return {
        kind: 'tool_error',
        result: toolErr(report?.error ? `Scan did not finish: ${report.error}` : 'No token report available.'),
      };
    }
    const checkMap = new Map(report.checks.map((c) => [c.id, c]));
    const checks = CHECK_ORDER.map((id) => {
      const c = checkMap.get(id);
      return {
        id,
        level: c?.level ?? 'unknown',
        value: c?.value ?? 'not measured',
      };
    });
    const forcedRules = report.forcedHighs ?? (report.forcedHigh ? [report.forcedHigh] : []);
    const operatorLine = resolveOperatorLine(report, ctx);
    return {
      kind: 'ok',
      result: toolOk({
        address: addr,
        symbol: report.token.symbol,
        name: report.token.name,
        launchpad: report.token.launchpad,
        creator: report.token.creator,
        score: report.score,
        band: report.band,
        scoreVersion: report.scoreVersion ?? null,
        checks,
        forcedRules,
        operatorLine,
        scannedAt: report.scannedAt,
        cached: Boolean(body.cached),
        reportUrl: `${origin}/scan/${addr}`,
      }),
    };
  }

  if (name === 'get_operator') {
    if (typeof args.id !== 'string' || !args.id.trim() || args.id.trim().length > 32) {
      return { kind: 'invalid_params', message: 'id must be a non-empty operator ID (for example "B017" or "Operator #B017").' };
    }
    const rawId = args.id.trim();
    if (!/^(?:(?:Operator\s+)?#)?[0-9a-fA-F]{4,8}$/i.test(rawId)) {
      return { kind: 'invalid_params', message: 'id must be an operator hex code such as "B017" or "Operator #B017".' };
    }
    const { status, body } = await invokeEngineGet(
      url,
      `/v1/operator/${encodeURIComponent(rawId)}`,
      callerIp,
      ctx,
    );
    if (status === 429) {
      return { kind: 'tool_error', result: toolErr('Operator lookup rate limit exceeded (40 per minute).') };
    }
    if (status === 404) {
      return { kind: 'tool_error', result: toolErr(`Operator "${rawId}" was not found.`) };
    }
    if (status >= 400 || !body) {
      return { kind: 'tool_error', result: toolErr(`Operator lookup unavailable (HTTP ${status}).`) };
    }
    const grp = body as unknown as OperatorGroup;
    const code = extractOperatorCode(grp.id);
    const died = grp.deadTokens + grp.emptiedTokens;
    const walletsCapped = Boolean(grp.traceTruncated || isTraceStopTruncated(grp.traceStopReason));
    const traceState = walletsCapped ? 'capped' : 'done';
    let moneyChain = 0;
    let sharedFunder = 0;
    for (const lnk of grp.links) {
      if (lnk.rule === 'money_chain') moneyChain++;
      else if (lnk.rule === 'shared_funder') sharedFunder++;
    }
    const aliases = Array.isArray(grp.aliases) ? grp.aliases : [];
    return {
      kind: 'ok',
      result: toolOk({
        id: grp.id,
        wallets: grp.wallets.length,
        walletsCapped,
        tokens: grp.totalTokens,
        died,
        alive: grp.aliveTokens,
        notChecked: grp.unknownTokens,
        traceState,
        traceStopReason: grp.traceStopReason ?? null,
        linkRules: {
          money_chain: moneyChain,
          shared_funder: sharedFunder,
        },
        aliasCount: aliases.length,
        operatorUrl: `${origin}/operator/${encodeURIComponent(code)}`,
        aliases: aliases.slice(0, 5),
        anchorWallet: grp.anchorWallet,
        sampleWallets: grp.wallets.slice(0, 5),
        latestTokens: grp.tokens.slice(0, 10).map((t) => ({
          token: t.token,
          symbol: t.symbol,
          launchpad: t.launchpad,
          creator: t.creator,
          score: t.score,
          band: t.band,
          outcome: t.outcome,
        })),
      }),
    };
  }

  if (name === 'get_wallet') {
    if (typeof args.address !== 'string' || !isAddress(args.address)) {
      return { kind: 'invalid_params', message: 'address must be a valid 0x Elysium wallet address.' };
    }
    const addr = normalise(args.address);
    const { status, body } = await invokeEngineGet(url, `/v1/wallet/${addr}?limit=20`, callerIp, ctx);
    if (status === 429) {
      return { kind: 'tool_error', result: toolErr('Wallet lookup rate limit exceeded (40 per minute).') };
    }
    if (status >= 400 || !body) {
      return { kind: 'tool_error', result: toolErr(`Wallet lookup unavailable (HTTP ${status}).`) };
    }
    const wp = body as unknown as WalletProfileResponse;
    return {
      kind: 'ok',
      result: toolOk({
        address: wp.address,
        hasStoredActivity: wp.hasStoredActivity,
        labels: wp.labels.map((l) => ({ kind: l.kind, text: l.text })),
        chain: {
          status: wp.chain.status,
          balanceHype: wp.chain.balanceHype,
          txCount: wp.chain.txCount,
        },
        operator: wp.operator,
        summary: wp.summary,
        launchesTotal: wp.launches.total,
        latestLaunches: wp.launches.items.slice(0, 10).map((l) => ({
          token: l.token,
          symbol: l.symbol,
          launchpad: l.launchpad,
          launchedAt: l.launchedAt,
          firstScore: l.firstScore,
          firstBand: l.firstBand,
          outcome: l.outcome,
        })),
        funding: {
          firstFunder: wp.funding.firstFunder,
          fundedCreatorsCount: wp.funding.fundedCreators.length,
          fundedCreators: wp.funding.fundedCreators.slice(0, 10),
        },
        earlyBuysTotal: wp.earlyBuys.total,
        earlyBuys: wp.earlyBuys.items.slice(0, 10).map((eb) => ({
          token: eb.token,
          symbol: eb.symbol,
          launchpad: eb.launchpad,
          rank: eb.rank,
          pctSupply: eb.pctSupply,
          status: eb.status,
        })),
        walletUrl: `${origin}/wallet/${wp.address}`,
      }),
    };
  }

  if (name === 'list_operators') {
    const sort = args.sort === undefined ? 'active' : args.sort;
    if (sort !== 'active' && sort !== 'tokens' && sort !== 'wallets' && sort !== 'recent') {
      return { kind: 'invalid_params', message: 'sort must be one of "active", "tokens", "wallets", or "recent".' };
    }
    let limit = 20;
    if (args.limit !== undefined) {
      if (typeof args.limit !== 'number' || !Number.isInteger(args.limit) || args.limit < 1 || args.limit > 50) {
        return { kind: 'invalid_params', message: 'limit must be an integer between 1 and 50.' };
      }
      limit = args.limit;
    }
    const { status, body } = await invokeEngineGet(
      url,
      `/v1/operators?sort=${encodeURIComponent(sort)}&limit=${limit}`,
      callerIp,
      ctx,
    );
    if (status === 429) {
      return { kind: 'tool_error', result: toolErr('Operators directory rate limit exceeded (40 per minute).') };
    }
    if (status >= 400 || !body) {
      return { kind: 'tool_error', result: toolErr(`Operators directory unavailable (HTTP ${status}).`) };
    }
    const dir = body as unknown as OperatorsDirectoryResponse;
    return {
      kind: 'ok',
      result: toolOk({
        sort: dir.sort,
        totals: dir.totals,
        operators: dir.operators.map((op) => ({
          id: op.id,
          code: op.code,
          walletsDisplay: op.walletsDisplay,
          tokens: op.tokens,
          died: op.died,
          alive: op.alive,
          unknown: op.unknown,
          diedShare: op.diedShare,
          launchesLast24h: op.launchesLast24h,
          sampleWallets: op.sampleWallets ?? [],
          operatorUrl: `${origin}/operator/${encodeURIComponent(op.code)}`,
        })),
        hasMore: dir.hasMore,
        operatorsUrl: `${origin}/operators`,
      }),
    };
  }

  if (name === 'recent_launches') {
    let limit = 20;
    if (args.limit !== undefined) {
      if (typeof args.limit !== 'number' || !Number.isInteger(args.limit) || args.limit < 1 || args.limit > 50) {
        return { kind: 'invalid_params', message: 'limit must be an integer between 1 and 50.' };
      }
      limit = args.limit;
    }
    if (args.hideFarms !== undefined && typeof args.hideFarms !== 'boolean') {
      return { kind: 'invalid_params', message: 'hideFarms must be a boolean when provided.' };
    }
    const hideFarms = args.hideFarms ?? true;
    const { status, body } = await invokeEngineGet(
      url,
      `/v1/launches?limit=${limit}&hideFarms=${hideFarms ? '1' : '0'}`,
      callerIp,
      ctx,
    );
    if (status >= 400 || !body) {
      return { kind: 'tool_error', result: toolErr(`Recent launches unavailable (HTTP ${status}).`) };
    }
    const rad = body as unknown as RadarQueryResponse;
    return {
      kind: 'ok',
      result: toolOk({
        hideFarms,
        totalMatching: rad.totalMatching,
        hiddenFarmsCount: rad.hiddenFarmsCount,
        launches: rad.launches.map((l) => ({
          token: l.token,
          symbol: l.symbol,
          launchpad: l.launchpad,
          creator: l.creator,
          timestamp: l.timestamp,
          scanned: l.scanned,
          score: l.score,
          band: l.band,
          launchFarm: l.launchFarm,
          operatorId: l.operatorId ?? null,
          reportUrl: `${origin}/scan/${l.token}`,
        })),
        liveUrl: `${origin}/live`,
      }),
    };
  }

  if (name === 'track_record') {
    const win = args.window === undefined ? 'all' : args.window;
    if (win !== '7d' && win !== '30d' && win !== 'all') {
      return { kind: 'invalid_params', message: 'window must be one of "7d", "30d", or "all".' };
    }
    const { status, body } = await invokeEngineGet(
      url,
      `/v1/track-record?window=${encodeURIComponent(win)}`,
      callerIp,
      ctx,
    );
    if (status === 429) {
      return { kind: 'tool_error', result: toolErr('Track record rate limit exceeded (40 per minute).') };
    }
    if (status >= 400 || !body) {
      return { kind: 'tool_error', result: toolErr(`Track record unavailable (HTTP ${status}).`) };
    }
    const tr = body as unknown as TrackRecordResponse;
    return {
      kind: 'ok',
      result: toolOk({
        window: tr.window,
        totals: tr.overall.totals,
        scoredLate: tr.scoredLate,
        backlog: tr.backlog,
        byBand: tr.overall.rows,
        byLaunchpad: tr.byLaunchpad,
        byFarm: tr.byFarm,
        trackRecordUrl: `${origin}/track-record`,
      }),
    };
  }

  return { kind: 'invalid_params', message: `Unknown tool: ${name}` };
}

export async function handleMcp(
  req: Request,
  url: URL,
  method: string,
  path: string,
  ctx: RouteCtx,
): Promise<Response | null> {
  if (path !== '/mcp') return null;

  const nowMs = (ctx.now ?? Date.now)();

  if (method !== 'POST') {
    return json({ error: 'method_not_allowed', detail: 'Use POST /mcp with JSON-RPC 2.0.' }, 405, {
      allow: 'POST',
    });
  }

  recordMcpCall(nowMs);

  const ct = (req.headers.get('content-type') ?? '').toLowerCase();
  if (!ct.startsWith('application/json')) {
    recordMcpError(nowMs);
    return rpcErr(null, -32600, 'Content-Type must be application/json.', 415);
  }

  const lenHeader = Number(req.headers.get('content-length') ?? 0);
  if (Number.isFinite(lenHeader) && lenHeader > MCP_MAX_BODY_BYTES) {
    recordMcpError(nowMs);
    return rpcErr(null, -32600, `Request body exceeds ${MCP_MAX_BODY_BYTES} byte limit.`, 413);
  }

  let rawText: string;
  try {
    rawText = await req.text();
  } catch {
    recordMcpError(nowMs);
    return rpcErr(null, -32700, 'Could not read request body.', 400);
  }

  if (Buffer.byteLength(rawText, 'utf8') > MCP_MAX_BODY_BYTES) {
    recordMcpError(nowMs);
    return rpcErr(null, -32600, `Request body exceeds ${MCP_MAX_BODY_BYTES} byte limit.`, 413);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    recordMcpError(nowMs);
    return rpcErr(null, -32700, 'Invalid JSON body.', 400);
  }

  if (!isPlainObject(parsed) || parsed.jsonrpc !== '2.0' || typeof parsed.method !== 'string') {
    recordMcpError(nowMs);
    return rpcErr(null, -32600, 'Invalid JSON-RPC 2.0 request object.', 400);
  }

  const hasId = Object.prototype.hasOwnProperty.call(parsed, 'id') && parsed.id !== undefined;
  const rawId = parsed.id;
  if (hasId && rawId !== null && typeof rawId !== 'string' && typeof rawId !== 'number') {
    recordMcpError(nowMs);
    return rpcErr(null, -32600, 'JSON-RPC id must be a string, number, or null.', 400);
  }
  const id: JsonRpcId = hasId ? (rawId as JsonRpcId) : null;
  const rpcMethod = parsed.method;
  const params = parsed.params;

  // Per-IP rate limit across POST /mcp as a whole
  const ip = ctx.clientIp(req);
  const minute = Math.floor(nowMs / 60_000);
  try {
    if ((await ctx.store.hit('mcp:' + ip, minute)) > MCP_PER_MINUTE) {
      recordMcpError(nowMs);
      const retryAfter = String(Math.max(1, 60 - Math.floor((nowMs % 60_000) / 1000)));
      return rpcErr(
        id,
        -32029,
        `Rate limit exceeded (${MCP_PER_MINUTE} MCP calls per minute). Try again shortly.`,
        429,
        { 'retry-after': retryAfter },
      );
    }
  } catch {
    recordMcpError(nowMs);
    return rpcErr(id, -32603, 'Rate limit store unavailable.', 503);
  }

  // Stateless JSON-RPC notifications (e.g. notifications/initialized) -> 202 Accepted
  if (!hasId) {
    if (rpcMethod.startsWith('notifications/')) {
      return new Response(null, { status: 202, headers: { 'cache-control': 'no-store' } });
    }
    recordMcpError(nowMs);
    return rpcErr(null, -32600, 'Request id is required for non-notification methods.', 400);
  }

  if (rpcMethod === 'initialize') {
    const requestedVersion =
      isPlainObject(params) && typeof params.protocolVersion === 'string'
        ? params.protocolVersion
        : MCP_PROTOCOL_VERSION;
    const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
      ? requestedVersion
      : MCP_PROTOCOL_VERSION;
    return rpcOk(id, {
      protocolVersion,
      capabilities: { tools: {} },
      serverInfo: MCP_SERVER_INFO,
      instructions:
        'Read-only on-chain risk data for Elysium (chain 99901). A score is a signal, not a guarantee. Not financial advice.',
    });
  }

  if (rpcMethod === 'ping') {
    return rpcOk(id, {});
  }

  if (rpcMethod === 'tools/list') {
    return rpcOk(id, { tools: MCP_TOOLS });
  }

  if (rpcMethod === 'tools/call') {
    if (!isPlainObject(params) || typeof params.name !== 'string' || !params.name.trim()) {
      recordMcpError(nowMs);
      return rpcErr(id, -32602, 'tools/call requires a non-empty string tool name.');
    }
    const toolArgs = params.arguments === undefined ? {} : params.arguments;
    if (!isPlainObject(toolArgs)) {
      recordMcpError(nowMs);
      return rpcErr(id, -32602, 'tools/call arguments must be a JSON object.');
    }
    try {
      const outcome = await runTool(params.name.trim(), toolArgs, url, ip, ctx);
      if (outcome.kind === 'invalid_params') {
        recordMcpError(nowMs);
        return rpcErr(id, -32602, outcome.message);
      }
      if (outcome.kind === 'tool_error') {
        recordMcpError(nowMs);
        return rpcOk(id, outcome.result);
      }
      return rpcOk(id, outcome.result);
    } catch {
      recordMcpError(nowMs);
      return rpcErr(id, -32603, 'Internal error executing MCP tool.', 500);
    }
  }

  recordMcpError(nowMs);
  return rpcErr(id, -32601, `Method not found: ${rpcMethod}`);
}
