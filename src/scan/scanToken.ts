// Runs the five checks for one address in the visitor's browser and builds the report.
import { CHECK_IDS, type CheckId, type CheckResult, type ScanReport, type TokenInfo } from '../lib/types';
import { getCode, ethCall, RpcError } from '../chain/rpc';
import { dexPairs, type DexPair } from '../chain/dex';
import { findLaunch } from './launchInfo';
import { runCreator } from './checks/creator';
import { runHolders } from './checks/holders';
import { runLiquidity } from './checks/liquidity';
import { runContract } from './checks/contract';
import { runSocials } from './checks/socials';
import { score } from './score';
import { normalise, isWalletCode } from '../lib/address';

export const SCAN_TIMEOUT_MS = 15_000;

/** ABI string return value, or a bytes32 name (older tokens). */
export function decodeString(hex: string): string {
  const h = hex.replace(/^0x/, '');
  if (h.length >= 128) {
    const off = parseInt(h.slice(0, 64), 16) * 2, len = parseInt(h.slice(off, off + 64), 16);
    if (Number.isFinite(len) && len < 1000 && off + 64 + len * 2 <= h.length) return utf8(h.slice(off + 64, off + 64 + len * 2));
  }
  return utf8(h.slice(0, 64)).replace(/\0+$/, '');
}
const utf8 = (hex: string) => new TextDecoder().decode(new Uint8Array((hex.match(/../g) ?? []).map((b) => parseInt(b, 16)))).replace(/\0/g, '').trim();

/** A JSON-RPC error from the node itself (revert, bad call): the address answered, it just is not a token. */
const isNodeAnswer = (e: unknown) => e instanceof RpcError && typeof e.code === 'number';

/** Token metadata, or null when the address is not an ERC-20. Network failures throw instead. */
async function readToken(address: string): Promise<TokenInfo | null> {
  const code = await getCode(address);
  if (isWalletCode(code)) return null;
  try {
    const nameP = ethCall(address, '0x06fdde03').catch((e) => {
      if (isNodeAnswer(e)) return '0x';
      throw e;
    });
    const [name, symbol, supply] = await Promise.all([nameP, ethCall(address, '0x95d89b41'), ethCall(address, '0x18160ddd')]);
    const sym = decodeString(symbol);
    if (!sym || !supply || supply === '0x') return null;
    return { address, name: decodeString(name) || sym, symbol: sym, launchpad: null, createdBlock: null, creator: null };
  } catch (e) {
    if (isNodeAnswer(e)) return null;
    throw e;
  }
}

const empty = (t0: number, error?: 'unavailable'): ScanReport => ({
  token: null, checks: CHECK_IDS.map((id) => ({ id, level: 'unknown', value: error ? 'chain unavailable' : 'not a token', evidence: [] })),
  score: null, band: null, scannedAt: new Date().toISOString(), durationMs: Date.now() - t0, ...(error ? { error } : {}),
});

export async function scanToken(address: string, opts: { signal?: AbortSignal; onCheck?: (c: CheckResult) => void } = {}): Promise<ScanReport> {
  const t0 = Date.now();
  const addr = normalise(address);
  // the launch lookup and DexScreener start at once, alongside reading the token (they don't depend on it)
  const launchP = findLaunch(addr).catch(() => null);
  const pairs: Promise<DexPair[]> = dexPairs(addr);
  pairs.catch(() => {});
  let token: TokenInfo | null;
  try { token = await readToken(addr); } catch { return empty(t0, 'unavailable'); }
  if (!token) return empty(t0);
  const launch = await launchP;
  if (launch) Object.assign(token, { launchpad: launch.launchpad, createdBlock: launch.createdBlock, creator: launch.creator, hook: launch.hook, dynamicFee: launch.dynamicFee });

  const runners: Record<CheckId, () => Promise<CheckResult>> = {
    creator: () => runCreator(token), holders: () => runHolders(token), liquidity: () => runLiquidity(token, pairs),
    contract: () => runContract(token), socials: () => runSocials(token, pairs),
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The 15 s budget covers the whole scan, including the token and launch lookups above.
  const remaining = Math.max(1000, SCAN_TIMEOUT_MS - (Date.now() - t0));
  const deadline = new Promise<'timeout'>((res) => { timer = setTimeout(() => res('timeout'), remaining); });
  const results = await Promise.all(CHECK_IDS.map(async (id) => {
    const r = await Promise.race([runners[id]().catch((): CheckResult => ({ id, level: 'unknown', value: 'check failed', evidence: [] })), deadline]);
    const c: CheckResult = r === 'timeout' ? { id, level: 'unknown', value: 'timed out', evidence: [] } : r;
    opts.onCheck?.(c);
    return c;
  }));
  clearTimeout(timer);
  return { token, checks: results, ...score(results), scannedAt: new Date().toISOString(), durationMs: Date.now() - t0 };
}
