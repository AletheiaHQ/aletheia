import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api/client';
import { templateSummary } from '../scan/template';
import { LAUNCHPADS } from '../chain/launchpads';
import { short } from '../lib/address';
import { SCORE } from '../scan/config';
import { whyScore, forcedHighList, isReportComplete } from '../scan/score';
import { CHECK_IDS, type CheckResult, type Level, type ScanReport } from '../lib/types';

const NAME: Record<CheckResult['id'], string> = { creator: 'Creator', holders: 'Holders', exit: 'Exit', liquidity: 'Liquidity', contract: 'Contract + hook', socials: 'Socials', live: 'Live behaviour' };
const COLOR: Record<Level, string> = { low: '#6ef3a5', caution: '#ffc96b', high: '#ff6b6b', unknown: '#8a8984' };
const BAND = { low: 'LOW RISK', caution: 'CAUTION', high: 'HIGH RISK' } as const;
const RING = 704;
const EXPLORER_TX = (tx: string) => `https://elysium.kinetiq.xyz/tx/${tx}`;

/**
 * Home's "The report" section. It stays empty until a token is scanned in the hero, then shows that scan:
 * the plain-words summary, the seven check points (10 / 50 / 90) and the score. No example data.
 */
export function HomeReport({ report, scanning }: { report: ScanReport | null; scanning: boolean }) {
  const [summary, setSummary] = useState<string | null>(null);
  const [shown, setShown] = useState(0);
  const [drawn, setDrawn] = useState(false);
  const ok = !!report?.token && !report.error;

  useEffect(() => {
    setSummary(null); setDrawn(false); setShown(0);
    if (!report?.token || report.error) return;
    let alive = true;
    setSummary(templateSummary(report));
    if (report.score !== null && isReportComplete(report)) api.summary(report).then((s) => { if (alive && 'text' in s) setSummary(s.text); });
    const r = requestAnimationFrame(() => requestAnimationFrame(() => alive && setDrawn(true)));
    if (report.score !== null) {
      const t0 = performance.now(), to = report.score;
      const f = () => { if (!alive) return; const k = Math.min(1, (performance.now() - t0) / 1200); setShown(Math.round(to * (1 - Math.pow(1 - k, 3)))); if (k < 1) requestAnimationFrame(f); };
      requestAnimationFrame(f);
    }
    return () => { alive = false; cancelAnimationFrame(r); };
  }, [report]);

  const t = report?.token, band = ok ? report!.band : null;
  const fhs = ok ? forcedHighList(report!) : [];
  const partialScan = ok && !isReportComplete(report!);
  const neutralLow = partialScan && band === 'low' && fhs.length === 0;
  const c = neutralLow ? COLOR.unknown : (band ? COLOR[band] : COLOR.unknown);
  const head = scanning ? 'SCANNING…' : ok ? 'REPORT · JUST NOW' : 'REPORT';
  return (
    <section id="report"><div className="wrap">
      <div className="shead"><div><div className="kicker in">THE REPORT</div><h2>Explained like a friend <em>who reads contracts.</em></h2></div></div>
      <div className="report">
        <div className="card in" id="rep">
          <div className="rhead"><span>{head}</span><span>{t ? (t.launchpad ? LAUNCHPADS[t.launchpad].name.toUpperCase() : 'NO LAUNCHPAD') + ' · ELYSIUM' : 'ELYSIUM'}</span></div>
          {ok ? (
            <>
              <div className="tkr"><div className="av">{t!.symbol.slice(0, 1).toUpperCase()}</div><div><h4>${t!.symbol}</h4><small>{short(t!.address)}{t!.createdBlock ? ` · created at block ${t!.createdBlock.toLocaleString('en-US')}` : ''}</small></div></div>
              <p className="ai">{summary}</p>
            </>
          ) : (
            <div className="repwait">
              <div className="tkr"><div className="av">?</div><div><h4>{scanning ? 'Reading the chain…' : 'No token scanned yet'}</h4><small>{scanning ? 'Usually takes 5–15 seconds.' : 'Paste a token address in the scan box at the top.'}</small></div></div>
              <p className="ai" style={{ color: 'var(--faint)' }}>{report?.error ? 'Elysium is not answering right now. Nothing was scored.' : report && !report.token ? 'That address is not a token on Elysium.' : 'Once you scan a token, Aletheia explains what it found here in plain words, check by check.'}</p>
            </div>
          )}
          <div className="bars">
            {(ok ? report!.checks : CHECK_IDS.map((id) => ({ id, level: 'unknown' as Level, value: '', evidence: [] }))).map((ch) => {
              const pts = ch.level === 'unknown' ? 0 : SCORE.points[ch.level];
              const col = COLOR[ch.level];
              return <div key={ch.id} className="bar"><span>{NAME[ch.id]}</span><div className="t"><i style={{ width: drawn ? pts + '%' : 0, background: col, transition: 'width 1.2s cubic-bezier(.22,1,.36,1)' }} /></div><b style={{ color: ok && ch.level !== 'unknown' ? col : 'var(--faint)' }}>{ok && ch.level !== 'unknown' ? pts : '—'}</b></div>;
            })}
          </div>
          {ok && <div className="ractions"><Link className="btn" to={'/scan/' + t!.address}>Open the full report →</Link></div>}
        </div>
        <div className="card gauge in">
          <div className="rhead"><span>RISK SCORE</span><span>0 SAFE · 100 DANGER</span></div>
          <div className="ring">
            <svg width="220" height="220" viewBox="0 0 260 260"><circle cx="130" cy="130" r="112" fill="none" stroke="#ffffff0d" strokeWidth="6" />
              <circle cx="130" cy="130" r="112" fill="none" stroke={c} strokeWidth="6" strokeLinecap="round" strokeDasharray={RING} strokeDashoffset={ok && report!.score !== null && drawn ? RING * (1 - report!.score / 100) : RING} style={{ transition: 'stroke-dashoffset 1.4s cubic-bezier(.22,1,.36,1)', filter: `drop-shadow(0 0 8px ${c}88)` }} /></svg>
            <div className="v"><div><b style={{ color: c }}>{ok && report!.score !== null ? shown : '—'}</b>{partialScan && <span className="partial-tag">PARTIAL</span>}<small style={{ color: c }}>{band ? BAND[band] : ok ? 'NOT ENOUGH DATA' : 'WAITING'}</small></div></div>
          </div>
          {partialScan && <p className="partial-note">Some checks could not be read. Rescan in a moment.</p>}
          <div className="verdicts">{(['low', 'caution', 'high'] as const).map((b) => {
            const vc = neutralLow && b === 'low' ? COLOR.unknown : COLOR[b];
            return <span key={b} className={'vd' + (band === b ? ' on' : '')} style={band === b ? { color: vc, borderColor: vc + '66', background: vc + '12' } : undefined}>{b.toUpperCase()}</span>;
          })}</div>
          {fhs.map((fh) => (
            <p key={fh.code} className="forced-high" style={{ fontSize: 12, color: COLOR.high, textAlign: 'center', margin: '8px 0 0', fontWeight: 600 }}>
              Forced HIGH: {fh.reason}
              {fh.txHashes && fh.txHashes.length > 0 && (
                <span className="fh-txs">
                  {' '}
                  {fh.txHashes.slice(0, 3).map((tx) => (
                    <a
                      key={tx}
                      className="tl-tx fh-tx"
                      href={EXPLORER_TX(tx)}
                      target="_blank"
                      rel="noopener noreferrer"
                      aria-label={`View transaction ${short(tx)} on Elysium explorer`}
                    >
                      {short(tx)} ↗
                    </a>
                  ))}
                </span>
              )}
            </p>
          ))}
          {ok && report!.score !== null && (() => {
            const reasons = (report!.why && report!.why.length ? report!.why : whyScore(report!.checks)).slice(0, 2);
            return reasons.length > 0 ? <p className="whyline" style={{ fontSize: 12, color: 'var(--dim)', textAlign: 'center', margin: '8px 0 0' }}>Mostly: {reasons.join(' · ')}</p> : null;
          })()}
          <p className="disc">A score is a signal, not a guarantee.<br />Not financial advice. Always do your own research.</p>
        </div>
      </div>
    </div></section>
  );
}
