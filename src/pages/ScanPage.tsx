import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { refreshExitOnReport } from '../scan/scanToken';
import { scanServerFirst, RATE_LIMIT_WAIT_MESSAGE } from '../scan/serverFirst';
import { templateSummary } from '../scan/template';
import { api } from '../api/client';
import { engineWs } from '../api/ws';
import { radar } from '../scan/radar';
import { isAddress, isOwnToken, normalise, short } from '../lib/address';
import { LAUNCHPADS } from '../chain/launchpads';
import { CHECK_IDS, type CheckResult, type ExitSimulation, type HookXRay, type ScanReport, type Level } from '../lib/types';
import { SCORE } from '../scan/config';
import { whyScore, isReportComplete, forcedHighList } from '../scan/score';
import { formatExitUsd, exitSizeStatusText } from '../scan/checks/exit';
import { saveCard } from '../card/renderCard';
import { copyText } from '../components/copy';
import { TokenFacts } from '../components/TokenFacts';
import { TokenTimeline } from '../components/TokenTimeline';
import { FirstBuyers } from '../components/FirstBuyers';
import { CreatorOperatorLine } from '../components/CreatorOperatorLine';
import { useWatchlist, useCreatorWatchlist } from '../watch/watchlist';
import { useSession } from '../wallet/session';
import { tierLimits } from '../wallet/tier';

const NAME: Record<CheckResult['id'], string> = {
  creator: 'Creator',
  holders: 'Holders',
  exit: 'Exit',
  liquidity: 'Liquidity',
  contract: 'Contract + hook',
  socials: 'Socials',
  live: 'Live behaviour',
};
const COLOR: Record<Level, string> = { low: '#6ef3a5', caution: '#ffc96b', high: '#ff6b6b', unknown: '#8a8984' };
const BAND_TEXT = { low: 'LOW RISK', caution: 'CAUTION', high: 'HIGH RISK' } as const;
const RING = 704; // circumference of the r=112 gauge ring
const EXPLORER_ADDR = (a: string) => `https://elysium.kinetiq.xyz/address/${a}`;
const EXPLORER_TX = (tx: string) => `https://elysium.kinetiq.xyz/tx/${tx}`;

function formatSimAge(exit: ExitSimulation, cacheAgeSec: number | null, nowMs: number): string {
  const fromTs = exit.simulatedBlockTs !== null ? Math.max(0, Math.floor(nowMs / 1000 - exit.simulatedBlockTs)) : null;
  const fromAt = Math.max(0, Math.floor((nowMs - exit.simulatedAt) / 1000));
  const sec = Math.max(cacheAgeSec ?? 0, fromTs ?? fromAt);
  const when = sec < 5 ? 'just now' : sec < 60 ? `${sec}s ago` : sec < 3600 ? `${Math.floor(sec / 60)}m ago` : `${Math.floor(sec / 3600)}h ago`;
  const blk = exit.simulatedBlock !== null ? ` at block #${exit.simulatedBlock.toLocaleString('en-US')}` : '';
  return `Simulated ${when}${blk}. Real results change with every trade.`;
}

function ExitDetail({
  exit,
  cacheAgeSec,
  nowMs,
}: {
  exit: ExitSimulation;
  cacheAgeSec: number | null;
  nowMs: number;
}) {
  return (
    <div className="exit-box">
      {exit.sizes.length > 0 && (
        <div className="exit-table" role="table" aria-label="Simulated sell sizes">
          <div className="exit-tr exit-th" role="row">
            <span role="columnheader">Sell</span>
            <span role="columnheader">Est. return</span>
            <span role="columnheader">{exit.feePct === null ? 'Price impact and fees' : 'Impact'}</span>
          </div>
          {exit.sizes.map((s) => (
            <div key={s.usdIn} className="exit-tr" role="row">
              <span role="cell">${s.usdIn.toLocaleString('en-US')}</span>
              <span role="cell" className={s.status === 'quoted' ? 'ok' : 'muted'}>
                {s.status === 'quoted' && s.usdOut !== null
                  ? formatExitUsd(s.usdOut)
                  : exitSizeStatusText(s.status)}
              </span>
              <span role="cell" className="muted">
                {s.status === 'quoted' && s.impactPct !== null ? `${s.impactPct}%` : '—'}
              </span>
            </div>
          ))}
        </div>
      )}
      <p className="exit-meta">{formatSimAge(exit, cacheAgeSec, nowMs)}</p>
    </div>
  );
}

function HookPanel({
  hx,
  copied,
  onCopy,
}: {
  hx: HookXRay;
  copied: boolean;
  onCopy: (addr: string) => void;
}) {
  return (
    <details className="hook-panel">
      <summary>
        <span>Hook details · {hx.name}</span>
        <span className="pl" aria-hidden="true" />
      </summary>
      <div className="hook-body">
        <div className="hook-kv">
          <span>Address</span>
          <b>
            {hx.address ? (
              <span className="hook-addr">
                <code>{short(hx.address)}</code>
                <button type="button" className="hook-btn" onClick={() => onCopy(hx.address!)}>
                  {copied ? 'Copied ✓' : 'Copy'}
                </button>
                <a className="hook-link" href={EXPLORER_ADDR(hx.address)} target="_blank" rel="noopener noreferrer">
                  Explorer ↗
                </a>
              </span>
            ) : (
              'None'
            )}
          </b>
        </div>
        <div className="hook-kv">
          <span>Hook</span>
          <b>{hx.isCustom ? 'custom' : hx.name}</b>
        </div>
        <div className="hook-kv">
          <span>Dynamic fee</span>
          <b>{hx.dynamicFee ? 'yes' : 'no'}</b>
        </div>
        <div className="hook-kv">
          <span>Upgradeable</span>
          <b>{hx.upgradeable === true ? 'yes' : hx.upgradeable === false ? 'no' : 'unknown'}</b>
        </div>
        <div className="hook-kv">
          <span>Measured fee</span>
          <b>{hx.measuredSellFeePct !== null ? `${hx.measuredSellFeePct}%` : 'not simulated'}</b>
        </div>
        <div className="hook-kv">
          <span>LP lock</span>
          <b>{hx.lockSummary}</b>
        </div>
        <div className="hook-perms">
          <span className="hook-plabel">Permissions (what this hook can do)</span>
          {hx.permissions.length > 0 ? (
            <ul>
              {hx.permissions.map((p) => (
                <li key={p.name}>
                  <code>{p.name}</code>: {p.label}
                </li>
              ))}
            </ul>
          ) : (
            <p className="hook-none">No hook permissions active.</p>
          )}
        </div>
      </div>
    </details>
  );
}

function Ring({ score, band, partial, hasForcedHigh }: { score: number | null; band: ScanReport['band']; partial?: boolean; hasForcedHigh?: boolean }) {
  const [shown, setShown] = useState(0);
  const neutral = Boolean(partial && band === 'low' && !hasForcedHigh);
  const c = neutral ? COLOR.unknown : (band ? COLOR[band] : COLOR.unknown);
  useEffect(() => {
    if (score === null) return;
    const t0 = performance.now(); let raf = 0;
    const f = () => { const k = Math.min(1, (performance.now() - t0) / 1200); setShown(Math.round(score * (1 - Math.pow(1 - k, 3)))); if (k < 1) raf = requestAnimationFrame(f); };
    raf = requestAnimationFrame(f); return () => cancelAnimationFrame(raf);
  }, [score]);
  const offset = score === null ? RING : RING * (1 - score / 100);
  return (
    <div className="ring">
      <svg width="220" height="220" viewBox="0 0 260 260"><circle cx="130" cy="130" r="112" fill="none" stroke="#ffffff0d" strokeWidth="6" />
        <circle cx="130" cy="130" r="112" fill="none" stroke={c} strokeWidth="6" strokeLinecap="round" strokeDasharray={RING} strokeDashoffset={offset} style={{ transition: 'stroke-dashoffset 1.4s cubic-bezier(.22,1,.36,1)', filter: `drop-shadow(0 0 8px ${c}88)` }} /></svg>
      <div className="v"><div><b style={{ color: c }}>{score === null ? '—' : shown}</b>{partial && <span className="partial-tag">PARTIAL</span>}<small style={{ color: c }}>{band ? BAND_TEXT[band] : 'NO SCORE'}</small></div></div>
    </div>
  );
}

function Pending({ address, done, waitingSlot }: { address: string; done: Partial<Record<CheckResult['id'], CheckResult>>; waitingSlot?: boolean }) {
  return (
    <div className="card scanwait">
      <div className="rhead"><span>SCANNING · ELYSIUM</span><span>{short(address)}</span></div>
      <div className="checklist">
        {CHECK_IDS.map((id) => { const c = done[id]; return (
          <div key={id} className={'crow2' + (c ? ' in' : '')} style={{ ['--c' as string]: c ? COLOR[c.level] : COLOR.unknown }}>
            <i /><b>{NAME[id]}</b><span>{c ? c.value : 'reading…'}</span>
          </div>); })}
      </div>
      {waitingSlot && <p className="disc" role="status" style={{ textAlign: 'left', color: 'var(--c2)' }}>{RATE_LIMIT_WAIT_MESSAGE}</p>}
      <p className="disc" style={{ textAlign: 'left' }}>Reading Elysium directly. Usually takes 5–15 seconds (busy tokens can take longer).</p>
    </div>
  );
}

export default function ScanPage() {
  const { address: raw = '' } = useParams();
  const valid = isAddress(raw);
  const address = valid ? normalise(raw) : raw;
  const [report, setReport] = useState<ScanReport | null>(null);
  const [partial, setPartial] = useState<Partial<Record<CheckResult['id'], CheckResult>>>({});
  const [summary, setSummary] = useState<{ text: string; ai: boolean } | null>(null);
  const [copied, setCopied] = useState(false);
  const [hookCopied, setHookCopied] = useState(false);
  const [saving, setSaving] = useState(false);
  const [refreshingExit, setRefreshingExit] = useState(false);
  const [exitCacheAgeSec, setExitCacheAgeSec] = useState<number | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const { tier, launched, config } = useSession();
  const [serverOwn, setServerOwn] = useState(false);
  // Aletheia's own token is never scored, logged or summarised: it gets a facts page instead
  const own = serverOwn || (launched && valid && isOwnToken(address, config.token));
  const wl = useWatchlist(tierLimits(tier).watch);
  const cwl = useCreatorWatchlist();
  // one line under the buttons saying what the last button did (every button answers)
  const [note, setNote] = useState<{ text: string; link?: [string, string]; pick?: string } | null>(null);
  const [saved, setSaved] = useState(false);
  const [run, setRun] = useState(0);
  const [cachedAt, setCachedAt] = useState<string | null>(null);
  const [refreshingSaved, setRefreshingSaved] = useState(false);
  const [elapsedMs, setElapsedMs] = useState<number | null>(null);
  const [waitingSlot, setWaitingSlot] = useState(false);

  useEffect(() => { setServerOwn(false); }, [address]);
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 5_000);
    return () => window.clearInterval(id);
  }, []);
  useEffect(() => {
    if (own) document.title = 'Token Facts · Aletheia';
    else document.title = 'Report · Aletheia';
  }, [address, own, valid]);

  useEffect(() => {
    if (!valid || own) return;
    let alive = true;
    let unsubWs: (() => void) | null = null;
    const ctrl = new AbortController();
    const clickStart = Date.now();
    setReport(null); setPartial({}); setSummary(null); setCachedAt(null); setRefreshingSaved(false); setElapsedMs(null); setExitCacheAgeSec(null); setWaitingSlot(false);
    const work = scanServerFirst(address, {
      fresh: run > 0,
      signal: ctrl.signal,
      onCheck: (c) => alive && setPartial((p) => ({ ...p, [c.id]: c })),
      onWait: (w) => alive && setWaitingSlot(w),
    });
    work.then(({ report: r, cached: fromCache, stale, refreshing, ownToken }) => {
      if (!alive) return;
      if (ownToken) { setServerOwn(true); return; }
      if (!r) return;
      setElapsedMs(fromCache ? r.durationMs : Date.now() - clickStart);
      setReport(r);
      setNowMs(Date.now());
      if (fromCache) setCachedAt(r.scannedAt);
      if (!r.token) { document.title = 'Report · Aletheia'; return; }
      document.title = `$${r.token.symbol} · ${r.score ?? '—'} · Aletheia`;
      setSummary({ text: templateSummary(r), ai: false });
      if (r.score !== null && isReportComplete(r)) {
        api.summary(r).then((s) => { if (alive && 'text' in s) setSummary({ text: s.text, ai: true }); });
      }

      // H2: Show the saved report immediately and swap in the refreshed report once the shared background scan completes
      if (stale && refreshing) {
        setRefreshingSaved(true);
        let settled = false;
        const finishRefresh = (next: ScanReport | null | undefined) => {
          if (!alive || settled) return;
          settled = true;
          unsubWs?.();
          unsubWs = null;
          setRefreshingSaved(false);
          if (!next || !next.token || !isReportComplete(next)) return;
          radar().put(address, next);
          setReport(next);
          setCachedAt(null);
          setElapsedMs(Date.now() - clickStart);
          setNowMs(Date.now());
          document.title = `$${next.token.symbol} · ${next.score ?? '—'} · Aletheia`;
          if (next.reportHash !== r.reportHash) {
            setSummary({ text: templateSummary(next), ai: false });
            if (next.score !== null) {
              api.summary(next).then((s) => { if (alive && 'text' in s) setSummary({ text: s.text, ai: true }); });
            }
          }
        };
        unsubWs = engineWs.subscribe((ev) => {
          if (ev.type === 'scan' && ev.address.toLowerCase() === address.toLowerCase() && ev.report && isReportComplete(ev.report)) {
            finishRefresh(ev.report);
          }
        });
        api.waitRefresh(address, { signal: ctrl.signal }).then(
          (res) => finishRefresh(res?.report),
          () => finishRefresh(null),
        );
      }
    });
    return () => { alive = false; ctrl.abort(); unsubWs?.(); };
  }, [address, valid, run, own]);

  const copy = async () => {
    const url = location.origin + '/scan/' + address;
    if (await copyText(url)) { setCopied(true); setNote(null); setTimeout(() => setCopied(false), 1800); }
    else setNote({ text: 'Your browser blocked copying. Select the link and copy it yourself:', pick: url });
  };

  const copyHookAddr = async (addr: string) => {
    if (await copyText(addr)) { setHookCopied(true); setTimeout(() => setHookCopied(false), 1800); }
  };

  const refreshExit = async () => {
    if (!report?.token || refreshingExit) return;
    setRefreshingExit(true);
    try {
      const res = await api.refreshExit(report.token.address);
      if (res?.failed) {
        if (res.report) setReport(res.report);
        setExitCacheAgeSec(res.exitCacheAgeSec);
        setNowMs(Date.now());
        setNote({ text: res.message ?? `refresh failed, showing the result from ${res.exitCacheAgeSec} s ago` });
        return;
      }
      const next = res?.report ?? (await refreshExitOnReport(report));
      if (next) {
        const nextExitFailed = next.exit?.state === 'failed' || next.checks.some((c) => c.id === 'exit' && c.incomplete === true);
        if (!res && nextExitFailed && report.exit && report.exit.state !== 'failed') {
          const prevAt = report.exit.simulatedAt || Date.parse(report.scannedAt) || Date.now();
          const ageSec = Math.max(0, Math.floor((Date.now() - prevAt) / 1000));
          setNote({ text: `refresh failed, showing the result from ${ageSec} s ago` });
          return;
        }
        setReport(next);
        if (isReportComplete(next)) radar().put(report.token.address, next);
        setExitCacheAgeSec(res ? res.exitCacheAgeSec : 0);
        setNowMs(Date.now());
        if (next.token) {
          document.title = `$${next.token.symbol} · ${next.score ?? '—'} · Aletheia`;
          setSummary({ text: templateSummary(next), ai: false });
          if (next.score !== null && isReportComplete(next)) api.summary(next).then((s) => { if ('text' in s) setSummary({ text: s.text, ai: true }); });
        }
        setNote({
          text: res?.cached && res.exitCacheAgeSec > 0
            ? `Exit updated from shared 30 s cache (simulated ${res.exitCacheAgeSec}s ago).`
            : 'Exit simulation refreshed on chain.',
        });
      }
    } catch {
      setNote({ text: 'Could not refresh exit simulation right now. Try again in a moment.' });
    } finally {
      setRefreshingExit(false);
    }
  };

  const save = async () => {
    if (!report || saving) return;
    setSaving(true);
    try { await saveCard(report, location.host); setSaved(true); setNote(null); setTimeout(() => setSaved(false), 1800); }
    catch { setNote({ text: 'The card could not be drawn in this browser. Try another browser, or take a screenshot.' }); }
    setSaving(false);
  };

  const watching = valid && wl.has(address);
  const creatorAddr = report?.token?.creator ?? null;
  const watchingCreator = !!creatorAddr && cwl.has(creatorAddr);
  const toggleWatch = () => {
    if (!report?.token) return;
    const sym = '$' + report.token.symbol;
    if (watching) { wl.remove(address); setNote({ text: sym + ' was removed from your watchlist.' }); return; }
    const initPoint = isReportComplete(report)
      ? { at: Date.now(), score: report.score, band: report.band, scoreVersion: report.scoreVersion ?? null }
      : undefined;
    const r = wl.add(report.token.address, report.token.symbol, initPoint);
    setNote(r === 'full'
      ? { text: 'Your watchlist is full (' + wl.slots + ' tokens). Remove one first.', link: ['/live#wlCard', 'Open watchlist →'] }
      : { text: sym + ' was added to your watchlist on this device.', link: ['/live#wlCard', 'Open watchlist →'] });
  };
  const toggleWatchCreator = () => {
    if (!creatorAddr) return;
    if (watchingCreator) {
      cwl.remove(creatorAddr);
      setNote({ text: `Stopped watching creator ${short(creatorAddr)}.` });
      return;
    }
    const r = cwl.add(creatorAddr, report?.token?.symbol);
    setNote(r === 'full'
      ? { text: `Creator watchlist is full (${cwl.max} creators). Remove one first.` }
      : { text: `Watching creator ${short(creatorAddr)} on this device. You will be alerted when they launch again.` });
  };

  let body;
  if (own) body = <TokenFacts address={address} />;
  else if (!valid) body = <div className="card msg"><h3>That is not a valid Elysium address</h3><p>An address starts with 0x and has 40 more characters.</p></div>;
  else if (!report) body = <Pending address={address} done={partial} waitingSlot={waitingSlot} />;
  else if (report.error) body = <div className="card msg"><h3>Elysium is not answering right now</h3><p>The public RPC is busy or down. Nothing was scored.</p><div className="ractions"><button className="btn" onClick={() => setRun((n) => n + 1)}>Try again</button></div></div>;
  else if (!report.token) body = <div className="card msg"><h3>This address is not a token on Elysium</h3><p>It has no token contract. If it is a wallet, you can see which of its Elysium tokens carry risk.</p><div className="ractions"><Link className="btn" to={'/live?wallet=' + address + '#walletCard'}>Check this wallet →</Link></div></div>;
  else {
    const t = report.token, lp = t.launchpad ? LAUNCHPADS[t.launchpad].name : null;
    const fhs = forcedHighList(report);
    const partialScan = !isReportComplete(report);
    const neutralLow = partialScan && report.band === 'low' && fhs.length === 0;
    body = (
      <>
        <div className="report">
          <div className="card in" id="rep">
            <div className="rhead"><span>REPORT · {cachedAt ? 'SAVED SCAN' : 'JUST NOW'}{summary?.ai ? ' · AI SUMMARY' : ''}</span><span>{(lp ?? 'NO LAUNCHPAD').toUpperCase()} · ELYSIUM</span></div>
            <div className="tkr"><div className="av">{t.symbol.slice(0, 1).toUpperCase()}</div><div><h4>${t.symbol}</h4><small>{short(t.address)}{t.createdBlock ? ` · created at block ${t.createdBlock.toLocaleString('en-US')}` : ''}</small></div></div>
            <p className="ai">{summary?.text ?? ''}</p>
            <div className="bars">
              {report.checks.map((c) => {
                const pts = c.level === 'unknown' ? 0 : SCORE.points[c.level];
                return <div key={c.id} className="bar" style={{ ['--bc' as string]: COLOR[c.level] }}><span>{NAME[c.id]}</span><div className="t"><i style={{ width: pts + '%', background: COLOR[c.level] }} /></div><b style={{ color: COLOR[c.level] }}>{c.level === 'unknown' ? '—' : pts}</b></div>;
              })}
            </div>
            <div className="ractions"><button className="btn ghost" type="button" onClick={copy}>{copied ? 'Link copied ✓' : 'Copy link'}</button><button className="btn ghost" type="button" onClick={save} disabled={saving}>{saving ? 'Saving…' : saved ? 'Card saved ✓' : 'Save card'}</button><button className={'btn ghost watchbtn' + (watching ? ' on' : '')} type="button" onClick={toggleWatch} aria-pressed={watching} title={watching ? 'Remove from your watchlist' : 'Add to your watchlist'}>{watching ? '★ Watching' : '☆ Watch'}</button>{creatorAddr && <button className={'btn ghost watchbtn' + (watchingCreator ? ' on' : '')} type="button" onClick={toggleWatchCreator} aria-pressed={watchingCreator} title="Alert on this device when this creator launches again">{watchingCreator ? '★ Creator' : '☆ Watch creator'}</button>}<button className="btn ghost" type="button" onClick={() => setRun((n) => n + 1)}>Rescan</button><Link className="btn" to={'/intel?t=' + address + '&tab=ask'}>Ask about it →</Link></div>
            {note && <p className="actnote" role="status">{note.text}{note.pick && <input className="pickurl" readOnly value={note.pick} onFocus={(e) => e.currentTarget.select()} />} {note.link && <Link to={note.link[0]}>{note.link[1]}</Link>}</p>}
            {cachedAt && (
              <p className="disc" role={refreshingSaved ? 'status' : undefined} style={{ textAlign: 'left' }}>
                {refreshingSaved
                  ? `Saved scan from ${new Date(cachedAt).toLocaleTimeString()}. Reading the chain again…`
                  : `Saved scan from ${new Date(cachedAt).toLocaleTimeString()}. Rescan to read the chain again.`}
              </p>
            )}
          </div>
          <div className="card gauge in">
            <div className="rhead"><span>RISK SCORE</span><span>0 SAFE · 100 DANGER</span></div>
            <Ring score={report.score} band={report.band} partial={partialScan} hasForcedHigh={fhs.length > 0} />
            {partialScan && <p className="partial-note">Some checks could not be read. Rescan in a moment.</p>}
            {report.score === null && <p className="nodata">Not enough data</p>}
            {fhs.map((fh) => (
              <p key={fh.code} className="forced-high" style={{ fontSize: 12, color: COLOR.high, textAlign: 'center', margin: '6px 0 2px', fontWeight: 600 }}>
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
            {report.score !== null && (() => {
              const reasons = (report.why && report.why.length ? report.why : whyScore(report.checks)).slice(0, 2);
              return reasons.length > 0 ? <p className="whyline" style={{ fontSize: 12, color: 'var(--dim)', textAlign: 'center', margin: '6px 0 10px' }}>Mostly: {reasons.join(' · ')}</p> : null;
            })()}
            <div className="verdicts">{(['low', 'caution', 'high'] as const).map((b) => {
              const vc = neutralLow && b === 'low' ? COLOR.unknown : COLOR[b];
              return <span key={b} className={'vd' + (report.band === b ? ' on' : '')} style={report.band === b ? { color: vc, borderColor: vc + '66', background: vc + '12' } : undefined}>{b.toUpperCase()}</span>;
            })}</div>
            <p className="disc">A score is a signal, not a guarantee.<br />Not financial advice. Always do your own research.</p>
          </div>
        </div>
        <TokenTimeline address={t.address} createdAtTs={t.createdAtTs ?? null} />
        <FirstBuyers address={t.address} />
        <div className="evidence">
          {report.checks.map((c) => (
            <div key={c.id} className="card ev" style={{ ['--c' as string]: COLOR[c.level] }}>
              <div className="evh">
                <b>{NAME[c.id]}</b>
                <div className="evh-r">
                  {c.id === 'exit' && (
                    <button
                      type="button"
                      className="ev-refresh"
                      onClick={refreshExit}
                      disabled={refreshingExit}
                    >
                      {refreshingExit ? 'Refreshing…' : 'Refresh Exit'}
                    </button>
                  )}
                  <span className="bchip"><i />{c.level === 'unknown' ? 'UNKNOWN' : c.level.toUpperCase()}</span>
                </div>
              </div>
              <p className="evv">{c.value}</p>
              {c.id === 'exit' && report.exit && (
                <ExitDetail exit={report.exit} cacheAgeSec={exitCacheAgeSec} nowMs={nowMs} />
              )}
              {c.evidence.length > 0 && <ul>{c.evidence.map((e, i) => <li key={i}>{e}</li>)}</ul>}
              {c.id === 'creator' && t.creator && (
                <>
                  <p className="ev-creator-row">
                    Creator wallet:{' '}
                    <Link to={`/wallet/${t.creator.toLowerCase()}`} className="wlink">
                      {short(t.creator)}
                    </Link>{' '}
                    <a
                      href={EXPLORER_ADDR(t.creator)}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="tl-tx"
                      aria-label={`View creator ${short(t.creator)} on Elysium explorer`}
                    >
                      Explorer ↗
                    </a>
                  </p>
                  <CreatorOperatorLine creator={t.creator} createdBlock={t.createdBlock} />
                </>
              )}
              {c.id === 'contract' && report.hookXRay && (
                <HookPanel hx={report.hookXRay} copied={hookCopied} onCopy={copyHookAddr} />
              )}
            </div>
          ))}
          <div className="card ev raw">
            <div className="evh"><b>Raw data</b></div>
            <ul>
              <li>Token: {t.address}</li>
              <li>Launchpad: {lp ?? 'not launched through Montra, Ascend or Eleos'}</li>
              {t.createdBlock && <li>Pool created at block {t.createdBlock.toLocaleString('en-US')}</li>}
              {t.creator && (
                <li>
                  Creator:{' '}
                  <Link to={`/wallet/${t.creator.toLowerCase()}`} className="wlink">
                    {t.creator}
                  </Link>{' '}
                  <a
                    href={EXPLORER_ADDR(t.creator)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="tl-tx"
                    aria-label={`View creator ${short(t.creator)} on Elysium explorer`}
                  >
                    Explorer ↗
                  </a>
                </li>
              )}
              {report.readAtBlock && <li>Read at block {report.readAtBlock.toLocaleString('en-US')}</li>}
              <li>Scanned in {((elapsedMs ?? report.durationMs) / 1000).toFixed(1)} s, {new Date(report.scannedAt).toUTCString()}</li>
            </ul>
          </div>
        </div>
      </>
    );
  }

  return (
    <section className="scanpage"><div className="wrap">
      <div className="kicker"><Link to="/">← NEW SCAN</Link></div>
      {body}
    </div></section>
  );
}
