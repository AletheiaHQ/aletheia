import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { useCreatorWatchlist, useWatchlist, watchStore, type WatchItem } from '../watch/watchlist';
import { startAlerts, type Alert, type Snap } from '../watch/alerts';
import { radar } from '../scan/radar';
import { dexPairs } from '../chain/dex';
import { ethCall } from '../chain/rpc';
import { isAddress, normalise, pad32, short } from '../lib/address';
import { useSession } from '../wallet/session';
import { tierLimits } from '../wallet/tier';
import type { ScanReport } from '../lib/types';

const COL = { low: '#6ef3a5', caution: '#ffc96b', high: '#ff6b6b' } as const;
const TONE = { low: 'var(--c3)', caution: 'var(--c2)', high: 'var(--c1)' } as const;

function Spark({ it }: { it: WatchItem }) {
  const pts = it.history.filter((p) => p.score !== null);
  const band = it.history[it.history.length - 1]?.band;
  if (pts.length < 2) return <svg viewBox="0 0 90 24" />;
  const v = pts.map((p) => p.score!), mn = Math.min(...v) - 6, mx = Math.max(...v) + 6;
  const d = v.map((y, i) => `${((i / (v.length - 1)) * 90).toFixed(1)},${(24 - ((y - mn) / (mx - mn)) * 24).toFixed(1)}`).join(' ');
  return <svg viewBox="0 0 90 24" preserveAspectRatio="none"><polyline fill="none" stroke={band ? COL[band] : '#8a8984'} strokeWidth="1.5" points={d} vectorEffect="non-scaling-stroke" /></svg>;
}

const point = (r: ScanReport) => ({ at: Date.now(), score: r.score, band: r.band });

async function snapshot(t: string): Promise<Snap | null> {
  const r = await radar().request(t); // a fresh scan at most every 10 minutes (radar cache)
  if (!r.token) return null;
  watchStore().record(t, point(r));
  let liq = r.token.twoSidedLiquidityUsd ?? r.token.quoteLiquidityUsd ?? null;
  if (liq === null) {
    const pairs = await dexPairs(t).catch(() => []);
    liq = pairs.find((p) => p.liquidityUsd !== null)?.liquidityUsd ?? null;
  }
  let creatorBalance: bigint | null = null, supply: bigint | null = null;
  if (r.token.creator) {
    try {
      creatorBalance = BigInt(await ethCall(t, '0x70a08231' + pad32(r.token.creator).slice(2)));
      supply = BigInt(await ethCall(t, '0x18160ddd'));
    } catch { creatorBalance = supply = null; }
  }
  return { liquidityUsd: liq, band: r.band, creatorBalance, supply };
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
  const items = useRef(wl.items); items.current = wl.items;

  // refresh each watched token once when the card mounts (cached scans come back instantly)
  useEffect(() => {
    for (const it of watchStore().items) radar().request(it.address).then((r) => { if (r.token) watchStore().record(it.address, point(r)); }).catch(() => {});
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
    const r = await radar().request(normalise(a)).catch(() => null);
    setBusy(false);
    if (!r || r.error) { setMsg('Elysium is not answering right now. Try again in a moment.'); return; }
    if (!r.token) { setMsg('That address is not a token on Elysium.'); return; }
    wl.add(r.token.address, r.token.symbol, point(r)); setText(''); setMsg(null);
  }

  return (
    <div className="card in" id="wlCard">
      <div className="rhead"><span className="tag">WATCHLIST</span><span>{wl.items.length} OF {lim.watch} SAVED</span></div>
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
        {alerts.length === 0 && <p className="cnote">Alerts appear here while the site is open: liquidity down 30% or more, a risk band change, or the creator selling 1% of supply.</p>}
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
