import { useEffect, useState } from 'react';
import { ethCall } from '../chain/rpc';
import { decodeString } from '../scan/scanToken';

export interface TokenMeta { name: string; symbol: string; decimals: number; supply: bigint }

const cache = new Map<string, Promise<TokenMeta | null>>();

/** Name, ticker, decimals and supply of a token, read once from the chain. */
export function tokenMeta(token: string): Promise<TokenMeta | null> {
  const k = token.toLowerCase();
  if (!cache.has(k)) {
    cache.set(k, Promise.all([ethCall(k, '0x06fdde03'), ethCall(k, '0x95d89b41'), ethCall(k, '0x313ce567'), ethCall(k, '0x18160ddd')])
      .then(([n, s, d, t]) => ({ name: decodeString(n), symbol: decodeString(s), decimals: Number(BigInt(d)), supply: BigInt(t) }))
      .catch(() => { cache.delete(k); return null; }));
  }
  return cache.get(k)!;
}

export function useTokenMeta(token: string | null) {
  const [m, setM] = useState<TokenMeta | null>(null);
  useEffect(() => { let alive = true; if (token) tokenMeta(token).then((x) => alive && setM(x)); return () => { alive = false; }; }, [token]);
  return m;
}
