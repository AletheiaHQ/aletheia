// Stage 2 C2.1 (E3.2): Global Rug feed (Live page only, never on Home).
// Shows factual serious 24 h events across Elysium tokens, grouped by token within 2 min (worst first),
// live-updated over WS /ws without ever shifting items under the reader's pointer, focus, or scroll.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api/client';
import { engineWs } from '../api/ws';
import { short } from '../lib/address';
import { CURRENT_SCORE_VERSION } from '../scan/config';
import { groupRugFeedItems, isRugFeedEvent, sanitizeTicker } from '../live/rugFeed';
import type { RugFeedItem, TokenEventType } from '../lib/types';

const EXPLORER_TX = (tx: string) => `https://elysium.kinetiq.xyz/tx/${tx}`;
const MAX_FEED_MEMORY = 100;

const EVENT_COLOR: Record<TokenEventType, string> = {
  died: '#ff6b6b',
  creator_sell: '#ff6b6b',
  sniper_dump: '#ff6b6b',
  liquidity_drop: '#ffc96b',
  top10_sell: '#ffc96b',
  fee_change: '#ffc96b',
  wash_pattern: '#ffc96b',
};

const BAND_LABEL = { low: 'LOW', caution: 'CAUTION', high: 'HIGH' } as const;

function formatAge(eventAtSec: number, nowMs: number): string {
  const diff = Math.max(0, Math.floor(nowMs / 1000 - eventAtSec));
  if (diff < 5) return 'now';
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

export function RugFeed() {
  const [items, setItems] = useState<RugFeedItem[]>([]);
  const [pending, setPending] = useState<RugFeedItem[]>([]);
  const [freshKeys, setFreshKeys] = useState<Record<string, boolean>>({});
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({});
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [watcherBehind, setWatcherBehind] = useState(false);
  const [watcherLagSec, setWatcherLagSec] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [failed, setFailed] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [paused, setPaused] = useState(false);

  const rootRef = useRef<HTMLElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const pointerInsideRef = useRef(false);
  const focusInsideRef = useRef(false);
  const scrolledRef = useRef(false);
  const mountedRef = useRef(true);
  const itemsRef = useRef<RugFeedItem[]>([]);
  itemsRef.current = items;

  const isReaderHolding = useCallback(() => {
    if (pointerInsideRef.current || focusInsideRef.current || scrolledRef.current) return true;
    const listEl = listRef.current;
    if (listEl && listEl.scrollTop > 4) return true;
    return false;
  }, []);

  const mergeItems = useCallback((incoming: RugFeedItem[], existing: RugFeedItem[]): RugFeedItem[] => {
    const byKey = new Map<string, RugFeedItem>();
    for (const it of [...incoming, ...existing]) {
      const prev = byKey.get(it.eventKey);
      if (!prev) {
        byKey.set(it.eventKey, it);
      } else if (prev.score === null && it.score !== null) {
        byKey.set(it.eventKey, { ...prev, score: it.score, band: it.band, scoreVersion: it.scoreVersion });
      }
    }
    return [...byKey.values()]
      .sort((a, b) => b.eventAt - a.eventAt || b.block - a.block || b.logIndex - a.logIndex || (b.eventKey < a.eventKey ? -1 : b.eventKey > a.eventKey ? 1 : 0))
      .slice(0, MAX_FEED_MEMORY);
  }, []);

  const fetchInitial = useCallback(async (signal?: AbortSignal) => {
    const res = await api.rugFeed(30, null, signal);
    if (!mountedRef.current || signal?.aborted) return;
    if (!res) {
      setFailed(true);
      setLoading(false);
      return;
    }
    setFailed(false);
    setItems((prev) => mergeItems(res.items, prev));
    setNextCursor(res.nextCursor);
    setWatcherBehind(Boolean(res.watcherBehind));
    setWatcherLagSec(res.watcherLagSec ?? null);
    setLoading(false);
  }, [mergeItems]);

  // Fix 7: Background refresh (WS reconnect + 30 s periodic check while visible).
  // Always refreshes watcherBehind/watcherLagSec; if reader is holding the list, buffers unseen items behind "N new ↑".
  const refreshFeed = useCallback(async (signal?: AbortSignal) => {
    const res = await api.rugFeed(30, null, signal);
    if (!mountedRef.current || signal?.aborted || !res) return;
    setFailed(false);
    setWatcherBehind(Boolean(res.watcherBehind));
    setWatcherLagSec(res.watcherLagSec ?? null);
    setLoading(false);

    const existing = itemsRef.current;
    if (existing.length === 0) {
      setItems(mergeItems(res.items, []));
      setNextCursor(res.nextCursor);
      return;
    }

    const existingKeys = new Set(existing.map((x) => x.eventKey));
    const scoreByTok = new Map<string, { score: number; band: RugFeedItem['band']; scoreVersion: number | null }>();
    for (const it of res.items) {
      if (it.score !== null && it.band) {
        scoreByTok.set(it.token.toLowerCase(), { score: it.score, band: it.band, scoreVersion: it.scoreVersion ?? null });
      }
    }
    if (scoreByTok.size > 0) {
      setItems((prev) =>
        prev.map((it) => {
          if (it.score !== null) return it;
          const hit = scoreByTok.get(it.token.toLowerCase());
          return hit ? { ...it, ...hit } : it;
        }),
      );
    }

    const unseen = res.items.filter((it) => !existingKeys.has(it.eventKey));
    if (!unseen.length) return;

    if (isReaderHolding()) {
      setPending((prev) => {
        const seen = new Set(prev.map((x) => x.eventKey));
        const add = unseen.filter((x) => !seen.has(x.eventKey));
        if (!add.length) return prev;
        return [...add, ...prev].slice(0, MAX_FEED_MEMORY);
      });
    } else {
      setItems((prev) => mergeItems(unseen, prev));
      if (existing.length <= 30) setNextCursor(res.nextCursor);
    }
  }, [isReaderHolding, mergeItems]);

  // Initial load + safe refresh on WS reconnect
  useEffect(() => {
    mountedRef.current = true;
    const ctrl = new AbortController();
    setLoading(true);
    void fetchInitial(ctrl.signal);
    const offOpen = engineWs.onOpen(() => {
      void refreshFeed();
    });
    return () => {
      mountedRef.current = false;
      ctrl.abort();
      offOpen();
    };
  }, [fetchInitial, refreshFeed]);

  // Pause relative-age ticker, periodic status refresh & animations when off-screen or tab hidden
  useEffect(() => {
    let offScreen = false;
    let hidden = typeof document !== 'undefined' && document.hidden;
    const sync = () => setPaused(offScreen || hidden);
    const onVis = () => {
      hidden = document.hidden;
      sync();
      if (!hidden) setNowMs(Date.now());
    };
    document.addEventListener('visibilitychange', onVis);
    let io: IntersectionObserver | null = null;
    if (typeof IntersectionObserver !== 'undefined' && rootRef.current) {
      io = new IntersectionObserver(
        (entries) => {
          offScreen = !entries.some((e) => e.isIntersecting);
          sync();
        },
        { rootMargin: '80px' },
      );
      io.observe(rootRef.current);
    }
    sync();
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      io?.disconnect();
    };
  }, []);

  // Tick counting age labels every 5 s while visible
  useEffect(() => {
    if (paused) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 5_000);
    return () => window.clearInterval(id);
  }, [paused]);

  // Fix 7: Refresh watcherBehind status (and missed events cleanly) every 30 s while feed is visible
  useEffect(() => {
    if (paused) return;
    const id = window.setInterval(() => {
      void refreshFeed();
    }, 30_000);
    return () => window.clearInterval(id);
  }, [paused, refreshFeed]);

  // Live WS subscription: push matching rug feed items, buffering when reader holds pointer/focus/scroll
  useEffect(() => {
    const unsub = engineWs.subscribe((msg) => {
      if (!mountedRef.current) return;
      if (msg.type === 'scan' && msg.report?.token && msg.score !== null && msg.band) {
        if ((msg.report.scoreVersion ?? CURRENT_SCORE_VERSION) !== CURRENT_SCORE_VERSION) return;
        const addr = msg.address.toLowerCase();
        const upd = (arr: RugFeedItem[]) =>
          arr.map((it) =>
            it.token.toLowerCase() === addr
              ? { ...it, score: msg.score, band: msg.band, scoreVersion: CURRENT_SCORE_VERSION }
              : it,
          );
        setItems(upd);
        setPending(upd);
        return;
      }
      if (msg.type !== 'event' || !msg.event) return;
      if (!isRugFeedEvent(msg.event)) return;
      const item: RugFeedItem = {
        ...msg.event,
        symbol: msg.symbol || short(msg.event.token),
        creator: msg.creator ?? null,
        score: msg.score ?? null,
        band: msg.band ?? null,
        scoreVersion: msg.scoreVersion ?? null,
      };
      if (isReaderHolding()) {
        setPending((prev) => {
          if (prev.some((x) => x.eventKey === item.eventKey)) return prev;
          return [item, ...prev].slice(0, MAX_FEED_MEMORY);
        });
      } else {
        setItems((prev) => mergeItems([item], prev));
        setFreshKeys((prev) => ({ ...prev, [item.eventKey]: true }));
        window.setTimeout(() => {
          if (!mountedRef.current) return;
          setFreshKeys((prev) => {
            if (!prev[item.eventKey]) return prev;
            const next = { ...prev };
            delete next[item.eventKey];
            return next;
          });
        }, 3_000);
      }
    });
    return unsub;
  }, [isReaderHolding, mergeItems]);

  const flushPending = useCallback(() => {
    setPending((buf) => {
      if (!buf.length) return buf;
      const keys = buf.map((b) => b.eventKey);
      setItems((prev) => mergeItems(buf, prev));
      setFreshKeys((prev) => {
        const next = { ...prev };
        for (const k of keys) next[k] = true;
        return next;
      });
      window.setTimeout(() => {
        if (!mountedRef.current) return;
        setFreshKeys((prev) => {
          const next = { ...prev };
          for (const k of keys) delete next[k];
          return next;
        });
      }, 3_000);
      return [];
    });
    if (listRef.current) listRef.current.scrollTop = 0;
    scrolledRef.current = false;
  }, [mergeItems]);

  const loadOlder = useCallback(async () => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    const res = await api.rugFeed(30, nextCursor);
    if (!mountedRef.current) return;
    setLoadingMore(false);
    if (!res) return;
    setItems((prev) => mergeItems(prev, res.items));
    setNextCursor(res.nextCursor);
  }, [nextCursor, loadingMore, mergeItems]);

  const groups = useMemo(() => groupRugFeedItems(items), [items]);
  const toggleGroup = (k: string) => setOpenGroups((prev) => ({ ...prev, [k]: !prev[k] }));

  return (
    <section
      ref={rootRef}
      id="rugFeed"
      className={'rf-sec' + (paused ? ' rf-paused' : '')}
      aria-label="Rug feed"
    >
      <div className="wrap">
        <div
          className="card in rf-card"
          onMouseEnter={() => { pointerInsideRef.current = true; }}
          onMouseLeave={() => { pointerInsideRef.current = false; }}
          onFocus={() => { focusInsideRef.current = true; }}
          onBlur={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              focusInsideRef.current = false;
            }
          }}
        >
          <div className="rhead">
            <span className="tag">
              <span className="dot" aria-hidden="true" />
              RUG FEED
            </span>
            <span className="rf-meta">
              {watcherBehind
                ? `CATCHING UP${watcherLagSec ? ` · ${Math.round(watcherLagSec)}s` : ''}`
                : 'FIRST 24 H EVENTS · ELYSIUM'}
            </span>
          </div>
          <div className="rf-head-row">
            <h3 className="rf-title">Rug feed</h3>
            {pending.length > 0 && (
              <button
                type="button"
                className="btn ghost rf-new-btn"
                onClick={flushPending}
                aria-live="polite"
                aria-label={`Show ${pending.length} new feed ${pending.length === 1 ? 'event' : 'events'}`}
              >
                {pending.length} new ↑
              </button>
            )}
          </div>
          <p className="cnote rf-sub">
            Factual on-chain events across watched launches: creator sells, sniper dumps, liquidity drops ≥ 50%, pool drains, fee changes, and multi-wallet sales ≥ 10%.
          </p>

          {watcherBehind && (
            <p className="tl-banner rf-banner" role="status">
              24 h watcher is catching up{watcherLagSec && watcherLagSec > 60 ? ` (${Math.round(watcherLagSec / 60)} min behind)` : ''} — newer events may appear shortly.
            </p>
          )}

          {loading ? (
            <p className="rf-state" role="status">Loading live events…</p>
          ) : failed && groups.length === 0 ? (
            <p className="rf-state" role="status">Could not read the rug feed right now.</p>
          ) : groups.length === 0 ? (
            <p className="rf-state">No events yet</p>
          ) : (
            <div
              ref={listRef}
              className="rf-list"
              role="region"
              aria-label="Recent rug feed events"
              onScroll={(e) => { scrolledRef.current = e.currentTarget.scrollTop > 4; }}
            >
              <ol className="rf-ol">
                {groups.map((g) => {
                  const isMulti = g.items.length > 1;
                  const isOpen = Boolean(openGroups[g.key]);
                  const col = EVENT_COLOR[g.primary.type];
                  const isFresh = g.items.some((x) => freshKeys[x.eventKey]);
                  const safeTicker = sanitizeTicker(g.symbol);
                  const scored = g.score !== null && g.band !== null;
                  return (
                    <li
                      key={g.key}
                      className={'rf-item' + (isFresh ? ' rf-fresh' : '')}
                      style={{ ['--ec' as string]: col }}
                    >
                      <div className="rf-row">
                        <Link
                          className="rf-main"
                          to={'/scan/' + g.token}
                          aria-label={`Open scan report for $${safeTicker}: ${g.primary.sentence}`}
                        >
                          <i className="rf-dot" aria-hidden="true" />
                          <span className="rf-tkr">${safeTicker}</span>
                          <span className="rf-sent">{g.primary.sentence}</span>
                        </Link>
                        <div className="rf-right">
                          <span className="rf-age">{formatAge(g.eventAt, nowMs)}</span>
                          <a
                            className="tl-tx"
                            href={EXPLORER_TX(g.primary.txHash)}
                            target="_blank"
                            rel="noopener noreferrer"
                            aria-label={`View transaction ${short(g.primary.txHash)} on Elysium explorer`}
                          >
                            {short(g.primary.txHash)} ↗
                          </a>
                          {scored ? (
                            <span className={'bchip ' + g.band}>
                              <i />
                              {g.score} · {BAND_LABEL[g.band!]}
                            </span>
                          ) : (
                            <span className="bchip rf-unscored">not scored</span>
                          )}
                          {isMulti && (
                            <button
                              type="button"
                              className="rf-exp"
                              aria-expanded={isOpen}
                              aria-label={`${isOpen ? 'Hide' : 'Show'} ${g.items.length - 1} more ${g.items.length - 1 === 1 ? 'event' : 'events'} for $${safeTicker}`}
                              onClick={() => toggleGroup(g.key)}
                            >
                              +{g.items.length - 1} {isOpen ? '▴' : '▾'}
                            </button>
                          )}
                        </div>
                      </div>
                      {isMulti && isOpen && (
                        <ul className="rf-sublist" aria-label={`All events for $${safeTicker} in this 2 minute window`}>
                          {g.items.slice(1).map((ev) => (
                            <li key={ev.eventKey} className="rf-subitem">
                              <span className="rf-sub-sent">{ev.sentence}</span>
                              <span className="rf-age">{formatAge(ev.eventAt, nowMs)}</span>
                              <a
                                className="tl-tx"
                                href={EXPLORER_TX(ev.txHash)}
                                target="_blank"
                                rel="noopener noreferrer"
                                aria-label={`View transaction ${short(ev.txHash)} on Elysium explorer`}
                              >
                                {short(ev.txHash)} ↗
                              </a>
                            </li>
                          ))}
                        </ul>
                      )}
                    </li>
                  );
                })}
              </ol>
            </div>
          )}

          {nextCursor && items.length < MAX_FEED_MEMORY && (
            <div className="rf-foot">
              <button
                type="button"
                className="btn ghost rf-more"
                disabled={loadingMore}
                onClick={() => void loadOlder()}
              >
                {loadingMore ? 'Loading…' : 'Load older events'}
              </button>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
