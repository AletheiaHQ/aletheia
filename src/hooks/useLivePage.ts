import { useEffect } from 'react';
import { recentLaunches } from '../chain/launches';
import { LAUNCHPADS } from '../chain/launchpads';
import { dexPairs } from '../chain/dex';
import { ethCall } from '../chain/rpc';
import { decodeString } from '../scan/scanToken';
import { radar, createRadar } from '../scan/radar';
import { walletHoldings, type Holding } from '../scan/wallet';
import { api } from '../api/client';
import { engineWs, type WsLaunch } from '../api/ws';
import { isAddress, normalise, short } from '../lib/address';
import { usd } from '../scan/config';
import type { Launch, ScanReport } from '../lib/types';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const BAND = { low: 'LOW', caution: 'CAUTION', high: 'HIGH' } as const;
const chip = (r: ScanReport | undefined) => {
  if (!r) return '<span class="bchip wait"><i></i>SCANNING</span>';
  if (r.error) return '<span class="bchip"><i></i>RETRY LATER</span>';
  if (r.score === null || !r.band) return '<span class="bchip"><i></i>— · NO DATA</span>';
  return `<span class="bchip ${r.band}"><i></i>${r.score} · ${BAND[r.band]}</span>`;
};
const RADAR_ROWS = 8;
const ago = (ts: number) => { const s = Math.max(0, Math.round(Date.now() / 1000 - ts)); return s < 60 ? s + 's' : s < 3600 ? Math.round(s / 60) + 'm' : Math.round(s / 3600) + 'h'; };
async function symbolOf(token: string) { try { return decodeString(await ethCall(token, '0x95d89b41')) || short(token); } catch { return short(token); } }

/**
 * Live page: the radar lists the 8 newest launches and scores them (2 at a time), the wallet box checks a wallet's
 * Elysium holdings, and the "recently scanned" strip shows what visitors scanned (hidden if the API is down).
 * Everything comes from the chain or the Worker; there is no sample data.
 */
export function useLivePage(ref: React.RefObject<HTMLElement>, open: (token: string) => void) {
  useEffect(() => {
    const page = ref.current; if (!page || typeof IntersectionObserver === 'undefined') return; // not in tests
    let alive = true;
    const $ = <T extends HTMLElement>(s: string) => page.querySelector<T>(s);
    const list = $('#radarList'), sum = $('#radSum'), agoEl = $('#radAgo');
    const R = radar();
    const RW = createRadar(); // the wallet check gets its own queue so it does not wait behind the radar
    const money = (v: number | null) => (v === null ? '—' : v < 1 ? '<$1' : usd(v));
    let rows: { l: Launch; sym: string; liq: string; wsScore?: number | null; wsBand?: ScanReport['band']; wsScanned?: boolean }[] = [];
    let updated = 0;

    const fresh = new Set<string>(); // tokens that just arrived, highlighted for a moment
    const rowChip = (row: (typeof rows)[number]) => {
      const cached = R.get(row.l.token);
      if (cached) return chip(cached);
      if (row.wsScanned) {
        if (row.wsScore === null || row.wsScore === undefined || !row.wsBand) return '<span class="bchip"><i></i>— · NO DATA</span>';
        return `<span class="bchip ${row.wsBand}"><i></i>${row.wsScore} · ${BAND[row.wsBand]}</span>`;
      }
      return '<span class="bchip wait"><i></i>SCANNING</span>';
    };
    const paintRadar = () => {
      if (!list || !alive) return;
      list.innerHTML = rows.map((row) => `<div class="rrow in${fresh.has(row.l.token) ? ' fresh' : ''}" data-t="${row.l.token}" style="cursor:pointer" title="Open the full report"><b>$${esc(row.sym)}<small>${LAUNCHPADS[row.l.launchpad].name.toUpperCase()}</small></b><span class="age">${ago(row.l.timestamp)}</span><span class="liq">${row.liq}</span>${rowChip(row)}</div>`).join('');
      const scored = rows.map((row) => {
        const c = R.get(row.l.token);
        if (c && c.score !== null) return c.band;
        if (row.wsScanned && row.wsScore !== null && row.wsScore !== undefined && row.wsBand) return row.wsBand;
        return null;
      }).filter((b): b is NonNullable<ScanReport['band']> => !!b);
      if (sum) sum.innerHTML = !rows.length ? 'No launches in the last few minutes.' : scored.length
        ? `<b>${scored.filter((b) => b === 'high').length} of ${scored.length}</b> scanned launches flagged high risk`
        : 'Scanning the newest launches…';
    };
    const onRadarClick = (e: Event) => { const row = (e.target as HTMLElement).closest<HTMLElement>('[data-t]'); if (row) open(row.dataset.t!); };
    list?.addEventListener('click', onRadarClick);

    const requested = new Set<string>();
    let first = true, busy = false;

    const addWsLaunches = (ls: WsLaunch[], highlight: boolean) => {
      const known = new Set(rows.map((r) => r.l.token));
      const added = ls.filter((l) => !known.has(l.token)).slice(0, RADAR_ROWS);
      if (!added.length && rows.length) return;
      for (const l of added) {
        if (highlight) { fresh.add(l.token); window.setTimeout(() => { fresh.delete(l.token); paintRadar(); }, 4000); }
        dexPairs(l.token).then((pairs) => {
          const liq = pairs.find((p) => p.liquidityUsd !== null)?.liquidityUsd;
          if (liq != null && alive) {
            rows = rows.map((r) => (r.l.token === l.token ? { ...r, liq: usd(liq) } : r));
            paintRadar();
          }
        }).catch(() => {});
      }
      const nextRows = added.map((l) => ({
        l,
        sym: l.symbol || short(l.token),
        liq: '—',
        wsScore: l.score,
        wsBand: l.band,
        wsScanned: l.scanned,
      }));
      rows = [...nextRows, ...rows].sort((x, y) => y.l.block - x.l.block).slice(0, RADAR_ROWS);
      first = false;
      updated = Date.now();
      paintRadar();
    };

    const unsubWs = engineWs.subscribe((ev) => {
      if (!alive) return;
      if (ev.type === 'hello' && ev.launches.length) {
        addWsLaunches(ev.launches, false);
      } else if (ev.type === 'launch') {
        addWsLaunches([ev.launch], true);
      } else if (ev.type === 'scan' && ev.report) {
        R.put(ev.address, ev.report);
        rows = rows.map((r) => (r.l.token.toLowerCase() === ev.address.toLowerCase()
          ? { ...r, wsScore: ev.score, wsBand: ev.band, wsScanned: true }
          : r));
        updated = Date.now();
        paintRadar();
      }
    });

    async function loadRadarFallback() {
      if (document.hidden || busy || engineWs.connected()) return;
      busy = true;
      try {
        const ls = await recentLaunches(first ? 6000 : 300).catch(() => null);
        if (!alive || !ls) return;
        const known = new Set(rows.map((r) => r.l.token));
        const added = ls.filter((l) => !known.has(l.token)).slice(0, RADAR_ROWS);
        if (added.length || first) {
          const extra = await Promise.all(added.map(async (l) => {
            const [sym, pairs] = await Promise.all([symbolOf(l.token), dexPairs(l.token).catch(() => [])]);
            const liq = pairs.find((p) => p.liquidityUsd !== null)?.liquidityUsd;
            return { l, sym, liq: liq != null ? usd(liq) : '—' };
          }));
          if (!alive) return;
          if (!first) for (const x of extra) { fresh.add(x.l.token); window.setTimeout(() => { fresh.delete(x.l.token); paintRadar(); }, 4000); }
          rows = [...extra, ...rows].sort((x, y) => y.l.block - x.l.block).slice(0, RADAR_ROWS);
        }
        first = false; updated = Date.now(); paintRadar();
        for (const r of rows) if (!requested.has(r.l.token)) { requested.add(r.l.token); R.request(r.l.token).then(() => paintRadar()).catch(() => {}); }
      } finally { busy = false; }
    }
    const tickAgo = window.setInterval(() => {
      if (agoEl && updated) { const s = Math.round((Date.now() - updated) / 1000); agoEl.textContent = s < 5 ? 'just now' : s < 60 ? s + 's ago' : Math.round(s / 60) + 'm ago'; }
      list?.querySelectorAll<HTMLElement>('.rrow').forEach((el, i) => { const a = el.querySelector('.age'); if (a && rows[i]) a.textContent = ago(rows[i].l.timestamp); });
    }, 1000);
    const initRadar = window.setTimeout(loadRadarFallback, 1500);
    const refresh = window.setInterval(loadRadarFallback, 10_000);

    /* wallet check */
    const wv = $<HTMLInputElement>('#wv'), wbtn = $('#wbtn'), wsum = $('#wsum'), holds = $('#holds');
    let walletRun = 0;
    const paintHolds = (hs: Holding[] & { unreadable?: number }, top: Holding[]) => {
      if (!holds || !wsum) return;
      holds.innerHTML = top.map((h) => `<div class="hrow in" data-t="${h.token}" style="cursor:pointer"><b>$${esc(h.symbol)}</b><span class="val">${money(h.valueUsd)}</span>${chip(RW.get(h.token) ?? R.get(h.token))}</div>`).join('');
      const done = top.map((h) => RW.get(h.token) ?? R.get(h.token)).filter((r): r is ScanReport => !!r);
      const scored = done.filter((r) => r.score !== null);
      const n = hs.length, word = n === 1 ? 'token' : 'tokens';
      wsum.innerHTML = done.length < top.length
        ? `Found <b style="color:var(--ink)">${n}</b> Elysium ${word} · scanning ${top.length === 1 ? 'it' : 'the ' + top.length + ' largest'}…`
        : !scored.length ? `Found <b style="color:var(--ink)">${n}</b> Elysium ${word} · not enough data to score`
        : `<b>${scored.filter((r) => r.band === 'high').length} of ${top.length}</b> holdings are high risk`;
      if (hs.unreadable) wsum.innerHTML += ` <span style="color:var(--faint)">· ${hs.unreadable} more could not be read right now, try again</span>`;
    };
    async function checkWallet() {
      if (!wv || !wsum || !holds) return;
      const a = wv.value.trim();
      if (!isAddress(a)) { wsum.classList.add('err'); wsum.textContent = 'Enter a wallet address (0x… with 40 characters).'; return; }
      wsum.classList.remove('err');
      const run = ++walletRun;
      holds.innerHTML = ''; wsum.textContent = 'Reading the wallet’s token history…';
      try {
        const hs = await walletHoldings(normalise(a));
        if (run !== walletRun || !alive) return;
        if (!hs.length) { wsum.textContent = hs.unreadable ? `${hs.unreadable} tokens could not be read right now. Try again in a moment.` : 'No Elysium tokens found in this wallet.'; return; }
        const top = hs.slice(0, 10);
        paintHolds(hs, top);
        for (const h of top) RW.request(h.token).then(() => { if (run === walletRun && alive) paintHolds(hs, top); }).catch(() => {});
      } catch {
        if (run === walletRun && alive) wsum.textContent = 'Elysium is not answering right now. Try again in a moment.';
      }
    }
    wbtn?.addEventListener('click', checkWallet);
    const fromUrl = new URLSearchParams(window.location.search).get('wallet');
    if (fromUrl && wv && isAddress(fromUrl)) { wv.value = fromUrl; checkWallet(); }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Enter') checkWallet(); };
    wv?.addEventListener('keydown', onKey);
    const onHoldClick = (e: Event) => { const row = (e.target as HTMLElement).closest<HTMLElement>('[data-t]'); if (row) open(row.dataset.t!); };
    holds?.addEventListener('click', onHoldClick);

    /* recently scanned (from the server); the strip hides itself when the API is unavailable */
    const strip = $('.recent'), track = $('#recent');
    async function loadRecent() {
      if (document.hidden) return;
      const s = await api.stats();
      if (!alive || !strip || !track) return;
      if (!s || !s.recent.length) { strip.style.display = 'none'; return; }
      strip.style.display = '';
      track.innerHTML = s.recent.map((r) => `<a class="bchip ${r.band ?? ''}" href="/scan/${r.address}"><i></i><b>$${esc(r.symbol)}</b> ${r.score ?? '—'}</a>`).join('');
    }
    loadRecent();
    const recentId = window.setInterval(loadRecent, 30_000);

    return () => { alive = false; unsubWs(); window.clearTimeout(initRadar); window.clearInterval(tickAgo); window.clearInterval(refresh); window.clearInterval(recentId); list?.removeEventListener('click', onRadarClick); holds?.removeEventListener('click', onHoldClick); wbtn?.removeEventListener('click', checkWallet); wv?.removeEventListener('keydown', onKey); };
  }, [ref, open]);
}
