// Everything a scan found, in a compact shape the AI can read before the first question (Ask Aletheia).
// Built in the browser from the report, checked and turned into prompt text by the Worker.
import { CHECK_IDS, type Band, type CheckId, type ExitSimulation, type ForcedHigh, type HookXRay, type Level, type ScanReport } from './types';
import { SCORE } from '../scan/config';
import { forcedHighList, isReportComplete } from '../scan/score';
import { exitSizeStatusText } from '../scan/checks/exit';

export interface AskFacts {
  token: { address: string; name: string; symbol: string; launchpad: string | null; createdBlock: number | null; creator: string | null };
  score: number | null;
  band: string | null;
  partial?: boolean;
  forcedHigh?: ForcedHigh | null;
  forcedHighs?: ForcedHigh[];
  exit?: ExitSimulation | null;
  hookXRay?: HookXRay | null;
  firstBlockBuyPct?: number | null;
  checks: { id: CheckId; level: Level; value: string; evidence: string[] }[];
  creatorMeta?: { totalEarlier: number; diedCount: number; checkedCount?: number; launches24h?: number; launchFarm?: boolean; medianLifeMin?: number | null };
  holders?: { top: { address: string; pct: number; label?: string }[]; poolPct: number | null; burnPct?: number | null; firstBlockBuyers: number; fromCreator: number };
}

export const LIMITS = { evidence: 8, evidenceLen: 160, value: 120, top: 5 };
/** Summary lines (counts, "left out", "serial launcher") before per-token lines like "0x32d3…edc8: still trading", so the cut never drops them. */
const summaryFirst = (ev: string[]) => [...ev.filter((e) => !/^0x[0-9a-f]{4}…/i.test(e)), ...ev.filter((e) => /^0x[0-9a-f]{4}…/i.test(e))];
const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

/** The scan as facts for the AI. Extra fields on the holders check (wallet list, pool share) are included when present. */
export function factsFrom(r: ScanReport): AskFacts | null {
  if (!r.token) return null;
  const t = r.token;
  const h = r.checks.find((c) => c.id === 'holders') as (ScanReport['checks'][number] & { holders?: { address: string; share: number; label?: string }[]; poolShare?: number; burnShare?: number; firstBlockBuyers?: string[]; fromCreator?: string[] }) | undefined;
  const cr = r.checks.find((c) => c.id === 'creator') as (ScanReport['checks'][number] & { totalEarlier?: number; diedCount?: number; checkedCount?: number; launches24h?: number; launchFarm?: boolean; medianLifeMin?: number | null }) | undefined;
  const fhs = forcedHighList(r);
  const partial = !isReportComplete(r);
  return {
    token: { address: t.address, name: cut(t.name, 40), symbol: cut(t.symbol, 32), launchpad: t.launchpad, createdBlock: t.createdBlock, creator: t.creator ?? null },
    score: r.score, band: r.band,
    ...(partial ? { partial: true } : {}),
    ...(fhs[0] ? { forcedHigh: fhs[0] } : {}),
    ...(fhs.length ? { forcedHighs: fhs } : {}),
    ...(r.exit ? { exit: r.exit } : {}),
    ...(r.hookXRay ? { hookXRay: r.hookXRay } : {}),
    ...(typeof r.firstBlockBuyPct === 'number' ? { firstBlockBuyPct: Math.round(r.firstBlockBuyPct * 100) / 100 } : {}),
    checks: CHECK_IDS.map((id) => {
      const c = r.checks.find((x) => x.id === id) ?? { id, level: 'unknown' as const, value: '—', evidence: [] };
      return { id, level: c.level, value: cut(c.value, LIMITS.value), evidence: summaryFirst(c.evidence).slice(0, LIMITS.evidence).map((e) => cut(e, LIMITS.evidenceLen)) };
    }),
    ...(cr && typeof cr.totalEarlier === 'number' && typeof cr.diedCount === 'number' ? { creatorMeta: {
      totalEarlier: cr.totalEarlier,
      diedCount: cr.diedCount,
      ...(typeof cr.checkedCount === 'number' ? { checkedCount: cr.checkedCount } : {}),
      ...(typeof cr.launches24h === 'number' ? { launches24h: cr.launches24h } : {}),
      ...(typeof cr.launchFarm === 'boolean' ? { launchFarm: cr.launchFarm } : {}),
      ...(cr.medianLifeMin !== undefined ? { medianLifeMin: cr.medianLifeMin } : {}),
    } } : {}),
    ...(h?.holders ? { holders: {
      top: h.holders.slice(0, LIMITS.top).map((x) => ({ address: x.address, pct: Math.round(x.share * 10000) / 100, ...(x.label ? { label: x.label } : {}) })),
      poolPct: typeof h.poolShare === 'number' ? Math.round(h.poolShare * 1000) / 10 : null,
      burnPct: typeof h.burnShare === 'number' && h.burnShare > 0 ? Math.round(h.burnShare * 1000) / 10 : null,
      firstBlockBuyers: h.firstBlockBuyers?.length ?? 0, fromCreator: h.fromCreator?.length ?? 0,
    } } : {}),
  };
}

const NAME: Record<CheckId, string> = { creator: 'Creator history', holders: 'Holders', exit: 'Exit', liquidity: 'Liquidity', contract: 'Contract + hook', socials: 'Socials', live: 'Live behaviour' };
const PAD: Record<string, string> = { montra: 'Montra', ascend: 'Ascend', eleos: 'Eleos' };

/** The facts as plain lines for the prompt. */
export function factsText(f: AskFacts): string {
  const t = f.token, lines: string[] = [];
  lines.push(`Token: $${t.symbol} (${t.name}), contract ${t.address} on Elysium.`);
  lines.push(`Launchpad: ${t.launchpad ? PAD[t.launchpad] ?? t.launchpad : 'not launched through Montra, Ascend or Eleos'}${t.createdBlock ? `, pool created at block ${t.createdBlock}` : ''}.`);
  if (t.creator) lines.push(`Creator wallet: ${t.creator}.`);
  lines.push(f.score === null ? 'Risk score: not enough data (fewer than 3 checks could be read).' : `Risk score: ${f.score} out of 100 (${f.band} risk). 0 is safest. Bands: 0-30 low, 31-60 caution, 61-100 high.`);
  if (f.partial) {
    lines.push('Scan status: partial scan (some checks could not be read).');
  }
  const fhs = f.forcedHighs && f.forcedHighs.length ? f.forcedHighs : f.forcedHigh ? [f.forcedHigh] : [];
  if (fhs.length) {
    lines.push(`Forced HIGH: ${fhs.map((x) => x.reason).join('; ')} (score floored at ${SCORE.forcedHighFloor}).`);
  }
  if (typeof f.firstBlockBuyPct === 'number') {
    lines.push(`Launch-block net buying: ${f.firstBlockBuyPct}% of total supply bought in the launch block (net of sells).`);
  }
  if (f.score !== null) {
    const known = f.checks.filter((c) => c.level !== 'unknown');
    if (known.length >= SCORE.minKnown) {
      let w = 0, sum = 0;
      for (const c of known) { w += SCORE.weights[c.id]; sum += SCORE.weights[c.id] * SCORE.points[c.level as Band]; }
      const avg = Math.round(sum / w);
      if (f.score > avg) {
        const critHighs = known.filter((c) => c.level === 'high' && c.id !== 'socials').map((c) => c.id);
        const why = critHighs.includes('contract')
          ? 'contract is high risk'
          : critHighs.length >= 2
            ? `${critHighs.join(' and ')} are high risk`
            : `${critHighs[0] ?? 'a critical check'} is high risk`;
        lines.push(`Score rule: floored at ${f.score} because ${why} (weighted average alone is ${avg}).`);
      }
    }
  }
  for (const c of f.checks) {
    lines.push(`${NAME[c.id]}: ${c.level.toUpperCase()} - ${c.value}.`);
    // M6: spell the creator's record out in words from structured counts (or fallback regex) so the AI never counts manually
    if (c.id === 'creator') {
      if (f.creatorMeta) {
        const cm = f.creatorMeta;
        const allFmt = cm.totalEarlier.toLocaleString('en-US');
        const checked = cm.checkedCount ?? cm.totalEarlier;
        const farmBit = cm.launchFarm && cm.launches24h ? ` (${cm.launches24h} launches in the last 24 hours — flagged as a launch farm)` : '';
        const sliceBit = cm.totalEarlier > checked ? `of the newest ${checked} checked on chain, ${cm.diedCount} died` : `${cm.diedCount} of ${checked} died`;
        const lifeBit = cm.medianLifeMin ? ` with a median lifetime of ${cm.medianLifeMin} minutes` : '';
        lines.push(`  * In words: the creator launched ${allFmt} earlier token${cm.totalEarlier === 1 ? '' : 's'}${farmBit}; ${sliceBit}${lifeBit}.`);
      } else {
        const m = /(\d+) of (\d+) (?:died|rugged)/.exec(c.value);
        if (m) {
          const [, dead, known] = m.map(Number);
          const all = Number(/(\d[\d,]*)(?: or more)? earlier tokens from this wallet/.exec(c.evidence.join(' '))?.[1]?.replace(/,/g, '') ?? /· (\d+) launches/.exec(c.value)?.[1] ?? known);
          const more = /or more earlier tokens/.test(c.evidence.join(' ')) ? ' or more' : '';
          lines.push(`  * In words: the creator launched ${all.toLocaleString('en-US')}${more} earlier token${all === 1 ? '' : 's'}${all > known ? ` (${all - known} without liquidity data, not counted)` : ''}; of the ${known} with data, ${dead} died and ${known - dead} are still trading.`);
        }
      }
    }
    for (const e of c.evidence) lines.push(`  * ${e}`);
  }
  if (f.hookXRay) {
    const hx = f.hookXRay;
    const permText = hx.permissions.length ? hx.permissions.map((p) => `${p.name} (${p.label})`).join('; ') : 'none';
    lines.push(
      `Hook X-ray: ${hx.name}${hx.address ? ` (${hx.address})` : ''}, dynamic fee: ${hx.dynamicFee ? 'yes' : 'no'}, upgradeable: ${hx.upgradeable === true ? 'yes' : hx.upgradeable === false ? 'no' : 'unknown'}${hx.measuredSellFeePct !== null ? `, measured sell fee: ${hx.measuredSellFeePct}%` : ''}. Lock: ${hx.lockSummary} Permissions: ${permText}.`,
    );
  }
  if (f.exit && f.exit.sizes.length) {
    const impWord = f.exit.feePct === null ? 'price impact and fees' : 'impact';
    const sizeText = f.exit.sizes
      .map((s) => (s.status === 'quoted' && s.usdOut !== null ? `$${s.usdIn} -> $${s.usdOut} (${impWord} ${s.impactPct ?? 0}%)` : `$${s.usdIn} -> ${exitSizeStatusText(s.status)}`))
      .join(', ');
    lines.push(`Exit simulation (block #${f.exit.simulatedBlock ?? 'latest'}): ${sizeText}${f.exit.feePct !== null ? `, fee ${f.exit.feePct}%` : ', fee not measured'}.`);
  }
  if (f.holders) {
    const h = f.holders, me = t.creator?.toLowerCase();
    if (h.top.length) lines.push(`Largest wallets: ${h.top.map((x, i) => `#${i + 1} ${x.label ? x.label : `${x.address.slice(0, 6)}…${x.address.slice(-4)}${x.address.toLowerCase() === me ? ' (the creator)' : ''}`} ${x.pct === 0 ? 'under 0.01' : x.pct}%`).join(', ')} (share of the total supply, outside the pool).`);
    if (h.poolPct !== null) lines.push(`The pool holds ${h.poolPct}% of the supply.`);
    if (h.burnPct != null && h.burnPct > 0) lines.push(`${h.burnPct}% of the supply sits in burn addresses.`);
    if (h.top.length && h.top[0].pct < 1 && h.poolPct !== null && h.poolPct > h.top[0].pct) {
      lines.push(`So the largest holder is the pool itself; no wallet outside the pool holds 1% or more.`);
    }
    lines.push(`${h.firstBlockBuyers} wallets bought in the launch block; ${h.fromCreator} wallets got tokens straight from the creator.`);
  }
  lines.push('Not checked by Aletheia: X account age, funding links between wallets, the rules inside a custom pool hook, price or chart data.');
  return lines.join('\n');
}
