// D2: Server-first token scan helper shared by Wallet Check, ScanPage, Intel/Compare, Watchlist, and Hero.
// Uses /v1/scan/:address first; waits and retries on 429 rate_limited (never switching to browser RPC on 429);
// falls back to browser scanToken ONLY when the server does not answer (network unreachable / timeout).
import { api } from '../api/client';
import type { CheckResult, ScanReport } from '../lib/types';
import { radar } from './radar';
import { scanToken } from './scanToken';
import { isReportComplete } from './score';

function sleepMs(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (ms <= 0) return Promise.resolve(!signal?.aborted);
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(false); return; }
    const id = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(id);
      resolve(false);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function errorReport(): ScanReport {
  return {
    token: null,
    checks: [],
    score: null,
    band: null,
    scannedAt: new Date().toISOString(),
    durationMs: 0,
    error: 'unavailable',
  };
}

export interface ServerFirstResult {
  report: ScanReport | null;
  cached: boolean;
  ownToken: boolean;
  stale?: boolean;
  refreshing?: boolean;
  savedAgeSec?: number;
}

export const RATE_LIMIT_WAIT_MESSAGE = 'Many scans right now. Waiting for a free slot…';

export async function scanServerFirst(
  address: string,
  opts: {
    fresh?: boolean;
    signal?: AbortSignal;
    onCheck?: (c: CheckResult) => void;
    onWait?: (waiting: boolean) => void;
    maxRateLimitRetries?: number;
  } = {},
): Promise<ServerFirstResult> {
  const { fresh = false, signal, onCheck, onWait, maxRateLimitRetries = 2 } = opts;

  if (!fresh) {
    const cached = radar().get(address);
    if (cached) return { report: cached, cached: true, ownToken: false };
  }

  let busyRetries = 0;
  let notifiedWait = false;
  const clearWait = () => {
    if (notifiedWait) {
      notifiedWait = false;
      onWait?.(false);
    }
  };
  try {
    for (let rlAttempt = 0; ; ) {
      if (signal?.aborted) return { report: null, cached: false, ownToken: false };
      const res = await api.scan(address, { fresh, signal });
      if (signal?.aborted) return { report: null, cached: false, ownToken: false };

      if (res === null) {
        clearWait();
        // Server did not answer — fall back to browser scanToken
        const report = await scanToken(address, { signal, onCheck });
        if (isReportComplete(report)) radar().put(address, report);
        return { report, cached: false, ownToken: false };
      }

      if (res.ownToken) {
        return { report: null, cached: false, ownToken: true };
      }

      if (res.report) {
        if (isReportComplete(res.report) && !res.stale) radar().put(address, res.report);
        return {
          report: res.report,
          cached: !!res.cached,
          ownToken: false,
          ...(res.stale ? { stale: true, refreshing: !!res.refreshing, savedAgeSec: res.savedAgeSec } : {}),
        };
      }

      if (res.rateLimited) {
        if (rlAttempt < maxRateLimitRetries) {
          rlAttempt++;
          if (!notifiedWait) {
            notifiedWait = true;
            onWait?.(true);
          }
          const waitMs = res.retryAfterSec !== undefined
            ? Math.min(res.retryAfterSec * 1000, 65_000)
            : Math.min(5_000 * rlAttempt, 15_000);
          const ok = await sleepMs(waitMs, signal);
          if (!ok) return { report: null, cached: false, ownToken: false };
          continue;
        }
        // Never switch to browser RPC when the server answered rate_limited
        return { report: errorReport(), cached: false, ownToken: false };
      }

      if (res.busy) {
        if (busyRetries < 1) {
          busyRetries++;
          if (!notifiedWait) {
            notifiedWait = true;
            onWait?.(true);
          }
          const ok = await sleepMs(2_000, signal);
          if (!ok) return { report: null, cached: false, ownToken: false };
          continue;
        }
        return { report: errorReport(), cached: false, ownToken: false };
      }

      return { report: errorReport(), cached: false, ownToken: false };
    }
  } finally {
    clearWait();
  }
}
