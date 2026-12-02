// @ts-nocheck -- animation code kept as written; typed at the edges only.
/* eslint-disable */


/** Starts the "word masks + reveal + example report" animation inside root; returns a function that stops and cleans up everything. */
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

  let n1 = Number(opts.scansToday ?? 0), n2 = Number(opts.launches24h ?? 0);
  const fmt = (n: number) => n.toLocaleString('en-US');
/* ---------- headline word masks ---------- */
document.querySelectorAll('.split-text').forEach(el => {
  const walk = (node) => {
    [...node.childNodes].forEach(ch => {
      if (ch.nodeType === 3) { const frag = document.createDocumentFragment(); ch.textContent.split(/(\s+)/).forEach(w => { if (!w) return; if (/^\s+$/.test(w)) { frag.append(w); return; } const o = document.createElement('span'); o.className = 'w'; const i = document.createElement('span'); i.textContent = w; o.append(i); frag.append(o); }); ch.replaceWith(frag); }
      else if (ch.nodeType === 1 && ch.classList.contains('spec')) { const o = document.createElement('span'); o.className = 'w'; const i = document.createElement('span'); ch.replaceWith(o); i.append(ch); o.append(i); }
      else if (ch.nodeType === 1 && ch.tagName !== 'BR') walk(ch);
    });
  };
  walk(el);
  el.querySelectorAll('.w>span').forEach((s, k) => s.style.transitionDelay = (k * .06) + 's');
});

/* ---------- reveal on scroll ---------- */
let numsShown = false, typed = false;
const aiText = 'This token looks risky. The same wallet launched 6 tokens before and 5 of them lost all liquidity within three days. Ten wallets hold 58% of the supply, and four of them bought in the launch block.';
function countTo(el, to, ms = 1600) { const t0 = performance.now(); (function f() { const k = Math.min(1, (performance.now() - t0) / ms), e = 1 - Math.pow(1 - k, 4); el.textContent = fmt(Math.round(to * e)); if (k < 1) requestAnimationFrame(f); })(); }
const io = new IntersectionObserver(es => es.forEach(e => {
  if (!e.isIntersecting) return;
  e.target.classList.add('in');
  if (e.target.id === 'rep' && !typed) {
    typed = true;
    const el = document.getElementById('ai'); let i = 0;
    const iv = setInterval(() => { el.innerHTML = aiText.slice(0, ++i).replace('5 of them', '<mark>5 of them</mark>').replace('58%', '<mark>58%</mark>'); if (i >= aiText.length) clearInterval(iv); }, 15);
    document.querySelectorAll('#bars i').forEach((b, k) => setTimeout(() => b.style.width = b.dataset.w + '%', 300 + k * 140));
    setTimeout(() => { document.getElementById('arc').style.strokeDashoffset = 704 * (1 - .74); let v = 0; const iv2 = setInterval(() => { v += 2; document.getElementById('rv').textContent = Math.min(v, 74); if (v >= 74) clearInterval(iv2); }, 26); }, 400);
  }
  if (e.target.classList.contains('ncell') && !numsShown) { numsShown = true; countTo(document.getElementById('n1'), n1); countTo(document.getElementById('n2'), n2); }
}), { threshold: .2 });
document.querySelectorAll('.rv,.split-text,#rep,.ncell').forEach(e => io.observe(e));


  return dispose;
}
