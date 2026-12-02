import { isAddress, normalise } from '../src/lib/address';

export const MAX_BODY = 8 * 1024;

export class BadRequest extends Error {}
export class UnsupportedMediaType extends Error {}

export async function readJson(req: Request, max = MAX_BODY): Promise<Record<string, unknown>> {
  const ct = (req.headers.get('content-type') ?? '').toLowerCase();
  if (!ct.startsWith('application/json')) throw new UnsupportedMediaType('content-type must be application/json');
  const lenHeader = Number(req.headers.get('content-length') ?? 0);
  if (Number.isFinite(lenHeader) && lenHeader > max) throw new BadRequest('body too large');
  const text = await req.text();
  if (Buffer.byteLength(text, 'utf8') > max) throw new BadRequest('body too large');
  try {
    const j = JSON.parse(text);
    if (j && typeof j === 'object' && !Array.isArray(j)) return j as Record<string, unknown>;
  } catch { /* fallthrough */ }
  throw new BadRequest('invalid json');
}

export function strictAddress(v: unknown): string {
  if (typeof v !== 'string' || !isAddress(v)) throw new BadRequest('invalid address');
  return normalise(v);
}

/** Extracts token address from `{ address }` or legacy `{ facts: { token: { address } } }` without accepting arrays. */
export function extractTokenAddress(body: Record<string, unknown>): string {
  if (body.address !== undefined) return strictAddress(body.address);
  const f = body.facts;
  if (f && typeof f === 'object' && !Array.isArray(f)) {
    const t = (f as Record<string, unknown>).token;
    if (t && typeof t === 'object' && !Array.isArray(t)) {
      return strictAddress((t as Record<string, unknown>).address);
    }
  }
  throw new BadRequest('address required');
}
