// Live deployment smoke check for Aletheia on Railway or localhost.
// Usage: node scripts/verify-live.mjs [baseUrl] [tokenAddress]
// Example: node scripts/verify-live.mjs https://your-app.up.railway.app 0x063f7cc5339f92a5fd7baf3d22233044fda1f327
import WebSocket from 'ws';

const base = (process.argv[2] ?? 'http://127.0.0.1:8080').replace(/\/+$/, '');
const token = process.argv[3] ?? '0x063f7cc5339f92a5fd7baf3d22233044fda1f327';
const wsUrl = base.replace(/^http/, 'ws') + '/ws';

async function check(name, fn) {
  const t0 = Date.now();
  try {
    const info = await fn();
    console.log(`PASS [${Date.now() - t0}ms] ${name}:`, JSON.stringify(info));
    return true;
  } catch (e) {
    console.error(`FAIL [${Date.now() - t0}ms] ${name}:`, e?.message ?? e);
    return false;
  }
}

const results = [];

results.push(await check('GET /health', async () => {
  const r = await fetch(`${base}/health`);
  const j = await r.json();
  if (!r.ok || !j.ok || !j.db) throw new Error(`status=${r.status} body=${JSON.stringify(j)}`);
  return { ok: j.ok, db: j.db, ai: j.ai, head: j.head, lagBlocks: j.lagBlocks };
}));

results.push(await check('GET /api/config', async () => {
  const r = await fetch(`${base}/api/config`);
  if (!r.ok) throw new Error(`status=${r.status}`);
  return await r.json();
}));

results.push(await check('GET /api/pulse', async () => {
  const r = await fetch(`${base}/api/pulse`);
  const j = await r.json();
  if (!r.ok || !Array.isArray(j.hours) || j.hours.length !== 24) throw new Error(`bad pulse`);
  return { launches24h: j.launches24h, scanned: j.scanned };
}));

results.push(await check('GET /v1/launches', async () => {
  const r = await fetch(`${base}/v1/launches?limit=5`);
  const j = await r.json();
  if (!r.ok || !Array.isArray(j.launches)) throw new Error(`status=${r.status}`);
  return { count: j.launches.length, head: j.freshness?.head ?? null };
}));

results.push(await check(`GET /v1/scan/${token}`, async () => {
  const r = await fetch(`${base}/v1/scan/${token}`);
  const j = await r.json();
  if (!r.ok || (!j.report && !j.ownToken)) throw new Error(`status=${r.status}`);
  return { cached: j.cached, symbol: j.report?.token?.symbol ?? null, score: j.report?.score ?? null, band: j.report?.band ?? null };
}));

results.push(await check('POST /api/summary', async () => {
  const r = await fetch(`${base}/api/summary`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ address: token }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error(`status=${r.status} ${JSON.stringify(j)}`);
  return { fallback: !!j.fallback, cached: !!j.cached, len: j.text?.length ?? 0 };
}));

results.push(await check('WS /ws hello', () => new Promise((resolve, reject) => {
  const timer = setTimeout(() => { ws.terminate(); reject(new Error('timeout')); }, 8000);
  const ws = new WebSocket(wsUrl);
  ws.on('error', (err) => { clearTimeout(timer); reject(err); });
  ws.on('message', (raw) => {
    clearTimeout(timer);
    ws.close();
    try {
      const j = JSON.parse(String(raw));
      if (j.type !== 'hello') return reject(new Error(`unexpected type=${j.type}`));
      resolve({ type: j.type, launches: j.launches?.length ?? 0, head: j.freshness?.head ?? null });
    } catch (err) {
      reject(err);
    }
  });
})));

if (results.some((ok) => !ok)) process.exit(1);
console.log('ALL LIVE CHECKS PASSED');
