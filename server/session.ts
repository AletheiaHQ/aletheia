// Signed session cookie: base64url(json) + "." + HMAC-SHA256(SESSION_SECRET)
import type { Session } from '../src/lib/types';

export const COOKIE = 'aletheia_s';
export const MAX_AGE = 604_800; // 7 days

const enc = new TextEncoder();
const b64u = (b: ArrayBuffer | Uint8Array) => Buffer.from(new Uint8Array(b)).toString('base64url');
const unb64u = (s: string) => new Uint8Array(Buffer.from(s, 'base64url'));

async function key(secret: string) {
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

export async function signSession(s: Session, secret: string): Promise<string> {
  const body = b64u(enc.encode(JSON.stringify(s)));
  const mac = await crypto.subtle.sign('HMAC', await key(secret), enc.encode(body));
  return body + '.' + b64u(mac);
}

export async function readSession(value: string | null | undefined, secret: string | undefined, nowSec = Math.floor(Date.now() / 1000)): Promise<Session | null> {
  if (!value || !secret) return null;
  const parts = value.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const [body, mac] = parts;
  try {
    if (!(await crypto.subtle.verify('HMAC', await key(secret), unb64u(mac), enc.encode(body)))) return null;
    const s = JSON.parse(new TextDecoder().decode(unb64u(body))) as Session;
    return s && typeof s.wallet === 'string' && typeof s.exp === 'number' && s.exp > nowSec ? s : null;
  } catch { return null; }
}

export const cookieOf = (req: Request, name = COOKIE): string | null =>
  (req.headers.get('cookie') ?? '').split(/;\s*/).map((c) => c.split('=')).find(([k]) => k === name)?.slice(1).join('=') ?? null;

export const setCookie = (v: string, maxAge = MAX_AGE) => `${COOKIE}=${v}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAge}`;
