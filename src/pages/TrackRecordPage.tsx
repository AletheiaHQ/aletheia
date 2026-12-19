// Stage 3 D6: Public Track record (/track-record).
// Plain counts of every first-scored token checked 24 hours later; no accuracy headline or marketing copy.
import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api } from '../api/client';
import { LAUNCHPADS } from '../chain/launchpads';
import type {
  Band,
  Launchpad,
  TrackRecordBandTable,
  TrackRecordMiss,
  TrackRecordResponse,
  TrackRecordWindow,
} from '../lib/types';

const WINDOW_OPTIONS: Array<{ value: TrackRecordWindow; label: string }> = [
  { value: '7d', label: '7 days' },
  { value: '30d', label: '30 days' },
  { value: 'all', label: 'All time' },
];

const BAND_LABEL: Record<Band, string> = {
  low: 'Low',
  caution: 'Caution',
  high: 'High',
};

function parseWindowParam(raw: string | null): TrackRecordWindow {
  if (raw === '7d' || raw === '30d' || raw === 'all') return raw;
  return '30d';
}

function fmtNum(n: number): string {
  return n.toLocaleString('en-US');
}

function fmtShare(diedShare: number | null, checked: number, minSample: number): string {
  if (checked < minSample || diedShare === null || !Number.isFinite(diedShare)) {
    return '—';
  }
  const pct =
    diedShare >= 99.5 && diedShare < 100
      ? diedShare.toFixed(1)
      : String(Math.round(diedShare));
  return `${pct}% (${fmtNum(checked)} checked)`;
}

function fmtPad(lp: Launchpad | null): string {
  if (!lp) return 'Custom';
  return LAUNCHPADS[lp]?.name ?? lp;
}

function BandTable({
  table,
  minSample,
  caption,
}: {
  table: TrackRecordBandTable;
  minSample: number;
  caption?: string;
}) {
  return (
    <div className="tr-table-wrap">
      <table className="tr-table" aria-label={caption}>
        <thead>
          <tr>
            <th>First-score band</th>
            <th>Tokens</th>
            <th>Died</th>
            <th>Alive</th>
            <th>Not checked</th>
            <th>Died share of checked</th>
          </tr>
        </thead>
        <tbody>
          {table.rows.map((row) => (
            <tr key={row.band}>
              <td data-label="Band" className="tr-cell-band">
                <span className={`tr-band tr-band-${row.band}`}>{BAND_LABEL[row.band]}</span>
              </td>
              <td data-label="Tokens" className="tr-mono">
                {fmtNum(row.tokens)}
              </td>
              <td data-label="Died" className="tr-mono tr-died">
                {fmtNum(row.died)}
              </td>
              <td data-label="Alive" className="tr-mono tr-alive">
                {fmtNum(row.alive)}
              </td>
              <td data-label="Not checked" className="tr-mono tr-muted">
                {fmtNum(row.notChecked)}
              </td>
              <td data-label="Died share" className="tr-mono tr-dim">
                <span>{fmtShare(row.diedShare, row.checked, minSample)}</span>
              </td>
            </tr>
          ))}
          <tr className="tr-total-row">
            <td data-label="Band" className="tr-cell-band">
              <span className="tr-total-label">Total</span>
            </td>
            <td data-label="Tokens" className="tr-mono">
              {fmtNum(table.totals.tokens)}
            </td>
            <td data-label="Died" className="tr-mono tr-died">
              {fmtNum(table.totals.died)}
            </td>
            <td data-label="Alive" className="tr-mono tr-alive">
              {fmtNum(table.totals.alive)}
            </td>
            <td data-label="Not checked" className="tr-mono tr-muted">
              {fmtNum(table.totals.notChecked)}
            </td>
            <td data-label="Died share" className="tr-mono tr-dim">
              <span>{fmtShare(table.totals.diedShare, table.totals.checked, minSample)}</span>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  );
}

function MissList({
  title,
  subtitle,
  items,
  emptyText,
  testId,
}: {
  title: string;
  subtitle: string;
  items: TrackRecordMiss[];
  emptyText: string;
  testId: string;
}) {
  return (
    <div className="card tr-card tr-miss-card" data-testid={testId}>
      <div className="tr-sec-head">
        <h3>{title}</h3>
        <span className="tr-sec-sub">
          {subtitle} · {fmtNum(items.length)} shown
        </span>
      </div>
      {items.length === 0 ? (
        <p className="tr-empty-note">{emptyText}</p>
      ) : (
        <ul className="tr-miss-list">
          {items.map((m) => (
            <li key={m.token} className="tr-miss-item">
              <Link to={`/scan/${m.token}`} className="tr-miss-link">
                <div className="tr-miss-top">
                  <strong className="tr-miss-sym">${m.symbol}</strong>
                  <span className="tr-miss-pad">{fmtPad(m.launchpad)}</span>
                  <span className={`tr-band tr-band-${m.band}`}>
                    First score {m.firstScore}
                  </span>
                  <span className="tr-ver-pill">v{m.scoreVersion}</span>
                </div>
                <div className="tr-miss-reason">{m.reason}</div>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export default function TrackRecordPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const win = parseWindowParam(searchParams.get('window'));

  const [data, setData] = useState<TrackRecordResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    const ctrl = new AbortController();
    let active = true;
    setLoading(true);
    setFailed(false);
    void api.trackRecord({ window: win, signal: ctrl.signal }).then((res) => {
      if (!active || ctrl.signal.aborted) return;
      setLoading(false);
      if (!res) {
        setFailed(true);
        return;
      }
      setData(res);
    });
    return () => {
      active = false;
      ctrl.abort();
    };
  }, [win, reloadTick]);

  const setWindowParam = (next: TrackRecordWindow) => {
    const qs = new URLSearchParams(searchParams);
    if (next === '30d') qs.delete('window');
    else qs.set('window', next);
    setSearchParams(qs, { replace: false });
  };

  const minSample = data?.minSampleForShare ?? 20;
  const totals = data?.overall.totals ?? null;
  const backlog = data?.backlog ?? 0;
  const scoredLate = data?.scoredLate ?? 0;
  const isPartial = backlog > 0;

  return (
    <section className="tr-page">
      <div className="wrap">
        <div className="tr-head">
          <div>
            <div className="kicker">OUTCOMES</div>
            <h1>Track record</h1>
            <p className="tr-sub">Every token&apos;s first score, checked 24 hours later.</p>
            <p className="tr-notice">A score is a signal, not a guarantee.</p>
          </div>
          <div className="tr-head-actions">
            <div className="tr-windows" role="group" aria-label="Time window">
              {WINDOW_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  className={'op-tab' + (win === opt.value ? ' on' : '')}
                  aria-pressed={win === opt.value}
                  onClick={() => setWindowParam(opt.value)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            <Link to="/docs#track-record" className="btn ghost">
              Outcome rule
            </Link>
          </div>
        </div>

        {isPartial && (
          <p className="tr-backlog" role="status" data-testid="track-record-backlog">
            Still checking older tokens: {fmtNum(backlog)} left. Numbers below are partial.
          </p>
        )}

        {loading && !data ? (
          <div className="card tr-card">
            <p className="rf-state" role="status">
              Loading track record…
            </p>
          </div>
        ) : failed && !data ? (
          <div className="card tr-card">
            <div className="rad-empty" role="status">
              <p>Could not load track record right now.</p>
              <button
                type="button"
                className="btn ghost"
                onClick={() => setReloadTick((n) => n + 1)}
              >
                Try again
              </button>
            </div>
          </div>
        ) : !data || !totals || totals.tokens === 0 ? (
          <div className="card tr-card">
            <div className="rad-empty" role="status">
              <p>
                {isPartial
                  ? `Still checking older tokens: ${fmtNum(backlog)} left.`
                  : 'No first-scored tokens are at least 24 hours old in this window yet.'}
              </p>
              {scoredLate > 0 && (
                <p className="tr-excluded" data-testid="track-record-scored-late">
                  {fmtNum(scoredLate)} {scoredLate === 1 ? 'token was' : 'tokens were'} first scored
                  more than an hour after launch and {scoredLate === 1 ? 'is' : 'are'} not counted.
                </p>
              )}
            </div>
          </div>
        ) : (
          <>
            <p className="tr-totals" data-testid="track-record-totals">
              {fmtNum(totals.tokens)} {totals.tokens === 1 ? 'token' : 'tokens'}
              {isPartial ? ' (partial)' : ''} · {fmtNum(totals.died)} died · {fmtNum(totals.alive)}{' '}
              alive · {fmtNum(totals.notChecked)} not checked
            </p>
            {scoredLate > 0 && (
              <p className="tr-excluded" data-testid="track-record-scored-late">
                {fmtNum(scoredLate)} {scoredLate === 1 ? 'token was' : 'tokens were'} first scored
                more than an hour after launch and {scoredLate === 1 ? 'is' : 'are'} not counted.
              </p>
            )}

            <div className="card tr-card" data-testid="track-record-overall">
              <div className="tr-sec-head">
                <h2>By first-score band</h2>
                <span className="tr-sec-sub">
                  {isPartial ? 'Partial · ' : ''}First scores at least 24 h old · sample sizes shown
                  per band
                </span>
              </div>
              <BandTable
                table={data.overall}
                minSample={minSample}
                caption="Outcomes by first-score band"
              />
              <p className="tr-footnote">
                Percentages are shown only when at least {minSample} tokens are checked. Not-checked
                tokens are counted separately and never folded into alive.
              </p>
            </div>

            {data.byLaunchpad.length > 0 && (
              <div className="tr-group" data-testid="track-record-launchpads">
                <h2 className="tr-group-title">By launchpad</h2>
                <div className="tr-split-stack">
                  {data.byLaunchpad.map((sp) => (
                    <div key={sp.launchpad} className="card tr-card">
                      <div className="tr-sec-head">
                        <h3>{sp.label}</h3>
                        <span className="tr-sec-sub">
                          {fmtNum(sp.table.totals.tokens)}{' '}
                          {sp.table.totals.tokens === 1 ? 'token' : 'tokens'}
                        </span>
                      </div>
                      <BandTable
                        table={sp.table}
                        minSample={minSample}
                        caption={`${sp.label} outcomes by band`}
                      />
                    </div>
                  ))}
                </div>
              </div>
            )}

            {data.byFarm.length > 0 && (
              <div className="tr-group" data-testid="track-record-farms">
                <h2 className="tr-group-title">Launch farm vs. not farm</h2>
                <div className="tr-split-stack">
                  {data.byFarm.map((sp) => (
                    <div key={sp.kind} className="card tr-card">
                      <div className="tr-sec-head">
                        <h3>{sp.label}</h3>
                        <span className="tr-sec-sub">
                          {fmtNum(sp.table.totals.tokens)}{' '}
                          {sp.table.totals.tokens === 1 ? 'token' : 'tokens'}
                        </span>
                      </div>
                      <BandTable
                        table={sp.table}
                        minSample={minSample}
                        caption={`${sp.label} outcomes by band`}
                      />
                    </div>
                  ))}
                </div>
              </div>
            )}

            {data.byScoreVersion.length > 0 && (
              <div className="tr-group" data-testid="track-record-versions">
                <h2 className="tr-group-title">By score version</h2>
                <div className="tr-split-stack">
                  {data.byScoreVersion.map((sp) => (
                    <div key={sp.scoreVersion} className="card tr-card">
                      <div className="tr-sec-head">
                        <h3>{sp.label}</h3>
                        <span className="tr-sec-sub">
                          {fmtNum(sp.table.totals.tokens)}{' '}
                          {sp.table.totals.tokens === 1 ? 'token' : 'tokens'}
                        </span>
                      </div>
                      {sp.table.totals.tokens === 0 ? (
                        <p className="tr-empty-note">
                          No v{sp.scoreVersion} first scores are at least 24 hours old in this
                          window yet.
                        </p>
                      ) : (
                        <BandTable
                          table={sp.table}
                          minSample={minSample}
                          caption={`${sp.label} outcomes by band`}
                        />
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div className="tr-group" data-testid="track-record-misses">
              <h2 className="tr-group-title">Misses</h2>
              <div className="tr-misses-grid">
                <MissList
                  title="Low-band tokens that died"
                  subtitle="Up to 20 most recent"
                  items={data.misses.lowDied}
                  emptyText="No low-band tokens died in this window."
                  testId="misses-low-died"
                />
                <MissList
                  title="High-band tokens alive at 24 h"
                  subtitle="Up to 20 most recent"
                  items={data.misses.highAlive}
                  emptyText="No high-band tokens stayed alive at 24 h in this window."
                  testId="misses-high-alive"
                />
              </div>
            </div>
          </>
        )}

        <div className="card tr-card tr-rule-card" id="outcome-rule">
          <h2>Outcome rule</h2>
          <p>
            Only tokens first scored within <b>60 minutes</b> of launch count as predictions; tokens
            first scored more than an hour after launch are excluded and counted separately. Once a
            token&apos;s 24-hour window has ended and the 24 h watcher has processed past the end of
            that window, its outcome is decided once from stored on-chain records:
          </p>
          <ul className="tr-rule-list">
            <li>
              <b>Died:</b> within 24 h of launch, liquidity was removed or fell below the emptied
              level used for operator fates, or the creator (or a funding-linked operator wallet)
              sold more than 50% of what it received at launch.
            </li>
            <li>
              <b>Alive:</b> neither happened and the 24 h watcher covered the full 24 h without a
              gap.
            </li>
            <li>
              <b>Not checked:</b> the watcher recorded a block gap, the launch time was unknown, or
              the token was never watched from launch. Not-checked tokens are counted and shown,
              never folded into alive.
            </li>
          </ul>
          <p className="tr-rule-foot">
            Same rule as{' '}
            <Link to="/docs#track-record" className="op-dir-inline-link">
              Methodology &amp; Docs
            </Link>
            . A score is a signal, not a guarantee.
          </p>
        </div>
      </div>
    </section>
  );
}
