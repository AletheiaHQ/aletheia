import type { ForcedHigh, Launch, ScanReport, TokenEvent } from '../lib/types';

export interface WsLaunch extends Launch {
  symbol: string;
  score: number | null;
  band: ScanReport['band'];
  forcedHigh?: ForcedHigh | null;
  forcedHighs?: ForcedHigh[];
  scanned: boolean;
  liquidityUsd?: number | null;
  quoteLiquidityUsd?: number | null;
  creatorHoldingPct?: number | null;
  top10Pct?: number | null;
  firstBlockBuyPct?: number | null;
  operatorId?: string | null;
  operatorLevel?: 'caution' | 'high' | null;
}

export interface WsFreshness {
  head: number;
  indexed: number;
  ts: number;
}

export type WsEvent =
  | { type: 'hello'; freshness: WsFreshness | null; launches: WsLaunch[] }
  | { type: 'launch'; launch: WsLaunch }
  | {
      type: 'scan';
      address: string;
      report: ScanReport;
      score: number | null;
      band: ScanReport['band'];
      forcedHigh?: ForcedHigh | null;
      forcedHighs?: ForcedHigh[];
      operatorId?: string | null;
      operatorLevel?: 'caution' | 'high' | null;
    }
  | {
      type: 'event';
      address: string;
      event: TokenEvent;
      symbol?: string;
      creator?: string | null;
      score?: number | null;
      band?: ScanReport['band'];
      scoreVersion?: number | null;
    }
  | { type: 'head'; freshness: WsFreshness };

type Listener = (ev: WsEvent) => void;
type OpenListener = () => void;

const listeners = new Set<Listener>();
const openListeners = new Set<OpenListener>();
let ws: WebSocket | null = null;
let open = false;
let everOpened = false;
let attempt = 0;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let lastFreshness: WsFreshness | null = null;
let lastLaunches: WsLaunch[] = [];

function connect() {
  if (ws || typeof window === 'undefined' || typeof WebSocket === 'undefined' || typeof IntersectionObserver === 'undefined') return;
  if (listeners.size === 0) return;
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  try {
    ws = new WebSocket(`${proto}//${window.location.host}/ws`);
  } catch {
    scheduleReconnect();
    return;
  }
  ws.addEventListener('open', () => {
    const wasReconnect = everOpened;
    everOpened = true;
    open = true;
    attempt = 0;
    if (wasReconnect) {
      for (const fn of openListeners) fn();
    }
  });
  ws.addEventListener('message', (e) => {
    let ev: WsEvent;
    try { ev = JSON.parse(String(e.data)) as WsEvent; } catch { return; }
    if (ev.type === 'hello') {
      lastFreshness = ev.freshness;
      lastLaunches = ev.launches ?? [];
    } else if (ev.type === 'head') {
      lastFreshness = ev.freshness;
    } else if (ev.type === 'launch') {
      const rest = lastLaunches.filter((l) => l.token !== ev.launch.token);
      lastLaunches = [ev.launch, ...rest].slice(0, 50);
    } else if (ev.type === 'scan') {
      lastLaunches = lastLaunches.map((l) =>
        l.token.toLowerCase() === ev.address.toLowerCase()
          ? {
              ...l,
              score: ev.score,
              band: ev.band,
              forcedHigh: ev.forcedHigh ?? ev.report?.forcedHigh ?? null,
              forcedHighs: ev.forcedHighs ?? ev.report?.forcedHighs ?? [],
              scanned: true,
              ...(ev.operatorId !== undefined ? { operatorId: ev.operatorId } : {}),
              ...(ev.operatorLevel !== undefined ? { operatorLevel: ev.operatorLevel } : {}),
            }
          : l,
      );
    }
    for (const fn of listeners) fn(ev);
  });
  ws.addEventListener('close', () => {
    open = false;
    ws = null;
    if (listeners.size > 0) scheduleReconnect();
  });
  ws.addEventListener('error', () => {
    ws?.close();
  });
}

function scheduleReconnect() {
  if (reconnectTimer || listeners.size === 0) return;
  const delay = Math.min(30_000, 1000 * Math.pow(2, attempt++));
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, delay);
}

function disconnectIfIdle() {
  if (listeners.size > 0) return;
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  if (ws) { ws.close(); ws = null; }
  open = false;
}

export const engineWs = {
  subscribe(fn: Listener): () => void {
    listeners.add(fn);
    connect();
    if (lastFreshness || lastLaunches.length) {
      fn({ type: 'hello', freshness: lastFreshness, launches: lastLaunches });
    }
    return () => {
      listeners.delete(fn);
      disconnectIfIdle();
    };
  },
  onOpen(fn: OpenListener): () => void {
    openListeners.add(fn);
    return () => {
      openListeners.delete(fn);
    };
  },
  connected: () => open,
  latest: () => ({ freshness: lastFreshness, launches: lastLaunches }),
};
