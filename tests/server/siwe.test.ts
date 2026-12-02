import { describe, it, expect, vi } from 'vitest';
import { privateKeyToAccount } from 'viem/accounts';
import { createSiweMessage } from 'viem/siwe';
import { dispatchRoute, type RouteCtx } from '../../server/routes/context';
import { createMemoryStore } from '../../server/db/memoryStore';
import { createReportCache } from '../../server/engine/cache';
import { loadConfig } from '../../server/types';
import type { Tier } from '../../src/lib/types';

const acct = privateKeyToAccount(('0x' + '1'.repeat(64)) as `0x${string}`);
const SECRET = 'a'.repeat(64);
const TOKEN = '0x' + '9'.repeat(40);

function makeAuthCtx(tierRef: { value: Tier } = { value: 'scout' }, launched = true): RouteCtx {
  const store = createMemoryStore();
  return {
    config: loadConfig({
      TOKEN_ADDRESS: launched ? TOKEN : '',
      SESSION_SECRET: SECRET,
      SITE_DOMAIN: 'aletheia.test',
      TIER_THRESHOLDS: '100000,500000,2000000',
    }),
    dbConfigured: false,
    store,
    ai: { configured: false, complete: async () => null, stream: async () => false },
    cache: createReportCache(),
    scan: vi.fn(),
    freshness: () => null,
    queueInfo: () => ({ user: 0, auto: 0, running: 0 }),
    tierOf: vi.fn(async () => tierRef.value),
    htmlTemplate: () => '<html></html>',
    clientIp: () => '203.0.113.5',
  };
}

async function signIn(ctx: RouteCtx) {
  const nr = await dispatchRoute(new Request('https://aletheia.test/api/nonce'), ctx);
  const { nonce } = await nr!.json() as { nonce: string };
  const message = createSiweMessage({
    address: acct.address,
    chainId: 99901,
    domain: 'aletheia.test',
    nonce,
    uri: 'https://aletheia.test',
    version: '1',
    expirationTime: new Date(Date.now() + 300_000),
  });
  const signature = await acct.signMessage({ message });
  const vr = await dispatchRoute(new Request('https://aletheia.test/api/verify', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message, signature }),
  }), ctx);
  return { res: vr!, cookie: vr!.headers.get('set-cookie') ?? '' };
}

describe('server SIWE auth & hardened limits', () => {
  it('hides auth routes pre-launch (404)', async () => {
    const ctx = makeAuthCtx({ value: 'scout' }, false);
    expect((await dispatchRoute(new Request('https://aletheia.test/api/nonce'), ctx))?.status).toBe(404);
    expect((await dispatchRoute(new Request('https://aletheia.test/api/session'), ctx))?.status).toBe(404);
    expect((await dispatchRoute(new Request('https://aletheia.test/api/watchlist'), ctx))?.status).toBe(404);
  });

  it('signs in with SIWE, refreshes cookie when tier changes, and enforces TIER_LIMITS[tier].watch', async () => {
    const tierRef: { value: Tier } = { value: 'scout' };
    const ctx = makeAuthCtx(tierRef, true);
    const { res, cookie } = await signIn(ctx);
    expect(res.status).toBe(200);
    expect(cookie).toContain('aletheia_s=');
    const cookiePair = cookie.split(';')[0];

    // Scout watch limit is 3 -> 4 tokens must be rejected (400), 3 tokens accepted (200)
    const fourTokens = [1, 2, 3, 4].map((i) => '0x' + i.toString(16).padStart(40, '0'));
    const tooMany = await dispatchRoute(new Request('https://aletheia.test/api/watchlist', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: cookiePair },
      body: JSON.stringify({ tokens: fourTokens }),
    }), ctx);
    expect(tooMany?.status).toBe(400);

    const okThree = await dispatchRoute(new Request('https://aletheia.test/api/watchlist', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: cookiePair },
      body: JSON.stringify({ tokens: fourTokens.slice(0, 3) }),
    }), ctx);
    expect(okThree?.status).toBe(200);

    // Upgrade wallet to bronze -> /api/session refreshes cookie & allows 4 tokens
    tierRef.value = 'bronze';
    const sessRes = await dispatchRoute(new Request('https://aletheia.test/api/session', { headers: { cookie: cookiePair } }), ctx);
    expect(sessRes?.headers.get('set-cookie')).toContain('aletheia_s=');
    expect((await sessRes!.json() as { tier: string }).tier).toBe('bronze');

    const okFour = await dispatchRoute(new Request('https://aletheia.test/api/watchlist', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: cookiePair },
      body: JSON.stringify({ tokens: fourTokens }),
    }), ctx);
    expect(okFour?.status).toBe(200);
  });

  it('rate-limits GET /api/nonce at 20/min/IP and rejects text/plain POST /api/verify with 415', async () => {
    const ctx = makeAuthCtx();
    const csrf = await dispatchRoute(new Request('https://aletheia.test/api/verify', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: '{"message":"x","signature":"0x"}',
    }), ctx);
    expect(csrf?.status).toBe(415);

    let lastStatus = 200;
    for (let i = 0; i < 21; i++) {
      lastStatus = (await dispatchRoute(new Request('https://aletheia.test/api/nonce'), ctx))!.status;
    }
    expect(lastStatus).toBe(429);
  });

  it('rejects POST /api/logout without application/json or with mismatched Origin (Track B #2)', async () => {
    const ctx = makeAuthCtx();
    const formCsrf = await dispatchRoute(new Request('https://aletheia.test/api/logout', { method: 'POST' }), ctx);
    expect(formCsrf?.status).toBe(415);

    const badOrigin = await dispatchRoute(new Request('https://aletheia.test/api/logout', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.test' },
      body: '{}',
    }), ctx);
    expect(badOrigin?.status).toBe(403);

    const ok = await dispatchRoute(new Request('https://aletheia.test/api/logout', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://aletheia.test' },
      body: '{}',
    }), ctx);
    expect(ok?.status).toBe(200);
  });

  it('returns 503 (not 400 or 500) when DB store throws on auth/watchlist routes', async () => {
    const ctx = makeAuthCtx();
    const { cookie } = await signIn(ctx);
    const cookiePair = cookie.split(';')[0];

    ctx.store.putWatch = async () => { throw new Error('pg connection lost'); };
    const putRes = await dispatchRoute(new Request('https://aletheia.test/api/watchlist', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: cookiePair },
      body: JSON.stringify({ tokens: ['0x' + '1'.repeat(40)] }),
    }), ctx);
    expect(putRes?.status).toBe(503);

    ctx.store.getWatch = async () => { throw new Error('pg connection lost'); };
    const getRes = await dispatchRoute(new Request('https://aletheia.test/api/watchlist', {
      headers: { cookie: cookiePair },
    }), ctx);
    expect(getRes?.status).toBe(503);

    ctx.store.putNonce = async () => { throw new Error('pg connection lost'); };
    const nonceRes = await dispatchRoute(new Request('https://aletheia.test/api/nonce'), ctx);
    expect(nonceRes?.status).toBe(503);
  });
});
