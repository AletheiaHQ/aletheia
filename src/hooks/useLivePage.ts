import { useEffect } from 'react';
import { LAUNCHPADS } from '../chain/launchpads';
import { radar } from '../scan/radar';
import { scanServerFirst, RATE_LIMIT_WAIT_MESSAGE } from '../scan/serverFirst';
import { forcedHighList, isReportComplete } from '../scan/score';
import { walletHoldings, type Holding } from '../scan/wallet';
import { api } from '../api/client';
import { engineWs, type WsLaunch } from '../api/ws';
import { isAddress, normalise, short } from '../lib/address';
import { usd } from '../scan/config';
import type { ForcedHigh, Launch, ScanReport } from '../lib/types';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const BAND = { low: 'LOW', caution: 'CAUTION', high: 'HIGH' } as const;

/** Short single-line forced HIGH label for compact Radar rows (V2 + Letter 17 §3 #5); all full reasons go into `title`. */
export function radarForcedLabel(fh: ForcedHigh): string {
  if (fh.code === 'cannot_sell') return 'cannot sell';
  if (fh.code === 'transfers_blocked') return 'transfers blocked';
  if (fh.code === 'creator_first_hour_dump') {
    const mc = /^Creator sold (\d+(?:\.\d+)?)%/i.exec(fh.reason);
    return mc ? `creator sold ${Math.round(Number(mc[1]))}% in 1h` : 'creator dumped in 1h';
  }
  const m = /^(\d+(?:\.\d+)?)%\s+of\s+supply\s+bought\s+in\s+the\s+launch\s+block/i.exec(fh.reason);
  if (m) return `${Math.round(Number(m[1]))}% bought at launch`;
  return fh.reason;
}

/** Uniform right-aligned Radar chip markup so all rows share the same column geometry (V2 + D2). */
export function formatRadarChip(
  score: number | null | undefined,
  band: ScanReport['band'] | undefined,
  forcedHigh?: ForcedHigh | null,
  forcedHighs?: ForcedHigh[] | null,
  partial = false,
): string {
  if (score === null || score === undefined || !band || !(band in BAND)) {
    return `<span class="rchip"><span class="bchip"><i></i>— · ${partial ? 'PARTIAL' : 'NO DATA'}</span></span>`;
  }
  const list = forcedHighs && forcedHighs.length ? forcedHighs : forcedHigh ? [forcedHigh] : [];
  const primary = list[0] ?? null;
  const title = list.length ? ` title="Forced HIGH: ${esc(list.map((x) => x.reason).join('; '))}"` : '';
  const fhSub = primary ? `<small class="rfh">${esc(radarForcedLabel(primary))}</small>` : '';
  if (partial) {
    const cls = band === 'low' && list.length === 0 ? '' : ` ${band}`;
    return `<span class="rchip"${title}><span class="bchip${cls}"><i></i>${esc(String(score))} · PARTIAL</span>${fhSub}</span>`;
  }
  return `<span class="rchip"${title}><span class="bchip ${band}"><i></i>${esc(String(score))} · ${BAND[band]}</span>${fhSub}</span>`;
}

const chip = (r: ScanReport | undefined) => {
  if (!r) return '<span class="rchip"><span class="bchip wait"><i></i>SCANNING</span></span>';
  if (r.error) return '<span class="rchip"><span class="bchip"><i></i>RETRY LATER</span></span>';
  if (!r.token) return '<span class="rchip"><span class="bchip"><i></i>— · NO DATA</span></span>';
  const partial = !isReportComplete(r);
  const fhs = forcedHighList(r);
  return formatRadarChip(r.score, r.band, r.forcedHigh, fhs, partial);
};
const RADAR_ROWS = 8;
const WALLET_CONCURRENCY = 1;
const FARM_KEY = 'aletheia.radar.hideFarms.v1';
const ago = (ts: number) => { const s = Math.max(0, Math.round(Date.now() / 1000 - ts)); return s < 60 ? s + 's' : s < 3600 ? Math.round(s / 60) + 'm' : Math.round(s / 3600) + 'h'; };

function readHideFarms(): boolean {
  try {
    const v = localStorage.getItem(FARM_KEY);
    return v === null ? true : v === '1';
  } catch { return true; }
}

/**
 * Live page: the radar is served 100% by the server engine via WS /ws and GET /v1/launches (zero browser RPC/DexScreener scans — B7).
 * Includes "Hide launch farms" toggle (default ON — 7.3) and honest paused-engine status (7.0 step 0 #4).
 */
export function useLivePage(ref: React.RefObject<HTMLElement>, open: (token: string) => void) {
  useEffect(() => {
    const page = ref.current; if (!page || typeof IntersectionObserver === 'undefined') return; // not in tests
    let alive = true;
    const $ = <T extends HTMLElement>(s: string) => page.querySelector<T>(s);
    const rawList = $('#radarList');
    const reactManagedRadar = rawList?.dataset.reactRadar === '1';
    const list = reactManagedRadar ? null : rawList;
    const sum = reactManagedRadar ? null : $('#radSum');
    const agoEl = reactManagedRadar ? null : $('#radAgo');
    const farmBtn = reactManagedRadar ? null : $('#radFarmToggle');
    const R = radar();
    const money = (v: number | null) => (v === null ? '—' : v < 1 ? '<$1' : usd(v));
    let allRows: { l: Launch; sym: string; liq: string; wsScore?: number | null; wsBand?: ScanReport['band']; wsForcedHigh?: ForcedHigh | null; wsForcedHighs?: ForcedHigh[]; wsScanned?: boolean; wsPartial?: boolean }[] = [];
    let hideFarms = readHideFarms();
    let updated = 0;
    let pausedText: string | null = null;

    const fresh = new Set<string>();
    const rowChip = (row: (typeof allRows)[number]) => {
      const cached = R.get(row.l.token);
      if (cached) return chip(cached);
      if (row.wsScanned) {
        return formatRadarChip(row.wsScore, row.wsBand, row.wsForcedHigh, row.wsForcedHighs, !!row.wsPartial);
      }
      return '<span class="rchip"><span class="bchip wait"><i></i>SCANNING</span></span>';
    };

    const visibleRows = () => (hideFarms ? allRows.filter((r) => !r.l.launchFarm) : allRows).slice(0, RADAR_ROWS);

    const paintRadar = () => {
      if (!list || !alive) return;
      const hiddenCount = allRows.filter((r) => !!r.l.launchFarm).length;
      if (farmBtn) {
        farmBtn.setAttribute('aria-pressed', String(hideFarms));
        farmBtn.textContent = hideFarms
          ? `Hide launch farms${hiddenCount ? ` (${hiddenCount} hidden)` : ''}`
          : `Showing launch farms (${hiddenCount})`;
      }
      const shown = visibleRows();
      list.innerHTML = shown.map((row) => {
        const farmTag = row.l.launchFarm ? ' <span class="bchip high" style="font-size:9px;padding:1px 5px">FARM</span>' : '';
        const tok = esc(row.l.token);
        const padName = esc((LAUNCHPADS[row.l.launchpad]?.name ?? 'ELYSIUM').toUpperCase());
        return `<a class="rrow in${fresh.has(row.l.token) ? ' fresh' : ''}" href="/scan/${tok}" data-t="${tok}" title="Open the full report"><b>$${esc(row.sym)}<small>${padName}</small>${farmTag}</b><span class="age">${esc(ago(row.l.timestamp))}</span><span class="liq">${esc(row.liq)}</span>${rowChip(row)}</a>`;
      }).join('');
      const scored = shown.map((row) => {
        const c = R.get(row.l.token);
        if (c && c.score !== null) return c.band;
        if (row.wsScanned && row.wsScore !== null && row.wsScore !== undefined && row.wsBand) return row.wsBand;
        return null;
      }).filter((b): b is NonNullable<ScanReport['band']> => !!b);
      if (sum) {
        if (pausedText) sum.innerHTML = `<span style="color:var(--c2)">${esc(pausedText)}</span>`;
        else if (!shown.length) sum.innerHTML = hiddenCount && hideFarms ? `All ${hiddenCount} recent launches are from launch farms (hidden).` : 'Waiting for the newest launches from the engine…';
        else sum.innerHTML = scored.length
          ? `<b>${scored.filter((b) => b === 'high').length} of ${scored.length}</b> scanned launches flagged high risk`
          : 'Engine scanning the newest launches…';
      }
    };

    const onFarmToggle = () => {
      hideFarms = !hideFarms;
      try { localStorage.setItem(FARM_KEY, hideFarms ? '1' : '0'); } catch { /* ignore */ }
      paintRadar();
    };
    farmBtn?.addEventListener('click', onFarmToggle);

    const onRadarClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const row = (e.target as HTMLElement).closest<HTMLElement>('[data-t]');
      if (row) { e.preventDefault(); open(row.dataset.t!); }
    };
    list?.addEventListener('click', onRadarClick);

    const ingestServerLaunches = (ls: WsLaunch[], highlight: boolean) => {
      const byTok = new Map(allRows.map((r) => [r.l.token.toLowerCase(), r]));
      for (const l of ls) {
        const k = l.token.toLowerCase();
        const isNew = !byTok.has(k);
        if (isNew && highlight) {
          fresh.add(k);
          window.setTimeout(() => { fresh.delete(k); paintRadar(); }, 4000);
        }
        const prev = byTok.get(k);
        const liqVal = l.liquidityUsd ?? l.quoteLiquidityUsd ?? null;
        byTok.set(k, {
          l: { ...l, token: k },
          sym: l.symbol || prev?.sym || short(k),
          liq: liqVal != null ? money(liqVal) : (prev?.liq ?? '—'),
          wsScore: l.scanned ? l.score : (prev?.wsScore ?? l.score),
          wsBand: l.scanned ? l.band : (prev?.wsBand ?? l.band),
          wsForcedHigh: l.scanned ? (l.forcedHigh ?? null) : (prev?.wsForcedHigh ?? l.forcedHigh ?? null),
          wsForcedHighs: l.scanned ? (l.forcedHighs ?? (l.forcedHigh ? [l.forcedHigh] : [])) : (prev?.wsForcedHighs ?? l.forcedHighs ?? []),
          wsScanned: l.scanned || prev?.wsScanned || false,
        });
      }
      allRows = [...byTok.values()].sort((x, y) => y.l.block - x.l.block).slice(0, 40);
      updated = Date.now();
      paintRadar();
    };

    const unsubWs = list
      ? engineWs.subscribe((ev) => {
          if (!alive) return;
          if (ev.type === 'hello' && ev.launches.length) {
            ingestServerLaunches(ev.launches, false);
          } else if (ev.type === 'launch') {
            ingestServerLaunches([ev.launch], true);
          } else if (ev.type === 'scan' && ev.report) {
            const repPartial = !isReportComplete(ev.report);
            if (!repPartial) R.put(ev.address, ev.report);
            const liqVal = ev.report.token?.twoSidedLiquidityUsd ?? ev.report.token?.quoteLiquidityUsd ?? null;
            allRows = allRows.map((r) => (r.l.token.toLowerCase() === ev.address.toLowerCase()
              ? { ...r, wsScore: ev.score, wsBand: ev.band, wsForcedHigh: ev.forcedHigh ?? ev.report?.forcedHigh ?? null, wsForcedHighs: ev.forcedHighs ?? ev.report?.forcedHighs ?? [], wsScanned: true, wsPartial: repPartial, ...(liqVal != null ? { liq: money(liqVal) } : {}) }
              : r));
            updated = Date.now();
            paintRadar();
          }
        })
      : () => {};

    // Server-only HTTP fallback if WS hasn't pushed yet (never scans in browser — B7)
    async function pollEngineLaunches() {
      if (!list || document.hidden) return;
      const [res, h] = await Promise.all([api.launches(30), api.health()]);
      if (!alive) return;
      if (h && h.db !== false && (!h.ok || (h.lastTickAgeSec ?? 0) > 120)) {
        const mins = Math.max(1, Math.round((h.lastTickAgeSec ?? 120) / 60));
        pausedText = `Live data paused · last update ${mins} min ago`;
      } else {
        pausedText = null;
      }
      if (res?.launches?.length) {
        ingestServerLaunches(res.launches as WsLaunch[], false);
      } else {
        paintRadar();
      }
    }

    const tickAgo = list
      ? window.setInterval(() => {
          if (agoEl && updated) { const s = Math.round((Date.now() - updated) / 1000); agoEl.textContent = s < 5 ? 'just now' : s < 60 ? s + 's ago' : Math.round(s / 60) + 'm ago'; }
          const shown = visibleRows();
          list?.querySelectorAll<HTMLElement>('.rrow').forEach((el, i) => { const a = el.querySelector('.age'); if (a && shown[i]) a.textContent = ago(shown[i].l.timestamp); });
        }, 1000)
      : 0;
    const initPoll = list ? window.setTimeout(pollEngineLaunches, 400) : 0;
    const refresh = list ? window.setInterval(pollEngineLaunches, 15_000) : 0;

    /* wallet check (D2: local result map per run, server-first queue with concurrency 2, never stuck on SCANNING) */
    const wv = $<HTMLInputElement>('#wv'), wbtn = $('#wbtn'), wsum = $('#wsum'), holds = $('#holds');
    let walletRun = 0;
    let walletCtrl: AbortController | null = null;
    const holdingValue = (h: Holding) => (h.decimals === null ? 'value unknown' : money(h.valueUsd));
    const paintHolds = (
      hs: Holding[] & { unreadable?: number; truncated?: boolean },
      top: Holding[],
      results: Map<string, ScanReport>,
      waitingForSlot = false,
    ) => {
      if (!holds || !wsum) return;
      const getRes = (tok: string) => results.get(tok.toLowerCase()) ?? R.get(tok);
      holds.innerHTML = top.map((h) => {
        const tok = esc(h.token);
        return `<a class="hrow in" href="/scan/${tok}" data-t="${tok}"><b>$${esc(h.symbol)}</b><span class="val">${esc(holdingValue(h))}</span>${chip(getRes(h.token))}</a>`;
      }).join('');
      const done = top.map((h) => getRes(h.token)).filter((r): r is ScanReport => !!r);
      const failed = done.filter((r) => !!r.error || !r.token || r.score === null);
      const scored = done.filter((r) => !r.error && !!r.token && r.score !== null);
      const partialCount = scored.filter((r) => !isReportComplete(r)).length;
      const n = hs.length, word = n === 1 ? 'token' : 'tokens';
      if (done.length < top.length) {
        wsum.innerHTML = waitingForSlot
          ? `Found <b style="color:var(--ink)">${n}</b> Elysium ${word} · <span style="color:var(--c2)">${esc(RATE_LIMIT_WAIT_MESSAGE)}</span>`
          : `Found <b style="color:var(--ink)">${n}</b> Elysium ${word} · scanning ${top.length === 1 ? 'it' : 'the ' + top.length + ' largest'}…`;
      } else if (!scored.length) {
        wsum.innerHTML = `Found <b style="color:var(--ink)">${n}</b> Elysium ${word} · ${failed.length} could not be read`;
      } else {
        let html = `<b>${scored.filter((r) => r.band === 'high').length} of ${top.length}</b> holdings are high risk`;
        if (failed.length) html += ` <span style="color:var(--faint)">· ${failed.length} could not be read</span>`;
        if (partialCount) html += ` <span style="color:var(--faint)">· ${partialCount} partial</span>`;
        wsum.innerHTML = html;
      }
      if (hs.truncated) wsum.innerHTML += ' <span style="color:var(--faint)">· showing the 40 most recent tokens</span>';
      if (hs.unreadable) wsum.innerHTML += ` <span style="color:var(--faint)">· ${hs.unreadable} more could not be read right now, try again</span>`;
    };
    async function checkWallet() {
      if (!wv || !wsum || !holds) return;
      const a = wv.value.trim();
      if (!isAddress(a)) { wsum.classList.add('err'); wsum.textContent = 'Enter a wallet address (0x… with 40 characters).'; return; }
      wsum.classList.remove('err');
      walletCtrl?.abort();
      const ctrl = new AbortController();
      walletCtrl = ctrl;
      const run = ++walletRun;
      holds.innerHTML = ''; wsum.textContent = 'Reading the wallet’s token history…';
      try {
        const hs = await walletHoldings(normalise(a));
        if (run !== walletRun || !alive) return;
        if (!hs.length) {
          const base = hs.unreadable
            ? `${hs.unreadable} tokens could not be read right now. Try again in a moment.`
            : 'No Elysium tokens found in this wallet.';
          wsum.textContent = hs.truncated ? `${base} Showing the 40 most recent tokens.` : base;
          return;
        }
        const top = hs.slice(0, 10);
        const holdResults = new Map<string, ScanReport>();
        const waitingTokens = new Set<string>();
        for (const h of top) {
          const cached = R.get(h.token);
          if (cached) holdResults.set(h.token.toLowerCase(), cached);
        }
        paintHolds(hs, top, holdResults, false);

        const queue = top.filter((h) => !holdResults.has(h.token.toLowerCase()));
        let idx = 0;
        const worker = async () => {
          while (idx < queue.length) {
            if (run !== walletRun || !alive || ctrl.signal.aborted) return;
            const h = queue[idx++];
            const k = h.token.toLowerCase();
            try {
              const res = await scanServerFirst(h.token, {
                signal: ctrl.signal,
                maxRateLimitRetries: 2,
                onWait: (w) => {
                  if (w) waitingTokens.add(k);
                  else waitingTokens.delete(k);
                  if (run === walletRun && alive) paintHolds(hs, top, holdResults, waitingTokens.size > 0);
                },
              });
              waitingTokens.delete(k);
              if (run !== walletRun || !alive || ctrl.signal.aborted) return;
              const rep: ScanReport = res.report ?? {
                token: null,
                checks: [],
                score: null,
                band: null,
                scannedAt: new Date().toISOString(),
                durationMs: 0,
                ...(res.ownToken ? {} : { error: 'unavailable' }),
              };
              holdResults.set(k, rep);
            } catch {
              waitingTokens.delete(k);
              if (run !== walletRun || !alive || ctrl.signal.aborted) return;
              holdResults.set(k, {
                token: null,
                checks: [],
                score: null,
                band: null,
                scannedAt: new Date().toISOString(),
                durationMs: 0,
                error: 'unavailable',
              });
            }
            if (run === walletRun && alive) paintHolds(hs, top, holdResults, waitingTokens.size > 0);
          }
        };
        const workers = Array.from({ length: Math.min(WALLET_CONCURRENCY, queue.length) }, () => worker());
        await Promise.all(workers);
      } catch {
        if (run === walletRun && alive) wsum.textContent = 'Elysium is not answering right now. Try again in a moment.';
      }
    }
    wbtn?.addEventListener('click', checkWallet);
    const fromUrl = new URLSearchParams(window.location.search).get('wallet');
    if (fromUrl && wv && isAddress(fromUrl)) { wv.value = fromUrl; checkWallet(); }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Enter') checkWallet(); };
    wv?.addEventListener('keydown', onKey);
    const onHoldClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const row = (e.target as HTMLElement).closest<HTMLElement>('[data-t]');
      if (row) { e.preventDefault(); open(row.dataset.t!); }
    };
    holds?.addEventListener('click', onHoldClick);

    /* recently scanned (from the server); the strip hides itself when the API is unavailable */
    const strip = $('.recent'), track = $('#recent');
    async function loadRecent() {
      if (document.hidden) return;
      const s = await api.stats();
      if (!alive || !strip || !track) return;
      if (!s || !s.recent.length) { strip.style.display = 'none'; return; }
      strip.style.display = '';
      track.innerHTML = s.recent.map((r) => {
        const bandCls = r.band && r.band in BAND ? r.band : '';
        return `<a class="bchip ${bandCls}" href="/scan/${esc(r.address)}"><i></i><b>$${esc(r.symbol)}</b> ${esc(String(r.score ?? '—'))}</a>`;
      }).join('');
    }
    loadRecent();
    const recentId = window.setInterval(loadRecent, 30_000);

    return () => { alive = false; walletCtrl?.abort(); unsubWs(); window.clearTimeout(initPoll); window.clearInterval(tickAgo); window.clearInterval(refresh); window.clearInterval(recentId); list?.removeEventListener('click', onRadarClick); farmBtn?.removeEventListener('click', onFarmToggle); holds?.removeEventListener('click', onHoldClick); wbtn?.removeEventListener('click', checkWallet); wv?.removeEventListener('keydown', onKey); };
  }, [ref, open]);
}
