import type { ForcedHigh, Launch, ScanReport } from '../lib/types';

export interface WsLaunch extends Launch {
  symbol: string;
  score: number | null;
  band: ScanReport['band'];
  forcedHigh?: ForcedHigh | null;
  forcedHighs?: ForcedHigh[];
  scanned: boolean;
  liquidityUsd?: number | null;
  quoteLiquidityUsd?: number | null;
}

export interface WsFreshness {
  head: number;
  indexed: number;
  ts: number;
}

export type WsEvent =
  | { type: 'hello'; freshness: WsFreshness | null; launches: WsLaunch[] }
  | { type: 'launch'; launch: WsLaunch }
  | { type: 'scan'; address: string; report: ScanReport; score: number | null; band: ScanReport['band']; forcedHigh?: ForcedHigh | null; forcedHighs?: ForcedHigh[] }
  | { type: 'head'; freshness: WsFreshness };

type Listener = (ev: WsEvent) => void;

const listeners = new Set<Listener>();
let ws: WebSocket | null = null;
let open = false;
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
    open = true;
    attempt = 0;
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
          ? { ...l, score: ev.score, band: ev.band, forcedHigh: ev.forcedHigh ?? ev.report?.forcedHigh ?? null, forcedHighs: ev.forcedHighs ?? ev.report?.forcedHighs ?? [], scanned: true }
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
  connected: () => open,
  latest: () => ({ freshness: lastFreshness, launches: lastLaunches }),
};
