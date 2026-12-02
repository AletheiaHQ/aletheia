import type { CheckResult, TokenInfo } from '../../lib/types';
import { dexPairs, type DexPair } from '../../chain/dex';

const NAME: Record<string, string> = { twitter: 'X', x: 'X', telegram: 'Telegram', discord: 'Discord' };

export function scoreSocials(input: { socials: { type: string; url: string }[]; websites: { url: string }[] } | null): CheckResult {
  if (input === null) return { id: 'socials', level: 'unknown', value: 'socials unreadable right now', evidence: [] };
  const names = [...new Set(input.socials.map((s) => NAME[s.type.toLowerCase()] ?? s.type))];
  const evidence = [...input.websites.map((w) => 'Website: ' + w.url), ...input.socials.map((s) => (NAME[s.type.toLowerCase()] ?? s.type) + ': ' + s.url), 'Account age is not checked (the X API is not free).'];
  const hasSite = input.websites.length > 0, hasSocial = names.length > 0;
  if (!hasSite && !hasSocial) return { id: 'socials', level: 'high', value: 'no socials listed', evidence };
  if (hasSite && hasSocial) return { id: 'socials', level: 'low', value: `${names.slice(0, 2).join(' · ')} · website listed`, evidence };
  return { id: 'socials', level: 'caution', value: hasSocial ? `${names.slice(0, 2).join(' · ')} listed · no website` : 'website only · no socials', evidence };
}

export async function runSocials(token: TokenInfo, pairs?: Promise<DexPair[]>): Promise<CheckResult> {
  try {
    const ps = await (pairs ?? dexPairs(token.address));
    const socials = ps.flatMap((p) => p.socials), websites = ps.flatMap((p) => p.websites);
    const uniq = <T extends { url: string }>(xs: T[]) => xs.filter((x, i) => xs.findIndex((y) => y.url === x.url) === i);
    return scoreSocials({ socials: uniq(socials), websites: uniq(websites) });
  } catch {
    return scoreSocials(null);
  }
}
