// Holder map: bubbles sized by share, the pool apart, first-block buyers grouped, creator-fed wallets marked.
export type Group = 'pool' | 'cluster' | 'fedByCreator' | 'other';
export interface MapNode { id: string; share: number; group: Group; x: number; y: number; r: number; label?: string }
export interface HolderGraph { nodes: MapNode[]; edges: [string, string][]; findings: string[] }

export const BOX = { w: 700, h: 380 };
// a share that rounds to 0 but is not 0 reads "<0.1%", never "0%" (it must match what the scan says)
const pct = (x: number) => (x > 0 && x < 0.0005 ? '<0.1%' : (Math.round(x * 1000) / 10).toString() + '%');

export function holderGraph(
  holders: { address: string; share: number; label?: string }[],
  links: { firstBlockBuyers: string[]; fromCreator: string[]; poolShare: number; creator: string | null },
  depth: number,
): HolderGraph {
  const first = new Set(links.firstBlockBuyers.map((a) => a.toLowerCase())), fed = new Set(links.fromCreator.map((a) => a.toLowerCase()));
  const top = holders.slice(0, depth);
  const radius = (s: number) => Math.max(7, Math.min(60, 9 * Math.sqrt(s * 100)));
  const nodes: MapNode[] = [];
  if (links.poolShare > 0) nodes.push({ id: 'pool', share: links.poolShare, group: 'pool', x: 140, y: BOX.h / 2, r: radius(links.poolShare) });
  top.forEach((h, i) => {
    const a = h.address.toLowerCase();
    const group: Group = first.has(a) ? 'cluster' : fed.has(a) ? 'fedByCreator' : 'other';
    // start positions: clusters right-middle, creator-fed upper right, others spread on a spiral
    const t = i * 2.4, rr = 60 + i * 9;
    const base = group === 'cluster' ? [460, 250] : group === 'fedByCreator' ? [600, 110] : [400 + Math.cos(t) * rr * .9, 190 + Math.sin(t) * rr * .5];
    nodes.push({ id: a, share: h.share, group, x: base[0] + Math.cos(t) * 8, y: base[1] + Math.sin(t) * 8, r: radius(h.share), ...(h.label ? { label: h.label } : {}) });
  });
  // relax overlaps and keep everything inside the box
  for (let it = 0; it < 220; it++) {
    for (let i = 0; i < nodes.length; i++) for (let j = i + 1; j < nodes.length; j++) {
      const a = nodes[i], b = nodes[j]; let dx = b.x - a.x, dy = b.y - a.y; const d = Math.hypot(dx, dy) || .01, min = a.r + b.r + 4;
      if (d < min) { const push = (min - d) / 2; dx /= d; dy /= d; if (a.group !== 'pool') { a.x -= dx * push; a.y -= dy * push; } if (b.group !== 'pool') { b.x += dx * push; b.y += dy * push; } if (a.group === 'pool' && b.group === 'pool') { b.x += dx * push * 2; } }
    }
    for (const n of nodes) { n.x = Math.max(n.r, Math.min(BOX.w - n.r, n.x)); n.y = Math.max(n.r, Math.min(BOX.h - n.r, n.y)); }
  }
  const cluster = nodes.filter((n) => n.group === 'cluster'), fedN = nodes.filter((n) => n.group === 'fedByCreator');
  const edges: [string, string][] = [];
  for (let i = 1; i < cluster.length; i++) edges.push([cluster[0].id, cluster[i].id]);
  const findings: string[] = [];
  if (cluster.length) {
    const shareTxt = pct(cluster.reduce((s, n) => s + n.share, 0));
    findings.push(
      top.length === 1
        ? `The top wallet bought in the launch block · holds ${shareTxt}`
        : `${cluster.length} of the top ${top.length} wallets bought in the launch block · ${cluster.length === 1 ? 'holds' : 'hold'} ${shareTxt}`,
    );
  }
  if (fedN.length) findings.push(`${fedN.length} wallet${fedN.length > 1 ? 's' : ''} received tokens straight from the creator · ${pct(fedN.reduce((s, n) => s + n.share, 0))}`);
  if (links.poolShare > 0) findings.push(`Pool · ${pct(links.poolShare)}`);
  const topShare = top.reduce((s, h) => s + h.share, 0);
  findings.push(top.length === 1 ? `The top wallet holds ${pct(topShare)}` : `Top ${top.length} wallets hold ${pct(topShare)}`);
  return { nodes, edges, findings };
}
