// @ts-nocheck -- animation code kept as written; typed at the edges only.
/* eslint-disable */
import { RISK, fib } from './shared';

/** Starts the "seven truths stage" animation inside root; returns a function that stops and cleans up everything. */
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

/* ---------- 01 · decomposition: plays by itself when visible, cycles through tokens ---------- */
const decomp = document.querySelector('.decomp'), stage = document.getElementById('stage'), steps = [...document.querySelectorAll('.step')], nodes = [...document.querySelectorAll('.node')], progs = [...document.querySelectorAll('#prog b')];
const raySvg = document.getElementById('rays'), NSV = 'http://www.w3.org/2000/svg';
const RC = { low: 'g', mid: 'y', high: 'r', unknown: '' };
const N = nodes.length;
// nothing is shown until a real scan: the stage explains the seven checks with no values
const IDLE = { name: 'NO TOKEN YET', score: null, lvl: 'SCAN ONE ABOVE', c: RISK.unknown, rows: Array.from({ length: N }, () => ['', 'waiting', 'unknown']) };
let tk = IDLE, live = false;
const label = document.getElementById('stlabel');
const rays = nodes.map(() => {
  const glow = document.createElementNS(NSV, 'path'); glow.setAttribute('fill', 'none'); glow.setAttribute('stroke-width', '6'); glow.setAttribute('opacity', '.18'); 
  const p = document.createElementNS(NSV, 'path'); p.setAttribute('fill', 'none'); p.setAttribute('stroke-width', '1.2');
  const h = document.createElementNS(NSV, 'circle'); h.setAttribute('r', '3.2'); h.setAttribute('fill', '#fff'); 
  raySvg.append(glow, p, h); return { glow, p, h, k: 0 };
});
function layoutRays() {
  const r = stage.getBoundingClientRect(), cx = r.width / 2, cy = r.height / 2;
  raySvg.setAttribute('viewBox', `0 0 ${r.width} ${r.height}`);
  nodes.forEach((n, i) => {
    const x = parseFloat(n.style.left) / 100 * r.width, y = parseFloat(n.style.top) / 100 * r.height;
    const dx = x - cx, dy = y - cy, L0 = Math.hypot(dx, dy), ux = dx / L0, uy = dy / L0;
    const sx = cx + ux * r.width * .14, sy = cy + uy * r.width * .14;           // start at the sphere's edge
    const ex = x - ux * 34, ey = y - uy * 24;                                    // stop just before the card
    const d = `M${sx} ${sy} L${ex} ${ey}`; rays[i].p.setAttribute('d', d); rays[i].glow.setAttribute('d', d);
    rays[i].L = Math.hypot(ex - sx, ey - sy); rays[i].a = [sx, sy]; rays[i].b = [ex, ey];
  });
}
layoutRays(); addEventListener('resize', () => { layoutRays(); coreDirty = true; schedule(); });

const easeIO = (k) => k < .5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
let seq = -1, seqT0 = 0, tokI = 0, playing = false, fade = 1;
const STEP = 1.05, DRAW = .85, HOLD = 4.2, OUT = .7;           // seconds
const csc = document.getElementById('csc'), ctk = stage.querySelector('.center .tk'), clv = stage.querySelector('.center .lv');
function loadToken() {
  ctk.textContent = tk.name; csc.style.color = clv.style.color = tk.c; csc.style.textShadow = `0 0 50px ${tk.c}55`; clv.textContent = tk.lvl;
  tk.rows.forEach(([k, v, r], j) => {
    if (!nodes[j] || !steps[j] || !rays[j]) return;
    const col = RISK[r] ?? RISK.unknown;
    nodes[j].style.setProperty('--c', col);
    const valEl = nodes[j].querySelector('.v');
    if (valEl) { valEl.textContent = ''; valEl.append(document.createElement('i'), String(v ?? '')); }
    const res = steps[j].querySelector('.res'); res.textContent = v; res.className = 'res ' + RC[r];
    rays[j].p.setAttribute('stroke', '#f3f2ee'); rays[j].glow.setAttribute('stroke', col);
  });
  stage.dataset.score = tk.score ?? '';
  if (label) label.textContent = live ? 'YOUR SCAN' : 'WAITING FOR A SCAN';
}
function setK(i, k) {
  const ray = rays[i]; ray.k = k;
  ray.p.style.strokeDasharray = ray.L; ray.p.style.strokeDashoffset = ray.L * (1 - k); ray.glow.style.strokeDasharray = ray.L; ray.glow.style.strokeDashoffset = ray.L * (1 - k);
  ray.p.style.opacity = .2 + k * .5;
  ray.h.setAttribute('cx', ray.a[0] + (ray.b[0] - ray.a[0]) * k); ray.h.setAttribute('cy', ray.a[1] + (ray.b[1] - ray.a[1]) * k);
  ray.h.style.opacity = k > .02 && k < .98 ? 1 : 0;
}
function resetAll() { nodes.forEach(n => n.classList.remove('on')); steps.forEach(s => s.classList.remove('on', 'done')); rays.forEach((_, i) => setK(i, 0)); stage.classList.remove('final'); progs.forEach(b => b.style.transform = 'scaleX(0)'); csc.textContent = tk.score === null ? '—' : 0; }
const sdesc = document.getElementById('sdesc');
const IDLE_DESC = 'Paste a token address at the top and Aletheia reads these seven checks for it.';
let coreDirty = true;
/** Waiting for a scan: the whole stage shown at once and standing still. */
function showIdle() {
  playing = false; loadToken(); stage.classList.remove('final');
  rays.forEach((r, i) => { setK(i, 1); r.h.style.opacity = 0; r.glow.style.opacity = .18; });
  nodes.forEach(n => n.classList.add('on')); steps.forEach(s => { s.classList.remove('on'); s.classList.add('done'); });
  progs.forEach(b => b.style.transform = 'scaleX(0)');
  csc.textContent = '—'; ctk.style.opacity = 1; document.getElementById('steps').style.opacity = 1;
  lit = 0; fin = 0; fadeA = 1;
  if (sdesc) sdesc.textContent = IDLE_DESC;
  coreDirty = true;
}
/** Home calls this with a real scan (or null to go back to waiting). */
decomp.__show = (data, instant = false) => {
  tk = data ?? IDLE; live = !!data; scored = false; fading = false; pausedAt = null;
  if (!live) { showIdle(); schedule(); return; }
  loadToken(); resetAll(); rays.forEach(r => r.glow.style.opacity = .18);
  // instant: start at the end of the sequence, so a saved result is simply there
  playing = true; const nowS = performance.now() / 1000; seqT0 = nowS - (instant ? N * STEP + 2 : 0); lastStep = -1;
  pausedAt = !instant && (!stageOn || document.hidden) ? nowS : null;
  schedule();
};
extra.push(() => { delete decomp.__show; });


let lit = 0, fin = 0, scored = false, fadeA = 1, fading = false, lastStep = -1;
showIdle();
function seqTick(now) {
  const dtS = now - (seqTick.last ?? now); seqTick.last = now;
  if (!playing) return;
  if (!stageOn || document.hidden) { seqT0 += dtS; return; }
  const t = now - seqT0, total = N * STEP + .4 + HOLD;
  for (let i = 0; i < N; i++) {
    const k = Math.max(0, Math.min(1, (t - .4 - i * STEP) / DRAW));
    setK(i, easeIO(k));
    if (!fading) nodes[i].classList.toggle('on', k > .82);
    steps[i].classList.toggle('on', t >= .4 + i * STEP && t < .4 + (i + 1) * STEP);
    steps[i].classList.toggle('done', t >= .4 + (i + 1) * STEP);
    if (progs[i]) progs[i].style.transform = `scaleX(${Math.max(0, Math.min(1, (t - .4 - i * STEP) / STEP))})`;
  }
  lit = Math.max(0, Math.min(N, Math.floor((t - .4) / STEP + .2)));
  const cur = Math.max(0, Math.min(N - 1, Math.floor((t - .4) / STEP)));
  if (cur !== lastStep && sdesc) { lastStep = cur; sdesc.textContent = steps[cur]?.querySelector('p')?.textContent ?? ''; }
  const ft = t - (.4 + N * STEP);
  fin = Math.max(0, Math.min(1, ft / .9));
  if (!fading) stage.classList.toggle('final', ft > 0);
  if (ft > 0 && !scored && tk.score !== null) { scored = true; const to = +stage.dataset.score, t0 = performance.now(); (function f() { const k = Math.min(1, (performance.now() - t0) / 1100); csc.textContent = Math.round(to * (1 - Math.pow(1 - k, 3))); if (k < 1) requestAnimationFrame(f); })(); }
  // a real scan stays on screen; the waiting state loops so the checks keep being explained
  const out = live ? -1 : t - total;
  fadeA = out > 0 ? Math.max(0, 1 - out / OUT) : Math.min(1, t / .5);
  if (out > 0 && !fading) { fading = true; nodes.forEach(n => n.classList.remove('on')); stage.classList.remove('final'); }
  ctk.style.opacity = fadeA;
  if (out > 0) rays.forEach(r => { r.p.style.opacity = (.2 + r.k * .5) * fadeA; r.glow.style.opacity = .18 * fadeA; });
  document.getElementById('steps').style.opacity = out > 0 ? Math.max(.25, 1 - out / OUT) : 1;
  if (out > OUT) { scored = false; fading = false; loadToken(); resetAll(); rays.forEach(r => r.glow.style.opacity = .18); seqT0 = now; }
}

// hero globe sinks as you leave the hero
let stageOn = false, rafScheduled = false, pausedAt = null;
const needsFrame = () => stageOn && !document.hidden && (playing || live || coreDirty);
function schedule() {
  if (!alive || rafScheduled || !needsFrame()) return;
  rafScheduled = true;
  requestAnimationFrame(frame);
}
function syncPause() {
  if (stageOn && !document.hidden) {
    if (pausedAt !== null && playing) { seqT0 += performance.now() / 1000 - pausedAt; }
    pausedAt = null;
    schedule();
  } else if (pausedAt === null && playing) {
    pausedAt = performance.now() / 1000;
  }
}
new IntersectionObserver(es => {
  es.forEach(e => { stageOn = e.isIntersecting; });
  syncPause();
}, { rootMargin: '80px' }).observe(stage);
window.document.addEventListener('visibilitychange', syncPause);
extra.push(() => window.document.removeEventListener('visibilitychange', syncPause));

// the token core: a small rotating dot sphere drawn in 2D, the same language as the globe
const core = document.getElementById('core'), cctx = core.getContext('2d');
const CP = Array.from({ length: 760 }, (_, i) => fib(i, 760));
function drawCore(t) {
  const r = stage.getBoundingClientRect(), d = Math.min(2, devicePixelRatio);
  if (core.width !== Math.round(r.width * d)) { core.width = Math.round(r.width * d); core.height = Math.round(r.height * d); }
  const W2 = core.width, H2 = core.height, cx = W2 / 2, cy = H2 / 2, rad = Math.min(W2, H2) * .15 * (1 + fin * .45);
  cctx.clearRect(0, 0, W2, H2);
  const a = t * .32, ca = Math.cos(a), sa = Math.sin(a), ct = Math.cos(.35), st = Math.sin(.35);
  const hot = tk.c;
  for (let i = 0; i < CP.length; i++) {
    const v = CP[i]; let x = v.x * ca + v.z * sa, z = -v.x * sa + v.z * ca, y = v.y; const y2 = y * ct - z * st; z = y * st + z * ct; y = y2;
    if (z < -.1) continue;
    const s = (1.5 + z * 1.5) * d, al = (.15 + z * .85) * (1 - fin * .78) * fadeA;
    const band = (i % 5) < lit && (i % 7 === 0);
    cctx.globalAlpha = al; cctx.fillStyle = band ? hot : '#f3f2ee';
    cctx.fillRect(cx + x * rad - s / 2, cy + y * rad - s / 2, s, s);
  }
  cctx.globalAlpha = 1;
  cctx.strokeStyle = 'rgba(255,255,255,' + (.13 * fadeA) + ')'; cctx.lineWidth = d; cctx.setLineDash([2 * d, 7 * d]); cctx.lineDashOffset = -t * 20;
  cctx.beginPath(); cctx.arc(cx, cy, rad * 1.45, 0, Math.PI * 2); cctx.stroke(); cctx.setLineDash([]);
}
function frame() {
  rafScheduled = false;
  if (!stageOn || document.hidden) return;
  const now = performance.now() / 1000; seqTick(now);
  if (live || coreDirty) { drawCore(live ? now : 0); coreDirty = false; }
  schedule();
}
schedule();


  return dispose;
}
