// "Check my wallet": the Elysium tokens a wallet holds, found from Transfer logs. Read-only.
import { getLogs, ethCall, RpcError, FULL_RANGE } from '../chain/rpc';
import { dexPairs } from '../chain/dex';
import { TRANSFER_TOPIC } from '../chain/launchpads';
import { pad32 } from '../lib/address';
import { decodeString } from './scanToken';

export interface Holding { token: string; symbol: string; balance: bigint; decimals: number; valueUsd: number | null }
const MAX_TOKENS = 40;

/** The wallet's tokens with a balance, largest value first. `unreadable` counts tokens whose balance could not be read right now. */
export async function walletHoldings(wallet: string): Promise<Holding[] & { unreadable: number }> {
  const { logs } = await getLogs({ topics: [TRANSFER_TOPIC, null, pad32(wallet)], fromBlock: 0, toBlock: 'latest' }, { chunk: FULL_RANGE, maxLogs: 20_000 });
  const tokens = [...new Set(logs.filter((l) => l.topics.length === 3).map((l) => l.address.toLowerCase()))].slice(-MAX_TOKENS);
  const out: Holding[] = [];
  let unreadable = 0;
  await Promise.all(tokens.map(async (token) => {
    try {
      const bal = BigInt(await ethCall(token, '0x70a08231' + pad32(wallet).slice(2)));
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
