import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { scanToken } from '../scan/scanToken';
import { templateSummary } from '../scan/template';
import { api } from '../api/client';
import { radar } from '../scan/radar';
import { isAddress, isOwnToken, normalise, short } from '../lib/address';
import { LAUNCHPADS } from '../chain/launchpads';
import { CHECK_IDS, type CheckResult, type ScanReport, type Level } from '../lib/types';
import { SCORE } from '../scan/config';
import { whyScore, isReportComplete } from '../scan/score';
import { saveCard } from '../card/renderCard';
import { copyText } from '../components/copy';
import { TokenFacts } from '../components/TokenFacts';
import { useWatchlist, useCreatorWatchlist } from '../watch/watchlist';
import { useSession } from '../wallet/session';
import { tierLimits } from '../wallet/tier';

const NAME: Record<CheckResult['id'], string> = { creator: 'Creator', holders: 'Holders', liquidity: 'Liquidity', contract: 'Contract', socials: 'Socials' };
const COLOR: Record<Level, string> = { low: '#6ef3a5', caution: '#ffc96b', high: '#ff6b6b', unknown: '#8a8984' };
const BAND_TEXT = { low: 'LOW RISK', caution: 'CAUTION', high: 'HIGH RISK' } as const;
const RING = 704; // circumference of the r=112 gauge ring

function Ring({ score, band }: { score: number | null; band: ScanReport['band'] }) {
  const [shown, setShown] = useState(0);
  const c = band ? COLOR[band] : COLOR.unknown;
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
      <div className="v"><div><b style={{ color: c }}>{score === null ? '—' : shown}</b><small style={{ color: c }}>{band ? BAND_TEXT[band] : 'NO SCORE'}</small></div></div>
    </div>
  );
}

function Pending({ address, done }: { address: string; done: Partial<Record<CheckResult['id'], CheckResult>> }) {
  return (
    <div className="card scanwait">
      <div className="rhead"><span>SCANNING · ELYSIUM</span><span>{short(address)}</span></div>
      <div className="checklist">
        {CHECK_IDS.map((id) => { const c = done[id]; return (
          <div key={id} className={'crow2' + (c ? ' in' : '')} style={{ ['--c' as string]: c ? COLOR[c.level] : COLOR.unknown }}>
            <i /><b>{NAME[id]}</b><span>{c ? c.value : 'reading…'}</span>
          </div>); })}
      </div>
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
  const [saving, setSaving] = useState(false);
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
  const [elapsedMs, setElapsedMs] = useState<number | null>(null);

  useEffect(() => { setServerOwn(false); }, [address]);
  useEffect(() => {
    if (own) document.title = 'Token Facts · Aletheia';
    else document.title = 'Report · Aletheia';
  }, [address, own, valid]);

  useEffect(() => {
    if (!valid || own) return;
    let alive = true;
    const ctrl = new AbortController();
    const clickStart = Date.now();
    setReport(null); setPartial({}); setSummary(null); setCachedAt(null); setElapsedMs(null);
    const cached = run === 0 ? radar().get(address) : undefined;
    const work = cached
      ? Promise.resolve({ report: cached as ScanReport | null, fromCache: true, ownToken: false })
      : api.scan(address, { fresh: run > 0, signal: ctrl.signal }).then((res) => {
          if (res?.ownToken) return { report: null, fromCache: false, ownToken: true };
          if (res?.report && isReportComplete(res.report)) return { report: res.report, fromCache: !!res.cached, ownToken: false };
          return scanToken(address, { onCheck: (c) => alive && setPartial((p) => ({ ...p, [c.id]: c })) }).then((r) => ({ report: r, fromCache: false, ownToken: false }));
        });
    work.then(({ report: r, fromCache, ownToken }) => {
      if (!alive) return;
      if (ownToken) { setServerOwn(true); return; }
      if (!r) return;
      setElapsedMs(fromCache ? r.durationMs : Date.now() - clickStart);
      setReport(r);
      if (fromCache) setCachedAt(r.scannedAt); else radar().put(address, r);
      if (!r.token) { document.title = 'Report · Aletheia'; return; }
      document.title = `$${r.token.symbol} · ${r.score ?? '—'} · Aletheia`;
      setSummary({ text: templateSummary(r), ai: false });
      if (r.score !== null) api.summary(r).then((s) => { if (alive && 'text' in s) setSummary({ text: s.text, ai: true }); });
    });
    return () => { alive = false; ctrl.abort(); };
  }, [address, valid, run, own]);

  const copy = async () => {
    const url = location.origin + '/scan/' + address;
    if (await copyText(url)) { setCopied(true); setNote(null); setTimeout(() => setCopied(false), 1800); }
    else setNote({ text: 'Your browser blocked copying. Select the link and copy it yourself:', pick: url });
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
    const r = wl.add(report.token.address, report.token.symbol, { at: Date.now(), score: report.score, band: report.band });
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
  else if (!report) body = <Pending address={address} done={partial} />;
  else if (report.error) body = <div className="card msg"><h3>Elysium is not answering right now</h3><p>The public RPC is busy or down. Nothing was scored.</p><div className="ractions"><button className="btn" onClick={() => setRun((n) => n + 1)}>Try again</button></div></div>;
  else if (!report.token) body = <div className="card msg"><h3>This address is not a token on Elysium</h3><p>It has no token contract. If it is a wallet, you can see which of its Elysium tokens carry risk.</p><div className="ractions"><Link className="btn" to={'/live?wallet=' + address + '#walletCard'}>Check this wallet →</Link></div></div>;
  else {
    const t = report.token, lp = t.launchpad ? LAUNCHPADS[t.launchpad].name : null;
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
            {cachedAt && <p className="disc" style={{ textAlign: 'left' }}>Saved scan from {new Date(cachedAt).toLocaleTimeString()}. Rescan to read the chain again.</p>}
          </div>
          <div className="card gauge in">
            <div className="rhead"><span>RISK SCORE</span><span>0 SAFE · 100 DANGER</span></div>
            <Ring score={report.score} band={report.band} />
            {report.score === null && <p className="nodata">Not enough data</p>}
            {report.forcedHigh && <p className="forced-high" style={{ fontSize: 12, color: COLOR.high, textAlign: 'center', margin: '6px 0 4px', fontWeight: 600 }}>Forced HIGH: {report.forcedHigh.reason}</p>}
            {report.score !== null && (() => {
              const reasons = (report.why && report.why.length ? report.why : whyScore(report.checks)).slice(0, 2);
              return reasons.length > 0 ? <p className="whyline" style={{ fontSize: 12, color: 'var(--dim)', textAlign: 'center', margin: '6px 0 10px' }}>Mostly: {reasons.join(' · ')}</p> : null;
            })()}
            <div className="verdicts">{(['low', 'caution', 'high'] as const).map((b) => <span key={b} className={'vd' + (report.band === b ? ' on' : '')} style={report.band === b ? { color: COLOR[b], borderColor: COLOR[b] + '66', background: COLOR[b] + '12' } : undefined}>{b.toUpperCase()}</span>)}</div>
            <p className="disc">A score is a signal, not a guarantee.<br />Not financial advice. Always do your own research.</p>
          </div>
        </div>
        <div className="evidence">
          {report.checks.map((c) => (
            <div key={c.id} className="card ev" style={{ ['--c' as string]: COLOR[c.level] }}>
              <div className="evh"><b>{NAME[c.id]}</b><span className="bchip"><i />{c.level === 'unknown' ? 'UNKNOWN' : c.level.toUpperCase()}</span></div>
              <p className="evv">{c.value}</p>
              {c.evidence.length > 0 && <ul>{c.evidence.map((e, i) => <li key={i}>{e}</li>)}</ul>}
            </div>
          ))}
          <div className="card ev raw">
            <div className="evh"><b>Raw data</b></div>
            <ul>
              <li>Token: {t.address}</li>
              <li>Launchpad: {lp ?? 'not launched through Montra, Ascend or Eleos'}</li>
              {t.createdBlock && <li>Pool created at block {t.createdBlock.toLocaleString('en-US')}</li>}
              {t.creator && <li>Creator: {t.creator}</li>}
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
