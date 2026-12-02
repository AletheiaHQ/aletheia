import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import type { Tier } from '../lib/types';

export interface SiteConfig { token: string | null; treasury: string | null; feeBps: number; tiers: boolean; thresholds: string | null; wcProjectId: string | null }
export const PRELAUNCH: SiteConfig = { token: null, treasury: null, feeBps: 0, tiers: false, thresholds: null, wcProjectId: null };

export interface SessionState {
  /** false until TOKEN_ADDRESS is set: every token feature (Holders, tiers, connect, own-token page) stays hidden */
  launched: boolean;
  config: SiteConfig;
  wallet: string | null;
  tier: Tier;
  setSession: (s: { wallet: string; tier: Tier } | null) => void;
}

/** The menu pages; Holders joins before Docs once the token exists. */
export function pagesFor(launched: boolean) {
  const base = [{ path: '/', name: 'Home' }, { path: '/intel', name: 'Intel' }, { path: '/live', name: 'Live' }];
  return [...base, ...(launched ? [{ path: '/holders', name: 'Holders' }] : []), { path: '/docs', name: 'Docs' }];
}

const Ctx = createContext<SessionState>({ launched: false, config: PRELAUNCH, wallet: null, tier: 'scout', setSession: () => {} });
export const useSession = () => useContext(Ctx);

/** Loads /api/config once and holds the signed-in wallet (if any). */
export function SessionProvider({ children, initial }: { children: ReactNode; initial?: SiteConfig }) {
  const [config, setConfig] = useState<SiteConfig>(initial ?? PRELAUNCH);
  const [sess, setSess] = useState<{ wallet: string; tier: Tier } | null>(null);
  useEffect(() => {
    if (initial) return;
    let alive = true;
    fetch('/api/config').then((r) => (r.ok ? r.json() : null)).then((c: SiteConfig | null) => {
      if (!alive || !c) return;
      setConfig({ ...PRELAUNCH, ...c });
      // sessions only exist after launch; before that the route is a 404 and is not asked
      if (c.token) return fetch('/api/session', { credentials: 'same-origin' }).then((r) => (r.ok ? r.json() : null)).then((s: { wallet: string; tier: Tier } | null) => { if (alive && s?.wallet) setSess(s); });
    }).catch(() => {});
    return () => { alive = false; };
  }, [initial]);
  const launched = !!config.token;
  return <Ctx.Provider value={{ launched, config, wallet: sess?.wallet ?? null, tier: launched ? sess?.tier ?? 'scout' : 'scout', setSession: setSess }}>{children}</Ctx.Provider>;
}
