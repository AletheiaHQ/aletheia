// @ts-nocheck -- animation code kept as written; typed at the edges only.
/* eslint-disable */
import { LAND_MASK } from '../components/globe/landmask';
import { SPEC, RISK, fib, rnd, latLng, TOKENS } from './shared';

/** Starts the "final dot horizon" animation inside root; returns a function that stops and cleans up everything. */
export function mount(root: HTMLElement, opts: Record<string, any> = {}): () => void {

  let alive = true;
  const timers = new Set<any>(), rafs = new Set<number>(), offs: (() => void)[] = [], ios: IntersectionObserver[] = [];
  const setTimeout = (f: any, ms?: number) => { const id = window.setTimeout(() => { timers.delete(id); if (alive) f(); }, ms); timers.add(id); return id; };
  const setInterval = (f: any, ms?: number) => { const id = window.setInterval(() => { if (alive) f(); }, ms); timers.add(id); return id; };
  const clearInterval = (id: any) => { window.clearInterval(id); timers.delete(id); };
  const requestAnimationFrame = (f: FrameRequestCallback) => { if (!alive) return 0; const id = window.requestAnimationFrame((t) => { rafs.delete(id); if (alive) f(t); }); rafs.add(id); return id; };
  const addEventListener = (type: string, f: any, o?: any) => { window.addEventListener(type, f, o); offs.push(() => window.removeEventListener(type, f, o)); };
  const IntersectionObserver = class extends window.IntersectionObserver { constructor(cb: IntersectionObserverCallback, o?: IntersectionObserverInit) { super(cb, o); ios.push(this); } };
  const document = new Proxy(window.document, { get(t, k) {
    if (k === 'getElementById') return (id: string) => root.querySelector('#' + CSS.escape(id));
    if (k === 'querySelector') return (s: string) => root.querySelector(s);
    if (k === 'querySelectorAll') return (s: string) => root.querySelectorAll(s);
    const v = Reflect.get(t, k); return typeof v === 'function' ? v.bind(t) : v;
  } }) as Document;
  const dispose = () => { alive = false; timers.forEach((id) => { window.clearTimeout(id); window.clearInterval(id); }); rafs.forEach((id) => window.cancelAnimationFrame(id)); offs.forEach((f) => f()); ios.forEach((o) => o.disconnect()); extra.forEach((f) => f()); };
  const extra: (() => void)[] = [];

/* ---------- final: a dot horizon, the globe rising (solid colours so it sits in the page) ---------- */
(() => {
  const svg = document.getElementById('horizon'); if (!svg) return;
  const b = Uint8Array.from(atob(LAND_MASK), c => c.charCodeAt(0)), land = (x, y) => (b[(y * 512 + x) >> 3] >> ((y * 512 + x) & 7)) & 1;
  const R2 = 1100, cx = 750, cy = 380 + R2 - 250, N = 60000, rot = 1.2, tilt = -.95, out = [];
  const mix = (t) => { const a = [9, 9, 11], z = [70, 70, 78]; return 'rgb(' + a.map((v, i) => Math.round(v + (z[i] - v) * t)).join(',') + ')'; };
  for (let i = 0; i < N; i++) {
    const v = fib(i, N), [la, lo] = latLng(v);
    const px = Math.min(511, Math.floor((lo + 180) / 360 * 512)), py = Math.min(255, Math.floor((90 - la) / 180 * 256));
    if (!land(px, py)) continue;
    let x = v.x * Math.cos(rot) + v.z * Math.sin(rot), z = -v.x * Math.sin(rot) + v.z * Math.cos(rot), y = v.y;
    const y2 = y * Math.cos(tilt) - z * Math.sin(tilt); z = y * Math.sin(tilt) + z * Math.cos(tilt); y = y2;
    if (z <= 0) continue;
    const sx = cx + x * R2, sy = cy - y * R2; if (sy > 384 || sy < -4 || sx < -4 || sx > 1504) continue;
    const t = Math.min(1, z * 1.6) * Math.min(1, (384 - sy) / 60) * (0.55 + 0.45 * Math.min(1, (sy + 20) / 200 + .4));
    out.push('<rect x="' + (sx - 1.1).toFixed(1) + '" y="' + (sy - 1.1).toFixed(1) + '" width="2.2" height="2.2" fill="' + mix(t * .9) + '"/>');
  }
  svg.innerHTML = out.join('');
})();


  return dispose;
}
