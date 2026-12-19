// Stage 3 D5: Operators directory (/operators). Factual, read-only list of funding-linked wallet networks.
import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api } from '../api/client';
import { LAUNCHPADS } from '../chain/launchpads';
import { short } from '../lib/address';
import type {
  Launchpad,
  OperatorDirectoryRow,
  OperatorDirectorySort,
  OperatorsDirectoryResponse,
  OperatorTraceState,
} from '../lib/types';

const PAGE_LIMIT = 50;
const MIN_CHECKED_FOR_SHARE = 5;

const SORT_OPTIONS: Array<{ value: OperatorDirectorySort; label: string }> = [
  { value: 'active', label: 'Active' },
  { value: 'tokens', label: 'Most tokens' },
  { value: 'wallets', label: 'Most wallets' },
  { value: 'recent', label: 'Most recent' },
];

const TRACE_LABEL: Record<OperatorTraceState, string> = {
  done: 'done',
  still_tracing: 'still tracing',
  capped: 'capped',
};

function parseSortParam(raw: string | null): OperatorDirectorySort {
  if (raw === 'tokens' || raw === 'wallets' || raw === 'recent' || raw === 'active') return raw;
  return 'active';
}

function fmtNum(n: number): string {
  return n.toLocaleString('en-US');
}

function fmtCheckedShare(row: Pick<OperatorDirectoryRow, 'checked' | 'diedShare'>): string | null {
  if (row.checked < MIN_CHECKED_FOR_SHARE || row.diedShare === null || !Number.isFinite(row.diedShare)) {
    return null;
  }
  const pct =
    row.diedShare >= 99.5 && row.diedShare < 100
      ? row.diedShare.toFixed(1)
      : String(Math.round(row.diedShare));
  return `${pct}% of checked`;
}

function fmtAge(tsSec: number | null, nowMs: number): string {
  if (!tsSec || !Number.isFinite(tsSec)) return '—';
  const s = Math.max(0, Math.round(nowMs / 1000 - tsSec));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86_400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86_400)}d ago`;
}

function fmtLaunchpads(lps: Partial<Record<Launchpad, number>>): string {
  const entries = (Object.entries(lps) as Array<[Launchpad, number]>)
    .filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  if (entries.length === 0) return '—';
  return entries
    .map(([lp, count]) => `${LAUNCHPADS[lp]?.name ?? lp} ${fmtNum(count)}`)
    .join(' · ');
}

function fmtLinkRules(rules: { money_chain: number; shared_funder: number }): string {
  const parts: string[] = [];
  if (rules.money_chain > 0) parts.push(`money chain ${fmtNum(rules.money_chain)}`);
  if (rules.shared_funder > 0) parts.push(`shared funder ${fmtNum(rules.shared_funder)}`);
  return parts.length ? parts.join(' · ') : '—';
}

export default function OperatorsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const sort = parseSortParam(searchParams.get('sort'));

  const [data, setData] = useState<OperatorsDirectoryResponse | null>(null);
  const [rows, setRows] = useState<OperatorDirectoryRow[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [failed, setFailed] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    const ctrl = new AbortController();
    let active = true;
    setLoading(true);
    setFailed(false);
    void api
      .operatorsDirectory({ sort, limit: PAGE_LIMIT, signal: ctrl.signal })
      .then((res) => {
        if (!active || ctrl.signal.aborted) return;
        setLoading(false);
        if (!res) {
          setFailed(true);
          return;
        }
        setData(res);
        setRows(res.operators);
        setNextCursor(res.nextCursor);
        setHasMore(res.hasMore);
        setNowMs(Date.now());
      });
    return () => {
      active = false;
      ctrl.abort();
    };
  }, [sort, reloadTick]);

  const setSort = (next: OperatorDirectorySort) => {
    const qs = new URLSearchParams(searchParams);
    if (next === 'active') qs.delete('sort');
    else qs.set('sort', next);
    setSearchParams(qs, { replace: false });
  };

  const loadMore = async () => {
    if (!hasMore || !nextCursor || loadingMore) return;
    setLoadingMore(true);
    const res = await api.operatorsDirectory({ sort, limit: PAGE_LIMIT, cursor: nextCursor });
    setLoadingMore(false);
    if (!res) return;
    setRows((prev) => {
      const seen = new Set(prev.map((x) => x.id));
      const merged = [...prev];
      for (const item of res.operators) {
        if (!seen.has(item.id)) {
          seen.add(item.id);
          merged.push(item);
        }
      }
      return merged;
    });
    setNextCursor(res.nextCursor);
    setHasMore(res.hasMore);
  };

  const totals = data?.totals ?? null;
  const activeNow = data?.activeNow ?? [];

  return (
    <section className="op-dir-page">
      <div className="wrap">
        <div className="op-dir-head">
          <div>
            <div className="kicker">DIRECTORY</div>
            <h1>Operators</h1>
            <p className="op-dir-sub">
              Wallets linked by on-chain funding transfers, by the rules in{' '}
              <Link to="/docs#operators" className="op-dir-inline-link">Docs</Link>.
            </p>
          </div>
          <Link to="/live" className="btn ghost">
            ← Live Radar
          </Link>
        </div>

        {totals && totals.operators > 0 && (
          <p className="op-dir-totals" data-testid="operators-totals">
            {fmtNum(totals.operators)} {totals.operators === 1 ? 'operator' : 'operators'} ·{' '}
            {fmtNum(totals.wallets)}{totals.walletsHasCapped ? '+' : ''} wallets ·{' '}
            {fmtNum(totals.tokens)} {totals.tokens === 1 ? 'token' : 'tokens'} ·{' '}
            {fmtNum(totals.died)} died
            {totals.unknown > 0 ? ` · ${fmtNum(totals.unknown)} not checked yet` : ''}
          </p>
        )}

        {loading && !data ? (
          <div className="card op-dir-card">
            <p className="rf-state" role="status">Loading operators…</p>
          </div>
        ) : failed && !data ? (
          <div className="card op-dir-card">
            <div className="rad-empty" role="status">
              <p>Could not load operators right now.</p>
              <button
                type="button"
                className="btn ghost"
                onClick={() => setReloadTick((n) => n + 1)}
              >
                Try again
              </button>
            </div>
          </div>
        ) : !totals || totals.operators === 0 ? (
          <div className="card op-dir-card">
            <div className="rad-empty" role="status">
              <p>No funding-linked operator networks stored yet.</p>
            </div>
          </div>
        ) : (
          <>
            <div className="card op-dir-card op-dir-active" aria-labelledby="op-active-heading">
              <div className="op-dir-sec-head">
                <h2 id="op-active-heading">Active now</h2>
                <span className="op-dir-sec-sub">Launched in the last 60 min</span>
              </div>
              {activeNow.length === 0 ? (
                <p className="op-dir-active-empty" role="status">
                  No operator launched in the last hour.
                </p>
              ) : (
                <div className="op-dir-active-grid">
                  {activeNow.map((row) => {
                    const shareText = fmtCheckedShare(row);
                    return (
                      <Link
                        key={row.id}
                        to={`/operator/${encodeURIComponent(row.code)}`}
                        className="op-dir-active-item"
                      >
                        <div className="op-dir-active-top">
                          <span className="bchip">{row.id}</span>
                          <span className={`op-dir-trace op-dir-trace-${row.traceState}`}>
                            {TRACE_LABEL[row.traceState]}
                          </span>
                        </div>
                        <div className="op-dir-active-nums">
                          <strong>{fmtNum(row.launchesLast60m)} in 60m</strong>
                          <span>{fmtNum(row.launchesLast24h)} in 24h</span>
                        </div>
                        <div className="op-dir-active-meta">
                          <span>{row.walletsDisplay} wallets</span>
                          <span>{fmtNum(row.tokens)} {row.tokens === 1 ? 'token' : 'tokens'}</span>
                          <span>
                            {fmtNum(row.died)} died · {fmtNum(row.alive)} alive
                            {row.unknown > 0 ? ` · ${fmtNum(row.unknown)} not checked yet` : ''}
                            {shareText ? ` (${shareText})` : ''}
                          </span>
                        </div>
                        <div className="op-dir-active-lps">{fmtLaunchpads(row.launchpads)}</div>
                      </Link>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="card op-dir-card">
              <div className="op-dir-toolbar">
                <div className="op-dir-sec-head">
                  <h2>All operators</h2>
                  <span className="op-dir-sec-sub">
                    Showing {fmtNum(rows.length)} of {fmtNum(totals.operators)}
                  </span>
                </div>
                <div className="op-dir-sorts" role="group" aria-label="Sort operators">
                  {SORT_OPTIONS.map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      className={'op-tab' + (sort === opt.value ? ' on' : '')}
                      aria-pressed={sort === opt.value}
                      onClick={() => setSort(opt.value)}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="op-dir-table-wrap">
                <table className="op-dir-table">
                  <thead>
                    <tr>
                      <th>Operator</th>
                      <th>Wallets</th>
                      <th>Tokens</th>
                      <th>Died / Alive</th>
                      <th>60m / 24h</th>
                      <th>Launchpads</th>
                      <th>Links</th>
                      <th>Last / First</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((row) => {
                      const shareText = fmtCheckedShare(row);
                      return (
                        <tr key={row.id}>
                          <td data-label="Operator" className="op-dir-cell-id">
                            <Link
                              to={`/operator/${encodeURIComponent(row.code)}`}
                              className="bchip op-dir-link"
                            >
                              {row.id}
                            </Link>
                            <span className={`op-dir-trace op-dir-trace-${row.traceState}`}>
                              {TRACE_LABEL[row.traceState]}
                            </span>
                          </td>
                          <td data-label="Wallets" className="op-dir-mono">
                            <span className="op-dir-wcell">
                              <span>{row.walletsDisplay}</span>
                              {row.sampleWallets && row.sampleWallets.length > 0 && (
                                <span className="op-dir-wlist">
                                  {row.sampleWallets.map((w) => (
                                    <Link
                                      key={w}
                                      to={`/wallet/${w.toLowerCase()}`}
                                      className="wlink op-dir-wlink"
                                    >
                                      {short(w)}
                                    </Link>
                                  ))}
                                </span>
                              )}
                            </span>
                          </td>
                          <td data-label="Tokens" className="op-dir-mono">
                            {fmtNum(row.tokens)}
                          </td>
                          <td data-label="Died / Alive" className="op-dir-mono op-dir-dim">
                            <span>
                              <span className="op-dir-died">{fmtNum(row.died)} died</span>
                              {' · '}
                              <span className="op-dir-alive">{fmtNum(row.alive)} alive</span>
                              {row.unknown > 0 && (
                                <>
                                  {' · '}
                                  <span className="op-dir-muted">{fmtNum(row.unknown)} not checked yet</span>
                                </>
                              )}
                              {shareText && <span className="op-dir-muted"> ({shareText})</span>}
                            </span>
                          </td>
                          <td data-label="60m / 24h" className="op-dir-mono">
                            {fmtNum(row.launchesLast60m)} / {fmtNum(row.launchesLast24h)}
                          </td>
                          <td data-label="Launchpads" className="op-dir-mono op-dir-dim">
                            {fmtLaunchpads(row.launchpads)}
                          </td>
                          <td data-label="Links" className="op-dir-mono op-dir-dim">
                            {fmtLinkRules(row.linkRules)}
                          </td>
                          <td data-label="Last / First" className="op-dir-mono op-dir-dim">
                            {fmtAge(row.lastLaunchAt, nowMs)}
                            {row.firstLaunchAt ? ` · first ${fmtAge(row.firstLaunchAt, nowMs)}` : ''}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {hasMore && nextCursor && (
                <div className="rf-foot">
                  <button
                    type="button"
                    className="btn ghost rf-more"
                    disabled={loadingMore}
                    onClick={() => void loadMore()}
                  >
                    {loadingMore ? 'Loading…' : 'Load more operators'}
                  </button>
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </section>
  );
}
