// @ts-nocheck -- animation code kept as written; typed at the edges only.
/* eslint-disable */


/** Starts the "Lens background" animation inside root; returns a function that stops and cleans up everything. */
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

/* ---------- living background v4: "Lens" (reacts to the cursor) + Glow ----------
   Lens: a sparse constellation in three depth layers. Moving the cursor tilts the layers (parallax), and the
   area around the cursor works like a scanning lens: nearby stars and links light up and the cursor links to the
   closest ones. Now and then one star flares in a risk colour. When the cursor stops, the field settles and stops.
   No scroll movement. Touch devices get the still field. ~60 fps while easing, idle otherwise. */
{
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const hover = matchMedia('(hover: hover) and (pointer: fine)').matches;
  let mode = 'lens';

  const cv = document.createElement('canvas'); cv.id = 'bg2d'; cv.setAttribute('aria-hidden', 'true'); window.document.body.prepend(cv); extra.push(() => cv.remove());
  const x = cv.getContext('2d');
  const RISK = ['#6ef3a5', '#ffc96b', '#ff6b6b'];
  const LENS_R = 260, LINK_R = 170, TILT = 30;
  let W = 0, H = 0, stars = [], links = [], flares = [];
  const mouse = { x: 0, y: 0, tx: 0, ty: 0, ex: 0, ey: 0, on: false, a: 0 }; // tx/ty = target, ex/ey = eased tilt
  let seed = 7; const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const rnd = (a, b) => a + rand() * (b - a);

  function build() {
    const d = Math.min(1.5, devicePixelRatio || 1);
    W = innerWidth; H = innerHeight; cv.width = Math.round(W * d); cv.height = Math.round(H * d); x.setTransform(d, 0, 0, d, 0, 0);
    seed = 7;
    const n = Math.round(Math.min(150, Math.max(50, W * H / 11000)));
    stars = Array.from({ length: n }, (_, i) => ({ x: rnd(-40, W + 40), y: rnd(-40, H + 40), z: [0.35, 0.65, 1][i % 3], s: rnd(.7, 1.5), tw: rnd(0, 6.28) }));
    // constellation links: each star joins its 1–2 nearest neighbours in the same layer, if they are close
    links = [];
    for (let i = 0; i < stars.length; i++) {
      const a = stars[i];
      const near = stars.map((b, j) => ({ j, d: Math.hypot(a.x - b.x, a.y - b.y) })).filter((o) => o.j !== i && stars[o.j].z === a.z && o.d < 170).sort((p, q) => p.d - q.d).slice(0, 1 + (i % 2));
      for (const o of near) if (!links.some(([p, q]) => (p === o.j && q === i))) links.push([i, o.j]);
    }
    if (!mouse.on) { mouse.x = W * .7; mouse.y = H * .4; }
  }
  build(); addEventListener('resize', () => { build(); kick(); });

  const pos = (s) => ({ x: s.x - mouse.ex * TILT * s.z, y: s.y - mouse.ey * TILT * s.z });
  const lensK = (p) => { if (!mouse.on) return 0; const d = Math.hypot(p.x - mouse.x, p.y - mouse.y); return d > LENS_R ? 0 : Math.pow(1 - d / LENS_R, 2) * mouse.a; };

  function drawLens(t) {
    x.fillStyle = '#040405'; x.fillRect(0, 0, W, H);
    const g = x.createRadialGradient(W * .72, H * .38, 0, W * .72, H * .38, Math.max(W, H) * .65);
    g.addColorStop(0, '#0e0e12'); g.addColorStop(1, '#040405'); x.fillStyle = g; x.fillRect(0, 0, W, H);
    // soft light that follows the cursor (the lens)
    if (mouse.on && mouse.a > .01) {
      const l = x.createRadialGradient(mouse.x, mouse.y, 0, mouse.x, mouse.y, LENS_R * 1.4);
      l.addColorStop(0, `rgba(120,170,255,${(.08 * mouse.a).toFixed(3)})`); l.addColorStop(1, 'rgba(0,0,0,0)');
      x.fillStyle = l; x.fillRect(mouse.x - LENS_R * 1.5, mouse.y - LENS_R * 1.5, LENS_R * 3, LENS_R * 3);
    }
    const P = stars.map(pos);
    // links
    x.lineWidth = .7;
    for (const [i, j] of links) {
      const a = P[i], b = P[j], z = stars[i].z;
      const k = Math.max(lensK(a), lensK(b));
      const al = .035 + .05 * z + .45 * k;
      x.strokeStyle = `rgba(243,242,238,${al.toFixed(3)})`; x.beginPath(); x.moveTo(a.x, a.y); x.lineTo(b.x, b.y); x.stroke();
    }
    // stars
    for (let i = 0; i < stars.length; i++) {
      const s = stars[i], p = P[i], k = lensK(p);
      const tw = .8 + .2 * Math.sin(t * .0009 + s.tw);
      const al = (.16 + .28 * s.z) * tw + .75 * k;
      const r = s.s * (.7 + .5 * s.z) + 1.2 * k;
      x.fillStyle = `rgba(243,242,238,${Math.min(1, al).toFixed(3)})`; x.beginPath(); x.arc(p.x, p.y, r, 0, 6.29); x.fill();
    }
    // the cursor links to the closest front stars, like a scan
    if (mouse.on && mouse.a > .05) {
      const close = P.map((p, i) => ({ p, i, d: Math.hypot(p.x - mouse.x, p.y - mouse.y) })).filter((o) => o.d < LINK_R && stars[o.i].z > .5).sort((a, b) => a.d - b.d).slice(0, 3);
      for (const o of close) {
        const al = (1 - o.d / LINK_R) * .65 * mouse.a;
        x.strokeStyle = `rgba(160,200,255,${al.toFixed(3)})`; x.setLineDash([2, 4]); x.beginPath(); x.moveTo(mouse.x, mouse.y); x.lineTo(o.p.x, o.p.y); x.stroke(); x.setLineDash([]);
      }
    }
    // risk flares, in place
    flares = flares.filter((f) => t - f.t0 < 2400 && f.i < P.length);
    for (const f of flares) {
      const p = P[f.i];
      if (!p) continue; // the window shrank since this flare started: its star is gone
      const k = (t - f.t0) / 2400, a = Math.sin(Math.PI * Math.min(1, k * 1.8)) * (1 - k * .6);
      x.globalAlpha = Math.max(0, a); x.fillStyle = f.c; x.beginPath(); x.arc(p.x, p.y, 2.2, 0, 6.29); x.fill();
      x.strokeStyle = f.c; x.lineWidth = 1; x.globalAlpha = Math.max(0, a * .45); x.beginPath(); x.arc(p.x, p.y, 7, 0, 6.29); x.stroke(); x.globalAlpha = 1;
    }
  }
  function drawGlow(t) {
    x.fillStyle = '#040405'; x.fillRect(0, 0, W, H);
    const pool = (cx, cy, r, c, a) => { const g = x.createRadialGradient(cx, cy, 0, cx, cy, r); g.addColorStop(0, c.replace('A', a.toFixed(3))); g.addColorStop(1, c.replace('A', '0')); x.fillStyle = g; x.fillRect(0, 0, W, H); };
    const b = (p, ph) => .5 + .5 * Math.sin(6.2832 * (t / 1000 / p + ph));
    pool(W * .74 - mouse.ex * 20, H * .3 - mouse.ey * 20, Math.max(W, H) * .5, 'rgba(107,184,255,A)', .07 + .05 * b(14, 0));
    pool(W * .92 - mouse.ex * 30, H * .68 - mouse.ey * 30, Math.max(W, H) * .4, 'rgba(180,140,255,A)', .045 + .04 * b(18, .33));
    pool(W * .1 - mouse.ex * 14, H * .88 - mouse.ey * 14, Math.max(W, H) * .45, 'rgba(110,243,165,A)', .03 + .03 * b(22, .66));
  }

  // idle when nothing changes: animate only while the tilt is easing, the lens fades, a flare plays, or (glow) slowly
  let raf = 0, lastFlare = 0, lastPaint = 0;
  function frame(t) {
    raf = 0;
    if (document.hidden || mode === 'off') return;
    mouse.ex += (mouse.tx - mouse.ex) * .06; mouse.ey += (mouse.ty - mouse.ey) * .06;
    mouse.a += ((mouse.on ? 1 : 0) - mouse.a) * .08;
    if (mode === 'lens' && !reduce && t - lastFlare > 2800) { lastFlare = t; flares.push({ i: (Math.random() * stars.length) | 0, c: RISK[(Math.random() * 3) | 0], t0: t }); }
    if (mode === 'lens') drawLens(t); else drawGlow(t);
    lastPaint = t;
    const moving = Math.abs(mouse.tx - mouse.ex) > .002 || Math.abs(mouse.ty - mouse.ey) > .002 || Math.abs((mouse.on ? 1 : 0) - mouse.a) > .01;
    if (!reduce && (moving || flares.length || mode === 'glow')) kick(mode === 'glow' && !moving ? 66 : 0);
  }
  function kick(delay = 0) { if (raf) return; raf = -1; if (delay) setTimeout(() => { raf = 0; kick(); }, delay); else raf = requestAnimationFrame((t) => { raf = 0; frame(t); }); }
  // flares keep a gentle heartbeat even when the cursor rests
  setInterval(() => { if (mode === 'lens' && !reduce && !document.hidden) kick(); }, 2800);
  document.addEventListener('visibilitychange', () => kick());

  if (hover) {
    addEventListener('pointermove', (e) => {
      mouse.x = e.clientX; mouse.y = e.clientY; mouse.on = true;
      mouse.tx = (e.clientX / W - .5) * 2; mouse.ty = (e.clientY / H - .5) * 2; kick();
    }, { passive: true });
    document.addEventListener('pointerleave', () => { mouse.on = false; kick(); });
    addEventListener('blur', () => { mouse.on = false; kick(); });
  }
  kick();

  cv.style.display = 'block';
}

  return dispose;
}
