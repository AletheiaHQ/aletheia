const RE = /^0x[0-9a-fA-F]{40}$/;
export const isAddress = (s: string): boolean => RE.test(s.trim());
export const normalise = (s: string): string => s.trim().toLowerCase();
/** An address as a 32-byte log topic. */
export const pad32 = (a: string): string => '0x' + normalise(a).slice(2).padStart(64, '0');
/** The address inside a 32-byte topic or data word. */
export const fromWord = (w: string): string => '0x' + w.replace(/^0x/, '').slice(-40).toLowerCase();
export const short = (a: string): string => a.slice(0, 6) + '…' + a.slice(-4);
/** True for an ordinary wallet: no code, or an EIP-7702 delegation (0xef0100 + the delegate's address). */
export const isWalletCode = (code: string | null | undefined): boolean => !code || code === '0x' || /^0xef0100[0-9a-fA-F]{40}$/.test(code);
/** Case-insensitive match against Aletheia's own token address. */
export const isOwnToken = (address: string | null | undefined, token: string | null | undefined): boolean =>
  !!address && !!token && isAddress(address) && isAddress(token) && normalise(address) === normalise(token);
