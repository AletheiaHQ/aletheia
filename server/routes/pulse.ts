import { buildPulse } from '../pulse';
import { json, type RouteCtx } from './context';

let cachedPulse: { at: number; body: string } | null = null;

export function clearPulseCache() {
  cachedPulse = null;
}

export async function handlePulse(method: string, path: string, ctx: RouteCtx): Promise<Response | null> {
  if (method !== 'GET' || path !== '/api/pulse') return null;
  const nowMs = (ctx.now ?? Date.now)();
  if (cachedPulse && nowMs - cachedPulse.at < 30_000) {
    return new Response(cachedPulse.body, {
      status: 200,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=30' },
    });
  }
  try {
    const nowSec = Math.floor(nowMs / 1000);
    const [counts, scans, busiest, since] = await Promise.all([
      ctx.store.counts(nowSec - 25 * 3600),
      ctx.store.pulseScansSince((nowSec - 24 * 3600) * 1000),
      ctx.store.busiest(new Date(nowSec * 1000).toISOString().slice(0, 10)),
      ctx.store.getState('since'),
    ]);
    const data = buildPulse(counts, scans, busiest, since, nowSec);
    const body = JSON.stringify(data);
    cachedPulse = { at: nowMs, body };
    return new Response(body, {
      status: 200,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=30' },
    });
  } catch {
    return json({ error: 'unavailable' }, 503);
  }
}
