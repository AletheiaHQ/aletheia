import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { Section } from '../components/Section';
import { ScanBox } from '../components/ScanBox';
import { mount as globe } from '../widgets/globeLazy';
import { mount as common } from '../widgets/common';
import { mount as decomp } from '../widgets/decomp';
import { mount as horizon } from '../widgets/horizon';
import heroHtml from '../sections/hero.html?raw';
import { useCallback } from 'react';
import { useLiveHero } from '../hooks/useLiveHero';
import { getCode } from '../chain/rpc';
import { isOwnToken, isWalletCode } from '../lib/address';
import { useSession } from '../wallet/session';
import decompHtml from '../sections/decomp.html?raw';
import { HomeReport } from '../components/HomeReport';
import { getLastScan, setLastScan } from '../scan/lastScan';
import { radar } from '../scan/radar';
import { isReportComplete, forcedHighList } from '../scan/score';
import { CHECK_IDS, type ScanReport } from '../lib/types';
import finalHtml from '../sections/final.html?raw';

/** Swaps the static typing demo (hero and final call to action) for slots that hold the real ScanBox. */
function useScanSlots(ref: React.RefObject<HTMLDivElement>) {
  const [slots, setSlots] = useState<HTMLElement[]>([]);
  useEffect(() => {
    const root = ref.current; if (!root) return;
    const found = [...root.querySelectorAll<HTMLElement>('.hero .scan, .final .scan')].map((demo) => {
      const slot = document.createElement('div');
      slot.className = 'scanslot'; // no reveal class: the reveal observer already ran on the demo it replaces
      slot.style.cssText = demo.getAttribute('style') ?? '';
      demo.replaceWith(slot); return slot;
    });
    setSlots(found);
  }, [ref]);
  return slots;
}

const LV = { low: 'low', caution: 'mid', high: 'high', unknown: 'unknown' } as const;
const COL = { low: '#6ef3a5', caution: '#ffc96b', high: '#ff6b6b' } as const;
const BAND = { low: 'LOW RISK', caution: 'CAUTION', high: 'HIGH RISK' } as const;
/** A real report in the shape the seven-truths stage draws. */
function toStage(r: ScanReport) {
  const partial = !isReportComplete(r);
  const neutralLow = partial && r.band === 'low' && forcedHighList(r).length === 0;
  return {
    name: '$' + r.token!.symbol, score: r.score, lvl: r.band ? (partial ? 'PARTIAL · ' + BAND[r.band] : BAND[r.band]) : 'NOT ENOUGH DATA', c: neutralLow ? '#8a8984' : (r.band ? COL[r.band] : '#8a8984'),
    rows: CHECK_IDS.map((id) => { const c = r.checks.find((x) => x.id === id); return [id, c?.value ?? '—', LV[c?.level ?? 'unknown']]; }),
  };
}

export default function Home() {
  const ref = useRef<HTMLDivElement>(null);
  const slots = useScanSlots(ref);
  const navigate = useNavigate();
  const { launched, config } = useSession();
  const go = useCallback((address: string) => navigate('/scan/' + address), [navigate]);
  const scanInHero = useLiveHero(ref, go);
  const [report, setReport] = useState<ScanReport | null>(null);
  const [scanning, setScanning] = useState(false);
  // one scan feeds the hero card, the seven-truths stage and the report section; before it, all three wait
  // instant = coming back to Home: show the saved result as it was, without replaying the animation
  const scan = useCallback(async (a: string, instant = false) => {
    setScanning(true); setReport(null);
    const stage = ref.current?.querySelector('.decomp') as (HTMLElement & { __show?: (d: unknown, instant?: boolean) => void }) | null;
    stage?.__show?.(null);
    const r = await scanInHero(a).catch(() => null);
    setScanning(false);
    if (!r) return;
    setReport(r);
    if (r.token && !r.error) { stage?.__show?.(toStage(r), instant); if (isReportComplete(r)) setLastScan(a, r); }
  }, [scanInHero]);
  // the last scan on Home stays until another token is scanned (leaving the page and coming back keeps it)
  useEffect(() => {
    const last = getLastScan();
    if (!last) return;
    if (launched && isOwnToken(last.address, config.token)) return;
    radar().put(last.address, last.report); // so the hero shows it straight away instead of reading the chain again
    void scan(last.address, true);
  }, [scan, launched, config.token]);
  return (
    <div ref={ref} style={{ display: 'contents' }}>
      <Section html={heroHtml} widgets={[globe, common]} opts={{ typing: false, live: true }} />
      <Section html={decompHtml} widgets={[decomp, common]} />
      <HomeReport report={report} scanning={scanning} />
      <Section html={finalHtml} widgets={[horizon, common]} />
      {slots.map((s, i) => createPortal(<ScanBox onSubmit={async (a) => {
        if (launched && isOwnToken(a, config.token)) { navigate('/scan/' + a); return; }
        // a wallet (no contract code) belongs in the wallet check; anything else is scanned in the hero
        const code = await getCode(a).catch(() => null);
        if (code !== null && isWalletCode(code)) { navigate('/live?wallet=' + a + '#walletCard'); return; }
        if (i > 0) window.scrollTo({ top: 0, behavior: 'smooth' });
        scan(a);
      }} />, s, 'scan' + i))}
    </div>
  );
}
