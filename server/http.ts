import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import { WebSocketServer, WebSocket } from 'ws';
import type { CreatorOperatorResponse, FirstBuyersResponse, OperatorGroup, ScanReport, Tier, TokenEvent, TokenInfo } from '../src/lib/types';
import type { RadarBackfillStatus } from '../src/live/radarFilter';
import type { SingleSellQuoteResult } from '../src/chain/quote';
import type { AiClient } from './ai';
import type { ReportCache } from './engine/cache';
import type { Watch24Status } from './engine/watch24';
import type { OperatorHealthStats, RadarOperatorChipInfo } from './engine/operators';
import { dispatchRoute, type RouteCtx } from './routes/context';
import { renderNotFoundPage } from './routes/api';
import { launchView } from './routes/engine';
import type { AppStore, Freshness, LaunchRow, ServerConfig } from './types';

const MAX_WS_CLIENTS = 1000;
const MAX_HTTP_BODY = 32 * 1024;

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

const COMPRESSIBLE = new Set(['.html', '.js', '.mjs', '.css', '.json', '.svg', '.txt']);

export function extractClientIp(req: http.IncomingMessage, trustProxyHops: number): string {
  const remote = req.socket?.remoteAddress || 'unknown';
  if (trustProxyHops <= 0) return remote;
  const raw = String(req.headers['x-forwarded-for'] ?? '');
  const parts = raw.split(',').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return remote;
  return parts[Math.max(0, parts.length - trustProxyHops)];
}

export interface UnifiedServerDeps {
  distDir: string;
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
  queueInfo: () => { user: number; auto: number; running: number };
  tierOf: (wallet: string) => Promise<Tier>;
  now?: () => number;
}

async function readNodeBody(req: http.IncomingMessage, maxBytes = MAX_HTTP_BODY): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += b.length;
    if (total > maxBytes) {
      chunks.push(b.subarray(0, Math.max(0, maxBytes - (total - b.length) + 1)));
      break;
    }
    chunks.push(b);
  }
  return Buffer.concat(chunks);
}

const SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'content-security-policy': [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data: blob:",
    "connect-src 'self' https://rpc.elysium.kinetiq.xyz https://api.dexscreener.com wss: ws:",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; '),
};

function isHttpsRequest(req: http.IncomingMessage): boolean {
  const xfProto = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim().toLowerCase();
  if (xfProto === 'https') return true;
  return Boolean((req.socket as { encrypted?: boolean } | undefined)?.encrypted);
}

function responseHeaders(req: http.IncomingMessage, extra: Record<string, string | string[]> = {}): Record<string, string | string[]> {
  return {
    ...SECURITY_HEADERS,
    ...(isHttpsRequest(req) ? { 'strict-transport-security': 'max-age=31536000' } : {}),
    ...extra,
  };
}

const GZIP_MIN_BYTES = 1024;

function isGzippableContentType(ct: string): boolean {
  const mime = ct.split(';')[0].trim().toLowerCase();
  return mime === 'text/html' || mime === 'application/json';
}

function appendVary(headers: Record<string, string | string[]>, token: string) {
  const existingKey = Object.keys(headers).find((k) => k.toLowerCase() === 'vary');
  if (!existingKey) {
    headers['vary'] = token;
    return;
  }
  const cur = Array.isArray(headers[existingKey]) ? headers[existingKey].join(', ') : headers[existingKey];
  if (!cur.toLowerCase().split(',').map((s) => s.trim()).includes(token.toLowerCase())) {
    headers[existingKey] = `${cur}, ${token}`;
  }
}

async function writeWebResponse(webRes: Response, req: http.IncomingMessage, res: http.ServerResponse) {
  const headers: Record<string, string | string[]> = responseHeaders(req);
  webRes.headers.forEach((v, k) => {
    if (k.toLowerCase() === 'set-cookie') return;
    headers[k.toLowerCase()] = v;
  });
  const cookies = typeof webRes.headers.getSetCookie === 'function' ? webRes.headers.getSetCookie() : [];
  if (cookies.length) headers['set-cookie'] = cookies;

  const ct = String(headers['content-type'] ?? '');
  const alreadyEncoded = 'content-encoding' in headers;
  const gzippable = !alreadyEncoded && isGzippableContentType(ct);

  // E3: Compress HTML and JSON responses above 1 KB when the client accepts gzip, and always send vary: accept-encoding
  if (gzippable && webRes.body) {
    const raw = Buffer.from(await webRes.arrayBuffer());
    if (raw.length > GZIP_MIN_BYTES) {
      appendVary(headers, 'accept-encoding');
      const acceptEnc = String(req.headers['accept-encoding'] ?? '');
      if (/\bgzip\b/i.test(acceptEnc)) {
        const gz = zlib.gzipSync(raw);
        headers['content-encoding'] = 'gzip';
        headers['content-length'] = String(gz.length);
        res.writeHead(webRes.status, headers);
        res.end(req.method === 'HEAD' ? undefined : gz);
        return;
      }
    }
    headers['content-length'] = String(raw.length);
    res.writeHead(webRes.status, headers);
    res.end(req.method === 'HEAD' ? undefined : raw);
    return;
  }

  res.writeHead(webRes.status, headers);
  if (!webRes.body || req.method === 'HEAD') {
    res.end();
    return;
  }
  const reader = webRes.body.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (res.writableEnded || res.destroyed) { await reader.cancel().catch(() => {}); break; }
      res.write(value);
    }
  } finally {
    if (!res.writableEnded) res.end();
  }
}

interface StaticCacheEntry {
  raw: Buffer;
  gz: Buffer | null;
  mime: string;
  cacheControl: string;
}

export function createUnifiedServer(deps: UnifiedServerDeps) {
  const rootDir = path.resolve(deps.distDir);
  const rootPrefix = rootDir.endsWith(path.sep) ? rootDir : rootDir + path.sep;
  const indexPath = path.join(rootDir, 'index.html');
  let cachedIndex: string | null = null;
  const staticCache = new Map<string, StaticCacheEntry>();
  const STATIC_CACHE_MAX = 500;
  const htmlTemplate = () => {
    if (cachedIndex !== null) return cachedIndex;
    try { cachedIndex = fs.readFileSync(indexPath, 'utf8'); } catch { cachedIndex = '<!doctype html><html><head><title>Aletheia</title></head><body></body></html>'; }
    return cachedIndex;
  };

  const serveStatic = (req: http.IncomingMessage, res: http.ServerResponse, pathname: string): boolean => {
    let decoded: string;
    try { decoded = decodeURIComponent(pathname); } catch {
      res.writeHead(400, responseHeaders(req, { 'content-type': 'application/json; charset=utf-8' }));
      res.end(JSON.stringify({ error: 'bad_request' }));
      return true;
    }
    if (decoded.includes('\0')) {
      res.writeHead(400, responseHeaders(req, { 'content-type': 'application/json; charset=utf-8' }));
      res.end(JSON.stringify({ error: 'bad_request' }));
      return true;
    }

    const rel = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
    const target = path.resolve(rootDir, rel);
    if (target !== rootDir && !target.startsWith(rootPrefix)) {
      res.writeHead(400, responseHeaders(req, { 'content-type': 'application/json; charset=utf-8' }));
      res.end(JSON.stringify({ error: 'bad_request' }));
      return true;
    }

    let fileToServe: string | null = null;
    if (fs.existsSync(target) && fs.statSync(target).isFile()) {
      fileToServe = target;
    }

    if (!fileToServe) return false;
    let entry = staticCache.get(fileToServe);
    if (!entry) {
      const ext = path.extname(fileToServe).toLowerCase();
      const mime = MIME[ext] ?? 'application/octet-stream';
      const isHashedAsset = pathname.startsWith('/assets/');
      const cacheControl = fileToServe === indexPath
        ? 'no-cache'
        : isHashedAsset
          ? 'public, max-age=31536000, immutable'
          : 'public, max-age=300';
      const raw = fs.readFileSync(fileToServe);
      const gz = COMPRESSIBLE.has(ext) && raw.length > 1024 ? zlib.gzipSync(raw) : null;
      entry = { raw, gz, mime, cacheControl };
      if (staticCache.size >= STATIC_CACHE_MAX) {
        const oldest = staticCache.keys().next().value;
        if (oldest !== undefined) staticCache.delete(oldest);
      }
      staticCache.set(fileToServe, entry);
    }

    const acceptEnc = String(req.headers['accept-encoding'] ?? '');
    if (entry.gz && acceptEnc.includes('gzip')) {
      res.writeHead(200, responseHeaders(req, {
        'content-type': entry.mime,
        'content-encoding': 'gzip',
        'cache-control': entry.cacheControl,
        vary: 'accept-encoding',
      }));
      res.end(entry.gz);
      return true;
    }
    res.writeHead(200, responseHeaders(req, {
      'content-type': entry.mime,
      'cache-control': entry.cacheControl,
      ...(entry.gz ? { vary: 'accept-encoding' } : {}),
    }));
    res.end(req.method === 'HEAD' ? undefined : entry.raw);
    return true;
  };

  const server = http.createServer(async (req, res) => {
    const method = (req.method ?? 'GET').toUpperCase();
    const rawUrl = req.url ?? '/';
    if (!rawUrl.startsWith('/') || rawUrl.startsWith('//')) {
      res.writeHead(400, responseHeaders(req, { 'content-type': 'application/json; charset=utf-8' }));
      res.end(JSON.stringify({ error: 'bad_request' }));
      return;
    }
    const proto = String(req.headers['x-forwarded-proto'] ?? 'http').split(',')[0].trim() || 'http';
    const host = String(req.headers.host ?? 'localhost');
    let url: URL;
    try {
      url = new URL(rawUrl, `${proto}://${host}`);
    } catch {
      res.writeHead(400, responseHeaders(req, { 'content-type': 'application/json; charset=utf-8' }));
      res.end(JSON.stringify({ error: 'bad_request' }));
      return;
    }

    const ip = extractClientIp(req, deps.config.trustProxyHops);

    try {
      const hasBody = method !== 'GET' && method !== 'HEAD';
      const bodyBuf = hasBody ? await readNodeBody(req) : undefined;
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) { for (const x of v) headers.append(k, x); }
        else headers.set(k, v);
      }
      const webReq = new Request(url.href, {
        method,
        headers,
        body: bodyBuf && bodyBuf.length > 0 ? new Uint8Array(bodyBuf) : undefined,
      });

      const ctx: RouteCtx = {
        config: deps.config,
        dbConfigured: deps.dbConfigured,
        store: deps.store,
        ai: deps.ai,
        cache: deps.cache,
        scan: deps.scan,
        refreshExit: deps.refreshExit,
        quoteSell: deps.quoteSell,
        readFirstBuyers: deps.readFirstBuyers,
        refreshFirstBuyers: deps.refreshFirstBuyers,
        onReportUpdated: (a, r) => {
          deps.onReportUpdated?.(a, r);
          const op = r.token?.creator ? deps.getCreatorRadarOperator?.(r.token.creator, a) : null;
          broadcast({
            type: 'scan',
            address: a.toLowerCase(),
            report: r,
            score: r.score,
            band: r.band,
            forcedHigh: r.forcedHigh ?? null,
            forcedHighs: r.forcedHighs ?? (r.forcedHigh ? [r.forcedHigh] : []),
            ...(op ? { operatorId: op.operatorId, operatorLevel: op.level } : {}),
          });
        },
        freshness: deps.freshness,
        lastTickAgeSec: deps.lastTickAgeSec,
        rpcLatencyMs: deps.rpcLatencyMs,
        watch24Status: deps.watch24Status,
        watch24StoppedToken: deps.watch24StoppedToken,
        radarBackfillStatus: deps.radarBackfillStatus,
        getCreatorOperator: deps.getCreatorOperator,
        getOperatorById: deps.getOperatorById,
        getCreatorRadarOperator: deps.getCreatorRadarOperator,
        operatorStats: deps.operatorStats,
        queueInfo: deps.queueInfo,
        tierOf: deps.tierOf,
        htmlTemplate,
        clientIp: () => ip,
        now: deps.now,
      };

      const routeRes = await dispatchRoute(webReq, ctx);
      if (routeRes) {
        await writeWebResponse(routeRes, req, res);
        return;
      }

      if (method === 'GET' || method === 'HEAD') {
        if (serveStatic(req, res, url.pathname)) return;
        // H7: Unknown page routes render the SPA NotFound view with HTTP 404 + noindex
        const p = url.pathname;
        const isApiOrAsset =
          !!path.extname(p) ||
          p === '/api' || p.startsWith('/api/') ||
          p === '/v1' || p.startsWith('/v1/') ||
          p === '/og' || p.startsWith('/og/');
        if (!isApiOrAsset) {
          const origin = deps.config.siteDomain ? `https://${deps.config.siteDomain}` : url.origin;
          await writeWebResponse(renderNotFoundPage(htmlTemplate(), origin, p), req, res);
          return;
        }
      }

      res.writeHead(404, responseHeaders(req, { 'content-type': 'application/json; charset=utf-8' }));
      res.end(JSON.stringify({ error: 'not_found' }));
    } catch {
      if (!res.headersSent) {
        res.writeHead(500, responseHeaders(req, { 'content-type': 'application/json; charset=utf-8' }));
        res.end(JSON.stringify({ error: 'internal_error' }));
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 4096 });
  const alive = new WeakMap<WebSocket, boolean>();
  wss.on('error', () => { /* ignore transport-level ws server errors */ });

  wss.on('connection', (ws) => {
    ws.on('error', () => ws.terminate());
    if (wss.clients.size > MAX_WS_CLIENTS) {
      ws.close(1013, 'server_busy');
      return;
    }
    alive.set(ws, true);
    ws.on('pong', () => alive.set(ws, true));
    ws.on('message', () => { /* read-only push feed */ });
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({
        type: 'hello',
        freshness: deps.freshness(),
        launches: deps.cache.launches(20).map((l) =>
          launchView(l, deps.cache.last(l.token), deps.getCreatorRadarOperator?.(l.creator, l.token)),
        ),
      }));
    }
  });

  const broadcast = (msg: unknown) => {
    const s = JSON.stringify(msg);
    for (const c of wss.clients) {
      if (c.readyState === WebSocket.OPEN && c.bufferedAmount < 1_000_000) c.send(s);
    }
  };

  const pingTimer = setInterval(() => {
    for (const c of wss.clients) {
      if (!alive.get(c)) { c.terminate(); continue; }
      alive.set(c, false);
      c.ping();
    }
  }, 25_000);
  pingTimer.unref();

  const close = () => new Promise<void>((resolve) => {
    clearInterval(pingTimer);
    for (const c of wss.clients) c.terminate();
    wss.close(() => server.close(() => resolve()));
  });

  return {
    server,
    broadcast,
    launch: (l: LaunchRow) =>
      broadcast({
        type: 'launch',
        launch: launchView(l, undefined, deps.getCreatorRadarOperator?.(l.creator, l.token)),
      }),
    scanned: (address: string, r: ScanReport) => {
      const op = r.token?.creator ? deps.getCreatorRadarOperator?.(r.token.creator, address) : null;
      broadcast({
        type: 'scan',
        address: address.toLowerCase(),
        report: r,
        score: r.score,
        band: r.band,
        forcedHigh: r.forcedHigh ?? null,
        forcedHighs: r.forcedHighs ?? (r.forcedHigh ? [r.forcedHigh] : []),
        ...(op ? { operatorId: op.operatorId, operatorLevel: op.level } : {}),
      });
    },
    event: (
      address: string,
      ev: TokenEvent,
      meta?: { symbol?: string; creator?: string | null; score?: number | null; band?: ScanReport['band']; scoreVersion?: number | null },
    ) => broadcast({ type: 'event', address: address.toLowerCase(), event: ev, ...(meta ?? {}) }),
    head: (f: Freshness) => broadcast({ type: 'head', freshness: f }),
    get clients() { return wss.clients.size; },
    close,
  };
}
