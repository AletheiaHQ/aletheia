import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import { WebSocketServer, WebSocket } from 'ws';
import type { ScanReport, Tier } from '../src/lib/types';
import type { AiClient } from './ai';
import type { ReportCache } from './engine/cache';
import { dispatchRoute, type RouteCtx } from './routes/context';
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
  freshness: () => Freshness | null;
  lastTickAgeSec?: () => number | null;
  rpcLatencyMs?: () => number | null;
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

async function writeWebResponse(webRes: Response, res: http.ServerResponse) {
  const headers: Record<string, string | string[]> = { ...SECURITY_HEADERS };
  webRes.headers.forEach((v, k) => {
    if (k.toLowerCase() === 'set-cookie') return;
    headers[k] = v;
  });
  const cookies = typeof webRes.headers.getSetCookie === 'function' ? webRes.headers.getSetCookie() : [];
  if (cookies.length) headers['set-cookie'] = cookies;

  res.writeHead(webRes.status, headers);
  if (!webRes.body) {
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

export function createUnifiedServer(deps: UnifiedServerDeps) {
  const rootDir = path.resolve(deps.distDir);
  const rootPrefix = rootDir.endsWith(path.sep) ? rootDir : rootDir + path.sep;
  const indexPath = path.join(rootDir, 'index.html');
  let cachedIndex: string | null = null;
  const htmlTemplate = () => {
    if (cachedIndex !== null) return cachedIndex;
    try { cachedIndex = fs.readFileSync(indexPath, 'utf8'); } catch { cachedIndex = '<!doctype html><html><head><title>Aletheia</title></head><body></body></html>'; }
    return cachedIndex;
  };

  const serveStatic = (req: http.IncomingMessage, res: http.ServerResponse, pathname: string): boolean => {
    let decoded: string;
    try { decoded = decodeURIComponent(pathname); } catch {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'bad_request' }));
      return true;
    }
    if (decoded.includes('\0')) {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'bad_request' }));
      return true;
    }

    const rel = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
    const target = path.resolve(rootDir, rel);
    if (target !== rootDir && !target.startsWith(rootPrefix)) {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'bad_request' }));
      return true;
    }

    let fileToServe: string | null = null;
    if (fs.existsSync(target) && fs.statSync(target).isFile()) {
      fileToServe = target;
    } else if (!path.extname(rel) && !pathname.startsWith('/api/') && !pathname.startsWith('/v1/') && fs.existsSync(indexPath)) {
      fileToServe = indexPath;
    }

    if (!fileToServe) return false;
    const ext = path.extname(fileToServe).toLowerCase();
    const mime = MIME[ext] ?? 'application/octet-stream';
    const isHashedAsset = pathname.startsWith('/assets/');
    const cacheControl = fileToServe === indexPath
      ? 'no-cache'
      : isHashedAsset
        ? 'public, max-age=31536000, immutable'
        : 'public, max-age=300';

    const raw = fs.readFileSync(fileToServe);
    const acceptEnc = String(req.headers['accept-encoding'] ?? '');
    if (COMPRESSIBLE.has(ext) && raw.length > 1024 && acceptEnc.includes('gzip')) {
      const gz = zlib.gzipSync(raw);
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'content-type': mime,
        'content-encoding': 'gzip',
        'cache-control': cacheControl,
        vary: 'accept-encoding',
      });
      res.end(gz);
      return true;
    }
    res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': mime, 'cache-control': cacheControl });
    res.end(raw);
    return true;
  };

  const server = http.createServer(async (req, res) => {
    const method = (req.method ?? 'GET').toUpperCase();
    const rawUrl = req.url ?? '/';
    if (!rawUrl.startsWith('/') || rawUrl.startsWith('//')) {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'bad_request' }));
      return;
    }
    const proto = String(req.headers['x-forwarded-proto'] ?? 'http').split(',')[0].trim() || 'http';
    const host = String(req.headers.host ?? 'localhost');
    let url: URL;
    try {
      url = new URL(rawUrl, `${proto}://${host}`);
    } catch {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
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
        freshness: deps.freshness,
        lastTickAgeSec: deps.lastTickAgeSec,
        rpcLatencyMs: deps.rpcLatencyMs,
        queueInfo: deps.queueInfo,
        tierOf: deps.tierOf,
        htmlTemplate,
        clientIp: () => ip,
        now: deps.now,
      };

      const routeRes = await dispatchRoute(webReq, ctx);
      if (routeRes) {
        await writeWebResponse(routeRes, res);
        return;
      }

      if (method === 'GET' || method === 'HEAD') {
        if (serveStatic(req, res, url.pathname)) return;
      }

      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'not_found' }));
    } catch {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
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
        launches: deps.cache.launches(20).map((l) => launchView(l, deps.cache.last(l.token))),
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
    launch: (l: LaunchRow) => broadcast({ type: 'launch', launch: launchView(l, undefined) }),
    scanned: (address: string, r: ScanReport) => broadcast({ type: 'scan', address: address.toLowerCase(), report: r, score: r.score, band: r.band, forcedHigh: r.forcedHigh ?? null }),
    head: (f: Freshness) => broadcast({ type: 'head', freshness: f }),
    get clients() { return wss.clients.size; },
    close,
  };
}
