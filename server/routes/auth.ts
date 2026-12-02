import { parseSiweMessage } from 'viem/siwe';
import { recoverMessageAddress } from 'viem';
import { isAddress, normalise } from '../../src/lib/address';
import { TIER_LIMITS } from '../../src/wallet/tier';
import type { Session } from '../../src/lib/types';
import { COOKIE, cookieOf, readSession, setCookie, signSession } from '../session';
import { BadRequest, readJson } from '../validate';
import { handleParseError, json, launched, type RouteCtx } from './context';

export const CHAIN_ID = 99901;
export const NONCE_TTL_S = 300;
export const NONCE_PER_MINUTE = 20;

const notFound = () => json({ error: 'not_found' }, 404);

export async function handleAuth(req: Request, method: string, path: string, ctx: RouteCtx): Promise<Response | null> {
  const nowMs = (ctx.now ?? Date.now)();
  const nowSec = Math.floor(nowMs / 1000);
  const cfg = ctx.config;
  const on = launched(cfg);

  if (method === 'GET' && path === '/api/config') {
    return json({
      token: on ? normalise(cfg.tokenAddress) : null,
      treasury: on && cfg.treasuryAddress && isAddress(cfg.treasuryAddress) ? normalise(cfg.treasuryAddress) : null,
      feeBps: on && Number.isFinite(cfg.tokenFeeBps) ? cfg.tokenFeeBps : 0,
      tiers: on && !!cfg.tierThresholds,
      thresholds: on && cfg.tierThresholds ? cfg.tierThresholds : null,
      wcProjectId: on && cfg.wcProjectId ? cfg.wcProjectId : null,
    }, 200, { 'cache-control': 'public, max-age=60' });
  }

  if (method === 'GET' && path === '/api/nonce') {
    if (!on) return notFound();
    const minute = Math.floor(nowMs / 60_000);
    const nonce = [...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, '0')).join('');
    try {
      if ((await ctx.store.hit('nonce:' + ctx.clientIp(req), minute)) > NONCE_PER_MINUTE) {
        return json({ error: 'rate_limited' }, 429);
      }
      await ctx.store.putNonce(nonce, nowSec);
    } catch {
      return json({ error: 'unavailable' }, 503);
    }
    return json({ nonce });
  }

  if (method === 'POST' && path === '/api/verify') {
    if (!on) return notFound();
    if (!cfg.sessionSecret) return json({ error: 'unavailable' }, 503);
    const deny = (why: string) => json({ error: 'unauthorized', detail: why }, 401);
    let message: string;
    let signature: `0x${string}`;
    try {
      const b = await readJson(req);
      if (typeof b.message !== 'string' || b.message.length > 2000 || typeof b.signature !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(b.signature)) {
        throw new BadRequest('bad body');
      }
      message = b.message;
      signature = b.signature as `0x${string}`;
    } catch (e) {
      return handleParseError(e) ?? json({ error: 'bad_request' }, 400);
    }

    const m = parseSiweMessage(message);
    if (!m.address || !m.nonce || !m.domain) return deny('malformed');
    let made: number | null;
    try {
      made = await ctx.store.takeNonce(m.nonce);
    } catch {
      return json({ error: 'unavailable' }, 503);
    }
    if (made === null) return deny('nonce');
    if (nowSec - made > NONCE_TTL_S) return deny('nonce expired');
    const expectedDomain = cfg.siteDomain || new URL(req.url).host;
    if (m.domain !== expectedDomain) return deny('domain');
    if (m.chainId !== CHAIN_ID) return deny('chain');
    if (m.notBefore && m.notBefore.getTime() > nowMs) return deny('not_before');
    if (m.expirationTime && m.expirationTime.getTime() < nowMs) return deny('expired');

    let signer: string;
    try { signer = await recoverMessageAddress({ message, signature }); } catch { return deny('signature'); }
    if (signer.toLowerCase() !== m.address.toLowerCase()) return deny('signature');

    const wallet = normalise(m.address);
    const s: Session = { wallet, tier: await ctx.tierOf(wallet), exp: nowSec + 604_800 };
    return json(s, 200, { 'set-cookie': setCookie(await signSession(s, cfg.sessionSecret)) });
  }

  if (method === 'GET' && path === '/api/session') {
    if (!on) return notFound();
    const s = await readSession(cookieOf(req, COOKIE), cfg.sessionSecret, nowSec);
    if (!s) return json(null);
    const liveTier = await ctx.tierOf(s.wallet);
    const updated: Session = { ...s, tier: liveTier };
    const headers: Record<string, string> = {};
    if (liveTier !== s.tier && cfg.sessionSecret) {
      headers['set-cookie'] = setCookie(await signSession(updated, cfg.sessionSecret));
    }
    return json(updated, 200, headers);
  }

  if (method === 'POST' && path === '/api/logout') {
    if (!on) return notFound();
    const ct = (req.headers.get('content-type') ?? '').toLowerCase();
    if (!ct.startsWith('application/json')) return json({ error: 'unsupported_media_type' }, 415);
    const origin = req.headers.get('origin');
    if (origin) {
      const expectedHost = cfg.siteDomain || new URL(req.url).host;
      let originHost = '';
      try { originHost = new URL(origin).host; } catch { return json({ error: 'forbidden' }, 403); }
      if (originHost !== expectedHost) return json({ error: 'forbidden' }, 403);
    }
    return json({ ok: true }, 200, { 'set-cookie': setCookie('', 0) });
  }

  if (method === 'GET' && path === '/api/watchlist') {
    if (!on) return notFound();
    const s = await readSession(cookieOf(req, COOKIE), cfg.sessionSecret, nowSec);
    if (!s) return json({ error: 'unauthorized' }, 401);
    try {
      return json({ tokens: (await ctx.store.getWatch(s.wallet)) ?? [] });
    } catch {
      return json({ error: 'unavailable' }, 503);
    }
  }

  if (method === 'PUT' && path === '/api/watchlist') {
    if (!on) return notFound();
    const s = await readSession(cookieOf(req, COOKIE), cfg.sessionSecret, nowSec);
    if (!s) return json({ error: 'unauthorized' }, 401);
    let tokens: string[];
    try {
      const b = await readJson(req);
      const liveTier = await ctx.tierOf(s.wallet);
      const maxWatch = TIER_LIMITS[liveTier].watch;
      if (!Array.isArray(b.tokens) || !b.tokens.every((t) => typeof t === 'string' && isAddress(t))) {
        throw new BadRequest('tokens');
      }
      tokens = [...new Set((b.tokens as string[]).map(normalise))];
      if (tokens.length > maxWatch) throw new BadRequest(`watchlist limit is ${maxWatch}`);
    } catch (e) {
      return handleParseError(e) ?? json({ error: 'bad_request' }, 400);
    }
    try {
      await ctx.store.putWatch(s.wallet, tokens, nowMs);
      return json({ tokens });
    } catch {
      return json({ error: 'unavailable' }, 503);
    }
  }

  return null;
}
