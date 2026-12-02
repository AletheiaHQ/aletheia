// Connect wallet: EIP-6963 discovery, switch to Elysium, sign one SIWE message. No transaction, ever.
import { createSiweMessage } from 'viem/siwe';
import type { Session } from '../lib/types';

export interface EIP1193 { request(a: { method: string; params?: unknown[] | object }): Promise<unknown> }
export interface WalletInfo { id: string; name: string; icon: string; provider: EIP1193 }

export const ELYSIUM = {
  chainId: '0x' + (99901).toString(16), // 0x1863d
  chainName: 'Elysium',
  rpcUrls: ['https://rpc.elysium.kinetiq.xyz'],
  nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
};

/** Wallets that announce themselves (MetaMask, Rabby, OKX, …) within `waitMs`; falls back to window.ethereum. */
export function discoverWallets(waitMs = 300): Promise<WalletInfo[]> {
  return new Promise((resolve) => {
    const found = new Map<string, WalletInfo>();
    const on = (e: Event) => {
      const d = (e as CustomEvent).detail as { info?: { uuid: string; name: string; icon: string; rdns?: string }; provider?: EIP1193 };
      if (d?.info && d.provider && !found.has(d.info.uuid)) found.set(d.info.uuid, { id: d.info.rdns || d.info.uuid, name: d.info.name, icon: d.info.icon, provider: d.provider });
    };
    window.addEventListener('eip6963:announceProvider', on);
    window.dispatchEvent(new Event('eip6963:requestProvider'));
    setTimeout(() => {
      window.removeEventListener('eip6963:announceProvider', on);
      const list = [...found.values()];
      const legacy = (window as unknown as { ethereum?: EIP1193 }).ethereum;
      if (!list.length && legacy) list.push({ id: 'injected', name: 'Browser wallet', icon: '', provider: legacy });
      resolve(list);
    }, waitMs);
  });
}

/** Asks the wallet to switch to Elysium, adding the network first if it does not know it. */
export async function ensureElysium(p: EIP1193): Promise<void> {
  try { await p.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: ELYSIUM.chainId }] }); }
  catch (e) {
    if ((e as { code?: number })?.code !== 4902) throw e;
    await p.request({ method: 'wallet_addEthereumChain', params: [ELYSIUM] });
  }
}

/** Requests the account, signs one free message and returns the session the Worker set as a cookie. */
export async function signIn(p: EIP1193): Promise<Session> {
  const [address] = (await p.request({ method: 'eth_requestAccounts' })) as string[];
  if (!address) throw new Error('no account');
  await ensureElysium(p).catch(() => { /* signing works on any network; the message names Elysium */ });
  const nr = await fetch('/api/nonce');
  if (!nr.ok) throw new Error('sign-in is not available');
  const { nonce } = (await nr.json()) as { nonce: string };
  const message = createSiweMessage({
    address: address as `0x${string}`, chainId: 99901, domain: location.host, nonce, uri: location.origin, version: '1',
    statement: 'Sign in to Aletheia. This is free: it sends no transaction and gives no access to your funds.',
    expirationTime: new Date(Date.now() + 5 * 60_000),
  });
  const signature = await p.request({ method: 'personal_sign', params: [message, address] });
  const r = await fetch('/api/verify', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message, signature }) });
  if (!r.ok) throw new Error('signature not accepted');
  return (await r.json()) as Session;
}

export async function signOut(): Promise<void> {
  await fetch('/api/logout', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).catch(() => {});
}
