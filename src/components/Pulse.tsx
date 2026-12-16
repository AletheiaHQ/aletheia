import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api/client';
import { LAUNCHPADS } from '../chain/launchpads';
import { short } from '../lib/address';
import type { PulseData } from '../lib/types';

const CW = 960, CH = 250;
const COL = { low: '#6ef3a5', caution: '#ffc96b', high: '#ff6b6b' } as const;
const NEUTRAL = '#6bb8ff';
const BANDS = ['low', 'caution', 'high'] as const;
const pct = (a: number, b: number) => (b ? Math.round((a / b) * 100) : 0);
const hh = (sec: number) => new Date(sec * 1000).toISOString().slice(11, 16);

function Chart({ p, on }: { p: PulseData; on: boolean }) {
  const [tip, setTip] = useState<number | null>(null);
  const max = Math.max(1, ...p.hours.map((h) => h.launches)) * 1.12;
  const bw = CW / 24;
  return (
    <>
      <div className="chart" onPointerLeave={() => setTip(null)}>
        <svg viewBox={`0 0 ${CW} ${CH}`} preserveAspectRatio="none">
          {p.hours.map((h, i) => {
            const total = on ? (h.launches / max) * CH : 0;
            const scored = h.low + h.caution + h.high;
            // the colour split is the share of scanned tokens in that hour, scaled to the chain's launch count
            const parts = p.split && scored ? BANDS.map((b) => ({ b, h: (total * h[b]) / scored })) : [{ b: 'n' as const, h: total }];
            let y = CH;
            return (
              <g key={h.hour} className="grp" onPointerEnter={() => setTip(i)}>
                {parts.map((s, k) => { y -= s.h; const gap = k < parts.length - 1 ? 1 : 0; return <rect key={s.b} x={i * bw + 4} width={bw - 8} y={y + gap} height={Math.max(0, s.h - gap * 2)} rx={2} fill={s.b === 'n' ? NEUTRAL : COL[s.b]} fillOpacity={s.b === 'n' ? 0.45 : s.b === 'low' ? 0.55 : 0.7} />; })}
                <rect x={i * bw} width={bw} y={0} height={CH} fill="transparent" />
              </g>
            );
          })}
        </svg>
        {tip !== null && (
          <div className="ctip" style={{ left: ((tip + 0.5) / 24) * 100 + '%', opacity: 1 }}>
            <b>{hh(p.hours[tip].hour)} UTC{tip === 23 ? ' · now' : ''}</b><br />
            {p.hours[tip].launches.toLocaleString('en-US')} launches
            {p.hours[tip].low + p.hours[tip].caution + p.hours[tip].high > 0 && <> · {p.hours[tip].low + p.hours[tip].caution + p.hours[tip].high} scanned · <span style={{ color: 'var(--c1)' }}>{p.hours[tip].high} high</span></>}
          </div>
        )}
      </div>
      <div className="caxis"><span>24H AGO</span><span>18H</span><span>12H</span><span>6H</span><span>NOW</span></div>
    </>
  );
}

const Chip = ({ score }: { score: number }) => {
  const b = score <= 30 ? 'low' : score <= 60 ? 'caution' : 'high';
  return <span className={'bchip ' + b}><i />{score} {b === 'low' ? 'LOW' : b === 'caution' ? 'CAUTION' : 'HIGH'}</span>;
};

/** Elysium Pulse: launches per hour from the chain, risk split from Aletheia's own scans. */
export function Pulse({ children }: { children?: ReactNode }) {
  const [p, setP] = useState<PulseData | null | 'error'>(null);
  const [on, setOn] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let alive = true;
    const load = () => { if (!document.hidden) api.pulse().then((d) => { if (alive) setP((old) => d ?? (old && old !== 'error' ? old : 'error')); }); };
    load();
    const id = window.setInterval(load, 60_000);
    return () => { alive = false; window.clearInterval(id); };
  }, []);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === 'undefined') { setOn(true); return; }
    const io = new IntersectionObserver(([e]) => { if (e.isIntersecting) { setOn(true); io.disconnect(); } }, { threshold: 0.2 });
    io.observe(el); return () => io.disconnect();
  }, []);

  const d = p && p !== 'error' ? p : null;
  const split = d?.split, sTot = split ? split.low + split.caution + split.high : 0;
  return (
    <section style={{ paddingTop: 130 }} id="pulse"><div className="wrap">
      <div className="shead"><div><div className="kicker in">ELYSIUM PULSE</div><h2>The whole chain, <em>at a glance.</em></h2></div><p className="sub2">Every launch on Montra, Ascend and Eleos, counted from the chain hour by hour. The risk split comes from the tokens scanned on Aletheia.</p></div>
      <div className="pulse" ref={ref}>
        <div className="card in">
          <div className="rhead"><span className="tag"><span className="dot" />LAUNCHES · LAST 24H</span><span>BY HOUR · UTC</span></div>
          <div className="kpis">
            <div><b>{d ? d.launches24h.toLocaleString('en-US') : '—'}</b><span>LAUNCHES</span></div>
            <div><b style={{ color: 'var(--c1)' }}>{split ? pct(split.high, sTot) + '%' : '—'}</b><span>FLAGGED HIGH</span></div>
            <div><b style={{ color: 'var(--c3)' }}>{split ? pct(split.low, sTot) + '%' : '—'}</b><span>LOW RISK</span></div>
            {d && d.farmSharePct !== null && d.farmSharePct !== undefined ? (
              <div><b style={{ color: 'var(--c2)' }}>{d.farmSharePct}%</b><span>LAUNCH FARMS</span></div>
            ) : null}
          </div>
          {d ? <Chart p={d} on={on} /> : <div className="chart pwait">{p === 'error' ? 'Pulse is not available right now.' : 'Loading…'}</div>}
          {d && (split
            ? <div className="lgd"><span><i style={{ ['--c' as string]: 'var(--c3)' }} />Low</span><span><i style={{ ['--c' as string]: 'var(--c2)' }} />Caution</span><span><i style={{ ['--c' as string]: 'var(--c1)' }} />High</span><span>of {d.scanned.toLocaleString('en-US')} scanned launches</span></div>
            : <div className="lgd"><span><i style={{ ['--c' as string]: NEUTRAL }} />Launches</span><span>Not enough scans yet for a risk split ({d.scanned} of 20)</span></div>)}
          {d?.countingSince && <p className="cnote">Counting since {hh(d.countingSince)} UTC. Earlier hours fill in as the day goes on.</p>}
        </div>
        <div className="card in">
          <div className="rhead"><span className="tag">BY LAUNCHPAD</span><span>LAST 24H</span></div>
          <div style={{ marginTop: 8 }}>
            {(d?.byLaunchpad ?? []).map((l) => {
              const s = l.low + l.caution + l.high;
              return (
                <div key={l.launchpad} className="lp">
                  <div className="top"><b>{LAUNCHPADS[l.launchpad].name}</b><span>{l.launches.toLocaleString('en-US')} {l.launches === 1 ? 'launch' : 'launches'}{split && s ? <> · <em>{pct(l.high, s)}% high</em> of {s} scanned</> : ''}</span></div>
                  <div className="stack">
                    {split && s ? BANDS.map((b) => <i key={b} style={{ width: on ? pct(l[b], s) + '%' : 0, background: COL[b] + (b === 'low' ? 'aa' : 'cc') }} />)
                      : <i style={{ width: on ? pct(l.launches, Math.max(1, ...d!.byLaunchpad.map((x) => x.launches))) + '%' : 0, background: NEUTRAL + '88' }} />}
                  </div>
                </div>
              );
            })}
          </div>
          <div className="busy">
            <h5>BUSIEST CREATOR TODAY</h5>
            {d?.busiestCreator ? (
              <>
                <div className="br"><b>{short(d.busiestCreator.address)}</b><Link className="bchip" to={'/intel?t=' + d.busiestCreator.lastToken + '&tab=dossier'}>DOSSIER →</Link></div>
                <p>{d.busiestCreator.launches} launches since 00:00 UTC on {LAUNCHPADS[d.busiestCreator.launchpad].name}. Open the dossier to see how the earlier ones did.</p>
              </>
            ) : <p>No wallet has launched more than once today yet.</p>}
          </div>
        </div>
        <div className="card in">
          <div className="rhead"><span className="tag">CLEANEST SCANNED TODAY</span><span>LOWEST SCORE FIRST</span></div>
          <div className="clean">
            {d?.cleanest.length ? d.cleanest.map((c, i) => (
              <Link key={c.address} className="clr" to={'/scan/' + c.address}>
                <span className="rk">{String(i + 1).padStart(2, '0')}</span><b>${c.symbol}<small>{c.launchpad ? LAUNCHPADS[c.launchpad].name.toUpperCase() : ''}</small></b><span /><span style={{ justifySelf: 'end' }}><Chip score={c.score} /></span>
              </Link>
            )) : <p className="cnote">No tokens scanned in the last 24 hours yet. Scan one and it shows up here.</p>}
          </div>
          <p className="cnote">From tokens scanned on Aletheia. A low score means fewer red flags, not a guarantee.</p>
        </div>
        {children}
      </div>
    </div></section>
  );
}
