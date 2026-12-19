// Stage 2 C3.6: Server-filtered Live Launch Radar over all 24 h launches.
// Filters live in the URL query (shareable + Back button), validate cleanly (broken params ignored and shown),
// use full tie-break cursor paging on the server, reuse the EXACT same filter function on live WS rows,
// buffer new rows behind "N new ↑" when the reader holds pointer/focus/scroll, and show dynamic columns only when present.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api } from '../api/client';
import { engineWs, type WsLaunch } from '../api/ws';
import { LAUNCHPADS } from '../chain/launchpads';
import { isAddress, short } from '../lib/address';
import type { Band, Launchpad, ScanReport } from '../lib/types';
import {
  countActiveRadarFilters,
  DEFAULT_RADAR_FILTERS,
  extractReportRadarMetrics,
  matchesRadarFilter,
  parseRadarFilters,
  serializeRadarFilters,
  type RadarBackfillStatus,
  type RadarFilters,
  type RadarLaunchItem,
} from '../live/radarFilter';
import { usd } from '../scan/config';
import { isReportComplete } from '../scan/score';
import { radarForcedLabel } from '../hooks/useLivePage';
import { sanitizeTicker } from '../live/rugFeed';

const PAGE_LIMIT = 20;
const BAND_LABEL: Record<Band, string> = { low: 'LOW', caution: 'CAUTION', high: 'HIGH' };

function fmtPct(v: number): string {
  const r = Math.round(v * 10) / 10;
  return Number.isInteger(r) ? String(r) : r.toFixed(1);
}

function fmtMoney(v: number | null): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return v < 1 ? '<$1' : usd(v);
}

function fmtAge(tsSec: number, nowMs: number): string {
  const s = Math.max(0, Math.round(nowMs / 1000 - tsSec));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  return `${Math.round(s / 3600)}h`;
}

function wsToRadarItem(l: WsLaunch): RadarLaunchItem {
  return {
    token: l.token.toLowerCase(),
    symbol: l.symbol || short(l.token),
    launchpad: l.launchpad,
    creator: (l.creator || '').toLowerCase(),
    block: l.block,
    timestamp: l.timestamp,
    launchFarm: Boolean(l.launchFarm),
    creatorLaunches24h: l.creatorLaunches24h ?? 1,
    score: l.score ?? null,
    band: l.band ?? null,
    forcedHigh: l.forcedHigh ?? null,
    forcedHighs: l.forcedHighs ?? (l.forcedHigh ? [l.forcedHigh] : []),
    scanned: Boolean(l.scanned),
    liquidityUsd: l.liquidityUsd ?? l.quoteLiquidityUsd ?? null,
    quoteLiquidityUsd: l.quoteLiquidityUsd ?? null,
    creatorHoldingPct: l.creatorHoldingPct ?? null,
    top10Pct: l.top10Pct ?? null,
    firstBlockBuyPct: l.firstBlockBuyPct ?? null,
    operatorId: l.operatorId ?? null,
    operatorLevel: l.operatorLevel ?? null,
  };
}

export function LiveRadar() {
  const [searchParams, setSearchParams] = useSearchParams();
  const parsed = useMemo(() => parseRadarFilters(searchParams, true), [searchParams]);
  const filters = parsed.filters;
  const urlIgnored = parsed.ignored;
  const activeCount = useMemo(() => countActiveRadarFilters(filters), [filters]);

  const [launches, setLaunches] = useState<RadarLaunchItem[]>([]);
  const [pending, setPending] = useState<RadarLaunchItem[]>([]);
  const [freshTokens, setFreshTokens] = useState<Record<string, boolean>>({});
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [totalMatching, setTotalMatching] = useState<number>(0);
  const [hiddenFarmsCount, setHiddenFarmsCount] = useState<number>(0);
  const [missingDataCount, setMissingDataCount] = useState<number>(0);
  const [serverIgnored, setServerIgnored] = useState<string[]>([]);
  const [backfill, setBackfill] = useState<RadarBackfillStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [failed, setFailed] = useState(false);
  const [pausedText, setPausedText] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState<number>(0);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const listRef = useRef<HTMLDivElement>(null);
  const pointerInsideRef = useRef(false);
  const focusInsideRef = useRef(false);
  const scrolledRef = useRef(false);
  const mountedRef = useRef(true);
  const filtersRef = useRef<RadarFilters>(filters);
  filtersRef.current = filters;
  const knownByTokenRef = useRef<Map<string, RadarLaunchItem>>(new Map());

  const isReaderHolding = useCallback(() => {
    if (pointerInsideRef.current || focusInsideRef.current || scrolledRef.current) return true;
    const el = listRef.current;
    if (el && el.scrollTop > 4) return true;
    return false;
  }, []);

  const updateFilters = useCallback(
    (patch: Partial<RadarFilters>) => {
      const next: RadarFilters = { ...filtersRef.current, ...patch };
      const qs = serializeRadarFilters(next, searchParams);
      setSearchParams(qs, { replace: false });
    },
    [searchParams, setSearchParams],
  );

  const clearFilters = useCallback(() => {
    const qs = serializeRadarFilters({ ...DEFAULT_RADAR_FILTERS }, searchParams);
    setSearchParams(qs, { replace: false });
  }, [searchParams, setSearchParams]);

  const buildApiParams = useCallback(
    (cursor?: string | null) => {
      const p = serializeRadarFilters(filtersRef.current);
      p.set('limit', String(PAGE_LIMIT));
      if (cursor) p.set('before', cursor);
      // Forward any invalid keys only on initial query? No, client already parsed them cleanly; server gets clean validated params + raw invalid if present
      for (const ig of urlIgnored) {
        const eq = ig.indexOf('=');
        if (eq > 0) p.set(ig.slice(0, eq), ig.slice(eq + 1));
      }
      return p;
    },
    [urlIgnored],
  );

  const fetchFirstPage = useCallback(
    async (signal?: AbortSignal) => {
      if (typeof api.radarLaunches !== 'function') {
        setLoading(false);
        return;
      }
      const [res, h] = await Promise.all([
        api.radarLaunches(buildApiParams(null), signal),
        typeof api.health === 'function' ? api.health() : Promise.resolve(null),
      ]);
      if (!mountedRef.current || signal?.aborted) return;
      if (h && h.db !== false && (!h.ok || (h.lastTickAgeSec ?? 0) > 120)) {
        const mins = Math.max(1, Math.round((h.lastTickAgeSec ?? 120) / 60));
        setPausedText(`Live data paused · last update ${mins} min ago`);
      } else {
        setPausedText(null);
      }
      setLoading(false);
      if (!res) {
        setFailed(true);
        return;
      }
      setFailed(false);
      setLaunches(res.launches);
      setPending([]);
      setNextCursor(res.nextCursor ?? null);
      setTotalMatching(res.totalMatching ?? res.launches.length);
      setHiddenFarmsCount(res.hiddenFarmsCount ?? 0);
      setMissingDataCount(res.missingDataCount ?? 0);
      setServerIgnored(res.ignoredFilters ?? []);
      setBackfill(res.backfill ?? null);
      setUpdatedAt(Date.now());
      for (const l of res.launches) knownByTokenRef.current.set(l.token.toLowerCase(), l);
    },
    [buildApiParams],
  );

  // Refetch whenever filters in URL change
  const filterKey = searchParams.toString();
  useEffect(() => {
    mountedRef.current = true;
    const ctrl = new AbortController();
    setLoading(true);
    setFailed(false);
    void fetchFirstPage(ctrl.signal);
    return () => {
      mountedRef.current = false;
      ctrl.abort();
    };
  }, [filterKey, fetchFirstPage]);

  // Periodic background health & count refresh (never shifts rows while reader holds pointer/focus/scroll)
  const backfillActive = Boolean(backfill?.active);
  useEffect(() => {
    const tickId = window.setInterval(() => {
      if (!document.hidden) setNowMs(Date.now());
    }, 5_000);
    const pollMs = backfillActive ? 4_000 : 30_000;
    const pollId = window.setInterval(() => {
      if (document.hidden || isReaderHolding()) return;
      void fetchFirstPage();
    }, pollMs);
    return () => {
      window.clearInterval(tickId);
      window.clearInterval(pollId);
    };
  }, [fetchFirstPage, isReaderHolding, backfillActive]);

  // Live WS subscription using the EXACT SAME `matchesRadarFilter` function as the server!
  useEffect(() => {
    const unsub = engineWs.subscribe((ev) => {
      if (!mountedRef.current) return;
      const nowSec = Math.floor(Date.now() / 1000);

      if (ev.type === 'launch' && ev.launch) {
        const item = wsToRadarItem(ev.launch);
        knownByTokenRef.current.set(item.token, item);
        const curFilters = filtersRef.current;
        if (
          (curFilters.launchpad === null || item.launchpad === curFilters.launchpad) &&
          item.launchFarm
        ) {
          setHiddenFarmsCount((c) => c + 1);
        }
        if (!matchesRadarFilter(item, curFilters, nowSec)) return;
        setUpdatedAt(Date.now());
        if (isReaderHolding()) {
          setPending((prev) => {
            if (prev.some((x) => x.token === item.token)) return prev;
            return [item, ...prev].slice(0, 60);
          });
        } else {
          setLaunches((prev) => {
            const rest = prev.filter((x) => x.token !== item.token);
            return [item, ...rest]
              .sort((a, b) => b.block - a.block || (b.token > a.token ? 1 : b.token < a.token ? -1 : 0))
              .slice(0, Math.max(PAGE_LIMIT, prev.length + 1));
          });
          setTotalMatching((n) => n + 1);
          setFreshTokens((prev) => ({ ...prev, [item.token]: true }));
          window.setTimeout(() => {
            if (!mountedRef.current) return;
            setFreshTokens((prev) => {
              if (!prev[item.token]) return prev;
              const next = { ...prev };
              delete next[item.token];
              return next;
            });
          }, 3_500);
        }
        return;
      }

      if (ev.type === 'scan' && ev.report?.token) {
        const tok = ev.address.toLowerCase();
        const prevItem = knownByTokenRef.current.get(tok);
        if (!prevItem) return;
        const m = extractReportRadarMetrics(ev.report as ScanReport);
        const updatedItem: RadarLaunchItem = {
          ...prevItem,
          symbol: ev.report.token.symbol || prevItem.symbol,
          ...m,
          ...(ev.operatorId !== undefined ? { operatorId: ev.operatorId } : {}),
          ...(ev.operatorLevel !== undefined ? { operatorLevel: ev.operatorLevel } : {}),
        };
        knownByTokenRef.current.set(tok, updatedItem);
        const matches = matchesRadarFilter(updatedItem, filtersRef.current, nowSec);
        setUpdatedAt(Date.now());
        setLaunches((prev) => {
          const exists = prev.some((x) => x.token === tok);
          if (exists) {
            if (!matches && !isReaderHolding()) return prev.filter((x) => x.token !== tok);
            return prev.map((x) => (x.token === tok ? updatedItem : x));
          }
          if (matches && !isReaderHolding()) {
            return [updatedItem, ...prev]
              .sort((a, b) => b.block - a.block || (b.token > a.token ? 1 : b.token < a.token ? -1 : 0))
              .slice(0, Math.max(PAGE_LIMIT, prev.length + 1));
          }
          return prev;
        });
        if (matches && isReaderHolding()) {
          setPending((prev) => {
            if (prev.some((x) => x.token === tok)) return prev.map((x) => (x.token === tok ? updatedItem : x));
            return prev;
          });
        }
      }
    });
    return unsub;
  }, [isReaderHolding]);

  const flushPending = useCallback(() => {
    setPending((buf) => {
      if (!buf.length) return buf;
      const keys = buf.map((b) => b.token);
      setLaunches((prev) => {
        const byTok = new Map<string, RadarLaunchItem>();
        for (const it of [...buf, ...prev]) byTok.set(it.token, it);
        return [...byTok.values()].sort(
          (a, b) => b.block - a.block || (b.token > a.token ? 1 : b.token < a.token ? -1 : 0),
        );
      });
      setFreshTokens((prev) => {
        const next = { ...prev };
        for (const k of keys) next[k] = true;
        return next;
      });
      window.setTimeout(() => {
        if (!mountedRef.current) return;
        setFreshTokens((prev) => {
          const next = { ...prev };
          for (const k of keys) delete next[k];
          return next;
        });
      }, 3_500);
      return [];
    });
    if (listRef.current) listRef.current.scrollTop = 0;
    scrolledRef.current = false;
  }, []);

  const loadOlder = useCallback(async () => {
    if (!nextCursor || loadingMore || typeof api.radarLaunches !== 'function') return;
    setLoadingMore(true);
    const res = await api.radarLaunches(buildApiParams(nextCursor));
    if (!mountedRef.current) return;
    setLoadingMore(false);
    if (!res) return;
    setLaunches((prev) => {
      const seen = new Set(prev.map((x) => x.token));
      const add = res.launches.filter((x) => !seen.has(x.token));
      for (const l of add) knownByTokenRef.current.set(l.token.toLowerCase(), l);
      return [...prev, ...add];
    });
    setNextCursor(res.nextCursor ?? null);
  }, [nextCursor, loadingMore, buildApiParams]);

  const ignoredList = useMemo(
    () => [...new Set([...urlIgnored, ...serverIgnored])],
    [urlIgnored, serverIgnored],
  );

  // Dynamic columns: appear ONLY when at least one visible launch has data for that column (C3.6)
  const hasCreatorCol = useMemo(() => launches.some((l) => l.creatorHoldingPct !== null), [launches]);
  const hasTop10Col = useMemo(() => launches.some((l) => l.top10Pct !== null), [launches]);
  const hasLaunchBuyCol = useMemo(() => launches.some((l) => l.firstBlockBuyPct !== null), [launches]);

  const updatedLabel = useMemo(() => {
    if (!updatedAt) return '—';
    const s = Math.max(0, Math.round((nowMs - updatedAt) / 1000));
    return s < 5 ? 'just now' : s < 60 ? `${s}s ago` : `${Math.round(s / 60)}m ago`;
  }, [updatedAt, nowMs]);

  const scoredVisible = launches.filter((l) => l.scanned && l.score !== null && l.band);
  const highVisible = scoredVisible.filter((l) => l.band === 'high').length;

  const parseNumInput = (raw: string, min: number, max: number): number | null => {
    const s = raw.trim();
    if (!s) return null;
    const n = Number(s);
    if (!Number.isFinite(n) || n < min || n > max) return null;
    return n;
  };

  return (
    <section id="radar" className="rad-sec">
      <div className="wrap">
        <div className="shead">
          <div>
            <div className="kicker in">LIVE ON ELYSIUM</div>
            <h2>Every new launch, <em>scored as it lands.</em></h2>
          </div>
          <p className="sub2">
            Filter all Montra, Ascend and Eleos launches from the last 24 hours on the server. Paste your wallet below to check your holdings.
          </p>
        </div>

        <div
          className="card in rad-card"
          id="radarCard"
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
            <span className="tag"><span className="dot" aria-hidden="true" />LIVE RISK RADAR · 24 H</span>
            <span>UPDATED <b id="radAgo">{updatedLabel}</b></span>
          </div>

          <div className="rad-topbar">
            <p className="radsum" id="radSum">
              {pausedText ? (
                <span style={{ color: 'var(--c2)' }}>{pausedText}</span>
              ) : loading && launches.length === 0 ? (
                'Reading launches from the last 24 h…'
              ) : scoredVisible.length > 0 ? (
                <>
                  <b>{highVisible} of {scoredVisible.length}</b> shown launches flagged high risk
                  {totalMatching > launches.length ? ` · ${totalMatching} matching in 24 h` : ''}
                </>
              ) : launches.length > 0 ? (
                `Showing ${launches.length} of ${totalMatching} matching launches in 24 h`
              ) : (
                'Waiting for launches matching these filters…'
              )}
            </p>
            <div className="rad-top-actions">
              {pending.length > 0 && (
                <button
                  type="button"
                  className="btn ghost rf-new-btn"
                  onClick={flushPending}
                  aria-live="polite"
                  aria-label={`Show ${pending.length} new matching ${pending.length === 1 ? 'launch' : 'launches'}`}
                >
                  {pending.length} new ↑
                </button>
              )}
              <button
                type="button"
                className="btn ghost rad-farm-btn"
                id="radFarmToggle"
                aria-pressed={filters.hideFarms}
                onClick={() => updateFilters({ hideFarms: !filters.hideFarms })}
              >
                {filters.hideFarms
                  ? `Hide launch farms${hiddenFarmsCount ? ` (${hiddenFarmsCount} hidden)` : ''}`
                  : `Showing launch farms (${hiddenFarmsCount})`}
              </button>
              <Link to="/operators" className="btn ghost rad-op-dir-btn">
                Operators →
              </Link>
              {(activeCount > 0 || !filters.hideFarms) && (
                <button
                  type="button"
                  className="btn ghost rad-clear-btn"
                  onClick={clearFilters}
                >
                  Clear filters{activeCount > 0 ? ` (${activeCount})` : ''}
                </button>
              )}
            </div>
          </div>

          <div className="rad-filters" role="region" aria-label="Radar filters">
            <label className="rad-f">
              <span>Launchpad</span>
              <select
                aria-label="Launchpad"
                value={filters.launchpad ?? ''}
                onChange={(e) => updateFilters({ launchpad: (e.target.value || null) as Launchpad | null })}
              >
                <option value="">All</option>
                <option value="montra">Montra</option>
                <option value="ascend">Ascend</option>
                <option value="eleos">Eleos</option>
              </select>
            </label>

            <label className="rad-f">
              <span>Band</span>
              <select
                aria-label="Band"
                value={filters.band ?? ''}
                onChange={(e) => updateFilters({ band: (e.target.value || null) as Band | null })}
              >
                <option value="">Any</option>
                <option value="low">Low</option>
                <option value="caution">Caution</option>
                <option value="high">High</option>
              </select>
            </label>

            <label className="rad-f">
              <span>Max creator %</span>
              <input
                type="number"
                inputMode="decimal"
                min={0}
                max={100}
                step={1}
                placeholder="Any"
                aria-label="Max creator holding percent"
                value={filters.maxCreatorPct ?? ''}
                onChange={(e) => updateFilters({ maxCreatorPct: parseNumInput(e.target.value, 0, 100) })}
              />
            </label>

            <label className="rad-f">
              <span>Max top 10 %</span>
              <input
                type="number"
                inputMode="decimal"
                min={0}
                max={100}
                step={1}
                placeholder="Any"
                aria-label="Max top 10 percent"
                value={filters.maxTop10Pct ?? ''}
                onChange={(e) => updateFilters({ maxTop10Pct: parseNumInput(e.target.value, 0, 100) })}
              />
            </label>

            <label className="rad-f">
              <span>Max block 0 %</span>
              <input
                type="number"
                inputMode="decimal"
                min={0}
                max={100}
                step={1}
                placeholder="Any"
                aria-label="Max launch-block buy share percent"
                value={filters.maxFirstBlockPct ?? ''}
                onChange={(e) => updateFilters({ maxFirstBlockPct: parseNumInput(e.target.value, 0, 100) })}
              />
            </label>

            <label className="rad-f">
              <span>Min liquidity $</span>
              <input
                type="number"
                inputMode="decimal"
                min={0}
                step={100}
                placeholder="Any"
                aria-label="Min liquidity USD"
                value={filters.minLiquidityUsd ?? ''}
                onChange={(e) => updateFilters({ minLiquidityUsd: parseNumInput(e.target.value, 0, 1_000_000_000) })}
              />
            </label>

            <label className="rad-f">
              <span>Min age (min)</span>
              <input
                type="number"
                inputMode="numeric"
                min={0}
                max={1440}
                step={5}
                placeholder="Any"
                aria-label="Min age in minutes"
                value={filters.minAgeMin ?? ''}
                onChange={(e) => updateFilters({ minAgeMin: parseNumInput(e.target.value, 0, 1440) })}
              />
            </label>
          </div>

          {backfill?.active && (
            <p className="rad-backfill" role="status" aria-live="polite">
              {backfill.total > 0
                ? `Loading the last 24 h… ${backfill.done} of ${backfill.total}`
                : 'Loading the last 24 h…'}
            </p>
          )}

          {ignoredList.length > 0 && (
            <p className="tl-warn rad-notice" role="status">
              Ignored invalid filter values: {ignoredList.join(', ')}
            </p>
          )}

          {missingDataCount > 0 && (
            <p className="rad-missing" role="status">
              {missingDataCount} {missingDataCount === 1 ? 'launch has' : 'launches have'} no data for this filter yet.
            </p>
          )}

          <div
            ref={listRef}
            className="radar rad-list"
            id="radarList"
            data-react-radar="1"
            onScroll={(e) => { scrolledRef.current = e.currentTarget.scrollTop > 4; }}
          >
            {loading && launches.length === 0 ? (
              <p className="rf-state" role="status">Loading 24 h launches…</p>
            ) : failed && launches.length === 0 ? (
              <p className="rf-state" role="status">Could not load launches right now.</p>
            ) : launches.length === 0 ? (
              <div className="rad-empty" role="status">
                <p>
                  {activeCount > 0 || (filters.hideFarms && hiddenFarmsCount > 0)
                    ? 'No launch passes these filters. Loosen one.'
                    : 'No launches recorded in the last 24 h yet.'}
                </p>
                {(activeCount > 0 || !filters.hideFarms) && (
                  <button type="button" className="btn ghost" onClick={clearFilters}>
                    Clear filters
                  </button>
                )}
              </div>
            ) : (
              launches.map((row) => {
                const padName = (LAUNCHPADS[row.launchpad]?.name ?? 'ELYSIUM').toUpperCase();
                const safeSym = sanitizeTicker(row.symbol || short(row.token));
                const fhs = row.forcedHighs?.length ? row.forcedHighs : row.forcedHigh ? [row.forcedHigh] : [];
                const primaryFh = fhs[0] ?? null;
                const hasMetrics =
                  (hasCreatorCol && row.creatorHoldingPct !== null) ||
                  (hasTop10Col && row.top10Pct !== null) ||
                  (hasLaunchBuyCol && row.firstBlockBuyPct !== null);
                const hasOperatorChip = Boolean(
                  row.operatorId && (row.operatorLevel === 'high' || row.operatorLevel === 'caution'),
                );
                const operatorSlug = row.operatorId ? row.operatorId.replace(/^Operator\s+#/i, '').trim() : '';
                const operatorHref =
                  hasOperatorChip && operatorSlug
                    ? `/operator/${encodeURIComponent(operatorSlug)}${row.creator ? `?wallet=${encodeURIComponent(row.creator)}` : ''}`
                    : '';
                const hasCreatorAddr = Boolean(row.creator && isAddress(row.creator));
                const creatorWalletHref = hasCreatorAddr ? `/wallet/${row.creator.toLowerCase()}` : '';
                const showSub = hasMetrics || hasOperatorChip || hasCreatorAddr;
                return (
                  <div
                    key={row.token}
                    className={'rrow rad-row in' + (freshTokens[row.token] ? ' fresh' : '')}
                    data-t={row.token}
                  >
                    <Link
                      to={`/scan/${row.token}`}
                      className="rad-row-main rad-row-link"
                      title="Open the full report"
                    >
                      <b className="rad-sym">
                        ${safeSym}
                        <small>{padName}</small>
                        {row.launchFarm && (
                          <span className="bchip high rad-farm-tag">FARM</span>
                        )}
                      </b>
                      <span className="age">{fmtAge(row.timestamp, nowMs)}</span>
                      <span className="liq">{fmtMoney(row.liquidityUsd ?? row.quoteLiquidityUsd)}</span>
                      <span className="rchip" title={fhs.length ? `Forced HIGH: ${fhs.map((x) => x.reason).join('; ')}` : undefined}>
                        {row.scanned && row.score !== null && row.band ? (
                          <span className={`bchip ${row.band}`}>
                            <i />
                            {row.score} · {BAND_LABEL[row.band]}
                          </span>
                        ) : row.scanned ? (
                          <span className="bchip"><i />— · NO DATA</span>
                        ) : (
                          <span className="bchip wait"><i />SCANNING</span>
                        )}
                        {primaryFh && <small className="rfh">{radarForcedLabel(primaryFh)}</small>}
                      </span>
                    </Link>
                    {showSub && (
                      <div className="rad-row-sub">
                        {hasCreatorCol && row.creatorHoldingPct !== null ? (
                          <span className="rad-creator-cell">
                            <span>Creator {fmtPct(row.creatorHoldingPct)}%</span>
                            {hasCreatorAddr && (
                              <Link
                                to={creatorWalletHref}
                                className="wlink rad-creator-link"
                                title={`Open wallet ${row.creator}`}
                              >
                                {short(row.creator)}
                              </Link>
                            )}
                            {hasOperatorChip && operatorHref && (
                              <Link
                                to={operatorHref}
                                className={`bchip ${row.operatorLevel} rad-op-chip`}
                                title={`Open ${row.operatorId} card`}
                              >
                                {row.operatorId}
                              </Link>
                            )}
                          </span>
                        ) : hasCreatorAddr || (hasOperatorChip && operatorHref) ? (
                          <span className="rad-creator-cell">
                            <span>
                              Creator{' '}
                              {hasCreatorAddr ? (
                                <Link
                                  to={creatorWalletHref}
                                  className="wlink rad-creator-link"
                                  title={`Open wallet ${row.creator}`}
                                >
                                  {short(row.creator)}
                                </Link>
                              ) : (
                                '—'
                              )}
                            </span>
                            {hasOperatorChip && operatorHref && (
                              <Link
                                to={operatorHref}
                                className={`bchip ${row.operatorLevel} rad-op-chip`}
                                title={`Open ${row.operatorId} card`}
                              >
                                {row.operatorId}
                              </Link>
                            )}
                          </span>
                        ) : null}
                        {hasTop10Col && row.top10Pct !== null && (
                          <span>Top 10 {fmtPct(row.top10Pct)}%</span>
                        )}
                        {hasLaunchBuyCol && row.firstBlockBuyPct !== null && (
                          <span>Block 0 {fmtPct(row.firstBlockBuyPct)}%</span>
                        )}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>

          {nextCursor && (
            <div className="rf-foot">
              <button
                type="button"
                className="btn ghost rf-more"
                disabled={loadingMore}
                onClick={() => void loadOlder()}
              >
                {loadingMore ? 'Loading…' : 'Load older launches'}
              </button>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
