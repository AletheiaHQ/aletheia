import { useEffect, useState, type ReactNode } from 'react';
import { Link, NavLink, useLocation, useNavigate } from 'react-router-dom';
import { Footer } from './Footer';
import { Section } from './Section';
import { useBlock } from '../hooks/useBlock';
import { mount as mountLens } from '../widgets/lens';
import loaderHtml from '../sections/loader.html?raw';
import { Toasts } from './Toasts';
import { ConnectModal } from './ConnectModal';
import { api } from '../api/client';
import { pagesFor, useSession } from '../wallet/session';
import { signOut } from '../wallet/connect';
import { isAddress, normalise, short } from '../lib/address';
import { useWatchAlerts } from '../watch/eventAlerts';
import { normalizeOperatorTitleLabel } from '../pages/OperatorPage';

/** The menu pages, in order. Holders joins this list on launch day. */
const usePages = () => pagesFor(useSession().launched);

const Logo = () => (
  <svg width="24" height="22" viewBox="0 0 24 22" aria-hidden="true"><path d="M12 1.5 22.5 20.5h-21Z" fill="none" stroke="#f3f2ee" strokeWidth="1.5" strokeLinejoin="round" /><path d="M12 8.5 17 17.5H7Z" fill="#f3f2ee" /></svg>
);

const TIER_COLOR = { scout: 'var(--dim)', bronze: '#e0a77f', silver: '#d3dae3', gold: '#ffd27a' } as const;

/** Connect button, or the signed-in wallet chip. Not rendered at all before launch. */
function WalletButton() {
  const { launched, wallet, tier, setSession } = useSession();
  const [open, setOpen] = useState(false);
  if (!launched) return null;
  return (
    <>
      {wallet
        ? <button type="button" className="wchip" style={{ display: 'inline-flex', ['--tc' as string]: TIER_COLOR[tier] }} title="Sign out" onClick={() => { void signOut(); setSession(null); }}><i />{short(wallet)}<em>{tier.toUpperCase()}</em></button>
        : <button type="button" className="btn cw" onClick={() => setOpen(true)}>Connect</button>}
      {open && <ConnectModal onClose={() => setOpen(false)} />}
    </>
  );
}

function Nav({ block, unreadAlerts }: { block: number | null; unreadAlerts: number }) {
  const PAGES = usePages();
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    const on = () => setScrolled(window.scrollY > 10);
    on(); window.addEventListener('scroll', on, { passive: true });
    return () => window.removeEventListener('scroll', on);
  }, []);
  return (
    <nav id="nav" className={scrolled ? 'scrolled' : ''}><div className="wrap">
      <Link className="logo" to="/"><Logo />ALETHEIA</Link>
      <div className="links" id="pages">
        {PAGES.map((p) => (
          <NavLink key={p.path} to={p.path} end={p.path === '/'} className={({ isActive }) => (isActive ? 'cur' : '')}>
            {p.name}
            {p.path === '/live' && unreadAlerts > 0 && (
              <span className="nav-badge" aria-label={`${unreadAlerts} unread watchlist alerts`}>
                {unreadAlerts > 99 ? '99+' : unreadAlerts}
              </span>
            )}
          </NavLink>
        ))}
      </div>
      <div className="navr">
        <span className="chip" title="Elysium is answering">
          <span className="dot" />{block ? <>LIVE · BLOCK <span id="blk1">{block.toLocaleString('en-US')}</span></> : 'CONNECTING…'}
        </span>
        <WalletButton />
      </div>
    </div></nav>
  );
}

const ICONS: Record<string, ReactNode> = {
  Home: <path d="M4 11 12 4l8 7v9h-5v-6H9v6H4Z" />,
  Intel: <><circle cx="11" cy="11" r="6.5" /><path d="m20 20-4-4" /></>,
  Live: <path d="M3 12h4l3-7 4 14 3-7h4" />,
  Holders: <path d="M12 3 21 12 12 21 3 12Z" />,
  Docs: <><path d="M6 3h9l4 4v14H6Z" /><path d="M9 12h7M9 16h7" /></>,
};

function TabBar({ unreadAlerts }: { unreadAlerts: number }) {
  const PAGES = usePages();
  return (
    <div className="tabbar" id="tabbar" role="navigation" aria-label="Pages">
      {PAGES.map((p) => (
        <NavLink key={p.path} to={p.path} end={p.path === '/'} className={({ isActive }) => (isActive ? 'cur' : '')}>
          <svg viewBox="0 0 24 24">{ICONS[p.name]}</svg>
          {p.name}
          {p.path === '/live' && unreadAlerts > 0 && (
            <span className="nav-badge" aria-label={`${unreadAlerts} unread watchlist alerts`}>
              {unreadAlerts > 99 ? '99+' : unreadAlerts}
            </span>
          )}
        </NavLink>
      ))}
    </div>
  );
}

/** "Previous / Next" at the end of every menu page. */
export function Pager() {
  const PAGES = usePages();
  const { pathname } = useLocation();
  const i = PAGES.findIndex((p) => p.path === pathname);
  if (i < 0) return null;
  const prev = i > 0 ? PAGES[i - 1] : null, next = PAGES[(i + 1) % PAGES.length];
  return (
    <div className="wrap"><div className="pager">
      {prev && <Link to={prev.path}><small>← PREVIOUS</small>{prev.name}</Link>}
      <Link className="nx" to={next.path}><small>NEXT →</small>{next.name}</Link>
    </div></div>
  );
}

/** Calm one-line status banner shown ONLY when RPC or the live engine is slow or paused (7.7.3 & 7.0 step 0 #4). */
function ChainBanner() {
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') return; // not in tests
    let alive = true;
    const poll = () => {
      if (document.hidden) return;
      api.health().then((h) => {
        if (!alive) return;
        if (!h) { setMsg('Live engine is unreachable right now; scans may fall back to browser RPC.'); return; }
        const age = h.lastTickAgeSec ?? 0;
        // S1: distinguish database outage from paused chain indexer
        if (h.db === false) {
          setMsg('Database temporarily unavailable; live chain scans still work.');
        } else if (!h.ok || age > 120) {
          const mins = Math.max(1, Math.round(age / 60));
          setMsg(`Live data paused · last update ${mins} min ago`);
        } else if (age > 30) {
          setMsg(`Elysium indexer is catching up (${age} s behind); live feed may lag.`);
        } else if (typeof h.rpcLatencyMs === 'number' && h.rpcLatencyMs > 2000) {
          setMsg('Elysium RPC is slow right now; results may take longer.');
        } else {
          setMsg(null);
        }
      }).catch(() => {});
    };
    poll();
    const id = window.setInterval(poll, 30_000);
    return () => { alive = false; window.clearInterval(id); };
  }, []);
  if (!msg) return null;
  return (
    <div className="chain-banner" role="status" style={{ background: '#141418', borderBottom: '1px solid #ffffff1a', color: '#ffc96b', fontFamily: 'var(--mono)', fontSize: 12, padding: '7px 16px', textAlign: 'center', position: 'relative', zIndex: 9 }}>
      {msg}
    </div>
  );
}

export function Shell({ children }: { children: ReactNode }) {
  const PAGES = usePages();
  const block = useBlock();
  const { pathname } = useLocation();
  const [loaded, setLoaded] = useState(false);
  const { hash } = useLocation();
  const navigate = useNavigate();
  const { unreadCount } = useWatchAlerts();
  // new page: top, or the section named in the hash (e.g. /live#walletCard)
  useEffect(() => {
    try {
      if (!hash) { window.scrollTo(0, 0); return; }
      const t = window.setTimeout(() => document.getElementById(hash.slice(1))?.scrollIntoView({ block: 'start' }), 120);
      return () => window.clearTimeout(t);
    } catch { /* not in tests */ }
  }, [pathname, hash]);
  // a tab title per page
  useEffect(() => {
    let name: string;
    if (pathname === '/') {
      name = '';
    } else if (pathname.startsWith('/scan/')) {
      name = 'Report';
    } else if (pathname === '/operators') {
      name = 'Operators';
    } else if (pathname === '/track-record') {
      name = 'Track record';
    } else if (pathname === '/api') {
      name = 'API & agents';
    } else if (pathname.startsWith('/operator/')) {
      const seg = pathname.slice('/operator/'.length);
      let decoded = '';
      if (seg && !seg.includes('/')) {
        try { decoded = decodeURIComponent(seg); } catch { decoded = ''; }
      }
      name = normalizeOperatorTitleLabel(decoded) ?? 'Not found';
    } else if (pathname.startsWith('/wallet/')) {
      const seg = pathname.slice('/wallet/'.length);
      let decoded = '';
      if (seg && !seg.includes('/')) {
        try { decoded = decodeURIComponent(seg); } catch { decoded = ''; }
      }
      name = isAddress(decoded) ? `Wallet ${short(normalise(decoded))}` : 'Not found';
    } else {
      name = PAGES.find((p) => p.path === pathname)?.name ?? 'Not found';
    }
    if (!pathname.startsWith('/scan/') || document.title.startsWith('Aletheia')) document.title = name ? name + ' · Aletheia' : 'Aletheia · Truth before you trade';
  }, [pathname]);
  // links inside the static sections (ticker, recent strip, footer markup) navigate inside the app instead of reloading
  useEffect(() => {
    const on = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = (e.target as HTMLElement).closest?.('a');
      const href = a?.getAttribute('href');
      if (!a || !href || !href.startsWith('/') || a.target === '_blank' || a.hasAttribute('data-discover')) return;
      e.preventDefault(); navigate(href);
    };
    document.addEventListener('click', on);
    return () => document.removeEventListener('click', on);
  }, [navigate]);
  useEffect(() => {
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) document.documentElement.classList.add('reduce');
    const done = () => setLoaded(true);
    const t = window.setTimeout(done, 1600);
    document.fonts?.ready.then(() => window.setTimeout(done, 500));
    return () => window.clearTimeout(t);
  }, []);
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') return;
    try { return mountLens(document.body); } catch { return; }
  }, []);
  return (
    <>
      <div className="grain" />
      <div className={'loader-wrap' + (loaded ? ' done' : '')} dangerouslySetInnerHTML={{ __html: loaded ? loaderHtml.replace('class="loader"', 'class="loader done"') : loaderHtml }} />
      <Nav block={block} unreadAlerts={unreadCount} />
      <ChainBanner />
      <main key={pathname}>{children}</main>
      <Pager />
      <Footer />
      <TabBar unreadAlerts={unreadCount} />
      <Toasts />
    </>
  );
}
