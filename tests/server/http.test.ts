import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type http from 'node:http';
import WebSocket from 'ws';
import { createUnifiedServer, extractClientIp } from '../../server/http';
import { createMemoryStore } from '../../server/db/memoryStore';
import { createReportCache } from '../../server/engine/cache';
import { loadConfig } from '../../server/types';
import { CURRENT_SCORE_VERSION } from '../../src/scan/config';

let cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const fn of cleanups.reverse()) await fn();
  cleanups = [];
});

describe('extractClientIp', () => {
  it('peels trustProxyHops from the right of X-Forwarded-For, defeating leftmost spoofing', () => {
    const fakeReq = (xff: string, remote = '10.0.0.1') => ({
      headers: { 'x-forwarded-for': xff },
      socket: { remoteAddress: remote },
    } as unknown as http.IncomingMessage);

    expect(extractClientIp(fakeReq('1.2.3.4, 203.0.113.9'), 1)).toBe('203.0.113.9');
    expect(extractClientIp(fakeReq('1.2.3.4, 203.0.113.9, 10.0.0.5'), 2)).toBe('203.0.113.9');
    expect(extractClientIp(fakeReq('1.2.3.4'), 0,)).toBe('10.0.0.1');
  });
});

describe('createUnifiedServer', () => {
  it('serves static assets with immutable cache, blocks traversal, rewrites OG tags, handles URIError, and broadcasts WS events', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aletheia-dist-'));
    fs.mkdirSync(path.join(tmpDir, 'assets'));
    fs.writeFileSync(path.join(tmpDir, 'index.html'), '<!doctype html><html><head><title>Aletheia</title><meta property="og:title" content="Aletheia"><meta property="og:description" content="d"><meta property="og:image" content="/og.png"></head><body>SPA</body></html>');
    fs.writeFileSync(path.join(tmpDir, 'assets', 'app.js'), 'console.log("ok");');
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const store = createMemoryStore();
    const cache = createReportCache();
    const addr = '0x' + '5'.repeat(40);
    await store.logScan({ address: addr, symbol: 'LIVE', score: 18, band: 'low', at: Date.now(), source: 'auto', scoreVersion: CURRENT_SCORE_VERSION });

    const srv = createUnifiedServer({
      distDir: tmpDir,
      config: loadConfig({ SITE_DOMAIN: 'aletheia.test', TRUST_PROXY_HOPS: '1' }),
      dbConfigured: false,
      store,
      ai: { configured: false, complete: async () => null, stream: async () => false },
      cache,
      scan: async () => null,
      freshness: () => ({ head: 500, indexed: 500, ts: 1_790_000_000 }),
      queueInfo: () => ({ user: 0, auto: 0, running: 0 }),
      tierOf: async () => 'scout',
    });

    await new Promise<void>((res) => srv.server.listen(0, '127.0.0.1', res));
    cleanups.push(() => srv.close());
    const port = (srv.server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;

    // Static immutable asset
    const js = await fetch(`${base}/assets/app.js`);
    expect(js.status).toBe(200);
    expect(js.headers.get('cache-control')).toContain('immutable');
    expect(await js.text()).toContain('console.log');

    // Path traversal blocked
    const trav = await fetch(`${base}/assets/..%2F..%2Fpackage.json`);
    expect([400, 404]).toContain(trav.status);

    // SPA fallback
    const spa = await fetch(`${base}/intel`);
    expect(spa.status).toBe(200);
    expect(await spa.text()).toContain('SPA');

    // Malformed percent encoding does not crash server
    const badUri1 = await fetch(`${base}/scan/%E0%A4%A`);
    expect(badUri1.status).toBe(400);
    const badUri2 = await fetch(`${base}/v1/scan/%ZZ`);
    expect(badUri2.status).toBe(400);

    // Dynamic OG rewrite on /scan/:address
    const og = await fetch(`${base}/scan/${addr}`);
    expect(og.status).toBe(200);
    expect(await og.text()).toContain('$LIVE · 18 LOW RISK · Aletheia');

    // WebSocket hello + live broadcast
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    cleanups.push(() => { ws.close(); });
    const msgs: Record<string, unknown>[] = [];
    await new Promise<void>((resolve, reject) => {
      ws.on('error', reject);
      ws.on('message', (raw) => {
        const parsed = JSON.parse(String(raw)) as Record<string, unknown>;
        msgs.push(parsed);
        if (msgs.length === 1) {
          srv.head({ head: 501, indexed: 501, ts: 1_790_000_001 });
        } else if (msgs.length === 2) {
          resolve();
        }
      });
    });
    expect(msgs[0].type).toBe('hello');
    expect(msgs[1].type).toBe('head');
    expect((msgs[1].freshness as { head: number }).head).toBe(501);

    // Critical #1: oversized WS frame (>4096B) must NOT crash server
    const badWs = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await new Promise<void>((resolve) => {
      badWs.on('open', () => badWs.send('x'.repeat(6000)));
      badWs.on('close', () => resolve());
      badWs.on('error', () => {});
    });
    expect((await fetch(`${base}/health`)).status).toBe(200);

    // Critical #3: protocol-relative target //evil.com/... must return 400
    const rawHttp = await import('node:http');
    const protoRelStatus = await new Promise<number>((resolve, reject) => {
      const r = rawHttp.request({ host: '127.0.0.1', port, method: 'GET', path: '//evil.com/scan/' + addr }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      r.on('error', reject);
      r.end();
    });
    expect(protoRelStatus).toBe(400);
  });
});
