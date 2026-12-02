// Browser client for the unified Aletheia server routes. Every call resolves safely; none throws.
import type { ScanReport, Stats, PulseData, AskReply as Reply } from '../lib/types';
export type AskReply = Reply & { left: number };

const TIMEOUT = 6000;
const SCAN_TIMEOUT = 20_000;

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
  /** Authoritative server scan via /v1/scan/:address (cached or queued on the Engine). */
  async scan(address: string, opts?: { fresh?: boolean; signal?: AbortSignal }): Promise<{ report: ScanReport | null; cached?: boolean; ownToken?: boolean } | null> {
    const q = opts?.fresh ? '?fresh=1' : '';
    return call(`/v1/scan/${encodeURIComponent(address)}${q}`, { method: 'GET', signal: opts?.signal }, SCAN_TIMEOUT);
  },

  /** AI summary from server-authoritative scan facts, or { fallback: true } when unavailable. */
  async summary(report: ScanReport): Promise<{ text: string } | { fallback: true }> {
    if (!report.token) return { fallback: true };
    const j = await call<{ text?: string; fallback?: boolean }>('/api/summary', {
      method: 'POST',
      body: JSON.stringify({ address: report.token.address }),
    });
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
  ): Promise<AskReply | 'busy' | 'limit'> {
    if (!report.token) return 'busy';
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 30_000);
    const onAbort = () => ctrl.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const r = await fetch('/api/ask', {
        method: 'POST',
        signal: ctrl.signal,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          address: report.token.address,
          question: question.slice(0, 200),
          history: history.slice(-2).map((h) => ({ q: h.q.slice(0, 200), a: h.a.slice(0, 600) })),
        }),
      });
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
  async health(): Promise<{ ok: boolean; db: boolean; ai: boolean } | null> { return call('/api/health'); },
};
