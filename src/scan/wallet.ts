// "Check my wallet": the Elysium tokens a wallet holds, found from Transfer logs. Read-only.
import { getLogs, ethCall, RpcError, FULL_RANGE } from '../chain/rpc';
import { multicall3 } from '../chain/multicall';
import { dexPairs, dexPairsMany } from '../chain/dex';
import { TRANSFER_TOPIC } from '../chain/launchpads';
import { pad32 } from '../lib/address';
import { decodeString } from './scanToken';

export interface Holding { token: string; symbol: string; balance: bigint; decimals: number; valueUsd: number | null }
const MAX_TOKENS = 40;

/** The wallet's tokens with a balance, largest value first. Uses Multicall3 + batched DexScreener (B6). */
export async function walletHoldings(wallet: string): Promise<Holding[] & { unreadable: number }> {
  const { logs } = await getLogs({ topics: [TRANSFER_TOPIC, null, pad32(wallet)], fromBlock: 0, toBlock: 'latest' }, { chunk: FULL_RANGE, maxLogs: 20_000 });
  const tokens = [...new Set(logs.filter((l) => l.topics.length === 3).map((l) => l.address.toLowerCase()))].slice(-MAX_TOKENS);
  const out: Holding[] = [];
  let unreadable = 0;
  if (!tokens.length) return Object.assign(out, { unreadable });

  const balCall = '0x70a08231' + pad32(wallet).slice(2);

  // Fast path: 1 Multicall3 for all balances, 1 Multicall3 for decimals+symbols of held tokens, 1 batched DexScreener call
  let mcBals: { success: boolean; returnData: string }[] | null = null;
  try {
    mcBals = await multicall3(tokens.map((t) => ({ target: t, callData: balCall })));
  } catch {
    mcBals = null;
  }

  if (mcBals && mcBals.length === tokens.length) {
    const held: { token: string; balance: bigint }[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const r = mcBals[i];
      if (!r?.success || !r.returnData || r.returnData.length < 66) continue;
      try {
        const bal = BigInt(r.returnData.slice(0, 66));
        if (bal > 0n) held.push({ token: tokens[i], balance: bal });
      } catch { /* non-ERC20 return */ }
    }
    if (!held.length) return Object.assign(out, { unreadable });

    const [metaRes, pairsMap] = await Promise.all([
      multicall3(held.flatMap((h) => [
        { target: h.token, callData: '0x313ce567' },
        { target: h.token, callData: '0x95d89b41' },
      ])).catch(() => []),
      dexPairsMany(held.map((h) => h.token)).catch(() => new Map()),
    ]);

    for (let i = 0; i < held.length; i++) {
      const h = held[i];
      const decRes = metaRes[i * 2];
      const symRes = metaRes[i * 2 + 1];
      let dec = 18;
      if (decRes?.success && decRes.returnData && decRes.returnData.length >= 66) {
        try {
          const n = Number(BigInt(decRes.returnData.slice(0, 66)));
          if (Number.isFinite(n) && n >= 0 && n <= 36) dec = n;
        } catch { /* keep 18 */ }
      }
      const sym = symRes?.success && symRes.returnData && symRes.returnData !== '0x' ? decodeString(symRes.returnData) : '';
      const pairs = pairsMap.get(h.token) ?? [];
      const price = pairs.find((p: { priceUsd: number | null }) => p.priceUsd !== null)?.priceUsd ?? null;
      const amount = Number(h.balance) / 10 ** dec;
      out.push({ token: h.token, symbol: sym || h.token.slice(0, 8), balance: h.balance, decimals: dec, valueUsd: price !== null ? amount * price : null });
    }
    return Object.assign(out.sort((a, b) => (b.valueUsd ?? -1) - (a.valueUsd ?? -1)), { unreadable });
  }

  // Fallback when Multicall3 is unavailable (e.g. unit test mocks)
  await Promise.all(tokens.map(async (token) => {
    try {
      const bal = BigInt(await ethCall(token, balCall));
      if (bal === 0n) return;
      const [dec, sym, pairs] = await Promise.all([
        ethCall(token, '0x313ce567').then((d) => Number(BigInt(d))).catch(() => 18),
        ethCall(token, '0x95d89b41').then(decodeString).catch(() => ''),
        dexPairs(token).catch(() => []),
      ]);
      const price = pairs.find((p) => p.priceUsd !== null)?.priceUsd ?? null;
      const amount = Number(bal) / 10 ** dec;
      out.push({ token, symbol: sym || token.slice(0, 8), balance: bal, decimals: dec, valueUsd: price !== null ? amount * price : null });
    } catch (e) {
      // a revert means "not an ERC-20" (skip); a network failure is counted and reported, never dropped silently
      if (e instanceof RpcError && typeof e.code === 'number') return;
      unreadable++;
    }
  }));
  return Object.assign(out.sort((a, b) => (b.valueUsd ?? -1) - (a.valueUsd ?? -1)), { unreadable });
}
