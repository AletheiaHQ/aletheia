import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { recentLaunches } from '../chain/launches';
import { LAUNCHPADS } from '../chain/launchpads';
import { ethCall } from '../chain/rpc';
import { decodeString } from '../scan/scanToken';
import { engineWs } from '../api/ws';
import { short } from '../lib/address';
import { createToastQueue } from '../live/toastQueue';
import type { Launch } from '../lib/types';

const POLL_MS = 75_000, SHOW_MS = 7_000;
const PAGES = new Set(['/', '/live']);
const ago = (ts: number) => { const s = Math.max(0, Math.round(Date.now() / 1000 - ts)); return s < 60 ? s + 's ago' : Math.round(s / 60) + 'm ago'; };

/** "New launch on Montra · 8s ago" toasts on Home and Live: driven by WS push (falls back to RPC poll if WS offline). */
export function Toasts() {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const on = PAGES.has(pathname);
  const [toast, setToast] = useState<{ l: Launch; sym: string; in: boolean } | null>(null);
  const [queue] = useState(() => createToastQueue());

  useEffect(() => {
    if (!on || queue.done || typeof IntersectionObserver === 'undefined') return; // not in tests
    let alive = true, hide = 0, out = 0;

    const show = (l: Launch, sym: string) => {
      if (!alive) return;
      setToast({ l, sym, in: false });
      requestAnimationFrame(() => requestAnimationFrame(() => setToast((t) => (t ? { ...t, in: true } : t))));
      hide = window.setTimeout(() => { setToast((t) => (t ? { ...t, in: false } : t)); out = window.setTimeout(() => setToast(null), 600); }, SHOW_MS);
    };

    const unsub = engineWs.subscribe((ev) => {
      if (!alive || document.hidden || queue.done) return;
      if (ev.type === 'hello' && ev.launches.length) {
        queue.offer(ev.launches); // seed baseline so old launches do not toast
      } else if (ev.type === 'launch') {
        const picked = queue.offer([ev.launch]);
        if (picked) show(picked, ev.launch.symbol || short(picked.token));
      }
    });

    async function pollFallback() {
      if (document.hidden || queue.done || engineWs.connected()) return;
      const ls = await recentLaunches(1500).catch(() => [] as Launch[]);
      const l = alive ? queue.offer(ls) : null;
      if (!l) return;
      let sym = short(l.token);
      try { sym = decodeString(await ethCall(l.token, '0x95d89b41')) || sym; } catch { /* keep the short address */ }
      show(l, sym);
    }

    const id = window.setInterval(pollFallback, POLL_MS);
    return () => { alive = false; unsub(); window.clearInterval(id); window.clearTimeout(hide); window.clearTimeout(out); };
  }, [on, queue]);

  if (!on || !toast) return null;
  const { l, sym } = toast;
  return (
    <div className="toasts" aria-live="polite">
      <button type="button" className={'toast' + (toast.in ? ' in' : '')} onClick={() => { setToast(null); navigate('/scan/' + l.token); }} title="Scan this token">
        <i className="pdot" style={{ background: '#6bb8ff' }} />
        <span>New launch on <b>{LAUNCHPADS[l.launchpad].name}</b> · <b>${sym}</b> · {ago(l.timestamp)} · <u>Scan</u></span>
      </button>
    </div>
  );
}
