import { factsFrom, factsText, type AskFacts } from '../../src/lib/askFacts';
import { isAddress, normalise } from '../../src/lib/address';
import { buildPrompt } from '../prompt';
import { extractTokenAddress, readJson } from '../validate';
import { handleParseError, isOwnToken, json, utcDay, type RouteCtx } from './context';

export const SUMMARY_TTL_MS = 10 * 60 * 1000;
export const SUMMARY_PER_MINUTE = 20;
const SUMMARY_PROMPT_VERSION = 'p2';

export const oneParagraph = (s: string) =>
  s.replace(/\b(HIGH|CAUTION|LOW|UNKNOWN)\s*[-:–]\s*/g, '').replace(/\s*\n+\s*/g, ' ').replace(/\s{2,}/g, ' ').trim();

async function factsKey(facts: AskFacts): Promise<string> {
  const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(factsText(facts)));
  return facts.token.address + ':' + SUMMARY_PROMPT_VERSION + ':' + [...new Uint8Array(h)].slice(0, 8).map((x) => x.toString(16).padStart(2, '0')).join('');
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const BAND: Record<string, string> = { low: 'LOW RISK', caution: 'CAUTION', high: 'HIGH RISK' };

export async function handleApi(req: Request, url: URL, method: string, path: string, ctx: RouteCtx): Promise<Response | null> {
  const now = ctx.now ?? Date.now;

  if (method === 'POST' && path === '/api/summary') {
    let addr: string;
    try {
      const b = await readJson(req, 16 * 1024);
      addr = extractTokenAddress(b);
    } catch (e) {
      return handleParseError(e) ?? json({ error: 'bad_request' }, 400);
    }
    if (isOwnToken(addr, ctx.config)) return json({ error: 'bad_request', detail: 'own token is not scored' }, 400);

    try {
      const minute = Math.floor(now() / 60_000);
      if ((await ctx.store.hit('sum:' + ctx.clientIp(req), minute)) > SUMMARY_PER_MINUTE) {
        return json({ error: 'rate_limited' }, 429);
      }
      const report = ctx.cache.get(addr) ?? (await ctx.scan(addr));
      if (!report || !report.token || report.error) return json({ fallback: true });
      const facts = factsFrom(report);
      if (!facts) return json({ fallback: true });

      const key = await factsKey(facts);
      const cached = await ctx.store.getSummary(key);
      if (cached && now() - cached.at < SUMMARY_TTL_MS) return json({ text: cached.text, cached: true });

      if (!ctx.ai.configured) return json({ fallback: true });
      if (!(await ctx.store.takeAiCall(utcDay(now()), ctx.config.aiDailyCalls))) return json({ fallback: true });

      const { system, user } = buildPrompt(facts);
      const raw = await ctx.ai.complete(system, user, 160);
      const text = raw ? oneParagraph(raw) : null;
      if (!text) return json({ fallback: true });
      await ctx.store.putSummary(key, text, now());
      return json({ text, cached: false });
    } catch {
      return json({ fallback: true });
    }
  }

  // Deprecated client scan-log: scans are logged authoritatively by the server.
  if (method === 'POST' && path === '/api/scan-log') {
    return json({ ok: true });
  }

  if (method === 'GET' && path === '/api/stats') {
    try {
      const midnight = new Date(now());
      midnight.setUTCHours(0, 0, 0, 0);
      const [scansToday, recent] = await Promise.all([ctx.store.scansSince(midnight.getTime()), ctx.store.recent(8)]);
      return json({ scansToday, recent }, 200, { 'cache-control': 'public, max-age=30' });
    } catch {
      return json({ error: 'unavailable' }, 503);
    }
  }

  if (method === 'GET' && path === '/api/health') {
    const db = await ctx.store.ping().catch(() => false);
    const ok = !ctx.dbConfigured || db;
    return json({ ok, db, ai: ctx.ai.configured }, ok ? 200 : 503);
  }

  const scanMatch = method === 'GET' ? /^\/scan\/([^/]+)$/.exec(path) : null;
  if (scanMatch) {
    let rawAddr: string;
    try { rawAddr = decodeURIComponent(scanMatch[1]); } catch { return json({ error: 'bad_request' }, 400); }
    const baseHtml = ctx.htmlTemplate();
    if (!isAddress(rawAddr)) {
      return new Response(baseHtml, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' } });
    }
    const addr = normalise(rawAddr);
    let title: string;
    let desc: string;
    if (isOwnToken(addr, ctx.config)) {
      title = 'Aletheia Token · On-Chain Facts · Aletheia';
      desc = 'On-chain facts for the Aletheia token. Aletheia never scores its own token.';
    } else {
      const last = await ctx.store.lastScan(addr).catch(() => null);
      title = last ? `$${last.symbol} · ${last.score ?? '—'} ${last.band ? BAND[last.band] : 'NOT ENOUGH DATA'} · Aletheia` : 'Scan this token on Aletheia';
      desc = last ? 'Creator, holders, liquidity, contract and socials, checked on Elysium. A score is a signal, not a guarantee.' : 'AI risk scan for new tokens on Elysium.';
    }
    const origin = ctx.config.siteDomain ? `https://${ctx.config.siteDomain}` : url.origin;
    const t = esc(title);
    const d = esc(desc);
    const html = baseHtml
      .replace(/<title>[^<]*<\/title>/, () => `<title>${t}</title>`)
      .replace(/(property="og:title" content=")[^"]*"/, (_m, p1: string) => `${p1}${t}"`)
      .replace(/(property="og:description" content=")[^"]*"/, (_m, p1: string) => `${p1}${d}"`)
      .replace(/(property="og:image" content=")\/og\.png"/, (_m, p1: string) => `${p1}${esc(origin)}/og.png"`);
    return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=60' } });
  }

  return null;
}
