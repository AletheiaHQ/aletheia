import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { recentLaunches } from '../chain/launches';
import { LAUNCHPADS } from '../chain/launchpads';
import { ethCall } from '../chain/rpc';
import { decodeString } from '../scan/scanToken';
import { api } from '../api/client';
import { engineWs } from '../api/ws';
import { short } from '../lib/address';
import { createToastQueue } from '../live/toastQueue';
import { creatorWatchStore, watchStore } from '../watch/watchlist';
import { MAX_ACTIVE_TOASTS, useWatchAlerts, watchAlertStore, type WatchToastItem } from '../watch/eventAlerts';
import type { Launch, RugFeedItem, TokenEventType } from '../lib/types';

const POLL_MS = 75_000, SHOW_MS = 7_000, ALERT_TOAST_MS = 9_000;
const AWAY_OVERLAP_SEC = 900; // 15 minutes before lastVisitSec so late-stored events are never missed (seenKeys dedups)
const AWAY_RETRY_MS = [15_000, 30_000, 60_000, 120_000];
const HIDDEN_TAB_DEFER_MS = 2_000; // let a visible tab claim live events first
const PAGES = new Set(['/', '/live']);
const ago = (ts: number) => { const s = Math.max(0, Math.round(Date.now() / 1000 - ts)); return s < 60 ? s + 's ago' : Math.round(s / 60) + 'm ago'; };
const ALERT_DOT: Record<TokenEventType, string> = {
  died: '#ff6b6b',
  creator_sell: '#ff6b6b',
  sniper_dump: '#ff6b6b',
  liquidity_drop: '#ffc96b',
  top10_sell: '#ffc96b',
  fee_change: '#ffc96b',
  wash_pattern: '#ffc96b',
};

/** Fix 4: One browser notification per token and 2-minute group, updated in place via shared groupTag (none for badge-only). */
function maybeNotifyBrowser(t: WatchToastItem) {
  try {
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    const body = t.count > 1 ? `${t.sentence} (+${t.count - 1} more)` : t.sentence;
    new Notification(`Aletheia · $${t.symbol}`, { body, tag: t.groupTag });
  } catch { /* ignore unsupported Notification constructor */ }
}

/** Live launch toasts on Home/Live + universal Watchlist event alerts (WS + away POST catch-up) on every page. */
export function Toasts() {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const on = PAGES.has(pathname);
  const onRef = useRef(on);
  onRef.current = on;
  const [toast, setToast] = useState<{ l: Launch; sym: string; in: boolean; watchedCreator?: boolean } | null>(null);
  const [queue] = useState(() => createToastQueue());
  const { activeToasts, dismissToast } = useWatchAlerts();

  // Fix 2 (C2.4): Away catch-up via POST /v1/events/watched on mount, WS reconnect, and tab wake.
  // Asks from 15 min before lastVisitSec; advances lastVisitSec ONLY after a successful answer; retries with backoff on failure.
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') return; // not in unit tests without browser APIs
    let alive = true;
    let inFlight = false;
    let retryIdx = 0;
    let retryTimer = 0;
    let activeCtrl: AbortController | null = null;

    const scheduleRetry = () => {
      if (!alive) return;
      window.clearTimeout(retryTimer);
      const delay = AWAY_RETRY_MS[Math.min(retryIdx, AWAY_RETRY_MS.length - 1)];
      retryIdx++;
      retryTimer = window.setTimeout(() => { void runCatchup(); }, delay);
    };

    const runCatchup = async () => {
      if (!alive || inFlight) return;
      const tokItems = watchStore().items;
      const crItems = creatorWatchStore().items;
      if (!tokItems.length && !crItems.length) return;

      const alertStore = watchAlertStore();
      const minAddedSec = Math.floor(
        Math.min(...tokItems.map((x) => x.added), ...crItems.map((x) => x.added)) / 1000,
      );
      const baseSec = Math.max(alertStore.lastVisitSec, minAddedSec);
      const since = Math.max(0, baseSec - AWAY_OVERLAP_SEC);
      const tokens = tokItems.map((x) => x.address).slice(0, 80);
      const creators = crItems.map((x) => x.address).slice(0, 20);
      const reqStartedSec = Math.floor(Date.now() / 1000);

      inFlight = true;
      window.clearTimeout(retryTimer);
      const ctrl = new AbortController();
      activeCtrl = ctrl;
      try {
        const res = await api.watchedEvents(tokens, creators, since, ctrl.signal);
        if (!alive || ctrl.signal.aborted) return; // Aborted: NEVER advance lastVisitSec
        if (!res) {
          // Failed / 429 / 503: NEVER advance lastVisitSec; retry with backoff
          scheduleRetry();
          return;
        }
        retryIdx = 0;
        if (res.items.length) {
          const tokAdded = new Map(watchStore().items.map((x) => [x.address.toLowerCase(), x.added]));
          const crAdded = new Map(creatorWatchStore().items.map((x) => [x.address.toLowerCase(), x.added]));
          for (const item of [...res.items].reverse()) {
            const tAdd = tokAdded.get(item.token.toLowerCase());
            const cAdd = item.creator ? crAdded.get(item.creator.toLowerCase()) : undefined;
            if (tAdd === undefined && cAdd === undefined) continue;
            const addedAtMs = tAdd !== undefined && cAdd !== undefined ? Math.min(tAdd, cAdd) : (tAdd ?? cAdd!);
            alertStore.ingest(item, { addedAtMs, isWatchedToken: tAdd !== undefined, silent: true });
          }
        }
        alertStore.touchVisit(reqStartedSec);
      } finally {
        if (activeCtrl === ctrl) activeCtrl = null;
        inFlight = false;
      }
    };

    void runCatchup();
    const offOpen = engineWs.onOpen(() => { void runCatchup(); });
    const onVis = () => { if (!document.hidden) void runCatchup(); };
    document.addEventListener('visibilitychange', onVis);

    return () => {
      alive = false;
      activeCtrl?.abort();
      window.clearTimeout(retryTimer);
      offOpen();
      document.removeEventListener('visibilitychange', onVis);
    };
  }, []);

  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') return; // not in tests
    let alive = true, hide = 0, out = 0;
    const deferredTimers = new Set<number>();

    const show = (l: Launch, sym: string, watchedCreator = false) => {
      if (!alive) return;
      window.clearTimeout(hide);
      window.clearTimeout(out);
      setToast({ l, sym, in: false, watchedCreator });
      requestAnimationFrame(() => requestAnimationFrame(() => setToast((t) => (t ? { ...t, in: true } : t))));
      hide = window.setTimeout(() => { setToast((t) => (t ? { ...t, in: false } : t)); out = window.setTimeout(() => setToast(null), 600); }, SHOW_MS);
    };

    const deliverLiveEvent = (item: RugFeedItem, addedAtMs: number, isWatchedToken: boolean) => {
      if (!alive) return;
      const store = watchAlertStore();
      const res = store.ingest(item, { addedAtMs, isWatchedToken });
      if (res.added && res.toast) {
        // Fix 4: notify ONLY when a toast was created or updated in place (never for badge-only overflow)
        maybeNotifyBrowser(res.toast);
        const tid = res.toast.id;
        const dt = window.setTimeout(() => {
          deferredTimers.delete(dt);
          watchAlertStore().dismissToast(tid);
        }, ALERT_TOAST_MS);
        deferredTimers.add(dt);
      } else if (!res.added) {
        // Another tab may have already stored this event; sync badge silently
        store.reload();
      }
    };

    const unsub = engineWs.subscribe((ev) => {
      if (!alive) return;
      if (ev.type === 'hello' && ev.launches.length) {
        queue.offer(ev.launches); // seed baseline so old launches do not toast
      } else if (ev.type === 'launch') {
        if (document.hidden) return;
        const isWatched = !!ev.launch.creator && creatorWatchStore().has(ev.launch.creator);
        if (isWatched) {
          show(ev.launch, ev.launch.symbol || short(ev.launch.token), true);
          return;
        }
        if (!onRef.current || queue.done) return;
        const picked = queue.offer([ev.launch]);
        if (picked) show(picked, ev.launch.symbol || short(picked.token), false);
      } else if (ev.type === 'event' && ev.event) {
        // C2.4: Live Watchlist event alerts for watched tokens and tokens by watched creators (free for every visitor)
        const tokLow = ev.event.token.toLowerCase();
        const crLow = ev.creator ? ev.creator.toLowerCase() : null;
        const matchedTok = watchStore().items.find((x) => x.address.toLowerCase() === tokLow);
        const matchedCr = crLow ? creatorWatchStore().items.find((x) => x.address.toLowerCase() === crLow) : undefined;
        if (!matchedTok && !matchedCr) return;
        const addedAtMs =
          matchedTok && matchedCr ? Math.min(matchedTok.added, matchedCr.added) : (matchedTok?.added ?? matchedCr!.added);
        const item: RugFeedItem = {
          ...ev.event,
          symbol: ev.symbol || matchedTok?.symbol || short(tokLow),
          creator: crLow,
          score: ev.score ?? null,
          band: ev.band ?? null,
          scoreVersion: ev.scoreVersion ?? null,
        };
        const isWatchedTok = Boolean(matchedTok);
        // Fix 5: Hidden tabs wait 2 s so any visible tab claims seenKeys and shows the toast first
        if (document.hidden) {
          const tid = window.setTimeout(() => {
            deferredTimers.delete(tid);
            deliverLiveEvent(item, addedAtMs, isWatchedTok);
          }, HIDDEN_TAB_DEFER_MS);
          deferredTimers.add(tid);
        } else {
          deliverLiveEvent(item, addedAtMs, isWatchedTok);
        }
      }
    });

    async function pollFallback() {
      if (!onRef.current || document.hidden || queue.done || engineWs.connected()) return;
      const ls = await recentLaunches(1500).catch(() => [] as Launch[]);
      const l = alive ? queue.offer(ls) : null;
      if (!l) return;
      let sym = short(l.token);
      try { sym = decodeString(await ethCall(l.token, '0x95d89b41')) || sym; } catch { /* keep the short address */ }
      show(l, sym, false);
    }

    const id = window.setInterval(pollFallback, POLL_MS);
    return () => {
      alive = false;
      unsub();
      window.clearInterval(id);
      window.clearTimeout(hide);
      window.clearTimeout(out);
      deferredTimers.forEach((t) => window.clearTimeout(t));
      deferredTimers.clear();
    };
  }, [queue]);

  // Small #3: At most 3 toasts in total, the launch toast included
  const visibleAlertToasts = activeToasts.slice(0, MAX_ACTIVE_TOASTS);
  const showLaunchToast = Boolean(toast) && visibleAlertToasts.length < MAX_ACTIVE_TOASTS;

  if (!showLaunchToast && visibleAlertToasts.length === 0) return null;
  return (
    <div className="toasts" aria-live="polite">
      {visibleAlertToasts.map((at) => (
        <div key={at.id} className="toast in wl-toast">
          <button
            type="button"
            className="toast-go"
            onClick={() => { dismissToast(at.id); navigate('/scan/' + at.token); }}
            title="Open token report"
          >
            <i className="pdot" style={{ background: ALERT_DOT[at.type] }} />
            <span>
              <b>${at.symbol}</b> · {at.sentence}
              {at.count > 1 ? ` (+${at.count - 1} more)` : ''} · <u>Report</u>
            </span>
          </button>
          <button
            type="button"
            className="toast-x"
            aria-label={`Dismiss alert for $${at.symbol}`}
            onClick={() => dismissToast(at.id)}
          >
            ×
          </button>
        </div>
      ))}
      {showLaunchToast && toast && (
        <button
          type="button"
          className={'toast' + (toast.in ? ' in' : '')}
          onClick={() => { setToast(null); navigate('/scan/' + toast.l.token); }}
          title="Scan this token"
        >
          <i className="pdot" style={{ background: toast.watchedCreator ? '#ffc96b' : '#6bb8ff' }} />
          {toast.watchedCreator
            ? <span>Watched creator <b>{short(toast.l.creator)}</b> launched <b>${toast.sym}</b> on <b>{LAUNCHPADS[toast.l.launchpad].name}</b> · <u>Scan</u></span>
            : <span>New launch on <b>{LAUNCHPADS[toast.l.launchpad].name}</b> · <b>${toast.sym}</b> · {ago(toast.l.timestamp)} · <u>Scan</u></span>}
        </button>
      )}
    </div>
  );
}
