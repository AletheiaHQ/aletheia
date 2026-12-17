import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { ScanBox } from '../components/ScanBox';
import { AskPane } from '../components/AskPane';
import { TokenFacts } from '../components/TokenFacts';
import { api } from '../api/client';
import { scanServerFirst, RATE_LIMIT_WAIT_MESSAGE } from '../scan/serverFirst';
import { isReportComplete, forcedHighList } from '../scan/score';
import { radar } from '../scan/radar';
import { creatorDossier, type Dossier } from '../intel/dossier';
import { holderGraph, BOX } from '../intel/holderMap';
import { compareReports } from '../intel/compare';
import { rpc, blockNumber } from '../chain/rpc';
import { LAUNCHPADS } from '../chain/launchpads';
import { short, isAddress, isOwnToken, normalise } from '../lib/address';
import { usd, CREATOR } from '../scan/config';
import type { HoldersResult } from '../scan/checks/holders';
import type { Level, ScanReport } from '../lib/types';
import { useSession } from '../wallet/session';
import { tierLimits } from '../wallet/tier';
import { useCreatorWatchlist } from '../watch/watchlist';

/** Tool limits follow the visitor's tier; everyone is a Scout before launch. */
function useLimits() {
  const l = tierLimits(useSession().tier);
  return { dossier: l.dossier === 'full' ? CREATOR.maxHistory : l.dossier, mapDepth: l.mapTop };
}
const COLOR: Record<Level, string> = { low: '#6ef3a5', caution: '#ffc96b', high: '#ff6b6b', unknown: '#8a8984' };
const GROUP_COLOR = { pool: '#6ef3a5', cluster: '#ffc96b', fedByCreator: '#ff6b6b', other: '#f3f2ee' } as const;
const BAND = { low: 'LOW RISK', caution: 'CAUTION', high: 'HIGH RISK' } as const;
const ago = (ts: number) => { const s = Date.now() / 1000 - ts; return s < 3600 ? Math.max(1, Math.round(s / 60)) + ' min ago' : s < 86400 ? Math.round(s / 3600) + ' h ago' : Math.round(s / 86400) + ' days ago'; };

/** H4: Accurate dossier count line reflecting the real number of launches found/shown. */
export function dossierCountLine(shown: number, totalFound?: number): string {
  const total = typeof totalFound === 'number' && totalFound > 0 ? totalFound : shown;
  if (total > shown) return `Showing ${shown} of ${total} launches by this wallet, newest first.`;
  if (shown <= 1) return 'This is the only launch by this wallet.';
  return `Shows all ${shown} launches by this wallet.`;
}

function useReport(address: string | null): [ScanReport | 'own' | null, (r: ScanReport) => void, boolean] {
  const [r, setR] = useState<ScanReport | 'own' | null>(null);
  const [waiting, setWaiting] = useState(false);
  useEffect(() => {
    let alive = true;
    const ctrl = new AbortController();
    setR(null);
    setWaiting(false);
    if (address) {
      scanServerFirst(address, { signal: ctrl.signal, onWait: (w) => alive && setWaiting(w) }).then((res) => {
        if (!alive) return;
        if (res.ownToken) { setR('own'); return; }
        if (res.report) setR(res.report);
        if (res.stale && res.refreshing) {
          api.waitRefresh(address, { signal: ctrl.signal }).then((upd) => {
            if (alive && upd?.report?.token && isReportComplete(upd.report)) {
              radar().put(address, upd.report);
              setR(upd.report);
            }
          }).catch(() => {});
        }
      });
    }
    return () => { alive = false; ctrl.abort(); };
  }, [address]);
  return [r, (next: ScanReport) => { if (next.token && isReportComplete(next)) radar().put(next.token.address, next); setR(next); }, waiting];
}

function DossierPane({ report }: { report: ScanReport }) {
  const LIMITS = useLimits();
  const cwl = useCreatorWatchlist();
  const [d, setD] = useState<Dossier | null | 'none' | 'error'>(null);
  const t = report.token!;
  useEffect(() => {
    let alive = true; setD(null);
    (async () => {
      const head = await blockNumber();
      const b = await rpc<{ timestamp: string }>('eth_getBlockByNumber', ['0x' + head.toString(16), false]);
      return creatorDossier(t, LIMITS.dossier, head, parseInt(b.timestamp, 16));
    })().then((x) => alive && setD(x ?? 'none')).catch(() => alive && setD('error'));
    return () => { alive = false; };
  }, [t.address, LIMITS.dossier]);
  if (d === null) return <p className="intel-wait">Reading every launch by this creator…</p>;
  if (d === 'error') return <p className="intel-wait">Elysium is not answering right now. Try again in a moment.</p>;
  if (d === 'none') return <p className="intel-wait">This token was not launched through Montra, Ascend or Eleos, so its creator's history cannot be read.</p>;
  const OUT = { died: ['high', 'DIED'], live: ['low', 'TRADING'], 'no pool': ['high', 'NO POOL'], unknown: ['', 'NO DATA'] } as const;
  return (
    <div className="dos">
      <div>
        <div className="dhead"><div className="ident-box">{(t.creator ?? '0x').slice(2, 4).toUpperCase()}</div><div><h4>{t.creator ? short(t.creator) : '—'}</h4><small>Creator of ${t.symbol} · {t.launchpad ? LAUNCHPADS[t.launchpad].name : 'Elysium'}</small></div></div>
        {d.labels.length > 0 && <div className="dtags">{d.labels.map((l) => <span key={l} className={'dtag' + (l === 'FIRST LAUNCH' ? ' y' : '')}>{l}</span>)}</div>}
        <div className="dstats">
          <div><b>{d.counts.total}</b><span>LAUNCHES SHOWN</span></div>
          <div><b style={{ color: 'var(--c1)' }}>{d.counts.died}</b><span>DIED</span></div>
          <div><b style={{ color: 'var(--c3)' }}>{d.counts.live}</b><span>STILL TRADING</span></div>
          <div><b style={{ color: 'var(--faint)' }}>{d.counts.unknown}</b><span>NO DATA</span></div>
        </div>
        <p className="pattern"><b>Pattern.</b> {d.pattern}</p>
        <p className="lim">{dossierCountLine(d.counts.total, d.totalFound)}</p>
        {t.creator && (
          <div style={{ marginTop: 10 }}>
            <button
              type="button"
              className={'btn ghost watchbtn' + (cwl.has(t.creator) ? ' on' : '')}
              onClick={() => (cwl.has(t.creator!) ? cwl.remove(t.creator!) : cwl.add(t.creator!, t.symbol))}
            >
              {cwl.has(t.creator) ? '★ Watching creator' : '☆ Watch creator'}
            </button>
          </div>
        )}
      </div>
      <div className="tl">
        <div className="tlr hd"><span>TOKEN</span><span>PAD</span><span>LIQUIDITY</span><span style={{ textAlign: 'right' }}>OUTCOME</span></div>
        {d.launches.map((l) => (
          <Link key={l.token} to={'/scan/' + l.token} className={'tlr in' + (l.token === t.address.toLowerCase() ? ' cur' : '')}>
            <b>${l.symbol}<small>{ago(l.timestamp)}</small></b><span>{l.launchpad ? LAUNCHPADS[l.launchpad].name.toUpperCase() : 'ELYSIUM'}</span>
            <span>{typeof l.liquidityUsd === 'number' ? usd(l.liquidityUsd) : '—'}</span>
            <span style={{ justifySelf: 'end' }}><span className={'bchip ' + OUT[l.outcome][0]}><i />{l.token === t.address.toLowerCase() ? 'THIS · ' : ''}{OUT[l.outcome][1]}</span></span>
          </Link>
        ))}
      </div>
    </div>
  );
}

function MapPane({ report }: { report: ScanReport }) {
  const LIMITS = useLimits();
  const h = report.checks.find((c) => c.id === 'holders') as HoldersResult | undefined;
  const g = useMemo(() => (h?.holders ? holderGraph(h.holders, { firstBlockBuyers: h.firstBlockBuyers ?? [], fromCreator: h.fromCreator ?? [], poolShare: h.poolShare ?? 0, creator: report.token?.creator ?? null }, LIMITS.mapDepth) : null), [h, report.token, LIMITS.mapDepth]);
  const [tip, setTip] = useState<string | null>(null);
  if (!h || !g) return <p className="intel-wait">The holder list could not be read for this token ({h?.value ?? 'no data'}).</p>;
  if (!g.nodes.length) return <p className="intel-wait">Every token sits in the pool or burn addresses; no wallet holds any.</p>;
  const pos = new Map(g.nodes.map((n) => [n.id, n]));
  return (
    <div className="hmap">
      <div className="mapw in">
        <svg viewBox={`0 0 ${BOX.w} ${BOX.h}`}>
          {g.edges.map(([a, b]) => { const p = pos.get(a)!, q = pos.get(b)!; return <line key={a + b} className="lk" x1={p.x} y1={p.y} x2={q.x} y2={q.y} stroke={GROUP_COLOR.cluster} />; })}
          {g.nodes.map((n) => {
            const label = n.id === 'pool' ? `Pool · ${(n.share * 100).toFixed(1)}%` : `${n.label ?? short(n.id)} · ${(n.share * 100).toFixed(2)}%`;
            return (
              <g key={n.id} className="nd" tabIndex={0} role="button" aria-label={label} transform={`translate(${n.x} ${n.y})`} onPointerEnter={() => setTip(label)} onPointerLeave={() => setTip(null)} onFocus={() => setTip(label)} onBlur={() => setTip(null)}>
                <circle className="b" r={n.r} fill={GROUP_COLOR[n.group]} fillOpacity={n.group === 'other' ? .06 : .14} stroke={GROUP_COLOR[n.group]} strokeOpacity={n.group === 'other' ? .35 : .8} strokeWidth={1.2} />
                {n.r >= 20 && <text textAnchor="middle" dy={n.id === 'pool' ? -2 : 4} fill={n.group === 'other' ? '#f3f2ee99' : GROUP_COLOR[n.group]} style={{ font: '500 11px JetBrains Mono' }}>{(n.share * 100).toFixed(n.share < .1 ? 1 : 0)}%</text>}
                {n.id === 'pool' && <text textAnchor="middle" dy={12} fill={GROUP_COLOR.pool} style={{ font: '500 9.5px JetBrains Mono', letterSpacing: '.12em' }}>POOL</text>}
              </g>
            );
          })}
        </svg>
        {tip && <div className="maptip">{tip}</div>}
      </div>
      <div className="side">
        <h5>WHAT THE MAP SHOWS</h5>
        {g.findings.map((f, i) => <div key={i} className="find" style={{ ['--c' as string]: i === g.findings.length - 1 ? '#f3f2ee' : f.startsWith('Pool') ? GROUP_COLOR.pool : f.includes('creator') ? GROUP_COLOR.fedByCreator : GROUP_COLOR.cluster }}><i /><div><b>{f}</b></div></div>)}
        {(h.poolShare ?? 0) >= 0.99 && <p className="lim" style={{ color: 'var(--c2)' }}>Pool holds {(h.poolShare! * 100).toFixed(2)}% of supply; wallets outside the pool hold dust (&lt;1% combined).</p>}
        <p className="lim">Top {LIMITS.mapDepth} wallets. Wallets that bought in the launch block are linked; wallets that got tokens straight from the creator are red. Funding links between wallets are not traced.</p>
      </div>
    </div>
  );
}

function ComparePane({ a }: { a: ScanReport }) {
  const { launched, config } = useSession();
  const [other, setOther] = useState<string | null>(null);
  const otherOwn = launched && !!other && isOwnToken(other, config.token);
  const [bRaw, , waitingB] = useReport(otherOwn ? null : other);
  const b = bRaw === 'own' ? null : bRaw;
  const isOwnOther = otherOwn || bRaw === 'own';
  const c = useMemo(() => (b?.token ? compareReports([a, b]) : null), [a, b]);
  return (
    <div>
      <div className="cmp-pick"><ScanBox onSubmit={setOther} placeholder="Second token address to compare" /></div>
      {!other && <p className="intel-wait">Paste a second token to put the two side by side.</p>}
      {isOwnOther && <p className="intel-wait">Aletheia doesn&apos;t grade or compare its own token.</p>}
      {other && !isOwnOther && !b && <p className="intel-wait">{waitingB ? RATE_LIMIT_WAIT_MESSAGE : 'Scanning the second token…'}</p>}
      {b && !b.token && <p className="intel-wait">{b.error ? 'Elysium is not answering right now.' : 'That address is not a token on Elysium.'}</p>}
      {b?.token && c && (
        <div className="cmp">
          <div className="chd">
            {[a, b].map((r, i) => {
              const part = !isReportComplete(r);
              const fhs = forcedHighList(r);
              const col = part && r.band === 'low' && fhs.length === 0 ? COLOR.unknown : (r.band ? COLOR[r.band] : COLOR.unknown);
              const bandTxt = part
                ? (r.band && r.band !== 'low' ? `PARTIAL · ${BAND[r.band]}` : 'PARTIAL')
                : (r.band ? BAND[r.band] : 'NO SCORE');
              return (
                <div key={i} className={'sd' + (i ? ' rt' : '')}>
                  <span className="big2" style={{ color: col }}>{r.score ?? '—'}</span>
                  <div><h4>${r.token!.symbol}</h4><small>{bandTxt} · {r.token!.launchpad ? LAUNCHPADS[r.token!.launchpad].name.toUpperCase() : 'ELYSIUM'}</small>{fhs.map((fh) => <small key={fh.code} style={{ display: 'block', color: COLOR.high }}>Forced HIGH: {fh.reason}</small>)}</div>
                </div>
              );
            }).reduce((acc: JSX.Element[], el, i) => (i ? [...acc, <div key="vs" className="vs">vs</div>, el] : [el]), [])}
          </div>
          {c.rows.map((row) => (
            <div key={row.check} className="crow">
              {row.cells.map((cell, i) => {
                const w = cell.level === 'unknown' ? 0 : { low: 10, caution: 50, high: 90 }[cell.level];
                const cv = <div key={i} className={'cv' + (i ? ' rt' : '')} style={{ ['--c' as string]: COLOR[cell.level] }}><span>{cell.value}</span><div className="bt"><i style={{ width: w + '%' }} /></div></div>;
                return i === 0 ? [cv, <div key="m" className="m">{row.check === 'contract' ? 'CONTRACT + HOOK' : row.check === 'live' ? 'LIVE BEHAVIOUR' : row.check.toUpperCase()}</div>] : cv;
              })}
            </div>
          ))}
          <p className="cfoot" style={c.versionMismatch ? { color: 'var(--c2)' } : undefined}><b>{c.sentence}</b></p>
        </div>
      )}
    </div>
  );
}

export default function IntelPage() {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const { launched, config } = useSession();
  const q = params.get('t');
  const address = q && isAddress(q) ? normalise(q) : null;
  const own = launched && !!address && isOwnToken(address, config.token);
  const [rawReport, setUpdatedReport, waitingReport] = useReport(own ? null : address);
  const isOwn = own || rawReport === 'own';
  const report = rawReport === 'own' ? null : rawReport;
  type Tab = 'ask' | 'dossier' | 'map' | 'compare';
  const want = params.get('tab') as Tab | null;
  const validTab = (t: string | null): Tab => (t && ['ask', 'dossier', 'map', 'compare'].includes(t) ? (t as Tab) : 'ask');
  const [tab, setTab] = useState<Tab>(validTab(want));
  useEffect(() => { if (want) setTab(validTab(want)); }, [want]);
  const tablistRef = useRef<HTMLDivElement>(null);
  // H6: Scroll only the horizontal tab bar so the active tab is fully visible at 375 px without moving the page
  useEffect(() => {
    const bar = tablistRef.current;
    if (!bar) return;
    let alive = true;
    const scrollToActive = () => {
      if (!alive) return;
      const active = bar.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
      if (!active) return;
      const pad = 8;
      const left = active.offsetLeft;
      const right = left + active.offsetWidth;
      if (left - pad < bar.scrollLeft) {
        bar.scrollLeft = Math.max(0, left - pad);
      } else if (right + pad > bar.scrollLeft + bar.clientWidth) {
        bar.scrollLeft = right + pad - bar.clientWidth;
      }
    };
    scrollToActive();
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(scrollToActive) : 0;
    document.fonts?.ready.then(scrollToActive).catch(() => {});
    return () => {
      alive = false;
      if (raf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf);
    };
  }, [tab, address, isOwn]);
  const tabs = [['ask', 'Ask Aletheia'], ['dossier', 'Creator dossier'], ['map', 'Holder map'], ['compare', 'Compare']] as const;
  return (
    <section className="intelpage"><div className="wrap">
      <div className="shead"><div><div className="kicker">INTEL</div><h2>Ask it anything. <em>See every link.</em></h2></div><p className="sub2">Ask the AI about a token, open its creator's history, map who holds it, or put two tokens side by side.</p></div>
      <div className="intel-pick"><ScanBox onSubmit={(a) => navigate('/intel?t=' + a)} placeholder="Token address or DexScreener link" /></div>
      {isOwn && address && <TokenFacts address={address} />}
      {!isOwn && address && (
        <>
          <div className="tabs" role="tablist" ref={tablistRef}>
            {tabs.map(([k, label]) => <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? 'on' : ''} onClick={() => { setTab(k); const p = new URLSearchParams(params); p.set('tab', k); setParams(p, { replace: true }); }}>{label}</button>)}
          </div>
          <div className="card ipanel in">
            <div className="ipane on">
              {!report && <p className="intel-wait">{waitingReport ? RATE_LIMIT_WAIT_MESSAGE : `Scanning ${short(address)}…`}</p>}
              {report && !report.token && <p className="intel-wait">{report.error ? 'Elysium is not answering right now. Try again in a moment.' : 'This address is not a token on Elysium.'}</p>}
              {report?.token && (
                <>
                  <div className="ctx"><b>${report.token.symbol}</b><span>{short(report.token.address)} · {report.token.launchpad ? LAUNCHPADS[report.token.launchpad].name.toUpperCase() : 'ELYSIUM'}{forcedHighList(report).length ? ` · Forced HIGH: ${forcedHighList(report).map((f) => f.reason).join('; ')}` : ''}</span>
                    <Link className="sp" to={'/scan/' + report.token.address}>{(() => {
                      const part = !isReportComplete(report);
                      const cls = part && report.band === 'low' && forcedHighList(report).length === 0 ? '' : (report.band ?? '');
                      const lbl = part ? 'PARTIAL' : (report.band ? BAND[report.band] : 'NO SCORE');
                      return <span className={'bchip ' + cls}><i />{report.score ?? '—'} · {lbl}</span>;
                    })()}</Link></div>
                  {tab === 'ask' && <AskPane key={report.token.address} report={report} onReportUpdated={setUpdatedReport} />}
                  {tab === 'dossier' && <DossierPane report={report} />}
                  {tab === 'map' && <MapPane report={report} />}
                  {tab === 'compare' && <ComparePane key={report.token.address} a={report} />}
                </>
              )}
            </div>
          </div>
        </>
      )}
      {!address && <p className="intel-wait" style={{ marginTop: 26 }}>Paste a token address above to open its intel.</p>}
    </div></section>
  );
}
