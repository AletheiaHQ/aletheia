// @ts-nocheck -- animation code kept as written; typed at the edges only.
/* eslint-disable */
import * as THREE from 'three';
import { LAND_MASK } from '../components/globe/landmask';
import { SPEC, RISK, rnd, latLng, TOKENS } from './shared';

/** Starts the "hero globe + scan card" animation inside root; returns a function that stops and cleans up everything. */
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

/* ---------- Elysium dot globe (three.js) ---------- */
const gcol = document.getElementById('gcol');
const cv = document.getElementById('globe');
const R = new THREE.WebGLRenderer({ canvas: cv, antialias: true, alpha: true });
R.setPixelRatio(Math.min(devicePixelRatio, 2));
const S = new THREE.Scene();
  extra.push(() => {
    S.traverse((o) => {
      o.geometry?.dispose?.();
      if (Array.isArray(o.material)) o.material.forEach((m) => m.dispose?.());
      else o.material?.dispose?.();
    });
    R.dispose(); R.forceContextLoss?.();
  });
const FOV = 30, CAMZ = 11;
const C = new THREE.PerspectiveCamera(FOV, 1, .1, 100); C.position.set(0, 0, CAMZ);
const GX = .25, GY = .05;
const G = new THREE.Group(); G.position.set(GX, GY, 0); G.rotation.z = .3; S.add(G);   // tilt + drag pitch
const E = new THREE.Group(); G.add(E);                                                     // the earth: spins
const RAD = 2.05;
const fib = (i, n) => { const y = 1 - (i / (n - 1)) * 2, r = Math.sqrt(1 - y * y), th = Math.PI * (3 - Math.sqrt(5)) * i; return new THREE.Vector3(Math.cos(th) * r, y, Math.sin(th) * r); };

// dark body with a soft gradient so it reads as a sphere
G.add(new THREE.Mesh(new THREE.SphereGeometry(RAD * .985, 96, 48), new THREE.ShaderMaterial({
  vertexShader: `varying vec3 vN; void main(){ vN = normalize(normalMatrix * normal); gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.); }`,
  fragmentShader: `varying vec3 vN; void main(){ float f = clamp(vN.z, 0., 1.); float rim = pow(1. - f, 3.);
    vec3 c = mix(vec3(.010,.012,.026), vec3(.032,.038,.070), pow(f, 2.)) + vec3(.10,.13,.30) * rim * .35; gl_FragColor = vec4(c, 1.); }`,
})));

// land dots: small rounded squares, like pixels of data; a scan band brightens them as it passes
const dotMat = new THREE.ShaderMaterial({
  transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
  uniforms: { uT: { value: 0 }, uPx: { value: 1 }, uSw: { value: 0 } },
  vertexShader: `uniform float uT, uPx, uSw; attribute float aR; attribute vec3 aC; varying float vA; varying vec3 vC; varying float vB;
    void main(){ vec4 mv = modelViewMatrix * vec4(position,1.); gl_Position = projectionMatrix * mv;
      vec3 n = normalize(normalMatrix * normalize(position)); float f = clamp(n.z, 0., 1.);
      float cy = (modelViewMatrix * vec4(0.,0.,0.,1.)).y; float band = exp(-pow((mv.y - cy - uSw) * 6., 2.)) * f;
      float tw = .82 + .18 * sin(uT * (1.2 + aR * 2.) + aR * 40.);
      gl_PointSize = (21. + aR * 5.) * (1. + band * .5) * uPx / -mv.z;
      vA = (0.06 + pow(f, .8) * .94) * tw; vB = band; vC = aC; }`,
  fragmentShader: `varying float vA; varying vec3 vC; varying float vB;
    void main(){ vec2 q = abs(gl_PointCoord - .5); float d = max(q.x, q.y); float a = smoothstep(.34, .22, d);
      vec3 c = mix(vC, vec3(.70, 1., .92), vB * .9); gl_FragColor = vec4(c * a * (vA + vB * 1.1), 1.); }`,
});

let landPts = [], ready = false;
function buildLand(mask) {
  const N = 40000, pos = [], rr = [], cc = [];
  for (let i = 0; i < N; i++) {
    const v = fib(i, N);
    if (mask) {
      const [lat, lng] = latLng(v);
      const px = Math.min(mask.w - 1, Math.floor((lng + 180) / 360 * mask.w)), py = Math.min(mask.h - 1, Math.floor((90 - lat) / 180 * mask.h));
      if (!mask.land(px, py)) continue;                         // water: no dot
    }
    landPts.push(v.clone());
    const p = v.multiplyScalar(RAD); pos.push(p.x, p.y, p.z); rr.push(rnd(i, 3));
    const colored = rnd(i, 9) < .035; const c = new THREE.Color(colored ? SPEC[Math.floor(rnd(i, 5) * 5)] : '#cdd5f2'); cc.push(c.r, c.g, c.b);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); g.setAttribute('aR', new THREE.Float32BufferAttribute(rr, 1)); g.setAttribute('aC', new THREE.Float32BufferAttribute(cc, 3));
  E.add(new THREE.Points(g, dotMat));
  buildArcs(); ready = true; if (pendingTk !== null) scanCycle(pendingTk); else if (!opts.live) scanCycle(0);
}
(() => {
  const b = Uint8Array.from(atob(LAND_MASK), c => c.charCodeAt(0));
  setTimeout(() => buildLand({ w: 512, h: 256, land: (x, y) => (b[(y * 512 + x) >> 3] >> ((y * 512 + x) & 7)) & 1 }), 0);
})();

// faint graticule
{
  const pts = [], seg = 120;
  for (let lat = -60; lat <= 60; lat += 30) { const y = Math.sin(lat * Math.PI / 180), r = Math.cos(lat * Math.PI / 180); for (let s = 0; s < seg; s++) { const a = s / seg * Math.PI * 2, b = (s + 1) / seg * Math.PI * 2; pts.push(Math.cos(a) * r, y, Math.sin(a) * r, Math.cos(b) * r, y, Math.sin(b) * r); } }
  for (let lo = 0; lo < 180; lo += 30) { const t = lo * Math.PI / 180; for (let s = 0; s < seg; s++) { const a = s / seg * Math.PI * 2, b = (s + 1) / seg * Math.PI * 2; pts.push(Math.cos(t) * Math.sin(a), Math.cos(a), Math.sin(t) * Math.sin(a), Math.cos(t) * Math.sin(b), Math.cos(b), Math.sin(t) * Math.sin(b)); } }
  const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(pts.map(v => v * RAD * 1.003), 3));
  E.add(new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: '#8ea0ff', transparent: true, opacity: .06, depthWrite: false })));
}

// holographic atmosphere: spectrum fresnel rim with fine scanlines
const atm = new THREE.Mesh(new THREE.SphereGeometry(RAD * 1.15, 64, 32), new THREE.ShaderMaterial({
  transparent: true, depthWrite: false, side: THREE.BackSide, blending: THREE.AdditiveBlending, uniforms: { uT: { value: 0 } },
  vertexShader: `varying vec3 vN; varying vec3 vV; varying vec3 vP; void main(){ vec4 mv = modelViewMatrix * vec4(position,1.); vN = normalize(normalMatrix * normal); vV = normalize(-mv.xyz); vP = mv.xyz; gl_Position = projectionMatrix * mv; }`,
  fragmentShader: `uniform float uT; varying vec3 vN; varying vec3 vV; varying vec3 vP; void main(){ float f = pow(clamp(1. + dot(vN, vV), 0., 1.), 5.);
    vec3 a = vec3(.42,.72,1.), b = vec3(.71,.55,1.), c = vec3(.43,.95,.65); float k = vP.y / 2.6 * .5 + .5;
    vec3 col = mix(mix(c, a, smoothstep(0., .5, k)), b, smoothstep(.5, 1., k));
    float scan = .88 + .12 * sin(vP.y * 60. - uT * 2.); gl_FragColor = vec4(col * f * .55 * scan, 1.); }`,
}));
S.add(atm);

// arcs between land points with travelling packets
const arcMat = new THREE.ShaderMaterial({
  transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, uniforms: { uT: { value: 0 } },
  vertexShader: `attribute float aU, aO; attribute vec3 aC; varying float vU, vO, vZ; varying vec3 vC; void main(){ vU = aU; vO = aO; vC = aC; vZ = normalize(normalMatrix * normalize(position)).z; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.); }`,
  fragmentShader: `uniform float uT; varying float vU, vO, vZ; varying vec3 vC; void main(){ float head = fract(uT * (.16 + vO * .14) + vO * 7.); float d = head - vU; float pulse = d > 0. ? exp(-d * 12.) : 0.;
    float ends = smoothstep(0., .08, vU) * smoothstep(1., .92, vU); float vis = smoothstep(-.3, .25, vZ);
    gl_FragColor = vec4((vC * .10 * ends + vC * pulse * 2.4) * vis, 1.); }`,
});
function buildArcs() {
  const NA = 20, SEG = 72, ap = [], au = [], ao = [], ac = [], idx = [];
  for (let a = 0, k = 0; a < NA; a++) {
    let p, q, tries = 0;
    do { p = landPts[Math.floor(rnd(a, 71 + tries) * landPts.length)]; q = landPts[Math.floor(rnd(a, 91 + tries) * landPts.length)]; tries++; } while ((p.angleTo(q) < .35 || p.angleTo(q) > 1.5) && tries < 30);
    const h = 1.06 + p.angleTo(q) * .22, c = new THREE.Color(SPEC[a % 5]);
    for (let s = 0; s < SEG; s++, k++) {
      const u = s / (SEG - 1), v = p.clone().lerp(q, u).normalize().multiplyScalar(RAD * (1 + (h - 1) * Math.sin(Math.PI * u)));
      ap.push(v.x, v.y, v.z); au.push(u); ao.push(rnd(a, 73)); ac.push(c.r, c.g, c.b); if (s) idx.push(k - 1, k);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(ap, 3)); g.setAttribute('aU', new THREE.Float32BufferAttribute(au, 1)); g.setAttribute('aO', new THREE.Float32BufferAttribute(ao, 1)); g.setAttribute('aC', new THREE.Float32BufferAttribute(ac, 3)); g.setIndex(idx);
  E.add(new THREE.LineSegments(g, arcMat));
}

// pick a land point that currently faces the viewer, close to a preferred screen direction
const qW = new THREE.Quaternion();
function pickLand(pref, minF = .5) {
  if (!landPts.length) return null;
  E.updateMatrixWorld(true); E.getWorldQuaternion(qW);
  let best = null, bs = -1e9;
  for (let i = 0; i < 500; i++) {
    const v = landPts[Math.floor(Math.random() * landPts.length)], n = v.clone().applyQuaternion(qW);
    if (n.z < minF) continue;
    const s = pref ? -Math.hypot(n.x - pref[0], n.y - pref[1]) : Math.random();
    if (s > bs) { bs = s; best = v; }
  }
  return best;
}

// launch pings: ring + dot + a light tower rising from the land
const pings = Array.from({ length: 18 }, () => {
  const ring = new THREE.Mesh(new THREE.RingGeometry(.9, 1, 48), new THREE.MeshBasicMaterial({ transparent: true, side: THREE.DoubleSide, depthWrite: false, blending: THREE.AdditiveBlending }));
  const dot = new THREE.Mesh(new THREE.CircleGeometry(.028, 16), new THREE.MeshBasicMaterial({ transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide }));
  const tg = new THREE.BufferGeometry(); tg.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 0, 0, 0], 3)); tg.setAttribute('color', new THREE.Float32BufferAttribute([1, 1, 1, 0, 0, 0], 3));
  const tower = new THREE.Line(tg, new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending }));
  ring.visible = dot.visible = tower.visible = false; E.add(ring, dot, tower);
  return { ring, dot, tower, t0: -9, p: new THREE.Vector3(), h: .3 };
});
let pi = 0;
function spawnPing(t) {
  const v = pickLand(null, .35); if (!v) return;
  const p = pings[pi++ % pings.length], r = Math.random();
  const col = new THREE.Color(r < .55 ? RISK.low : r < .8 ? RISK.mid : RISK.high);
  p.p.copy(v).multiplyScalar(RAD * 1.004); p.h = .18 + Math.random() * .42;
  [p.ring, p.dot].forEach(o => { o.position.copy(p.p); o.lookAt(p.p.clone().multiplyScalar(2)); o.material.color.copy(col); o.visible = true; });
  const c = p.tower.geometry.attributes.color; c.setXYZ(0, col.r, col.g, col.b); c.setXYZ(1, 0, 0, 0); c.needsUpdate = true;
  p.tower.visible = true; p.t0 = t;
}

// the scanned token's beacon
const bc = new THREE.Mesh(new THREE.SphereGeometry(.045, 16, 12), new THREE.MeshBasicMaterial({ color: '#ff6b6b' }));
const br = new THREE.Mesh(new THREE.RingGeometry(.1, .115, 48), new THREE.MeshBasicMaterial({ color: '#ff6b6b', transparent: true, side: THREE.DoubleSide }));
bc.visible = br.visible = false; E.add(bc, br);
let beaconLL = [0, 0];
function placeBeacon(col) {
  const v = pickLand([-.38, -.12], .6); if (!v) return;
  const p = v.clone().multiplyScalar(RAD * 1.006); bc.position.copy(p); br.position.copy(p); br.lookAt(p.clone().multiplyScalar(2));
  bc.material.color.set(col); br.material.color.set(col); bc.visible = br.visible = true; beaconLL = latLng(v);
}

// scan sweep ring + orbit with a glint
const sweep = new THREE.Mesh(new THREE.RingGeometry(.994, 1.0, 180), new THREE.MeshBasicMaterial({ color: '#bff7e0', transparent: true, opacity: .5, side: THREE.DoubleSide, depthWrite: false, blending: THREE.AdditiveBlending }));
sweep.rotation.x = Math.PI / 2 - .16; S.add(sweep);
const orbit = new THREE.Group(); orbit.rotation.set(1.18, .2, -.35); S.add(orbit);
orbit.add(new THREE.Mesh(new THREE.TorusGeometry(RAD * 1.38, .0035, 8, 240), new THREE.MeshBasicMaterial({ color: '#b48cff', transparent: true, opacity: .32, blending: THREE.AdditiveBlending, depthWrite: false })));
const glint = new THREE.Mesh(new THREE.SphereGeometry(.03, 16, 12), new THREE.MeshBasicMaterial({ color: '#ffffff' }));
const glintHalo = new THREE.Mesh(new THREE.CircleGeometry(.07, 32), new THREE.MeshBasicMaterial({ color: '#b48cff', transparent: true, opacity: .4, blending: THREE.AdditiveBlending, depthWrite: false }));
orbit.add(glint, glintHalo);

// sizing
let W = 1, H = 1;
function size() { const r = gcol.getBoundingClientRect(); W = r.width; H = r.height; R.setSize(W, H, false); C.aspect = W / H; const mob = W < 700; G.position.y = mob ? 1.15 : GY; C.position.z = mob ? 12.5 : CAMZ; C.updateProjectionMatrix(); dotMat.uniforms.uPx.value = H / 660 * Math.min(devicePixelRatio, 2) * 1.2; }
size(); addEventListener('resize', size);

// drag to rotate, with momentum; hover adds a small parallax
let spin = -.15, tilt = .18, vel = 0, dragging = false, lx = 0, ly = 0, lt = 0, hx = 0, hy = 0, dragged = false;
const AUTO = .09;
cv.addEventListener('pointerdown', e => { dragging = true; lx = e.clientX; ly = e.clientY; lt = performance.now(); vel = 0; cv.setPointerCapture(e.pointerId); gcol.classList.add('grabbing'); });
addEventListener('pointermove', e => {
  hx = e.clientX / innerWidth - .5; hy = e.clientY / innerHeight - .5;
  if (!dragging) return;
  const now = performance.now(), dt = Math.max(1, now - lt) / 1000, dx = e.clientX - lx, dy = e.clientY - ly;
  spin += dx * .0065; tilt = Math.max(-.7, Math.min(.7, tilt + dy * .004)); vel = vel * .5 + (dx * .0065 / dt) * .5;
  lx = e.clientX; ly = e.clientY; lt = now;
  if (!dragged && Math.abs(dx) > 2) { dragged = true; gcol.classList.add('dragged'); }
});
addEventListener('pointerup', () => { if (!dragging) return; dragging = false; gcol.classList.remove('grabbing'); });

// HUD overlay
const hudRing = document.getElementById('hRing'), hudTicks = document.getElementById('hTicks'), hudBrk = document.getElementById('hBrk'), tgt = document.getElementById('hTgt'), coord = document.getElementById('hCoord');
const ll = document.getElementById('ll'), lc = document.getElementById('lc'), card = document.getElementById('gcard');
const tmp = new THREE.Vector3(), ctr = new THREE.Vector3();
const t0 = performance.now(); let last = t0, lastPing = 0, globeOn = true, rafScheduled = false;
function schedule() {
  if (!alive || rafScheduled || !globeOn || document.hidden) return;
  rafScheduled = true;
  requestAnimationFrame(loop);
}
new IntersectionObserver(es => {
  es.forEach(e => { globeOn = e.isIntersecting; });
  if (globeOn) { last = performance.now(); schedule(); }
}, { rootMargin: '80px' }).observe(gcol);
const onVis = () => { if (!document.hidden) { last = performance.now(); schedule(); } };
window.document.addEventListener('visibilitychange', onVis);
extra.push(() => window.document.removeEventListener('visibilitychange', onVis));
function loop() {
  rafScheduled = false;
  if (!globeOn || document.hidden) return;
  const now = performance.now(), t = (now - t0) / 1000, dt = Math.min(.05, (now - last) / 1000); last = now;
  if (!dragging) { spin += (AUTO + vel) * dt; vel *= Math.pow(.04, dt); }
  E.rotation.y = spin;
  G.rotation.x = tilt + (dragging ? 0 : hy * .12); G.position.x = (W < 700 ? 0 : GX) + (dragging ? 0 : hx * .12);
  atm.position.copy(G.position); orbit.position.copy(G.position);
  dotMat.uniforms.uT.value = t; arcMat.uniforms.uT.value = t; atm.material.uniforms.uT.value = t;
  // sweep
  const sy = Math.sin(t * .5) * RAD * .9; dotMat.uniforms.uSw.value = sy;
  const sr = Math.sqrt(Math.max(0, RAD * RAD - sy * sy)) * 1.012; sweep.position.set(G.position.x, G.position.y + sy, 0); sweep.scale.setScalar(sr); sweep.material.opacity = .45 * (sr / RAD);
  const a = t * .35; glint.position.set(Math.cos(a) * RAD * 1.38, Math.sin(a) * RAD * 1.38, 0); glintHalo.position.copy(glint.position);
  // pings + towers
  if (ready && t - lastPing > .38) { spawnPing(t); lastPing = t; }
  pings.forEach(p => {
    const k = (t - p.t0) / 2.6; if (k > 1) { p.ring.visible = p.dot.visible = p.tower.visible = false; return; }
    p.ring.scale.setScalar(.03 + k * .26); p.ring.material.opacity = (1 - k) * .85; p.dot.material.opacity = Math.min(1, (1 - k) * 2);
    const g = Math.min(1, k * 3.5), top = p.p.clone().multiplyScalar(1 + p.h * (1 - Math.pow(1 - g, 3)) / RAD * RAD * .5);
    const pa = p.tower.geometry.attributes.position; pa.setXYZ(0, p.p.x, p.p.y, p.p.z); pa.setXYZ(1, top.x, top.y, top.z); pa.needsUpdate = true;
    p.tower.material.opacity = 1 - k;
  });
  const pu = (Math.sin(t * 3) + 1) / 2; br.scale.setScalar(1 + pu * .8); br.material.opacity = 1 - pu * .7;
  R.render(S, C);

  // HUD follows the globe on screen
  ctr.copy(G.position).project(C); const cx = (ctr.x * .5 + .5) * W, cy = (-ctr.y * .5 + .5) * H;
  const rp = RAD / (C.position.z * Math.tan(FOV * Math.PI / 360)) * H / 2;
  hudRing.setAttribute('cx', cx); hudRing.setAttribute('cy', cy); hudRing.setAttribute('r', rp * 1.24); hudRing.setAttribute('transform', `rotate(${t * 6} ${cx} ${cy})`);
  hudTicks.setAttribute('cx', cx); hudTicks.setAttribute('cy', cy); hudTicks.setAttribute('r', rp * 1.31); hudTicks.setAttribute('transform', `rotate(${-t * 3} ${cx} ${cy})`);
  const b = rp * 1.18, L = 16;
  hudBrk.setAttribute('d', [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([sx, sy2]) => `M${cx + sx * b} ${cy + sy2 * b - sy2 * L}V${cy + sy2 * b}H${cx + sx * b - sx * L}`).join(''));
  // beacon target + leader line
  if (bc.visible) {
    bc.getWorldPosition(tmp); const facing = tmp.clone().sub(G.position).normalize().z; tmp.project(C);
    const x = (tmp.x * .5 + .5) * W, y = (-tmp.y * .5 + .5) * H, s = 11, k2 = 5;
    tgt.setAttribute('d', `M${x - s} ${y - s + k2}V${y - s}H${x - s + k2}M${x + s - k2} ${y - s}H${x + s}V${y - s + k2}M${x + s} ${y + s - k2}V${y + s}H${x + s - k2}M${x - s + k2} ${y + s}H${x - s}V${y + s - k2}`);
    const [la, lo] = beaconLL;
    coord.setAttribute('x', x + 18); coord.setAttribute('y', y - 14);
    coord.textContent = `LAT ${Math.abs(la).toFixed(1)}°${la >= 0 ? 'N' : 'S'} · LNG ${Math.abs(lo).toFixed(1)}°${lo >= 0 ? 'E' : 'W'}`;
    const cr = card.getBoundingClientRect(), gr = gcol.getBoundingClientRect(), ax = cr.right - gr.left - 28, ay = cr.top - gr.top;
    ll.setAttribute('x1', ax); ll.setAttribute('y1', ay); ll.setAttribute('x2', x); ll.setAttribute('y2', y);
    lc.setAttribute('cx', x); lc.setAttribute('cy', y);
    const vis = facing > .15 ? 1 : 0; ll.style.opacity = vis * .8; lc.style.opacity = vis; tgt.style.opacity = vis; coord.style.opacity = vis * .9;
  }
  schedule();
}
schedule();

/* ---------- scan card cycle ---------- */

const sc = document.getElementById('sc');
let pendingTk = null;
function scanCycle(i = 0) {
  if (!ready) { pendingTk = i; return; }
  const tk = typeof i === 'object' ? i : TOKENS[i % TOKENS.length];
  card.classList.remove('show'); void card.offsetWidth;
  document.getElementById('gname').textContent = tk.name; document.getElementById('gaddr').textContent = tk.addr; document.getElementById('gpad').textContent = tk.pad;
  document.getElementById('glev').textContent = tk.lvl; document.getElementById('glev').style.color = sc.style.color = tk.c;
  document.getElementById('gpdot').style.background = tk.c; ll.setAttribute('stroke', tk.c); lc.setAttribute('fill', tk.c); tgt.setAttribute('stroke', tk.c); coord.setAttribute('fill', tk.c);
  const grows = document.getElementById('grows');
  grows.textContent = '';
  tk.rows.forEach(([k, v, r], j) => {
    const row = document.createElement('div');
    row.className = 'gr';
    row.style.setProperty('--c', RISK[r] ?? RISK.unknown);
    row.style.transitionDelay = (.35 + j * .12) + 's';
    const dot = document.createElement('i');
    const lbl = document.createElement('span');
    lbl.textContent = String(k ?? '');
    const val = document.createElement('b');
    val.textContent = String(v ?? '');
    row.append(dot, lbl, val);
    grows.appendChild(row);
  });
  if (tk.idle) { bc.visible = br.visible = false; [ll, lc, tgt, coord].forEach((el) => { el.style.opacity = 0; }); } else placeBeacon(tk.c);
  card.classList.add('show');
  if (tk.score == null) { sc.textContent = '—'; } else { sc.textContent = 0; let v = 0; const iv = setInterval(() => { v += 2; sc.textContent = Math.min(v, tk.score); if (v >= tk.score) clearInterval(iv); }, 20); }
}


/* ---------- typing in the hero scan field ---------- */
const field = document.getElementById('field');
const addr = ['0x7a3c4e19d0b2f6a8c51e3d70b9a2c4e6f81091fe', 'dexscreener.com/elysium/0x3ef8e5806944564913da', '0x2b9f7d14c6e0a83b5f91d2c7e4a6b08f3d5c9e72'];
let ai = 0;
const wait = (ms) => new Promise(r => setTimeout(r, ms));
async function typeAddr() {
  await wait(1800);
  while (true) {
    const a = addr[ai++ % addr.length];
    const fit = Math.floor((field.clientWidth - 24) / 8.3), shown = a.length <= fit ? a : a.includes('/') ? a.slice(0, Math.max(14, fit - 1)) + '…' : a.slice(0, 12) + '…' + a.slice(-8);
    for (let i = 0; i <= shown.length; i++) {
      field.textContent = shown.slice(0, i);
      const caret = document.createElement('span');
      caret.className = 'caret';
      field.appendChild(caret);
      await wait(a === shown ? 24 : 40);
    }
    scanCycle((ai - 1) % addr.length);
    await wait(6400);
    field.innerHTML = '<span class="ph">Token, wallet or DexScreener link</span>';
    await wait(900);
  }
}
if (opts.typing !== false) typeAddr();

  (root as any).__scanCycle = (i: any) => scanCycle(i);

  return dispose;
}
