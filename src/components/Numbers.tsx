import { useEffect, useRef, useState } from 'react';
import { api } from '../api/client';
import { launchesInWindow } from '../chain/launches';
import { useBlock } from '../hooks/useBlock';

function Count({ to }: { to: number | null }) {
  const [v, setV] = useState(0);
  const from = useRef(0);
  useEffect(() => {
    if (to === null) return;
    const start = from.current, t0 = performance.now(); let raf = 0;
    const f = () => { const k = Math.min(1, (performance.now() - t0) / 1400), e = 1 - Math.pow(1 - k, 4); const n = Math.round(start + (to - start) * e); setV(n); from.current = n; if (k < 1) raf = requestAnimationFrame(f); };
    raf = requestAnimationFrame(f); return () => cancelAnimationFrame(raf);
  }, [to]);
  return <>{to === null ? '—' : v.toLocaleString('en-US')}</>;
}

/** "Elysium, in numbers": every figure is real. Scans today comes from the server and hides itself when the API is down. */
export function Numbers() {
  const block = useBlock();
  const [scans, setScans] = useState<number | null | 'off'>(null);
  const [launches, setLaunches] = useState<number | null>(null);
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') return; // not in tests
    let alive = true;
    const load = (force = false) => {
      if (!force && document.hidden) return;
      api.stats().then((s) => alive && setScans(s ? s.scansToday : 'off'));
      launchesInWindow(36_000).then((n) => alive && setLaunches(n.total)).catch(() => alive && setLaunches(null));
    };
    load(true); const id = window.setInterval(() => load(false), 60_000);
    return () => { alive = false; window.clearInterval(id); };
  }, []);
  return (
    <section className="nums"><div className="wrap">
      <div className="shead"><div><div className="kicker in">ELYSIUM, IN NUMBERS</div><h2>Watching <em>every</em> launch.</h2></div><p className="sub2">Aletheia reads new tokens the moment they appear on Montra, Ascend and Eleos.</p></div>
      <div className="ngrid">
        {scans !== 'off' && <div className="ncell in"><span className="live"><span className="dot" />LIVE</span><div className="big"><Count to={scans} /></div><div className="lb">SCANS TODAY</div><div className="ds">Reports opened by visitors since 00:00 UTC.</div></div>}
        <div className="ncell in"><span className="live"><span className="dot" />LIVE</span><div className="big"><Count to={launches} /></div><div className="lb">LAUNCHES · LAST HOUR</div><div className="ds">New tokens on Montra, Ascend and Eleos in the last 60 minutes.</div></div>
        <div className="ncell in"><div className="big">≤15<small>sec</small></div><div className="lb">PER SCAN</div><div className="ds">Every scan answers within 15 seconds; most take a few.</div></div>
        <div className="ncell in"><span className="live"><span className="dot" />CHAIN</span><div className="big" style={{ fontSize: 'clamp(32px,3.3vw,48px)', paddingTop: 14 }}>{block ? block.toLocaleString('en-US') : '—'}</div><div className="lb">ELYSIUM BLOCK</div><div className="ds">Read live from chain 99901 right now.</div></div>
      </div>
    </div></section>
  );
}
