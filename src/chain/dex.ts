// DexScreener client (public API, CORS open). Only Elysium pairs are kept.
export interface DexPair {
  pairAddress: string; dexId: string; url: string | null;
  baseToken: { address: string; symbol: string; name: string };
  liquidityUsd: number | null; priceUsd: number | null; volume24h: number | null; pairCreatedAt: number | null;
  socials: { type: string; url: string }[]; websites: { url: string }[];
}
const BASE = 'https://api.dexscreener.com';

async function get(path: string, timeoutMs = 6000): Promise<any> {
  const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try { const r = await fetch(BASE + path, { signal: ctrl.signal }); if (!r.ok) throw new Error('dexscreener ' + r.status); return await r.json(); }
  finally { clearTimeout(t); }
}

function map(p: any): DexPair {
  return {
    pairAddress: p.pairAddress, dexId: p.dexId, url: p.url ?? null,
    baseToken: { address: p.baseToken?.address ?? '', symbol: p.baseToken?.symbol ?? '', name: p.baseToken?.name ?? '' },
    liquidityUsd: typeof p.liquidity?.usd === 'number' ? p.liquidity.usd : null,
    priceUsd: p.priceUsd != null ? Number(p.priceUsd) : null,
    volume24h: typeof p.volume?.h24 === 'number' ? p.volume.h24 : null,
    pairCreatedAt: typeof p.pairCreatedAt === 'number' ? p.pairCreatedAt : null,
    socials: (p.info?.socials ?? []).map((s: any) => ({ type: String(s.type ?? s.platform ?? ''), url: String(s.url ?? '') })),
    websites: (p.info?.websites ?? []).map((w: any) => ({ url: String(w.url ?? '') })),
  };
}

/** Elysium pairs for a token, most liquid first. */
export async function dexPairs(token: string): Promise<DexPair[]> {
  const j = await get('/latest/dex/tokens/' + token);
  return ((j?.pairs ?? []) as any[]).filter((p) => p.chainId === 'elysium').map(map).sort((a, b) => (b.liquidityUsd ?? 0) - (a.liquidityUsd ?? 0));
}

/** Elysium pairs for many tokens at once (30 per request), keyed by lowercase token address. */
export async function dexPairsMany(tokens: string[]): Promise<Map<string, DexPair[]>> {
  const out = new Map<string, DexPair[]>(tokens.map((t) => [t.toLowerCase(), []]));
  const groups: string[][] = [];
  for (let i = 0; i < tokens.length; i += 30) groups.push(tokens.slice(i, i + 30));
  await Promise.all(groups.map(async (g) => {
    const j = await get('/tokens/v1/elysium/' + g.join(','));
    for (const p of (Array.isArray(j) ? j : []) as any[]) {
      const k = String(p.baseToken?.address ?? '').toLowerCase();
      if (p.chainId === 'elysium' && out.has(k)) out.get(k)!.push(map(p));
    }
  }));
  return out;
}

/** One pair by its address (used for pasted DexScreener links). */
export async function dexPair(pair: string): Promise<DexPair | null> {
  const j = await get('/latest/dex/pairs/elysium/' + pair);
  const p = (j?.pairs ?? [])[0];
  return p ? map(p) : null;
}
