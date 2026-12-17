// Stage 2 C1.4 (E2.10 + E0.5): 24 h live activity timeline on the token report page.
// Axis from launch to now/24 h + grouped rows (neighbouring top10_sell collapse into expandable rows; max 8 serious rows by default)
// + live WS updates + automatic refresh on WS reconnect, tab visibility, and every 60 s while watching.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api/client';
import { engineWs } from '../api/ws';
import { short } from '../lib/address';
import type { TokenEvent, TokenEventsResponse, TokenEventType } from '../lib/types';

const EXPLORER_TX = (tx: string) => `https://elysium.kinetiq.xyz/tx/${tx}`;
const WATCH_WINDOW_SEC = 86_400;
const DEFAULT_MAX_ROWS = 8;

const EVENT_COLOR: Record<TokenEventType, string> = {
  creator_sell: '#ff6b6b',
  died: '#ff6b6b',
  sniper_dump: '#ff6b6b',
  liquidity_drop: '#ffc96b',
  top10_sell: '#ffc96b',
  fee_change: '#ffc96b',
  wash_pattern: '#ffc96b',
};

const EVENT_TAG: Record<TokenEventType, string> = {
  creator_sell: 'CREATOR',
  top10_sell: 'TOP 10',
  sniper_dump: 'SNIPERS',
  liquidity_drop: 'LIQUIDITY',
  fee_change: 'FEE',
  wash_pattern: 'VOLUME',
  died: 'EMPTIED',
};

/** Causal order within the exact same (eventAt, block, logIndex). */
const EVENT_RANK: Record<TokenEventType, number> = {
  fee_change: 1,
  creator_sell: 2,
  top10_sell: 3,
  sniper_dump: 4,
  wash_pattern: 5,
  liquidity_drop: 6,
  died: 7,
};

/** Importance order when capping > 8 grouped rows (time order is always preserved when rendered). */
const SEVERITY_RANK: Record<TokenEventType, number> = {
  died: 7,
  creator_sell: 6,
  liquidity_drop: 5,
  sniper_dump: 4,
  fee_change: 3,
  wash_pattern: 2,
  top10_sell: 1,
};

export interface TimelineGroup {
  key: string;
  type: TokenEventType;
  eventAt: number;
  firstEventAt: number;
  block: number;
  logIndex: number;
  sentence: string;
  /** Individual events inside this row, newest first. Length > 1 for grouped neighbouring top10_sell rows. */
  items: TokenEvent[];
}

function fmtPct(pct: number): string {
  const r = Math.round(pct * 10) / 10;
  return Number.isInteger(r) ? String(r) : r.toFixed(1);
}

function formatSpan(spanSec: number): string {
  const s = Math.max(1, Math.round(spanSec));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min`;
  const h = Math.round((s / 3600) * 10) / 10;
  return `${Number.isInteger(h) ? String(h) : h.toFixed(1)} h`;
}

function formatRelTime(eventAtSec: number, nowMs: number): string {
  const diff = Math.max(0, Math.floor(nowMs / 1000 - eventAtSec));
  if (diff < 10) return 'just now';
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

function formatOffset(eventAtSec: number, startSec: number): string {
  const diff = Math.max(0, Math.floor(eventAtSec - startSec));
  if (diff < 60) return `+${diff}s`;
  if (diff < 3600) return `+${Math.floor(diff / 60)}m`;
  const h = Math.floor(diff / 3600);
  const m = Math.floor((diff % 3600) / 60);
  return m > 0 ? `+${h}h ${m}m` : `+${h}h`;
}

/** P14: Collapse neighbouring top10_sell events (with no other event type between them) into one expandable row. */
export function groupTimelineEvents(events: TokenEvent[]): TimelineGroup[] {
  const chrono = [...events].sort(
    (a, b) =>
      a.eventAt - b.eventAt ||
      a.block - b.block ||
      a.logIndex - b.logIndex ||
      EVENT_RANK[a.type] - EVENT_RANK[b.type],
  );
  const groups: TimelineGroup[] = [];
  let i = 0;
  while (i < chrono.length) {
    const cur = chrono[i];
    if (cur.type === 'top10_sell') {
      let j = i + 1;
      while (j < chrono.length && chrono[j].type === 'top10_sell') j++;
      const run = chrono.slice(i, j);
      if (run.length >= 2) {
        const first = run[0];
        const last = run[run.length - 1];
        const totalPct = run.reduce((acc, e) => acc + (typeof e.data?.pct === 'number' ? e.data.pct : 0), 0);
        // L45.6 + L49.6: Sum real sells (data.sells for split-sell rows; multi-wallet sale counts as 1 sale by N wallets).
        const totalSells = run.reduce((acc, e) => acc + (typeof e.data?.sells === 'number' && e.data.sells > 0 ? e.data.sells : 1), 0);
        const multiRows = run.filter((e) => typeof e.data?.wallets === 'number' && e.data.wallets > 1);
        const span = Math.max(0, last.eventAt - first.eventAt);
        let prefix: string;
        if (multiRows.length === 0) {
          prefix = `${totalSells} sells by top-10 holders`;
        } else if (multiRows.length === run.length) {
          const maxWallets = Math.max(...multiRows.map((e) => Number(e.data.wallets)));
          prefix = `${totalSells} multi-wallet sells (up to ${maxWallets} wallets)`;
        } else if (multiRows.length === 1) {
          prefix = `${totalSells} sells (incl. ${Number(multiRows[0].data.wallets)}-wallet sale)`;
        } else {
          prefix = `${totalSells} sells (incl. ${multiRows.length} multi-wallet sales)`;
        }
        const sentence =
          totalPct > 0
            ? `${prefix}, ${fmtPct(totalPct)}% of supply, over ${formatSpan(span)}`
            : `${prefix} over ${formatSpan(span)}`;
        groups.push({
          key: `grp:${first.eventKey}`,
          type: 'top10_sell',
          eventAt: last.eventAt,
          firstEventAt: first.eventAt,
          block: last.block,
          logIndex: last.logIndex,
          sentence,
          items: [...run].reverse(),
        });
        i = j;
        continue;
      }
    }
    groups.push({
      key: cur.eventKey,
      type: cur.type,
      eventAt: cur.eventAt,
      firstEventAt: cur.eventAt,
      block: cur.block,
      logIndex: cur.logIndex,
      sentence: cur.sentence,
      items: [cur],
    });
    i++;
  }
  return groups;
}

export function TokenTimeline({
  address,
  createdAtTs,
}: {
  address: string;
  createdAtTs?: number | null;
}) {
  const [data, setData] = useState<TokenEventsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [paused, setPaused] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({});
  const rootRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);
  const statusRef = useRef<TokenEventsResponse['status'] | null>(null);
  statusRef.current = data?.status ?? null;

  // Pause CSS live loops when off-screen or tab is hidden (E0.5)
  useEffect(() => {
    let offScreen = false;
    let hidden = typeof document !== 'undefined' && document.hidden;
    const sync = () => setPaused(offScreen || hidden);
    const onVis = () => { hidden = document.hidden; sync(); };
    document.addEventListener('visibilitychange', onVis);
    let io: IntersectionObserver | null = null;
    if (typeof IntersectionObserver !== 'undefined' && rootRef.current) {
      io = new IntersectionObserver((entries) => {
        offScreen = !entries[0]?.isIntersecting;
        sync();
      }, { threshold: 0.05 });
      io.observe(rootRef.current);
    }
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      io?.disconnect();
    };
  }, []);

  // Tick relative timestamps every 15 s while visible
  useEffect(() => {
    const id = window.setInterval(() => {
      if (!document.hidden) setNowMs(Date.now());
    }, 15_000);
    return () => window.clearInterval(id);
  }, []);

  const fetchLatest = useCallback(
    (initial: boolean, signal?: AbortSignal) => {
      if (typeof api.events !== 'function') {
        if (initial) {
          setLoading(false);
          setFailed(true);
        }
        return;
      }
      api.events(address, signal).then((res) => {
        if (!mountedRef.current) return;
        if (initial) setLoading(false);
        if (!res) {
          if (initial) setFailed(true);
          return;
        }
        setFailed(false);
        setData(res);
        setNowMs(Date.now());
      });
    },
    [address],
  );

  // Initial fetch + WS live events + P17 refresh on WS reconnect, tab visible, and 60 s interval while watching/starting
  useEffect(() => {
    mountedRef.current = true;
    const ctrl = new AbortController();
    setLoading(true);
    setFailed(false);
    setData(null);
    setShowAll(false);
    setOpenGroups({});

    fetchLatest(true, ctrl.signal);

    const target = address.toLowerCase();
    const unsub = engineWs.subscribe((ev) => {
      if (!mountedRef.current || ev.type !== 'event' || ev.address.toLowerCase() !== target) return;
      setData((prev) => {
        if (!prev) return prev;
        if (prev.events.some((e) => e.eventKey === ev.event.eventKey)) return prev;
        const nextEvents = [ev.event, ...prev.events].sort(
          (a, b) =>
            b.eventAt - a.eventAt ||
            b.block - a.block ||
            b.logIndex - a.logIndex ||
            EVENT_RANK[b.type] - EVENT_RANK[a.type],
        );
        return {
          ...prev,
          status: prev.status === 'starting' ? 'watching' : prev.status,
          events: nextEvents,
          total: typeof prev.total === 'number' ? prev.total + 1 : nextEvents.length,
        };
      });
      setNowMs(Date.now());
    });

    const unsubOpen = typeof engineWs.onOpen === 'function'
      ? engineWs.onOpen(() => {
          if (mountedRef.current) fetchLatest(false);
        })
      : () => {};

    const onVisibility = () => {
      if (!document.hidden && mountedRef.current) {
        fetchLatest(false);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    const pollId = window.setInterval(() => {
      const st = statusRef.current;
      if (!document.hidden && mountedRef.current && (st === 'watching' || st === 'starting')) {
        fetchLatest(false);
      }
    }, 60_000);

    return () => {
      mountedRef.current = false;
      ctrl.abort();
      unsub();
      unsubOpen();
      document.removeEventListener('visibilitychange', onVisibility);
      window.clearInterval(pollId);
    };
  }, [address, fetchLatest]);

  const events = data?.events ?? [];
  const gaps = data?.gaps ?? [];
  const chronoGroups = useMemo(() => groupTimelineEvents(events), [events]);
  const newestGroups = useMemo(() => [...chronoGroups].reverse(), [chronoGroups]);

  // P14: If > 8 grouped rows remain, pick the 8 most serious (died, creator, liquidity, snipers...) while preserving time order
  const selectedKeys = useMemo(() => {
    if (showAll || newestGroups.length <= DEFAULT_MAX_ROWS) return null;
    const ranked = newestGroups
      .map((g, idx) => ({ key: g.key, sev: SEVERITY_RANK[g.type], idx }))
      .sort((a, b) => b.sev - a.sev || a.idx - b.idx)
      .slice(0, DEFAULT_MAX_ROWS);
    return new Set(ranked.map((r) => r.key));
  }, [newestGroups, showAll]);

  const visibleChrono = useMemo(
    () => (selectedKeys ? chronoGroups.filter((g) => selectedKeys.has(g.key)) : chronoGroups),
    [chronoGroups, selectedKeys],
  );
  const visibleNewest = useMemo(
    () => (selectedKeys ? newestGroups.filter((g) => selectedKeys.has(g.key)) : newestGroups),
    [newestGroups, selectedKeys],
  );

  const nowSec = Math.floor(nowMs / 1000);
  const startSec = data?.watchStartAt ?? createdAtTs ?? (chronoGroups[0]?.firstEventAt ?? nowSec);
  const untilSec = data?.watchUntilAt ?? startSec + WATCH_WINDOW_SEC;
  const stoppedGap = data?.stoppedGap ?? null;
  const stoppedData = data?.stoppedData ?? null;
  const isStopped = Boolean(stoppedGap || stoppedData);
  const isStarting = data?.status === 'starting' && !isStopped;
  const isWatching = !isStopped && (data?.status === 'watching' || isStarting) && nowSec < untilSec;
  const isEnded = isStopped || data?.status === 'ended' || (data?.watchedFromLaunch === true && !isStarting && nowSec >= untilSec);
  const notWatched = data?.status === 'not_watched_from_launch' && !stoppedData;

  // Position along the 24 h axis (0..100%)
  const spanSec = Math.max(60, untilSec - startSec);
  const nowPct = isWatching ? Math.max(4, Math.min(92, ((nowSec - startSec) / spanSec) * 100)) : 100;
  // P16: Keep "Now" label anchored to the dot and avoid overlapping "Launch" (< 18%) or "24 h" (> 82%)
  const nowEdge = nowPct < 18 ? 'left' : nowPct > 82 ? 'right' : 'mid';
  const posOf = (evAt: number) => {
    const raw = ((evAt - startSec) / spanSec) * 100;
    return Math.max(2, Math.min(isWatching ? nowPct : 98, raw));
  };

  const rightLabel = loading
    ? 'LOADING'
    : failed
      ? 'UNAVAILABLE'
      : notWatched
        ? 'NOT WATCHED FROM LAUNCH'
        : stoppedData
          ? 'WATCH STOPPED'
          : stoppedGap
            ? 'STOPPED · GAP'
            : isStarting
              ? 'STARTING · 24 H'
              : isEnded
                ? 'WATCHED FOR THE FIRST 24 H'
                : 'WATCHING LIVE · 24 H';

  const toggleGroup = (key: string) =>
    setOpenGroups((prev) => ({ ...prev, [key]: !prev[key] }));

  return (
    <section
      ref={rootRef}
      className={'card in tlcard' + (paused ? ' paused' : '')}
      aria-label="24-hour live activity timeline"
    >
      <div className="rhead">
        <span>24 H TIMELINE</span>
        <span className={isWatching ? 'tl-live' : undefined}>
          {isWatching && <i className="tl-dot" aria-hidden="true" />}
          {rightLabel}
        </span>
      </div>

      {loading && <p className="tl-state" role="status">Loading 24 h activity timeline…</p>}

      {!loading && failed && (
        <p className="tl-state" role="status">
          Not read · the 24 h timeline could not be loaded right now.
        </p>
      )}

      {!loading && !failed && data && (
        <>
          {!notWatched && data.watcherBehind && (
            <p className="tl-warn" role="status">
              24 h watcher is behind
              {data.watcherLagSec && data.watcherLagSec >= 60
                ? ` by ${Math.max(1, Math.round(data.watcherLagSec / 60))} min`
                : ''}{' '}
              — recent on-chain activity may be delayed.
            </p>
          )}

          {!notWatched && stoppedData && (
            <p className="tl-warn" role="status">
              Watch stopped for this token because a database write was refused{stoppedData.field ? ` (${stoppedData.field})` : ''}.
            </p>
          )}

          {!notWatched && !stoppedData && stoppedGap && (
            <p className="tl-warn" role="status">
              Stopped watching: blocks {stoppedGap.fromBlock} to {stoppedGap.toBlock} could not be read.
            </p>
          )}

          {!notWatched && !stoppedGap && gaps.length > 0 && (
            <div className="tl-warn" role="status">
              {gaps.slice(0, 3).map((g, i) => (
                <p key={i}>
                  Watcher missed blocks #{g.fromBlock.toLocaleString('en-US')}–#{g.toBlock.toLocaleString('en-US')}
                  {g.reason ? ` (${g.reason})` : ''}; events in that gap could not be read.
                </p>
              ))}
            </div>
          )}

          {notWatched ? (
            <p className="tl-state">
              Not watched from launch — this token launched before the 24 h watcher started (or outside Montra, Ascend and Eleos).
            </p>
          ) : (
            <div className="tl-fig" aria-hidden="true">
              <div className="tl-axis-labels">
                <span className="tl-axis-start">Launch</span>
                <span className="tl-axis-end">24 h</span>
              </div>
              <div className={'tl-track' + (isWatching && nowEdge !== 'mid' ? ' tl-track-now-below' : '')}>
                <div className="tl-bar" style={{ width: `${nowPct}%` }} />
                {isWatching && (
                  <>
                    <div
                      className="tl-dash"
                      style={{ left: `${nowPct}%`, width: `${Math.max(0, 100 - nowPct)}%` }}
                    />
                    <span className="tl-now" style={{ left: `${nowPct}%` }} />
                    <span
                      className={`tl-now-lbl tl-now-${nowEdge}`}
                      style={{ left: `${nowPct}%` }}
                    >
                      Now
                    </span>
                  </>
                )}
                {visibleChrono.map((g, idx) => (
                  <span
                    key={g.key}
                    className="tl-pin"
                    style={{
                      left: `${posOf(g.eventAt)}%`,
                      ['--ec' as string]: EVENT_COLOR[g.type],
                      animationDelay: `${Math.min(idx * 60, 480)}ms`,
                    }}
                  />
                ))}
              </div>
              {visibleChrono.length > 0 && (
                <div className="tl-rows">
                  {visibleChrono.map((g, idx) => (
                    <div
                      key={g.key}
                      className="tl-row"
                      style={{
                        ['--ec' as string]: EVENT_COLOR[g.type],
                        animationDelay: `${Math.min(idx * 60, 480)}ms`,
                      }}
                    >
                      <i className="tl-rpin" />
                      <span className="tl-roff">{formatOffset(g.firstEventAt, startSec)}</span>
                      <span className="tl-rtxt">{g.sentence}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {!notWatched && events.length === 0 && (
            <p className="tl-state">
              {isStopped
                ? 'No events were recorded before watching stopped.'
                : isStarting
                  ? 'Starting 24 h watch — waiting for the first block read.'
                  : isEnded
                    ? 'Watched for the first 24 h. No threshold events were recorded.'
                    : data.watcherBehind || gaps.length > 0
                      ? 'No events recorded yet for the blocks read so far.'
                      : 'No threshold events recorded yet. Watching live for the first 24 h.'}
            </p>
          )}

          {isEnded && !isStopped && events.length > 0 && (
            <p className="tl-cap">Watched for the first 24 h</p>
          )}

          {visibleNewest.length > 0 && (
            <ol className="tl-list" aria-label="Recorded on-chain events, newest first">
              {visibleNewest.map((g) => {
                const isGrouped = g.items.length > 1;
                const isOpen = Boolean(openGroups[g.key]);
                const single = g.items[0];
                return (
                  <li key={g.key} className="tl-item" style={{ ['--ec' as string]: EVENT_COLOR[g.type] }}>
                    <i className="tl-idot" aria-hidden="true" />
                    <div className="tl-ibody">
                      <div className="tl-imeta">
                        <span className="tl-itag">
                          {g.type === 'top10_sell' && g.items.some((e) => typeof e.data?.wallets === 'number' && e.data.wallets > 1)
                            ? g.items.every((e) => typeof e.data?.wallets === 'number' && e.data.wallets > 1)
                              ? 'MULTI-WALLET'
                              : 'SELLS'
                            : EVENT_TAG[g.type]}
                        </span>
                        <span className="tl-itime">{formatRelTime(g.eventAt, nowMs)}</span>
                      </div>
                      {isGrouped ? (
                        <>
                          <button
                            type="button"
                            className="tl-grp-btn"
                            aria-expanded={isOpen}
                            onClick={() => toggleGroup(g.key)}
                          >
                            <span className="tl-isent">{g.sentence}</span>
                            <span className="tl-grp-tog">{isOpen ? 'Hide sells ▴' : 'Show sells ▾'}</span>
                          </button>
                          {isOpen && (
                            <ul className="tl-sub-list" aria-label={`Individual sells in group: ${g.sentence}`}>
                              {g.items.map((ev) => (
                                <li key={ev.eventKey} className="tl-sub-item">
                                  <span className="tl-sub-time">{formatRelTime(ev.eventAt, nowMs)}</span>
                                  <span className="tl-sub-sent">{ev.sentence}</span>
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
                        </>
                      ) : (
                        <p className="tl-isent">{g.sentence}</p>
                      )}
                    </div>
                    {!isGrouped && (
                      <a
                        className="tl-tx"
                        href={EXPLORER_TX(single.txHash)}
                        target="_blank"
                        rel="noopener noreferrer"
                        aria-label={`View transaction ${short(single.txHash)} on Elysium explorer`}
                      >
                        {short(single.txHash)} ↗
                      </a>
                    )}
                  </li>
                );
              })}
            </ol>
          )}

          {newestGroups.length > DEFAULT_MAX_ROWS && (
            <button
              type="button"
              className="tl-more"
              onClick={() => setShowAll((v) => !v)}
            >
              {showAll ? 'Show fewer' : `Show all ${newestGroups.length}`}
            </button>
          )}

          {typeof data.total === 'number' && data.total > events.length && (
            <p className="tl-cap">
              Showing all major events and newest {events.filter((e) => e.type === 'top10_sell').length} top-10 sells ({data.total} total recorded).
            </p>
          )}
        </>
      )}
    </section>
  );
}
