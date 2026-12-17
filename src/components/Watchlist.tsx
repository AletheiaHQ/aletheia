import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { useCreatorWatchlist, useWatchlist, watchStore, type WatchItem } from '../watch/watchlist';
import { isLiveWatchRunning, startAlerts, type Alert, type Snap } from '../watch/alerts';
import { useWatchAlerts } from '../watch/eventAlerts';
import { scanServerFirst, RATE_LIMIT_WAIT_MESSAGE } from '../scan/serverFirst';
import { isReportComplete } from '../scan/score';
import { dexPairs } from '../chain/dex';
import { ethCall } from '../chain/rpc';
import { isAddress, normalise, pad32, short } from '../lib/address';
import { useSession } from '../wallet/session';
import { tierLimits } from '../wallet/tier';
import type { ScanReport } from '../lib/types';

const COL = { low: '#6ef3a5', caution: '#ffc96b', high: '#ff6b6b' } as const;
const TONE = { low: 'var(--c3)', caution: 'var(--c2)', high: 'var(--c1)' } as const;
const EXPLORER_TX = (tx: string) => `https://elysium.kinetiq.xyz/tx/${tx}`;

function getNotifPermission(): NotificationPermission | 'unsupported' {
  try {
    if (typeof Notification === 'undefined') return 'unsupported';
    return Notification.permission;
  } catch {
    return 'unsupported';
  }
}

function Spark({ it }: { it: WatchItem }) {
  const pts = it.history.filter((p) => p.score !== null);
  const band = it.history[it.history.length - 1]?.band;
  if (pts.length < 2) return <svg viewBox="0 0 90 24" />;
  const v = pts.map((p) => p.score!), mn = Math.min(...v) - 6, mx = Math.max(...v) + 6;
  const coords = pts.map((p, i) => ({
    ver: p.scoreVersion ?? null,
    xy: `${((i / (pts.length - 1)) * 90).toFixed(1)},${(24 - ((p.score! - mn) / (mx - mn)) * 24).toFixed(1)}`,
  }));
  // A7: split contiguous runs by scoreVersion so the sparkline never joins points across different score versions
  const segments: string[][] = [];
  for (let i = 0; i < coords.length; i++) {
    if (i === 0 || coords[i].ver !== coords[i - 1].ver) {
      segments.push([coords[i].xy]);
    } else {
      segments[segments.length - 1].push(coords[i].xy);
    }
  }
  const stroke = band ? COL[band] : '#8a8984';
  return (
    <svg viewBox="0 0 90 24" preserveAspectRatio="none">
      {segments.filter((seg) => seg.length >= 2).map((seg, idx) => (
        <polyline key={idx} fill="none" stroke={stroke} strokeWidth="1.5" points={seg.join(' ')} vectorEffect="non-scaling-stroke" />
      ))}
    </svg>
  );
}

const point = (r: ScanReport) => ({ at: Date.now(), score: r.score, band: r.band, scoreVersion: r.scoreVersion ?? null });

async function snapshot(t: string): Promise<Snap | null> {
  const { report: r } = await scanServerFirst(t, { maxRateLimitRetries: 1 }); // server-first (cached 10m in radar)
  // C5 + A7: never record incomplete reports into watchlist history or alerts
  if (!r || !r.token || !isReportComplete(r)) return null;
  watchStore().record(t, point(r));
  let liq: number | null = r.token.twoSidedLiquidityUsd ?? r.token.quoteLiquidityUsd ?? null;
  let liqSource: Snap['liqSource'] = liq !== null ? 'chain' : null;
  if (liq === null) {
    const pairs = await dexPairs(t).catch(() => []);
    const dexLiq = pairs.find((p) => p.liquidityUsd !== null)?.liquidityUsd ?? null;
    if (dexLiq !== null) {
      liq = dexLiq;
      liqSource = 'dex';
    }
  }
  let creatorBalance: bigint | null = null, supply: bigint | null = null;
  if (r.token.creator) {
    try {
      creatorBalance = BigInt(await ethCall(t, '0x70a08231' + pad32(r.token.creator).slice(2)));
      supply = BigInt(await ethCall(t, '0x18160ddd'));
    } catch { creatorBalance = supply = null; }
  }
  return { liquidityUsd: liq, liqSource, band: r.band, scoreVersion: r.scoreVersion ?? null, creatorBalance, supply, liveWatchRunning: isLiveWatchRunning(r) };
}

/** The watchlist card in Elysium Pulse. Saved on this device; alerts are free for every visitor. */
export function Watchlist() {
  const { tier } = useSession();
  const lim = tierLimits(tier);
  const wl = useWatchlist(lim.watch);
  const cwl = useCreatorWatchlist();
  const [text, setText] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [alerts, setAlerts] = useState<{ t: string; sym: string; a: Alert; at: number }[]>([]);
  const [notifPerm, setNotifPerm] = useState<NotificationPermission | 'unsupported'>(() => getNotifPermission());
  const eventAlerts = useWatchAlerts();
  const cardRef = useRef<HTMLDivElement>(null);
  const [cardVisible, setCardVisible] = useState(false);
  const [tabVisible, setTabVisible] = useState(() => typeof document === 'undefined' || !document.hidden);
  const items = useRef(wl.items); items.current = wl.items;

  // Fix 3 (C2.4): Track real viewport visibility + tab visibility before marking alerts read
  useEffect(() => {
    const onVis = () => setTabVisible(!document.hidden);
    document.addEventListener('visibilitychange', onVis);
    let io: IntersectionObserver | null = null;
    if (typeof IntersectionObserver !== 'undefined' && cardRef.current) {
      io = new IntersectionObserver(
        (entries) => {
          const visible = entries.some((e) => {
            if (!e.isIntersecting) return false;
            const visH = e.intersectionRect?.height ?? 0;
            const totalH = e.boundingClientRect?.height ?? 0;
            if (visH > 0 || totalH > 0) {
              const neededPx = totalH > 0 ? Math.min(150, totalH * 0.5) : 150;
              return visH >= neededPx;
            }
            return true;
          });
          setCardVisible(visible);
        },
        { threshold: [0, 0.05, 0.1, 0.25, 0.5, 1] },
      );
      io.observe(cardRef.current);
    }
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      io?.disconnect();
    };
  }, []);

  // Fix 3: Mark unread event alerts read ONLY after the Watchlist card has been on screen for ~1 s in a visible tab
  useEffect(() => {
    if (!cardVisible || !tabVisible || eventAlerts.unreadCount <= 0) return;
    const id = window.setTimeout(() => {
      eventAlerts.markAllRead();
    }, 1_000);
    return () => window.clearTimeout(id);
  }, [cardVisible, tabVisible, eventAlerts.unreadCount, eventAlerts.markAllRead]);

  async function requestBrowserNotifications() {
    if (typeof Notification === 'undefined' || typeof Notification.requestPermission !== 'function') {
      setNotifPerm('unsupported');
      return;
    }
    try {
      const res = await Notification.requestPermission();
      setNotifPerm(res);
    } catch {
      setNotifPerm(getNotifPermission());
    }
  }

  // refresh each watched token once when the card mounts (server-first, cached scans come back instantly)
  useEffect(() => {
    const ctrl = new AbortController();
    const list = watchStore().items;
    (async () => {
      for (const it of list) {
        if (ctrl.signal.aborted) return;
        const res = await scanServerFirst(it.address, { signal: ctrl.signal, maxRateLimitRetries: 1 }).catch(() => null);
        if (ctrl.signal.aborted) return;
        if (res?.report?.token && isReportComplete(res.report)) watchStore().record(it.address, point(res.report));
      }
    })();
    return () => ctrl.abort();
  }, []);

  // Watchlist alerts are free for every visitor (stored locally in localStorage).
  useEffect(() => {
    return startAlerts(() => items.current.map((i) => i.address), snapshot, (t, a) => {
      const sym = items.current.find((i) => i.address === t)?.symbol ?? t.slice(0, 8);
      setAlerts((l) => [{ t, sym, a, at: Date.now() }, ...l].slice(0, 3));
    });
  }, []);

  async function add(e: FormEvent) {
    e.preventDefault();
    const a = text.trim();
    if (!isAddress(a)) { setMsg('Paste a token address (0x and 40 characters).'); return; }
    if (wl.has(a)) { setMsg('Already on your watchlist.'); return; }
    if (wl.items.length >= lim.watch) { setMsg(`Your watchlist is full (${lim.watch} tokens). Remove one first.`); return; }
    setBusy(true); setMsg('Scanning…');
    const res = await scanServerFirst(normalise(a), {
      maxRateLimitRetries: 1,
      onWait: (w) => setMsg(w ? RATE_LIMIT_WAIT_MESSAGE : 'Scanning…'),
    }).catch(() => null);
    setBusy(false);
    if (res?.ownToken) { setMsg('Aletheia does not score its own token.'); return; }
    const r = res?.report ?? null;
    if (!r || r.error) { setMsg('Elysium is not answering right now. Try again in a moment.'); return; }
    if (!r.token) { setMsg('That address is not a token on Elysium.'); return; }
    const complete = isReportComplete(r);
    wl.add(r.token.address, r.token.symbol, complete ? point(r) : undefined); setText('');
    setMsg(complete ? null : `Added $${r.token.symbol} (partial scan — score will update on the next complete scan).`);
  }

  return (
    <div className="card in" id="wlCard" ref={cardRef}>
      <div className="rhead">
        <span className="tag">
          WATCHLIST
          {eventAlerts.unreadCount > 0 && (
            <span className="wl-badge" aria-label={`${eventAlerts.unreadCount} unread alerts`}>
              {eventAlerts.unreadCount}
            </span>
          )}
        </span>
        <span>{wl.items.length} OF {lim.watch} SAVED</span>
      </div>
      <div className="wl">
        {wl.items.map((it) => {
          const last = it.history[it.history.length - 1];
          return (
            <div key={it.address} className="wlr">
              <Link to={'/scan/' + it.address}><b>${it.symbol}</b></Link>
              <Spark it={it} />
              <span className="wlact">
                {last?.band ? <span className={'bchip ' + last.band}><i />{last.score}</span> : <span className="bchip">—</span>}
                <button type="button" className="wlx" aria-label={'Remove $' + it.symbol} onClick={() => wl.remove(it.address)}>×</button>
              </span>
            </div>
          );
        })}
        {wl.items.length === 0 && <p className="cnote" style={{ marginTop: 4 }}>Nothing saved yet. Add a token below, or press Watch on any report.</p>}
      </div>
      <form className="wadd" onSubmit={add}>
        <input value={text} onChange={(e) => setText(e.target.value)} placeholder="0x… token address" aria-label="Token address to watch" spellCheck={false} />
        <button className="btn ghost" type="submit" disabled={busy || !text.trim()}>Watch</button>
      </form>
      {msg && <p className="cnote">{msg}</p>}
      <div className="alerts">
        <div className="wl-notif-bar">
          {notifPerm === 'default' && (
            <button type="button" className="btn ghost wl-notif-btn" onClick={() => void requestBrowserNotifications()}>
              Allow notifications
            </button>
          )}
          {notifPerm === 'granted' && (
            <span className="cnote" style={{ margin: 0 }}>Browser notifications on</span>
          )}
          {notifPerm === 'denied' && (
            <span className="cnote" style={{ margin: 0, color: 'var(--c2)' }}>
              Notifications are blocked in your browser settings. Enable them for this site to turn them back on.
            </span>
          )}
        </div>
        {alerts.length === 0 && eventAlerts.items.length === 0 && (
          <p className="cnote">Free alerts for every visitor: creator sells, sniper dumps, liquidity drops, pool drains, fee changes, top-10 sells, and band changes.</p>
        )}
        {eventAlerts.items.slice(0, 6).map((ev) => (
          <div
            key={ev.eventKey}
            className="al"
            style={{ ['--c' as string]: ev.type === 'died' || ev.type === 'creator_sell' || ev.type === 'sniper_dump' ? TONE.high : TONE.caution }}
          >
            <i />
            <span>
              <Link to={'/scan/' + ev.token}><b>${ev.symbol}</b></Link> · {ev.sentence}{' '}
              <a className="tl-tx" href={EXPLORER_TX(ev.txHash)} target="_blank" rel="noopener noreferrer" aria-label={`View transaction ${short(ev.txHash)} on Elysium explorer`}>
                {short(ev.txHash)} ↗
              </a>
            </span>
            <small>{new Date(ev.eventAt * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</small>
          </div>
        ))}
        {alerts.map((x) => <div key={x.at} className="al" style={{ ['--c' as string]: TONE[x.a.tone] }}><i /><span><b>${x.sym}</b> · {x.a.text}</span><small>{new Date(x.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</small></div>)}
      </div>
      {cwl.items.length > 0 && (
        <div className="wl" style={{ marginTop: 10 }}>
          <p className="cnote" style={{ marginBottom: 4 }}>Watched creators ({cwl.items.length} of {cwl.max}) — alerts fire as soon as they launch:</p>
          {cwl.items.map((c) => (
            <div key={c.address} className="wlr">
              <Link to={'/intel?creator=' + c.address}><code>{short(c.address)}</code></Link>
              <span className="cnote" style={{ margin: 0 }}>{c.label ? `from $${c.label}` : 'creator'}</span>
              <span className="wlact">
                <button type="button" className="wlx" aria-label={'Unwatch creator ' + short(c.address)} onClick={() => cwl.remove(c.address)}>×</button>
              </span>
            </div>
          ))}
        </div>
      )}
      <p className="wfoot">{wl.saved ? 'Saved on this device. Scores refresh when you open this page.' : 'Not saved on this device (private window). The list lasts until you close the tab.'}</p>
    </div>
  );
}
