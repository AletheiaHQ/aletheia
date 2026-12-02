import { useEffect, useState } from 'react';
import { blockNumber } from '../chain/rpc';
import { engineWs } from '../api/ws';

/** The live Elysium block number. Driven by server WS head events; falls back to RPC polling only when WS is offline. */
let latest: number | null = null;
const subs = new Set<(b: number) => void>();
let timer: number | null = null;
let unsubWs: (() => void) | null = null;

function emit(b: number) {
  latest = b;
  subs.forEach((f) => f(b));
}

async function tick() {
  if (document.hidden || engineWs.connected()) return;
  try { emit(await blockNumber()); } catch { /* keep the last value */ }
}

function start() {
  if (!unsubWs) {
    unsubWs = engineWs.subscribe((ev) => {
      if ((ev.type === 'hello' || ev.type === 'head') && ev.freshness?.head) emit(ev.freshness.head);
    });
  }
  if (timer === null) {
    tick();
    timer = window.setInterval(tick, 3000);
  }
}

function stop() {
  if (subs.size > 0) return;
  if (timer !== null) { window.clearInterval(timer); timer = null; }
  if (unsubWs) { unsubWs(); unsubWs = null; }
}

export function useBlock(): number | null {
  const [block, setBlock] = useState<number | null>(latest);
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') return; // not in tests
    subs.add(setBlock);
    start();
    return () => { subs.delete(setBlock); stop(); };
  }, []);
  useEffect(() => {
    if (block === null) return;
    const text = block.toLocaleString('en-US');
    document.querySelectorAll('#blk0, #blk1, #blk2, #blk3, [data-blk]').forEach((el) => { el.textContent = text; });
  }, [block]);
  return block;
}
