import { factsFrom } from '../../src/lib/askFacts';
import { CHECK_IDS, type CheckId } from '../../src/lib/types';
import { reportContentHash } from '../../src/scan/score';
import { TIER_LIMITS } from '../../src/wallet/tier';
import { isReportComplete } from '../engine/cache';
import { buildAskPrompt, offTopic } from '../prompt';
import { COOKIE, cookieOf, readSession } from '../session';
import { BadRequest, extractTokenAddress, readJson } from '../validate';
import { handleParseError, isOwnToken, json, launched, utcDay, type RouteCtx } from './context';

export const ASK_LIMIT = 5;
export const ASK_PER_MINUTE = 10;
export const OFF_TOPIC_DAILY_MAX = 5;

async function hashIp(ip: string): Promise<string> {
  const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('aletheia:' + ip));
  return 'ip:' + [...new Uint8Array(h)].slice(0, 8).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function parseHistory(v: unknown): { q: string; a: string }[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > 2) throw new BadRequest('history: at most 2 exchanges');
  return v.map((h) => {
    if (!h || typeof h !== 'object' || typeof (h as Record<string, unknown>).q !== 'string' || typeof (h as Record<string, unknown>).a !== 'string') {
      throw new BadRequest('bad history');
    }
    const q = (h as { q: string }).q;
    const a = (h as { a: string }).a;
    if (q.length > 200 || a.length > 600) throw new BadRequest('bad history');
    return { q, a };
  });
}

export function splitSources(text: string): { answer: string; sources: CheckId[] } {
  const m = /\n?\s*SOURCES?\s*:\s*([^\n]*)\s*$/i.exec(text);
  const answer = (m ? text.slice(0, m.index) : text).trim();
  const ids = m ? m[1].toLowerCase().split(/[^a-z]+/) : [];
  const sources = [...new Set(ids.filter((x): x is CheckId => (CHECK_IDS as string[]).includes(x)))];
  return { answer, sources };
}

const sse = (o: unknown) => new TextEncoder().encode('data: ' + JSON.stringify(o) + '\n\n');

export async function handleAsk(req: Request, method: string, path: string, ctx: RouteCtx): Promise<Response | null> {
  if (method !== 'POST' || path !== '/api/ask') return null;

  let addr: string;
  let q: string;
  let h: { q: string; a: string }[];
  let clientHash: string | null = null;
  try {
    const b = await readJson(req, 16 * 1024);
    addr = extractTokenAddress(b);
    q = typeof b.question === 'string' ? b.question.trim() : '';
    if (q.length < 1 || q.length > 200) throw new BadRequest('question must be 1-200 characters');
    h = parseHistory(b.history);
    if (typeof b.reportHash === 'string' && /^[0-9a-f]{8,64}$/i.test(b.reportHash.trim())) {
      clientHash = b.reportHash.trim().toLowerCase();
    }
  } catch (e) {
    return handleParseError(e) ?? json({ error: 'bad_request' }, 400);
  }

  if (isOwnToken(addr, ctx.config)) return json({ error: 'bad_request', detail: 'own token is not scored' }, 400);
  if (!ctx.ai.configured) return json({ busy: true });

  const now = ctx.now ?? Date.now;
  const day = utcDay(now());
  const ip = ctx.clientIp(req);
  const ipId = await hashIp(ip);

  try {
    const minute = Math.floor(now() / 60_000);
    if ((await ctx.store.hit('ask:' + ip, minute)) > ASK_PER_MINUTE) return json({ error: 'rate_limited' }, 429);

    // Block IPs that already tripped the daily off-topic cap before spending global AI quota
    if ((await ctx.store.offTopicToday(ipId, day)) >= OFF_TOPIC_DAILY_MAX) return json({ limit: true, left: 0 });

    const sess = launched(ctx.config) ? await readSession(cookieOf(req, COOKIE), ctx.config.sessionSecret) : null;
    const liveTier = sess ? await ctx.tierOf(sess.wallet) : 'scout';
    const id = sess ? 'w:' + sess.wallet : ipId;
    const limit = sess ? TIER_LIMITS[liveTier].asks : ASK_LIMIT;

    // Resolve server-authoritative complete scan report before reserving quota (B1 / B2 / S4)
    let report = ctx.cache.get(addr) ?? (await ctx.scan(addr));
    if (!report || !report.token || !isReportComplete(report)) return json({ busy: true });
    let serverHash = report.reportHash ?? reportContentHash(report);
    if (clientHash && serverHash !== clientHash) {
      const refreshed = await ctx.scan(addr, { fresh: true }).catch(() => null);
      if (refreshed && refreshed.token && isReportComplete(refreshed)) {
        report = refreshed;
        serverHash = report.reportHash ?? reportContentHash(report);
      }
      // S4: if the authoritative report still differs from what the visitor is viewing, tell the client so it updates the screen instead of answering from another report
      if (serverHash !== clientHash) {
        return json({ updated: true, report, reportHash: serverHash }, 409);
      }
    }
    const facts = factsFrom(report);
    if (!facts) return json({ busy: true });

    // Atomic reservation prevents concurrent TOCTOU bypass
    const slot = await ctx.store.takeAsk(id, day, limit);
    if (!slot.allowed) return json({ limit: true, left: 0 });

    if (!(await ctx.store.takeAiCall(day, ctx.config.aiDailyCalls))) {
      await ctx.store.uncountAsk(id, day).catch(() => {});
      return json({ busy: true });
    }

    const { system, user } = buildAskPrompt(facts, q, h);
    const sym = facts.token.symbol;
    const refusal = offTopic(sym).toLowerCase();

    let cancelled = false;
    const streamAbort = new AbortController();
    const safeEnqueue = (ctrl: ReadableStreamDefaultController<Uint8Array>, payload: unknown) => {
      if (cancelled) return;
      try { ctrl.enqueue(sse(payload)); } catch { cancelled = true; streamAbort.abort(); }
    };
    const safeClose = (ctrl: ReadableStreamDefaultController<Uint8Array>) => {
      if (cancelled) return;
      try { ctrl.close(); } catch { /* already closed */ }
    };

    const body = new ReadableStream<Uint8Array>({
      async start(ctrl) {
        let text = '';
        const ok = await ctx.ai.stream(
          system,
          user,
          (delta) => {
            if (cancelled) return;
            text += delta;
            if (text.length <= 900) safeEnqueue(ctrl, { t: delta });
          },
          170,
          streamAbort.signal,
        );
        if (cancelled) return;
        const { answer, sources } = splitSources(text.slice(0, 900));
        if (!ok || !answer) {
          await ctx.store.uncountAsk(id, day).catch(() => {});
          safeEnqueue(ctrl, { done: true, busy: true });
          safeClose(ctrl);
          return;
        }
        const off = answer.toLowerCase().includes(refusal);
        let left = Math.max(0, limit - slot.used);
        if (off) {
          const freeAllowed = await ctx.store.takeOffTopic(ipId, day, OFF_TOPIC_DAILY_MAX).catch(() => false);
          if (freeAllowed) {
            await ctx.store.uncountAsk(id, day).catch(() => {});
            const actualUsed = await ctx.store.asksToday(id, day).catch(() => Math.max(0, slot.used - 1));
            left = Math.max(0, limit - actualUsed);
          }
        }
        safeEnqueue(ctrl, {
          done: true,
          answer: off ? offTopic(sym) : answer,
          sources: off ? [] : sources,
          left,
          offTopic: off,
        });
        safeClose(ctrl);
      },
      cancel() {
        cancelled = true;
        streamAbort.abort();
      },
    });
    return new Response(body, { headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store' } });
  } catch {
    return json({ busy: true });
  }
}
