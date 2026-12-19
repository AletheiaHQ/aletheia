// Browser client for the unified Aletheia server routes. Every call resolves safely; none throws.
import type { CreatorOperatorResponse, FirstBuyersResponse, OperatorDirectorySort, OperatorGroup, OperatorsDirectoryResponse, ScanReport, Stats, PulseData, AskReply as Reply, RugFeedResponse, TokenEventsResponse, TrackRecordResponse, TrackRecordWindow, WalletProfileResponse, WatchedEventsResponse } from '../lib/types';
import type { RadarQueryResponse } from '../live/radarFilter';
export type AskReply = Reply & { left: number };
export type AskResult = AskReply | { updated: true; report: ScanReport } | 'busy' | 'limit';
export type ScanApiResult = {
  report: ScanReport | null;
  cached?: boolean;
  stale?: boolean;
  refreshing?: boolean;
  savedAgeSec?: number;
  refreshed?: boolean;
  ownToken?: boolean;
  rateLimited?: boolean;
  retryAfterSec?: number;
  busy?: boolean;
};

const TIMEOUT = 6000;
const SCAN_TIMEOUT = 40_000;

async function call<T>(path: string, init?: RequestInit, timeoutMs = TIMEOUT): Promise<T | null> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  const onAbort = () => ctrl.abort();
  init?.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const headers: Record<string, string> = {};
    if (init?.body !== undefined) headers['content-type'] = 'application/json';
    const r = await fetch(path, { ...init, signal: ctrl.signal, headers: { ...headers, ...(init?.headers as Record<string, string> ?? {}) } });
    if (!r.ok) return null;
    return (await r.json()) as T;
  } catch { return null; } finally {
    clearTimeout(t);
    init?.signal?.removeEventListener('abort', onAbort);
  }
}

export const api = {
  /** Authoritative server scan via /v1/scan/:address (cached or queued on the Engine).
   * Returns `null` ONLY when the server did not answer (network error / timeout / abort).
   * Returns `{ report: null, rateLimited: true, retryAfterSec }` on HTTP 429 and `{ report: null, busy: true }` on 503 busy.
   */
  async scan(address: string, opts?: { fresh?: boolean; signal?: AbortSignal }): Promise<ScanApiResult | null> {
    const q = opts?.fresh ? '?fresh=1' : '';
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), SCAN_TIMEOUT);
    const onAbort = () => ctrl.abort();
    opts?.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const r = await fetch(`/v1/scan/${encodeURIComponent(address)}${q}`, { method: 'GET', signal: ctrl.signal });
      if (r.status === 429) {
        const ra = r.headers.get('retry-after')?.trim() ?? '';
        const retryAfterSec = /^\d+$/.test(ra) ? Number(ra) : undefined;
        return { report: null, rateLimited: true, ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
      }
      if (r.status === 503) {
        const j = (await r.json().catch(() => null)) as { report?: ScanReport | null; error?: string } | null;
        if (j?.report) return { report: j.report, cached: false };
        if (j?.error === 'busy' || j?.error === 'unavailable') return { report: null, busy: true };
        return null;
      }
      if (!r.ok) return { report: null };
      return (await r.json()) as ScanApiResult;
    } catch {
      return null;
    } finally {
      clearTimeout(t);
      opts?.signal?.removeEventListener('abort', onAbort);
    }
  },

  /** H2: Awaits the server's shared background refresh started when /v1/scan returned a stale saved report. */
  async waitRefresh(address: string, opts?: { signal?: AbortSignal }): Promise<ScanApiResult | null> {
    return call<ScanApiResult>(
      `/v1/scan/${encodeURIComponent(address)}?waitRefresh=1`,
      { method: 'GET', signal: opts?.signal },
      SCAN_TIMEOUT,
    );
  },

  /** Re-runs Exit simulation on the server (30s shared cache with honest exitCacheAgeSec) and returns the updated report. */
  async refreshExit(address: string, opts?: { signal?: AbortSignal }): Promise<{ report: ScanReport | null; cached: boolean; exitCacheAgeSec: number; failed?: boolean; message?: string } | null> {
    return call(`/v1/scan/${encodeURIComponent(address)}/refresh-exit`, { method: 'POST', signal: opts?.signal }, SCAN_TIMEOUT);
  },

  /** AI summary from server-authoritative scan facts, keyed by reportHash so AI never contradicts the screen (B2). */
  async summary(report: ScanReport): Promise<{ text: string } | { fallback: true }> {
    if (!report.token) return { fallback: true };
    const j = await call<{ text?: string; fallback?: boolean }>(
      '/api/summary',
      {
        method: 'POST',
        body: JSON.stringify({ address: report.token.address, ...(report.reportHash ? { reportHash: report.reportHash } : {}) }),
      },
      35_000,
    );
    return j?.text ? { text: j.text } : { fallback: true };
  },

  /** Deprecated: server logs scans authoritatively. Kept as a no-op for compatibility. */
  scanLog(_report: ScanReport): void {},

  /**
   * Ask Aletheia: sends token address + question + recent history; streams SSE deltas.
   * 'busy' = AI unavailable or over budget; 'limit' = daily visitor quota reached.
   */
  async ask(
    report: ScanReport,
    question: string,
    history: { q: string; a: string }[],
    onText?: (soFar: string) => void,
    signal?: AbortSignal,
  ): Promise<AskResult> {
    if (!report.token) return 'busy';
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 45_000);
    const onAbort = () => ctrl.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const r = await fetch('/api/ask', {
        method: 'POST',
        signal: ctrl.signal,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          address: report.token.address,
          ...(report.reportHash ? { reportHash: report.reportHash } : {}),
          question: question.slice(0, 200),
          history: history.slice(-2).map((h) => ({ q: h.q.slice(0, 200), a: h.a.slice(0, 600) })),
        }),
      });
      // S4: server refreshed the scan and it differs from what is on screen — return the updated report
      if (r.status === 409) {
        const j = (await r.json().catch(() => null)) as { updated?: boolean; report?: ScanReport } | null;
        if (j?.updated && j.report) return { updated: true, report: j.report };
        return 'busy';
      }
      if (!r.ok) return 'busy';
      if (!(r.headers.get('content-type') ?? '').includes('event-stream')) {
        const j = (await r.json()) as { limit?: boolean };
        return j?.limit ? 'limit' : 'busy';
      }
      const reader = r.body!.getReader();
      const dec = new TextDecoder();
      let buf = '';
      let text = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return 'busy';
        buf += dec.decode(value, { stream: true }).replace(/\r\n/g, '\n');
        let i: number;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const ev = buf.slice(0, i).replace(/^data: ?/, '');
          buf = buf.slice(i + 2);
          let j: { t?: string; done?: boolean; busy?: boolean; answer?: string; sources?: AskReply['sources']; left?: number };
          try { j = JSON.parse(ev); } catch { continue; }
          if (j.t) { text += j.t; onText?.(text.split(/\n?\s*SOURCES?\s*:/i)[0].trim()); }
          if (j.done) return j.busy || !j.answer ? 'busy' : { answer: j.answer, sources: j.sources ?? [], left: j.left ?? 0 };
        }
      }
    } catch { return 'busy'; } finally {
      clearTimeout(t);
      signal?.removeEventListener('abort', onAbort);
    }
  },

  stats: () => call<Stats>('/api/stats'),
  pulse: () => call<PulseData>('/api/pulse'),
  events: async (address: string, signal?: AbortSignal): Promise<TokenEventsResponse | null> => {
    const res = await call<TokenEventsResponse>(`/v1/events/${encodeURIComponent(address)}`, { signal }, 10_000);
    if (!res || !Array.isArray(res.events) || !Array.isArray(res.gaps)) return null;
    return res;
  },
  firstBuyers: async (address: string, signal?: AbortSignal): Promise<FirstBuyersResponse | null> => {
    const res = await call<FirstBuyersResponse>(`/v1/buyers/${encodeURIComponent(address)}`, { signal }, 25_000);
    if (!res || !Array.isArray(res.buyers)) return null;
    return res;
  },
  creatorOperator: async (wallet: string, hintBlock?: number | null, signal?: AbortSignal): Promise<CreatorOperatorResponse | null> => {
    const q = hintBlock !== null && hintBlock !== undefined && hintBlock > 0 ? `?hintBlock=${Math.trunc(hintBlock)}` : '';
    const res = await call<CreatorOperatorResponse>(`/v1/operator/creator/${encodeURIComponent(wallet)}${q}`, { signal }, 10_000);
    if (!res || typeof res.wallet !== 'string') return null;
    return res;
  },
  operatorById: async (idOrAlias: string, signal?: AbortSignal): Promise<OperatorGroup | null> => {
    const res = await call<OperatorGroup>(`/v1/operator/${encodeURIComponent(idOrAlias)}`, { signal }, 10_000);
    if (!res || typeof res.id !== 'string') return null;
    return res;
  },
  operatorsDirectory: async (
    opts: { sort?: OperatorDirectorySort; limit?: number; cursor?: string | null; signal?: AbortSignal } = {},
  ): Promise<OperatorsDirectoryResponse | null> => {
    const qs = new URLSearchParams();
    if (opts.sort) qs.set('sort', opts.sort);
    if (opts.limit) qs.set('limit', String(opts.limit));
    if (opts.cursor) qs.set('cursor', opts.cursor);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const res = await call<OperatorsDirectoryResponse>(`/v1/operators${suffix}`, { signal: opts.signal }, 10_000);
    if (!res || !Array.isArray(res.operators) || !res.totals) return null;
    return res;
  },
  trackRecord: async (
    opts: { window?: TrackRecordWindow; signal?: AbortSignal } = {},
  ): Promise<TrackRecordResponse | null> => {
    const suffix = opts.window ? `?window=${encodeURIComponent(opts.window)}` : '';
    const res = await call<TrackRecordResponse>(`/v1/track-record${suffix}`, { signal: opts.signal }, 10_000);
    if (!res || !res.overall || !Array.isArray(res.overall.rows)) return null;
    return res;
  },
  wallet: async (
    address: string,
    opts: { limit?: number; cursor?: string | null; signal?: AbortSignal } = {},
  ): Promise<WalletProfileResponse | null> => {
    const qs = new URLSearchParams();
    if (opts.limit !== undefined) qs.set('limit', String(opts.limit));
    if (opts.cursor) qs.set('cursor', opts.cursor);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const res = await call<WalletProfileResponse>(
      `/v1/wallet/${encodeURIComponent(address)}${suffix}`,
      { signal: opts.signal },
      10_000,
    );
    if (!res || typeof res.address !== 'string' || !res.launches || !Array.isArray(res.launches.items)) return null;
    return res;
  },
  rugFeed: async (limit = 30, before?: string | null, signal?: AbortSignal): Promise<RugFeedResponse | null> => {
    const qs = new URLSearchParams({ limit: String(limit) });
    if (before) qs.set('before', before);
    const res = await call<RugFeedResponse>(`/v1/events?${qs.toString()}`, { signal }, 10_000);
    if (!res || !Array.isArray(res.items)) return null;
    return res;
  },
  watchedEvents: async (
    tokens: string[],
    creators: string[],
    since: number,
    signal?: AbortSignal,
  ): Promise<WatchedEventsResponse | null> => {
    const res = await call<WatchedEventsResponse>(
      '/v1/events/watched',
      { method: 'POST', body: JSON.stringify({ tokens, creators, since }), signal },
      10_000,
    );
    if (!res || !Array.isArray(res.items)) return null;
    return res;
  },
  launches: (limit = 20) => call<{ launches: { token: string; symbol: string; launchpad: string; creator: string; block: number; timestamp: number; score: number | null; band: ScanReport['band']; scanned: boolean; liquidityUsd?: number | null; quoteLiquidityUsd?: number | null; launchFarm?: boolean; creatorLaunches24h?: number }[]; freshness: { head: number; indexed: number; ts: number } | null }>(`/v1/launches?limit=${limit}`),
  radarLaunches: async (params: URLSearchParams, signal?: AbortSignal): Promise<RadarQueryResponse | null> => {
    const res = await call<RadarQueryResponse>(`/v1/launches?${params.toString()}`, { signal }, 10_000);
    if (!res || !Array.isArray(res.launches)) return null;
    return res;
  },
  async health(): Promise<{ ok: boolean; db: boolean; ai: boolean; lastTickAgeSec?: number | null; rpcLatencyMs?: number | null; lagBlocks?: number | null } | null> {
    // S1: /health intentionally returns 503 when stale or DB is down; parse the JSON body on both 200 and 503
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), TIMEOUT);
    try {
      const r = await fetch('/health', { signal: ctrl.signal });
      if (r.status !== 200 && r.status !== 503) return null;
      return (await r.json()) as { ok: boolean; db: boolean; ai: boolean; lastTickAgeSec?: number | null; rpcLatencyMs?: number | null; lagBlocks?: number | null };
    } catch { return null; } finally {
      clearTimeout(t);
    }
  },
};
