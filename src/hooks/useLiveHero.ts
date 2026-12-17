import { useCallback, useEffect, useRef } from 'react';
import { recentLaunches, launchesInWindow } from '../chain/launches';
import { LAUNCHPADS } from '../chain/launchpads';
import { ethCall } from '../chain/rpc';
import { decodeString } from '../scan/scanToken';
import { scanServerFirst, RATE_LIMIT_WAIT_MESSAGE } from '../scan/serverFirst';
import { isReportComplete, forcedHighList } from '../scan/score';
import { engineWs, type WsLaunch } from '../api/ws';
import { short } from '../lib/address';
import type { CheckResult, Launch, ScanReport } from '../lib/types';

const COLOR = { low: '#6ef3a5', caution: '#ffc96b', high: '#ff6b6b', none: '#8a8984' };
const ROW_LEVEL = { low: 'low', caution: 'mid', high: 'high', unknown: 'unknown' } as const;
const NAMES: Record<CheckResult['id'], string> = { creator: 'Creator', holders: 'Holders', exit: 'Exit', liquidity: 'Liquidity', contract: 'Contract + hook', socials: 'Socials', live: 'Live behaviour' };
const IDS = Object.keys(NAMES) as CheckResult['id'][];
const ago = (ts: number) => { const s = Math.max(0, Math.round(Date.now() / 1000 - ts)); return s < 60 ? s + 's ago' : Math.round(s / 60) + 'm ago'; };
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

export interface HeroCard { name: string; addr: string; pad: string; score: number | null; lvl: string; c: string; rows: [string, string, string][]; idle?: boolean }

/** Before any scan: an empty card, and no target on the globe (nothing lights up until a CA is scanned). */
export const idleCard = (): HeroCard => ({
  name: 'No token yet', addr: 'Paste an address to scan', pad: 'ELYSIUM', score: null, lvl: 'WAITING', c: COLOR.none, idle: true,
  rows: IDS.map((id) => [NAMES[id], '—', 'unknown']),
});

export const scanningCard = (address: string): HeroCard => ({
  name: 'Scanning…', addr: short(address), pad: 'ELYSIUM', score: null, lvl: 'READING CHAIN', c: COLOR.none,
  rows: IDS.map((id) => [NAMES[id], 'reading…', 'unknown']),
});

export function cardFromReport(r: ScanReport, address: string): HeroCard {
  if (!r.token) {
    return { ...idleCard(), idle: false, name: r.error ? 'Chain busy' : 'Not a token', addr: short(address), lvl: r.error ? 'TRY AGAIN' : 'NO SCORE',
      rows: IDS.map((id) => [NAMES[id], r.error ? 'unavailable' : '—', 'unknown']) };
  }
  const band = r.band;
  const partial = !isReportComplete(r);
  const neutralLow = partial && band === 'low' && forcedHighList(r).length === 0;
  const bandLabel = band === 'high' ? 'HIGH RISK' : band === 'caution' ? 'CAUTION' : band === 'low' ? 'LOW RISK' : 'NOT ENOUGH DATA';
  return {
    name: '$' + r.token.symbol,
    addr: short(address),
    pad: r.token.launchpad ? LAUNCHPADS[r.token.launchpad].name.toUpperCase() : 'ELYSIUM',
    score: r.score,
    lvl: partial && band ? `PARTIAL · ${bandLabel}` : bandLabel,
    c: neutralLow ? COLOR.none : (band ? COLOR[band] : COLOR.none),
    rows: r.checks.map((c) => [NAMES[c.id], c.value, ROW_LEVEL[c.level]]),
  };
}

const symbols = new Map<string, string>(); // a ticker refresh only reads symbols it has not seen
async function symbolOf(token: string): Promise<string> {
  const hit = symbols.get(token); if (hit) return hit;
  try { const s = decodeString(await ethCall(token, '0x95d89b41')) || short(token); symbols.set(token, s); return s; } catch { return short(token); }
}

/**
 * Home hero. The card and the globe target stay idle until the visitor scans an address; then the card shows
 * that token's real result and clicking it opens the full report. The globe HUD counts real launches in the
 * last 10 minutes and the ticker lists the newest real launches (no example tokens anywhere).
 * Returns scan(address) for the hero's scan box.
 */
export function useLiveHero(ref: React.RefObject<HTMLElement>, onOpen: (token: string) => void) {
  const showRef = useRef<(c: HeroCard) => void>(() => {});
  const currentRef = useRef<string | null>(null);
  const runRef = useRef(0);

  useEffect(() => {
    const page = ref.current; if (!page || typeof IntersectionObserver === 'undefined') return; // not in tests
    // the wrapper the globe widget mounts on; the globe itself loads a moment later (its own chunk)
    const root = page.querySelector('.hero')?.parentElement as (HTMLElement & { __scanCycle?: (c: HeroCard) => void; __globeReady?: () => void }) | undefined;
    let pendingCard: HeroCard | null = null;
    if (root) root.__globeReady = () => { if (pendingCard) { root.__scanCycle?.(pendingCard); pendingCard = null; } };
    const label = page.querySelector<HTMLElement>('.gcard .gh span');
    showRef.current = (c) => {
      if (root?.__scanCycle) root.__scanCycle(c); else pendingCard = c;
      // the card's small header follows the state instead of always saying "scanned"
      if (label) label.innerHTML = c.idle ? '<i class="pdot" id="gpdot"></i>READY' : c.lvl === 'READING CHAIN' ? '<i class="pdot" id="gpdot"></i>SCANNING' : '<i class="pdot" id="gpdot"></i>SCANNED · <b>just now</b>';
      const dot = page.querySelector<HTMLElement>('#gpdot'); if (dot) dot.style.background = c.c;
    };
    showRef.current(idleCard());
    let alive = true;
    const card = page.querySelector<HTMLElement>('#gcard');
    const onCard = () => { if (currentRef.current) onOpen(currentRef.current); };
    const onCardKey = (e: KeyboardEvent) => { if (currentRef.current && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); onOpen(currentRef.current); } };
    card?.addEventListener('click', onCard);
    card?.addEventListener('keydown', onCardKey);
    const hud = page.querySelector<HTMLElement>('.hudl span');
    const track = page.querySelector<HTMLElement>('#track');

    const paintTicker = (items: { symbol: string; launchpad: Launch['launchpad']; timestamp: number }[]) => {
      if (!track || !items.length) return;
      const top = items.slice(0, 12);
      const html = top.map((l) => `<span><b>$${esc(l.symbol)}</b> · <span>${esc(LAUNCHPADS[l.launchpad]?.name ?? 'Elysium')}</span> · ${esc(ago(l.timestamp))}</span>`).join('');
      track.innerHTML = html + html;
    };

    let wsRows: WsLaunch[] = [];
    const unsub = engineWs.subscribe((ev) => {
      if (!alive) return;
      if (ev.type === 'hello' && ev.launches.length) {
        wsRows = ev.launches.slice(0, 12);
        paintTicker(wsRows);
      } else if (ev.type === 'launch') {
        wsRows = [ev.launch, ...wsRows.filter((x) => x.token !== ev.launch.token)].slice(0, 12);
        paintTicker(wsRows);
      }
    });

    async function tickerFallback() {
      if (document.hidden || !track || engineWs.connected()) return;
      const launches = await recentLaunches(3000).catch(() => [] as Launch[]);
      if (!alive || !launches.length) return;
      const top = launches.slice(0, 12);
      const syms = await Promise.all(top.map((l) => symbolOf(l.token)));
      if (!alive) return;
      paintTicker(top.map((l, i) => ({ symbol: syms[i], launchpad: l.launchpad, timestamp: l.timestamp })));
    }
    if (hud) hud.textContent = 'counting launches…';
    launchesInWindow(6000).then((n) => { if (alive && hud) hud.textContent = `${n.total.toLocaleString('en-US')} launches · last 10 min`; }).catch(() => { if (hud) hud.textContent = 'launch count unavailable'; });
    const id = window.setInterval(tickerFallback, 20_000);
    const initTimer = window.setTimeout(tickerFallback, 1500);
    return () => { alive = false; unsub(); window.clearInterval(id); window.clearTimeout(initTimer); card?.removeEventListener('click', onCard); card?.removeEventListener('keydown', onCardKey); };
  }, [ref, onOpen]);

  return useCallback(async (address: string): Promise<ScanReport | null> => {
    const run = ++runRef.current;
    currentRef.current = null;
    const card = ref.current?.querySelector<HTMLElement>('#gcard');
    if (card) { card.style.cursor = 'default'; card.title = ''; card.removeAttribute('tabindex'); card.removeAttribute('role'); }
    showRef.current(scanningCard(address));
    const { report, ownToken } = await scanServerFirst(address, {
      onWait: (w) => {
        if (run !== runRef.current) return;
        showRef.current(w ? { ...scanningCard(address), name: 'Waiting…', addr: RATE_LIMIT_WAIT_MESSAGE, lvl: 'WAITING FOR SLOT' } : scanningCard(address));
      },
    });
    if (ownToken) {
      if (run === runRef.current) onOpen(address);
      return null;
    }
    if (!report || run !== runRef.current) return null; // a newer scan started
    showRef.current(cardFromReport(report, address));
    if (report.token && card) { currentRef.current = address; card.style.cursor = 'pointer'; card.title = 'Open the full report'; card.tabIndex = 0; card.setAttribute('role', 'link'); }
    return report;
  }, [ref, onOpen]);
}
