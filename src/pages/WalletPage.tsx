// Stage 3 D7: Wallet profile page (/wallet/:address).
// Built strictly from Aletheia's stored facts + current HYPE balance & tx count (2 RPC reads cached 60 s).
import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api } from '../api/client';
import { LAUNCHPADS } from '../chain/launchpads';
import { copyText } from '../components/copy';
import { isAddress, normalise, short } from '../lib/address';
import type {
  Band,
  FirstBuyerStatus,
  FirstBuyerTag,
  Launchpad,
  WalletEarlyBuy,
  WalletLabel,
  WalletLaunchOutcome,
  WalletLaunchRow,
  WalletProfileResponse,
} from '../lib/types';

const EXPLORER_ADDR = (a: string) => `https://elysium.kinetiq.xyz/address/${a}`;
const EXPLORER_TX = (tx: string) => `https://elysium.kinetiq.xyz/tx/${tx}`;
const PAGE_LIMIT = 50;
const MIN_CHECKED_FOR_SHARE = 5;

const BAND_LABEL: Record<Band, string> = {
  low: 'Low',
  caution: 'Caution',
  high: 'High',
};

const OUTCOME_LABEL: Record<WalletLaunchOutcome, string> = {
  died: 'died',
  alive: 'alive',
  not_checked: 'not checked',
  scored_late: 'scored late',
  in_window: 'still inside 24 h',
};

const TAG_LABEL: Record<FirstBuyerTag, string> = {
  creator: 'creator',
  sniper: 'sniper',
  bundle: 'bundle',
  from_creator: 'from creator',
};

function fmtNum(n: number): string {
  return n.toLocaleString('en-US');
}

function fmtPad(lp: Launchpad | null): string {
  if (!lp) return 'Custom';
  return LAUNCHPADS[lp]?.name ?? lp;
}

function fmtHype(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return 'unavailable';
  if (v === 0) return '0 HYPE';
  if (v < 0.0001) return '<0.0001 HYPE';
  if (v < 1) return `${v.toFixed(4)} HYPE`;
  if (v < 1_000) return `${v.toFixed(3)} HYPE`;
  return `${v.toLocaleString('en-US', { maximumFractionDigits: 2 })} HYPE`;
}

function fmtAge(tsSec: number | null, nowMs: number): string {
  if (!tsSec || !Number.isFinite(tsSec)) return '—';
  const s = Math.max(0, Math.round(nowMs / 1000 - tsSec));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86_400) return `${Math.round(s / 3600)}h ago`;
  const days = Math.round(s / 86_400);
  if (days <= 30) return `${days}d ago`;
  return new Date(tsSec * 1000).toISOString().slice(0, 10);
}

function fmtPct(v: number): string {
  if (!Number.isFinite(v)) return '0';
  if (v >= 10) return v.toFixed(1).replace(/\.0$/, '');
  return v.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
}

function fmtBuyAfter(b: WalletEarlyBuy): string {
  const map: Record<FirstBuyerStatus, string> = {
    holding: 'held',
    sold_part: 'sold part',
    sold_all: 'sold all',
    moved_out: 'moved out',
    not_read: 'not read',
  };
  const base = map[b.status] ?? b.status;
  if (b.status === 'holding' && b.pctLeft !== null) {
    return `${base} (${Math.round(b.pctLeft)}% left)`;
  }
  if (b.status === 'sold_part') {
    if (b.soldPct !== null && b.pctLeft !== null) {
      return `${base} (${Math.round(b.soldPct)}% sold · ${Math.round(b.pctLeft)}% left)`;
    }
    if (b.soldPct !== null) return `${base} (${Math.round(b.soldPct)}% sold)`;
  }
  if (b.status === 'moved_out' && b.movedPct !== null) {
    return `${base} (${Math.round(b.movedPct)}%)`;
  }
  return base;
}

function labelChipClass(lbl: WalletLabel): string {
  if (lbl.kind === 'launch_farm') return 'bchip high';
  if (lbl.kind === 'operator_member') return 'bchip caution wp-chip-link';
  return 'bchip';
}

export default function WalletPage() {
  const { address: rawAddr = '' } = useParams<{ address: string }>();
  const valid = isAddress(rawAddr);
  const addr = valid ? normalise(rawAddr) : '';

  const [data, setData] = useState<WalletProfileResponse | null>(null);
  const [launches, setLaunches] = useState<WalletLaunchRow[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(valid);
  const [loadingMore, setLoadingMore] = useState(false);
  const [failed, setFailed] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  const [copied, setCopied] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    if (!valid) {
      setData(null);
      setLaunches([]);
      setNextCursor(null);
      setHasMore(false);
      setLoading(false);
      setFailed(false);
      return;
    }
    const ctrl = new AbortController();
    let active = true;
    setLoading(true);
    setFailed(false);
    setCopied(false);
    void api.wallet(addr, { limit: PAGE_LIMIT, signal: ctrl.signal }).then((res) => {
      if (!active || ctrl.signal.aborted) return;
      setLoading(false);
      if (!res) {
        setFailed(true);
        return;
      }
      setData(res);
      setLaunches(res.launches.items);
      setNextCursor(res.launches.nextCursor);
      setHasMore(res.launches.hasMore);
      setNowMs(Date.now());
    });
    return () => {
      active = false;
      ctrl.abort();
    };
  }, [addr, valid, reloadTick]);

  if (!valid) {
    return (
      <section className="notfound">
        <div className="wrap">
          <h1>Page not found</h1>
          <p>
            <Link to="/">Back to Aletheia</Link>
          </p>
        </div>
      </section>
    );
  }

  const copyAddr = async () => {
    if (await copyText(addr)) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    }
  };

  const loadMoreLaunches = async () => {
    if (!hasMore || !nextCursor || loadingMore) return;
    setLoadingMore(true);
    const res = await api.wallet(addr, { limit: PAGE_LIMIT, cursor: nextCursor });
    setLoadingMore(false);
    if (!res) return;
    setLaunches((prev) => {
      const seen = new Set(prev.map((x) => x.token));
      const merged = [...prev];
      for (const item of res.launches.items) {
        if (!seen.has(item.token)) {
          seen.add(item.token);
          merged.push(item);
        }
      }
      return merged;
    });
    setNextCursor(res.launches.nextCursor);
    setHasMore(res.launches.hasMore);
  };

  const summary = data?.summary ?? null;
  const shareText =
    summary && summary.checked >= MIN_CHECKED_FOR_SHARE && summary.diedShare !== null
      ? `${
          summary.diedShare >= 99.5 && summary.diedShare < 100
            ? summary.diedShare.toFixed(1)
            : String(Math.round(summary.diedShare))
        }% of checked`
      : null;

  const hasFunding = Boolean(
    data && (data.funding.firstFunder !== null || data.funding.fundedCreators.length > 0),
  );
  const hasLaunches = Boolean(data && data.launches.total > 0);
  const hasEarlyBuys = Boolean(data && data.earlyBuys.total > 0);

  return (
    <section className="wp-page">
      <div className="wrap">
        <div className="wp-head">
          <div className="wp-head-main">
            <div className="kicker">WALLET</div>
            <h1>{short(addr)}</h1>
            <p className="wp-full-addr" data-testid="wallet-full-address">
              {addr}
            </p>
          </div>
          <div className="wp-actions">
            <button type="button" className="btn ghost" onClick={() => void copyAddr()}>
              {copied ? 'Copied ✓' : 'Copy address'}
            </button>
            <a
              className="btn ghost"
              href={EXPLORER_ADDR(addr)}
              target="_blank"
              rel="noopener noreferrer"
            >
              Explorer ↗
            </a>
          </div>
        </div>

        {loading && !data ? (
          <div className="card wp-card">
            <p className="rf-state" role="status">
              Loading wallet record…
            </p>
          </div>
        ) : failed && !data ? (
          <div className="card wp-card">
            <div className="rad-empty" role="status">
              <p>Could not load wallet data right now.</p>
              <button
                type="button"
                className="btn ghost"
                onClick={() => setReloadTick((n) => n + 1)}
              >
                Try again
              </button>
            </div>
          </div>
        ) : data ? (
          <>
            {data.labels.length > 0 && (
              <div className="wp-labels" data-testid="wallet-labels">
                {data.labels.map((lbl) =>
                  lbl.href ? (
                    <Link key={`${lbl.kind}:${lbl.text}`} to={lbl.href} className={labelChipClass(lbl)}>
                      {lbl.text}
                    </Link>
                  ) : (
                    <span key={`${lbl.kind}:${lbl.text}`} className={labelChipClass(lbl)}>
                      {lbl.text}
                    </span>
                  ),
                )}
              </div>
            )}

            <div className="wp-chain-strip" data-testid="wallet-chain">
              <span>
                <b>Balance:</b>{' '}
                {data.chain.balanceHype !== null ? fmtHype(data.chain.balanceHype) : 'unavailable'}
              </span>
              <span className="wp-sep" aria-hidden="true">
                ·
              </span>
              <span>
                <b>Transactions:</b>{' '}
                {data.chain.txCount !== null ? fmtNum(data.chain.txCount) : 'unavailable'}
              </span>
            </div>

            {summary && summary.tokens > 0 && (
              <p className="wp-summary" data-testid="wallet-summary">
                {fmtNum(summary.tokens)} {summary.tokens === 1 ? 'token' : 'tokens'} launched ·{' '}
                <span className="tr-died">{fmtNum(summary.died)} died</span> ·{' '}
                <span className="tr-alive">{fmtNum(summary.alive)} alive</span> ·{' '}
                <span className="tr-muted">{fmtNum(summary.notChecked)} not checked</span>
                {summary.inWindow > 0 ? ` · ${fmtNum(summary.inWindow)} still inside 24 h` : ''}
                {summary.scoredLate > 0 ? ` · ${fmtNum(summary.scoredLate)} scored late` : ''}
                {shareText ? ` (${shareText})` : ''}
              </p>
            )}

            {!data.hasStoredActivity && (
              <div className="card wp-card" data-testid="wallet-empty">
                <p className="wp-empty-msg" role="status">
                  Aletheia has no stored activity for this wallet.
                </p>
              </div>
            )}

            {hasLaunches && (
              <div className="card wp-card" data-testid="wallet-launches">
                <div className="wp-sec-head">
                  <h2>Launches</h2>
                  <span className="wp-sec-sub">
                    Showing {fmtNum(launches.length)} of {fmtNum(data.launches.total)} · newest first
                  </span>
                </div>
                <div className="wp-table-wrap">
                  <table className="wp-table" aria-label="Tokens launched by this wallet">
                    <thead>
                      <tr>
                        <th>Token</th>
                        <th>Launchpad</th>
                        <th>Launched</th>
                        <th>First score</th>
                        <th>24 h outcome</th>
                      </tr>
                    </thead>
                    <tbody>
                      {launches.map((row) => (
                        <tr key={row.token}>
                          <td data-label="Token" className="wp-cell-main">
                            <Link to={`/scan/${row.token}`} className="wlink wp-tok-sym">
                              ${row.symbol}
                            </Link>
                            <span className="wp-sub-addr">{short(row.token)}</span>
                          </td>
                          <td data-label="Launchpad" className="wp-mono wp-dim">
                            {fmtPad(row.launchpad)}
                          </td>
                          <td data-label="Launched" className="wp-mono wp-dim">
                            {fmtAge(row.launchedAt, nowMs)}
                          </td>
                          <td data-label="First score">
                            {row.firstScore !== null && row.firstBand ? (
                              <span className={`tr-band tr-band-${row.firstBand}`}>
                                {row.firstScore} · {BAND_LABEL[row.firstBand]}
                              </span>
                            ) : (
                              <span className="wp-mono wp-muted">—</span>
                            )}
                          </td>
                          <td data-label="24 h outcome" className="wp-outcome-cell">
                            <span className={`wp-out wp-out-${row.outcome}`}>
                              {OUTCOME_LABEL[row.outcome]}
                            </span>
                            {row.outcomeReason &&
                              row.outcome !== 'in_window' &&
                              row.outcome !== 'alive' && (
                                <span className="wp-out-reason">{row.outcomeReason}</span>
                              )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {hasMore && nextCursor && (
                  <div className="rf-foot">
                    <button
                      type="button"
                      className="btn ghost rf-more"
                      disabled={loadingMore}
                      onClick={() => void loadMoreLaunches()}
                    >
                      {loadingMore ? 'Loading…' : 'Load more launches'}
                    </button>
                  </div>
                )}
              </div>
            )}

            {hasFunding && (
              <div className="card wp-card" data-testid="wallet-funding">
                <div className="wp-sec-head">
                  <h2>Funding</h2>
                  <span className="wp-sec-sub">Stored native HYPE funding transfers</span>
                </div>

                {data.funding.firstFunder && (
                  <div className="wp-funder-box" data-testid="wallet-first-funder">
                    <div className="wp-funder-title">First funder</div>
                    <div className="wp-funder-row">
                      <Link
                        to={`/wallet/${data.funding.firstFunder.funder}`}
                        className="wlink wp-mono"
                      >
                        {short(data.funding.firstFunder.funder)}
                      </Link>
                      <a
                        className="tl-tx"
                        href={EXPLORER_ADDR(data.funding.firstFunder.funder)}
                        target="_blank"
                        rel="noopener noreferrer"
                        aria-label={`View funder ${short(data.funding.firstFunder.funder)} on Elysium explorer`}
                      >
                        Explorer ↗
                      </a>
                      {data.funding.firstFunder.valueHype !== null && (
                        <span className="wp-mono">
                          {fmtHype(data.funding.firstFunder.valueHype)}
                        </span>
                      )}
                      {data.funding.firstFunder.pctMoved !== null && (
                        <span className="wp-mono wp-dim">
                          {Math.round(data.funding.firstFunder.pctMoved)}% of funder balance
                        </span>
                      )}
                      {data.funding.firstFunder.block !== null && (
                        <span className="wp-mono wp-dim">
                          block #{fmtNum(data.funding.firstFunder.block)}
                        </span>
                      )}
                      {data.funding.firstFunder.txHash && (
                        <a
                          className="tl-tx"
                          href={EXPLORER_TX(data.funding.firstFunder.txHash)}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          tx {short(data.funding.firstFunder.txHash)} ↗
                        </a>
                      )}
                    </div>
                  </div>
                )}

                {data.funding.fundedCreators.length > 0 && (
                  <div className="wp-funded-block" data-testid="wallet-funded-creators">
                    <div className="wp-funder-title">
                      Creator wallets funded ({fmtNum(data.funding.fundedCreators.length)})
                    </div>
                    <div className="wp-table-wrap">
                      <table className="wp-table" aria-label="Creator wallets funded by this wallet">
                        <thead>
                          <tr>
                            <th>Creator wallet</th>
                            <th>Launches</th>
                            <th>Rule</th>
                            <th>Transfer</th>
                            <th>Block / Tx</th>
                          </tr>
                        </thead>
                        <tbody>
                          {data.funding.fundedCreators.map((fc) => (
                            <tr key={fc.wallet}>
                              <td data-label="Creator" className="wp-cell-main">
                                <Link to={`/wallet/${fc.wallet}`} className="wlink wp-mono">
                                  {short(fc.wallet)}
                                </Link>
                                <a
                                  className="tl-tx"
                                  href={EXPLORER_ADDR(fc.wallet)}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  aria-label={`View creator ${short(fc.wallet)} on Elysium explorer`}
                                >
                                  ↗
                                </a>
                              </td>
                              <td data-label="Launches" className="wp-mono">
                                {fmtNum(fc.launchCount)} {fc.launchCount === 1 ? 'token' : 'tokens'}
                              </td>
                              <td data-label="Rule" className="wp-mono wp-dim">
                                {fc.rule === 'money_chain' ? 'money chain' : 'shared funder'}
                              </td>
                              <td data-label="Transfer" className="wp-mono wp-dim">
                                {fc.valueHype !== null ? fmtHype(fc.valueHype) : '—'}
                                {fc.pctMoved !== null ? ` (${Math.round(fc.pctMoved)}%)` : ''}
                              </td>
                              <td data-label="Block / Tx" className="wp-mono wp-dim">
                                {fc.block !== null ? `#${fmtNum(fc.block)}` : '—'}
                                {fc.txHash && (
                                  <>
                                    {' · '}
                                    <a
                                      className="tl-tx"
                                      href={EXPLORER_TX(fc.txHash)}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                    >
                                      tx {short(fc.txHash)} ↗
                                    </a>
                                  </>
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}
              </div>
            )}

            {hasEarlyBuys && (
              <div className="card wp-card" data-testid="wallet-early-buys">
                <div className="wp-sec-head">
                  <h2>Early buys</h2>
                  <span className="wp-sec-sub">
                    Appeared among first buyers in {fmtNum(data.earlyBuys.total)}{' '}
                    {data.earlyBuys.total === 1 ? 'token' : 'tokens'}
                  </span>
                </div>
                <div className="wp-table-wrap">
                  <table className="wp-table" aria-label="Early buys by this wallet">
                    <thead>
                      <tr>
                        <th>Token</th>
                        <th>Launchpad</th>
                        <th>Rank / Block</th>
                        <th>Bought</th>
                        <th>After</th>
                        <th>First buy</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.earlyBuys.items.map((eb) => (
                        <tr key={eb.token}>
                          <td data-label="Token" className="wp-cell-main">
                            <Link to={`/scan/${eb.token}`} className="wlink wp-tok-sym">
                              ${eb.symbol}
                            </Link>
                            <span className="wp-sub-addr">{short(eb.token)}</span>
                          </td>
                          <td data-label="Launchpad" className="wp-mono wp-dim">
                            {fmtPad(eb.launchpad)}
                          </td>
                          <td data-label="Rank" className="wp-mono wp-dim">
                            #{eb.rank} ·{' '}
                            {eb.blocksAfterLaunch === 0
                              ? 'launch block'
                              : `+${fmtNum(eb.blocksAfterLaunch)} blocks`}
                          </td>
                          <td data-label="Bought" className="wp-mono">
                            <span>{fmtPct(eb.pctSupply)}%</span>
                            {eb.tags.length > 0 && (
                              <span className="wp-buy-tags">
                                {eb.tags.map((t) => (
                                  <span key={t} className="fb-tag">
                                    {TAG_LABEL[t]}
                                  </span>
                                ))}
                              </span>
                            )}
                          </td>
                          <td data-label="After">
                            <span className={`wp-buy-st wp-buy-${eb.status}`}>
                              {fmtBuyAfter(eb)}
                            </span>
                          </td>
                          <td data-label="First buy" className="wp-mono">
                            {eb.firstBuyTx ? (
                              <a
                                className="tl-tx"
                                href={EXPLORER_TX(eb.firstBuyTx)}
                                target="_blank"
                                rel="noopener noreferrer"
                              >
                                {short(eb.firstBuyTx)} ↗
                              </a>
                            ) : (
                              <span className="wp-muted">—</span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            <p className="wp-foot-note">
              Facts shown are read from stored Elysium records and on-chain RPC state only. A score
              is a signal, not a guarantee.
            </p>
          </>
        ) : null}
      </div>
    </section>
  );
}
