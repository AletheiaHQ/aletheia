import { factsFrom, factsText, type AskFacts } from '../../src/lib/askFacts';
import { isAddress, normalise, short } from '../../src/lib/address';
import { CURRENT_SCORE_VERSION } from '../../src/scan/config';
import { reportContentHash } from '../../src/scan/score';
import { isReportComplete } from '../engine/cache';
import { renderTokenOgPng } from '../og';
import { buildPrompt } from '../prompt';
import { extractTokenAddress, readJson } from '../validate';
import { handleParseError, isOwnToken, json, launched, utcDay, type RouteCtx } from './context';

export const SUMMARY_TTL_MS = 10 * 60 * 1000;
export const SUMMARY_PER_MINUTE = 20;
const SUMMARY_PROMPT_VERSION = 'p3';

export const oneParagraph = (s: string) =>
  s.replace(/\b(HIGH|CAUTION|LOW|UNKNOWN)\s*[-:–]\s*/g, '').replace(/\s*\n+\s*/g, ' ').replace(/\s{2,}/g, ' ').trim();

async function factsKey(facts: AskFacts): Promise<string> {
  const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(factsText(facts)));
  return facts.token.address + ':' + SUMMARY_PROMPT_VERSION + ':' + [...new Uint8Array(h)].slice(0, 8).map((x) => x.toString(16).padStart(2, '0')).join('');
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const BAND: Record<string, string> = { low: 'LOW RISK', caution: 'CAUTION', high: 'HIGH RISK' };

const PAGE_META: Record<string, { title: string; desc: string }> = {
  '/': {
    title: 'Aletheia · Truth before you trade',
    desc: 'AI risk scanner for new tokens on Elysium. Paste an address, get seven on-chain checks: creator history, holders, simulated exit quotes, liquidity, contract + hook, socials, and live 24 h behaviour.',
  },
  '/live': {
    title: 'Live Radar, Rug Feed & Elysium Pulse · Aletheia',
    desc: 'Real-time Elysium launch radar, live rug feed, 24-hour Pulse risk split, read-only wallet check, and device watchlist across Montra, Ascend and Eleos.',
  },
  '/operators': {
    title: 'Operators · Aletheia',
    desc: 'Directory of funding-linked creator networks on Elysium, built from on-chain funding transfers across Montra, Ascend and Eleos.',
  },
  '/track-record': {
    title: 'Track record · Aletheia',
    desc: "Every token's first score on Elysium, checked 24 hours later. Plain counts by band, launchpad, launch farm, and score version.",
  },
  '/intel': {
    title: 'Token Intel · Ask, Dossier, Holder Map & Compare · Aletheia',
    desc: 'Ask Aletheia about any Elysium token, inspect creator launch history, map top holders, or compare two tokens side by side.',
  },
  '/docs': {
    title: 'Methodology & Docs · Aletheia',
    desc: 'Every scoring rule, exit simulation check, hook permission flag, and risk floor written out in plain English.',
  },
  '/api': {
    title: 'API & agents · Aletheia',
    desc: 'Public read-only HTTP API and stateless MCP endpoint for Elysium token risk reports, operators, wallets, and track record.',
  },
};

function upsertMeta(html: string, attr: 'name' | 'property', key: string, value: string): string {
  const escaped = esc(value);
  const re = new RegExp(`(<meta\\s+${attr}="${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"\\s+content=")[^"]*("[^>]*>)`, 'i');
  if (re.test(html)) {
    return html.replace(re, (_m, p1: string, p2: string) => `${p1}${escaped}${p2}`);
  }
  const tag = `  <meta ${attr}="${key}" content="${escaped}">\n`;
  return html.includes('</head>') ? html.replace('</head>', () => `${tag}</head>`) : html + tag;
}

function renderPageMeta(baseHtml: string, opts: { title: string; desc: string; pageUrl: string; image: string }): string {
  const t = esc(opts.title);
  let html = /<title>[^<]*<\/title>/i.test(baseHtml)
    ? baseHtml.replace(/<title>[^<]*<\/title>/i, () => `<title>${t}</title>`)
    : baseHtml.replace('</head>', () => `  <title>${t}</title>\n</head>`);
  html = upsertMeta(html, 'name', 'description', opts.desc);
  html = upsertMeta(html, 'property', 'og:type', 'website');
  html = upsertMeta(html, 'property', 'og:site_name', 'Aletheia');
  html = upsertMeta(html, 'property', 'og:url', opts.pageUrl);
  html = upsertMeta(html, 'property', 'og:title', opts.title);
  html = upsertMeta(html, 'property', 'og:description', opts.desc);
  html = upsertMeta(html, 'property', 'og:image', opts.image);
  html = upsertMeta(html, 'name', 'twitter:card', 'summary_large_image');
  html = upsertMeta(html, 'name', 'twitter:title', opts.title);
  html = upsertMeta(html, 'name', 'twitter:description', opts.desc);
  html = upsertMeta(html, 'name', 'twitter:image', opts.image);
  return html;
}

/** H7: Renders SPA HTML for unknown/invalid routes with 404 status and noindex meta + header. */
export function renderNotFoundPage(baseHtml: string, origin: string, reqPath: string): Response {
  let html = renderPageMeta(baseHtml, {
    title: 'Page not found · Aletheia',
    desc: 'The requested page could not be found on Aletheia.',
    pageUrl: `${origin}${reqPath}`,
    image: `${origin}/og.png`,
  });
  html = upsertMeta(html, 'name', 'robots', 'noindex');
  return new Response(html, {
    status: 404,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-cache',
      'x-robots-tag': 'noindex',
    },
  });
}

export async function handleApi(req: Request, url: URL, method: string, path: string, ctx: RouteCtx): Promise<Response | null> {
  const now = ctx.now ?? Date.now;

  if (method === 'POST' && path === '/api/summary') {
    let addr: string;
    let clientHash: string | null = null;
    try {
      const b = await readJson(req, 16 * 1024);
      addr = extractTokenAddress(b);
      if (typeof b.reportHash === 'string' && /^[0-9a-f]{8,64}$/i.test(b.reportHash.trim())) {
        clientHash = b.reportHash.trim().toLowerCase();
      }
    } catch (e) {
      return handleParseError(e) ?? json({ error: 'bad_request' }, 400);
    }
    if (isOwnToken(addr, ctx.config)) return json({ error: 'bad_request', detail: 'own token is not scored' }, 400);

    try {
      const minute = Math.floor(now() / 60_000);
      if ((await ctx.store.hit('sum:' + ctx.clientIp(req), minute)) > SUMMARY_PER_MINUTE) {
        return json({ error: 'rate_limited' }, 429);
      }
      let report = ctx.cache.get(addr) ?? (await ctx.scan(addr));
      if (!report || !report.token || !isReportComplete(report)) return json({ fallback: true });
      let serverHash = report.reportHash ?? reportContentHash(report);
      // B2: if on-screen report hash disagrees with cached server report, refresh once so AI never contradicts the screen
      if (clientHash && serverHash !== clientHash) {
        const refreshed = await ctx.scan(addr, { fresh: true }).catch(() => null);
        if (refreshed && refreshed.token && isReportComplete(refreshed)) {
          report = refreshed;
          serverHash = report.reportHash ?? reportContentHash(report);
        }
        if (serverHash !== clientHash) return json({ fallback: true, reportHash: serverHash });
      }
      const facts = factsFrom(report);
      if (!facts) return json({ fallback: true });

      const key = await factsKey(facts);
      const cached = await ctx.store.getSummary(key);
      if (cached && now() - cached.at < SUMMARY_TTL_MS) return json({ text: cached.text, cached: true, reportHash: serverHash });

      if (!ctx.ai.configured) return json({ fallback: true });
      if (!(await ctx.store.takeAiCall(utcDay(now()), ctx.config.aiDailyCalls))) return json({ fallback: true });

      const { system, user } = buildPrompt(facts);
      const raw = await ctx.ai.complete(system, user, 160);
      const text = raw ? oneParagraph(raw) : null;
      if (!text) return json({ fallback: true });
      await ctx.store.putSummary(key, text, now());
      return json({ text, cached: false, reportHash: serverHash });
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
      const [scansToday, autoScansToday, recent] = await Promise.all([
        ctx.store.scansSince(midnight.getTime()),
        ctx.store.autoScansSince ? ctx.store.autoScansSince(midnight.getTime()) : Promise.resolve(0),
        ctx.store.recent(8, CURRENT_SCORE_VERSION),
      ]);
      return json({ scansToday, autoScansToday, recent }, 200, { 'cache-control': 'public, max-age=30' });
    } catch {
      return json({ error: 'unavailable' }, 503);
    }
  }

  if (method === 'GET' && path === '/robots.txt') {
    const origin = ctx.config.siteDomain ? `https://${ctx.config.siteDomain}` : url.origin;
    return new Response(`User-agent: *\nAllow: /\nSitemap: ${origin}/sitemap.xml\n`, {
      status: 200,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=3600' },
    });
  }

  if (method === 'GET' && path === '/sitemap.xml') {
    const origin = ctx.config.siteDomain ? `https://${ctx.config.siteDomain}` : url.origin;
    const pages = ['/', '/intel', '/live', '/operators', '/track-record', '/docs', '/api'];
    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${pages.map((p) => `  <url><loc>${esc(origin + p)}</loc></url>`).join('\n')}\n</urlset>\n`;
    return new Response(xml, {
      status: 200,
      headers: { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'public, max-age=3600' },
    });
  }

  // 7.7.1 + A5: Per-token dynamic PNG share card, rendered ONLY from a complete report (RAM cache or persisted snapshot)
  const ogMatch = method === 'GET' ? /^\/og\/([^/]+?)(?:\.png)?$/.exec(path) : null;
  if (ogMatch) {
    let rawAddr: string;
    try { rawAddr = decodeURIComponent(ogMatch[1]); } catch { return json({ error: 'bad_request' }, 400); }
    if (!isAddress(rawAddr)) return json({ error: 'invalid_address' }, 400);
    const addr = normalise(rawAddr);
    if (isOwnToken(addr, ctx.config)) return json({ error: 'not_found' }, 404);
    let rep = ctx.cache.last(addr);
    if (!rep || !rep.token || !isReportComplete(rep) || (rep.scoreVersion ?? CURRENT_SCORE_VERSION) !== CURRENT_SCORE_VERSION) {
      rep = (await ctx.store.getReportSnapshot?.(addr, CURRENT_SCORE_VERSION).catch(() => null)) ?? undefined;
    }
    if (!rep || !rep.token || !isReportComplete(rep)) return json({ error: 'not_found' }, 404);
    const png = renderTokenOgPng(rep, ctx.config.siteDomain || url.host);
    return new Response(new Uint8Array(png), {
      status: 200,
      headers: { 'content-type': 'image/png', 'cache-control': 'public, max-age=300' },
    });
  }

  if (method === 'GET' && path === '/api/health') {
    const db = await ctx.store.ping().catch(() => false);
    const ok = !ctx.dbConfigured || db;
    return json({ ok, db, ai: ctx.ai.configured }, ok ? 200 : 503);
  }

  const isPageMethod = method === 'GET' || method === 'HEAD';

  // A2 + H7: Dynamic per-page share preview metadata with absolute og:image and Twitter cards on /, /live, /intel, /docs (and /holders after launch)
  if (isPageMethod && Object.prototype.hasOwnProperty.call(PAGE_META, path)) {
    const origin = ctx.config.siteDomain ? `https://${ctx.config.siteDomain}` : url.origin;
    const meta = PAGE_META[path];
    const html = renderPageMeta(ctx.htmlTemplate(), {
      title: meta.title,
      desc: meta.desc,
      pageUrl: `${origin}${path}`,
      image: `${origin}/og.png`,
    });
    return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' } });
  }

  if (isPageMethod && path === '/holders' && launched(ctx.config)) {
    const origin = ctx.config.siteDomain ? `https://${ctx.config.siteDomain}` : url.origin;
    const html = renderPageMeta(ctx.htmlTemplate(), {
      title: 'Holders & Tiers · Aletheia',
      desc: 'Holder tiers, thresholds, and tools on Aletheia.',
      pageUrl: `${origin}/holders`,
      image: `${origin}/og.png`,
    });
    return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' } });
  }

  const opMatch = isPageMethod ? /^\/operator\/([^/]+)$/.exec(path) : null;
  if (opMatch) {
    let rawId: string;
    try { rawId = decodeURIComponent(opMatch[1]).trim(); } catch { return json({ error: 'bad_request' }, 400); }
    const baseHtml = ctx.htmlTemplate();
    const origin = ctx.config.siteDomain ? `https://${ctx.config.siteDomain}` : url.origin;
    if (!rawId || rawId.length > 32 || !/^(?:(?:Operator\s+)?#)?[0-9a-fA-F]{4,8}$/i.test(rawId)) {
      return renderNotFoundPage(baseHtml, origin, path);
    }
    const cleanCode = rawId.replace(/^(?:Operator\s+)?#/i, '').toUpperCase();
    const label = `Operator #${cleanCode}`;
    const html = renderPageMeta(baseHtml, {
      title: `${label} · Aletheia`,
      desc: 'Funding-linked creator network on Elysium. Linked by on-chain funding transfers only.',
      pageUrl: `${origin}/operator/${encodeURIComponent(cleanCode)}`,
      image: `${origin}/og.png`,
    });
    return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' } });
  }

  const walletMatch = isPageMethod ? /^\/wallet\/([^/]+)$/.exec(path) : null;
  if (walletMatch) {
    let rawAddr: string;
    try { rawAddr = decodeURIComponent(walletMatch[1]).trim(); } catch { return json({ error: 'bad_request' }, 400); }
    const baseHtml = ctx.htmlTemplate();
    const origin = ctx.config.siteDomain ? `https://${ctx.config.siteDomain}` : url.origin;
    if (!isAddress(rawAddr)) {
      return renderNotFoundPage(baseHtml, origin, path);
    }
    const addr = normalise(rawAddr);
    const label = `Wallet ${short(addr)}`;
    const html = renderPageMeta(baseHtml, {
      title: `${label} · Aletheia`,
      desc: `Stored on-chain activity on Elysium for wallet ${short(addr)}: launches, funding links, and early buys.`,
      pageUrl: `${origin}/wallet/${addr}`,
      image: `${origin}/og.png`,
    });
    return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' } });
  }

  const scanMatch = isPageMethod ? /^\/scan\/([^/]+)$/.exec(path) : null;
  if (scanMatch) {
    let rawAddr: string;
    try { rawAddr = decodeURIComponent(scanMatch[1]); } catch { return json({ error: 'bad_request' }, 400); }
    const baseHtml = ctx.htmlTemplate();
    const origin = ctx.config.siteDomain ? `https://${ctx.config.siteDomain}` : url.origin;
    if (!isAddress(rawAddr)) {
      return renderNotFoundPage(baseHtml, origin, path);
    }
    const addr = normalise(rawAddr);
    let title: string;
    let desc: string;
    let ogImg = `${origin}/og.png`;
    if (isOwnToken(addr, ctx.config)) {
      title = 'Aletheia Token · On-Chain Facts · Aletheia';
      desc = 'On-chain facts for the Aletheia token. Aletheia never scores its own token.';
    } else {
      const liveRep = ctx.cache.last(addr);
      let completeRep = liveRep && liveRep.token && isReportComplete(liveRep) && (liveRep.scoreVersion ?? CURRENT_SCORE_VERSION) === CURRENT_SCORE_VERSION ? liveRep : null;
      if (!completeRep && ctx.store.getReportSnapshot) {
        completeRep = await ctx.store.getReportSnapshot(addr, CURRENT_SCORE_VERSION).catch(() => null);
      }
      const stored = await ctx.store.lastScan(addr, CURRENT_SCORE_VERSION).catch(() => null);
      const last = stored ?? (completeRep
        ? { symbol: completeRep.token!.symbol, score: completeRep.score, band: completeRep.band }
        : null);
      const hasScore = last && last.score !== null && last.band;
      title = hasScore ? `$${last.symbol} · ${last.score} ${BAND[last.band!]} · Aletheia` : 'Scan this token on Aletheia';
      desc = hasScore
        ? 'Creator, holders, exit, liquidity, contract + hook, socials, and live 24 h behaviour, checked on Elysium. A score is a signal, not a guarantee.'
        : 'AI risk scan for new tokens on Elysium.';
      if (completeRep) ogImg = `${origin}/og/${addr}.png`;
    }
    const html = renderPageMeta(baseHtml, {
      title,
      desc,
      pageUrl: `${origin}/scan/${addr}`,
      image: ogImg,
    });
    return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=60' } });
  }

  return null;
}
