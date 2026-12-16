// What the scan box accepts: a token or wallet address, a DexScreener Elysium pair link, or a verified launchpad token URL.
import { isAddress, normalise } from '../lib/address';
import { LAUNCHPAD_URLS } from '../chain/launchpads';
import { dexPair } from '../chain/dex';

export type ParsedInput = { kind: 'address'; address: string } | { kind: 'dexPair'; pair: string } | { kind: 'invalid' };

export function parseInput(text: string): ParsedInput {
  const t = text.trim();
  if (isAddress(t)) return { kind: 'address', address: normalise(t) };
  const m = /dexscreener\.com\/elysium\/(0x[0-9a-fA-F]{40}(?:[0-9a-fA-F]{24})?)(?:[/?#]|$)/i.exec(t);
  if (m) return { kind: 'dexPair', pair: m[1].toLowerCase() };
  for (const { pattern } of LAUNCHPAD_URLS) {
    const lm = pattern.exec(t);
    if (lm && isAddress(lm[1])) return { kind: 'address', address: normalise(lm[1]) };
  }
  return { kind: 'invalid' };
}

/** The address to scan, or null when a pair link points at nothing DexScreener knows. */
export async function resolveInput(p: ParsedInput): Promise<string | null> {
  if (p.kind === 'address') return p.address;
  if (p.kind === 'dexPair') {
    const pair = await dexPair(p.pair).catch(() => null);
    const a = pair?.baseToken.address;
    return a && isAddress(a) ? normalise(a) : null;
  }
  return null;
}
