import { CURRENT_SCORE_VERSION } from '../../src/scan/config';
import { buildPulse, FARM_THRESHOLD_24H } from '../pulse';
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
    const thisHour = Math.floor(nowSec / 3600) * 3600;
    const since24hHour = thisHour - 23 * 3600;
    const today = new Date(nowSec * 1000).toISOString().slice(0, 10);
    // M7 #2 / R4: compute farm launches over the exact same 24h rolling hour window and check creator_hours_since coverage
    const [counts, scans, busiest, since, creatorHoursSince, farmLaunches] = await Promise.all([
      ctx.store.counts(nowSec - 25 * 3600),
      ctx.store.pulseScansSince((nowSec - 24 * 3600) * 1000, CURRENT_SCORE_VERSION),
      ctx.store.busiest(today),
      ctx.store.getState('since'),
      ctx.store.getState('creator_hours_since'),
      ctx.store.farmLaunchesSince
        ? ctx.store.farmLaunchesSince(since24hHour, FARM_THRESHOLD_24H)
        : ctx.store.farmLaunchesOnDay
          ? ctx.store.farmLaunchesOnDay(today, FARM_THRESHOLD_24H)
          : Promise.resolve(0),
    ]);
    const data = buildPulse(counts, scans, busiest, since, nowSec, farmLaunches, { creatorHoursSince, scoreVersion: CURRENT_SCORE_VERSION });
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
