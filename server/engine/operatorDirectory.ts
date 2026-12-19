// Stage 3 D5: Read-only Operators directory built strictly from stored operator groups and trace jobs.
// Zero RPC calls at request time; 60 s in-memory cache per store instance; same 2-wallet accepted-link rule as D2.
import type {
  Launchpad,
  OperatorDirectoryRow,
  OperatorDirectorySort,
  OperatorGroup,
  OperatorsDirectoryHealth,
  OperatorsDirectoryResponse,
  OperatorsDirectoryTotals,
  OperatorTraceJob,
  OperatorTraceState,
} from '../../src/lib/types';
import { isAcceptedOperatorLink } from '../../src/scan/operatorScore';
import { isTraceStopTruncated } from '../../src/scan/operators';
import type { AppStore } from '../types';

export const OPERATORS_DIRECTORY_TTL_MS = 60_000;
export const OPERATORS_DIRECTORY_DEFAULT_LIMIT = 50;
export const OPERATORS_DIRECTORY_MAX_LIMIT = 100;

const VALID_SORTS = new Set<OperatorDirectorySort>(['active', 'tokens', 'wallets', 'recent']);

export function parseOperatorDirectorySort(raw: string | null): OperatorDirectorySort | null {
  if (raw === null || raw.trim() === '') return 'active';
  const v = raw.trim().toLowerCase() as OperatorDirectorySort;
  return VALID_SORTS.has(v) ? v : null;
}

export function extractOperatorCode(id: string): string {
  return id.trim().replace(/^(?:Operator\s+)?#/i, '').toUpperCase();
}

export function buildOperatorDirectoryRows(
  groups: ReadonlyArray<OperatorGroup>,
  traceJobs: ReadonlyArray<OperatorTraceJob>,
  nowSec: number,
): OperatorDirectoryRow[] {
  const activeTraceWallets = new Set<string>();
  const finishedByWallet = new Map<string, OperatorTraceJob[]>();
  for (const job of traceJobs) {
    const root = job.rootWallet.toLowerCase();
    const next = job.nextWallet.toLowerCase();
    if (job.status === 'running' || job.status === 'queued') {
      activeTraceWallets.add(root);
      activeTraceWallets.add(next);
    } else if (job.status === 'done') {
      const a = finishedByWallet.get(root) ?? [];
      a.push(job);
      finishedByWallet.set(root, a);
      if (next !== root) {
        const b = finishedByWallet.get(next) ?? [];
        b.push(job);
        finishedByWallet.set(next, b);
      }
    }
  }

  const cutoff60m = nowSec - 3_600;
  const cutoff24h = nowSec - 86_400;
  const rows: OperatorDirectoryRow[] = [];

  for (const g of groups) {
    if (!g || !g.id || !Array.isArray(g.wallets) || g.wallets.length < 2) continue;

    // Apply the exact same accepted-link rule as D2: at least 2 distinct wallets joined by accepted links.
    const acceptedLinks = (g.links ?? []).filter(isAcceptedOperatorLink);
    if (acceptedLinks.length === 0) continue;

    const linkedWallets = new Set<string>();
    let moneyChainCount = 0;
    let sharedFunderCount = 0;
    for (const lnk of acceptedLinks) {
      linkedWallets.add(lnk.fromWallet.toLowerCase());
      linkedWallets.add(lnk.toWallet.toLowerCase());
      if (lnk.rule === 'money_chain') moneyChainCount++;
      else if (lnk.rule === 'shared_funder') sharedFunderCount++;
    }
    if (linkedWallets.size < 2) continue;

    const groupWalletSet = new Set<string>();
    for (const w of g.wallets) groupWalletSet.add(w.toLowerCase());
    for (const w of linkedWallets) groupWalletSet.add(w);

    const wallets = linkedWallets.size;

    // Deduplicate stored tokens and compute time windows + launchpad counts.
    const seenTokens = new Set<string>();
    const launchpads: Partial<Record<Launchpad, number>> = {};
    let firstLaunchAt: number | null = null;
    let lastLaunchAt: number | null = null;
    let launchesLast60m = 0;
    let launchesLast24h = 0;
    let deadFromTokens = 0;
    let aliveFromTokens = 0;
    let unknownFromTokens = 0;

    for (const t of g.tokens ?? []) {
      if (!t || !t.token) continue;
      const tok = t.token.toLowerCase();
      if (seenTokens.has(tok)) continue;
      seenTokens.add(tok);

      if (t.launchpad === 'montra' || t.launchpad === 'ascend' || t.launchpad === 'eleos') {
        launchpads[t.launchpad] = (launchpads[t.launchpad] ?? 0) + 1;
      }
      if (typeof t.timestamp === 'number' && Number.isFinite(t.timestamp) && t.timestamp > 0) {
        if (firstLaunchAt === null || t.timestamp < firstLaunchAt) firstLaunchAt = t.timestamp;
        if (lastLaunchAt === null || t.timestamp > lastLaunchAt) lastLaunchAt = t.timestamp;
        if (t.timestamp >= cutoff60m) launchesLast60m++;
        if (t.timestamp >= cutoff24h) launchesLast24h++;
      }
      const out = t.outcome as string;
      if (out === 'dead' || out === 'emptied' || out === 'died') deadFromTokens++;
      else if (out === 'alive' || out === 'live') aliveFromTokens++;
      else unknownFromTokens++;
    }

    const storedTotal = Math.max(0, Math.trunc(g.totalTokens ?? 0));
    const storedDied = Math.max(0, Math.trunc(g.deadTokens ?? 0)) + Math.max(0, Math.trunc(g.emptiedTokens ?? 0));
    const storedAlive = Math.max(0, Math.trunc(g.aliveTokens ?? 0));
    const storedUnknown = Math.max(0, Math.trunc(g.unknownTokens ?? 0));
    const useStoredCounts =
      storedTotal >= seenTokens.size && storedDied + storedAlive + storedUnknown > 0;

    const tokens = Math.max(seenTokens.size, storedTotal);
    const died = useStoredCounts ? storedDied : deadFromTokens;
    const alive = useStoredCounts ? storedAlive : aliveFromTokens;
    const unknown = useStoredCounts ? storedUnknown : unknownFromTokens;
    const checked = died + alive;
    const diedShare = checked > 0 ? Math.round((died / checked) * 1000) / 10 : null;

    // Trace state: active job -> still_tracing; else truncated/capped stop reason -> capped; else done.
    let stillTracing = false;
    for (const w of groupWalletSet) {
      if (activeTraceWallets.has(w)) {
        stillTracing = true;
        break;
      }
    }

    let bestDoneJob: OperatorTraceJob | null = null;
    if (!stillTracing) {
      for (const w of groupWalletSet) {
        for (const job of finishedByWallet.get(w) ?? []) {
          if (
            !bestDoneJob ||
            job.updatedAt > bestDoneJob.updatedAt ||
            job.hopsDone > bestDoneJob.hopsDone
          ) {
            bestDoneJob = job;
          }
        }
      }
    }

    const traceStopReason = !stillTracing ? (g.traceStopReason ?? bestDoneJob?.stopReason ?? null) : null;
    const isCapped = !stillTracing && Boolean(g.traceTruncated || isTraceStopTruncated(traceStopReason));
    const traceState: OperatorTraceState = stillTracing
      ? 'still_tracing'
      : isCapped
        ? 'capped'
        : 'done';

    // Representative member wallets (anchor first, then up to 2 more linked member wallets) for directory wallet links.
    const sampleWallets: string[] = [];
    const anchorLow = g.anchorWallet?.toLowerCase() ?? '';
    if (anchorLow && linkedWallets.has(anchorLow)) sampleWallets.push(anchorLow);
    for (const w of linkedWallets) {
      if (sampleWallets.length >= 3) break;
      if (!sampleWallets.includes(w)) sampleWallets.push(w);
    }

    rows.push({
      id: g.id,
      code: extractOperatorCode(g.id),
      wallets,
      walletsDisplay: isCapped ? `${wallets}+` : String(wallets),
      walletsCapped: isCapped,
      sampleWallets,
      tokens,
      died,
      alive,
      unknown,
      checked,
      diedShare,
      launchpads,
      firstLaunchAt,
      lastLaunchAt,
      launchesLast60m,
      launchesLast24h,
      linkRules: {
        money_chain: moneyChainCount,
        shared_funder: sharedFunderCount,
      },
      traceState,
      traceStopReason,
    });
  }

  return rows;
}

export function sortOperatorDirectoryRows(
  rows: ReadonlyArray<OperatorDirectoryRow>,
  sort: OperatorDirectorySort,
): OperatorDirectoryRow[] {
  const copy = [...rows];
  copy.sort((a, b) => {
    if (sort === 'active') {
      return (
        b.launchesLast60m - a.launchesLast60m ||
        b.launchesLast24h - a.launchesLast24h ||
        b.tokens - a.tokens ||
        b.wallets - a.wallets ||
        a.id.localeCompare(b.id)
      );
    }
    if (sort === 'tokens') {
      return (
        b.tokens - a.tokens ||
        b.died - a.died ||
        b.wallets - a.wallets ||
        a.id.localeCompare(b.id)
      );
    }
    if (sort === 'wallets') {
      return (
        b.wallets - a.wallets ||
        b.tokens - a.tokens ||
        a.id.localeCompare(b.id)
      );
    }
    // sort === 'recent'
    return (
      (b.lastLaunchAt ?? 0) - (a.lastLaunchAt ?? 0) ||
      b.launchesLast60m - a.launchesLast60m ||
      b.tokens - a.tokens ||
      a.id.localeCompare(b.id)
    );
  });
  return copy;
}

function computeTotals(rows: ReadonlyArray<OperatorDirectoryRow>): OperatorsDirectoryTotals {
  let wallets = 0;
  let walletsHasCapped = false;
  let tokens = 0;
  let died = 0;
  let alive = 0;
  let unknown = 0;
  let checked = 0;
  let activeLast60m = 0;
  for (const r of rows) {
    wallets += r.wallets;
    if (r.walletsCapped) walletsHasCapped = true;
    tokens += r.tokens;
    died += r.died;
    alive += r.alive;
    unknown += r.unknown;
    checked += r.checked;
    if (r.launchesLast60m > 0) activeLast60m++;
  }
  return {
    operators: rows.length,
    wallets,
    walletsHasCapped,
    tokens,
    died,
    alive,
    unknown,
    checked,
    activeLast60m,
  };
}

interface DirectoryCacheEntry {
  rows: OperatorDirectoryRow[];
  totals: OperatorsDirectoryTotals;
  activeNow: OperatorDirectoryRow[];
  builtAtMs: number;
  buildMs: number;
}

let directoryCache = new WeakMap<AppStore, DirectoryCacheEntry>();
let directoryInFlight = new WeakMap<AppStore, Promise<DirectoryCacheEntry>>();

export function resetOperatorsDirectoryCache(): void {
  directoryCache = new WeakMap<AppStore, DirectoryCacheEntry>();
  directoryInFlight = new WeakMap<AppStore, Promise<DirectoryCacheEntry>>();
}

export function getOperatorsDirectoryHealth(store: AppStore): OperatorsDirectoryHealth {
  const hit = directoryCache.get(store);
  if (!hit) return { rows: 0, builtAtMs: null, buildMs: null };
  return {
    rows: hit.rows.length,
    builtAtMs: hit.builtAtMs,
    buildMs: hit.buildMs,
  };
}

async function loadDirectorySnapshot(
  store: AppStore,
  nowMs: number,
): Promise<{ entry: DirectoryCacheEntry; cached: boolean }> {
  const hit = directoryCache.get(store);
  if (hit && nowMs - hit.builtAtMs < OPERATORS_DIRECTORY_TTL_MS) {
    return { entry: hit, cached: true };
  }

  const inflight = directoryInFlight.get(store);
  if (inflight) {
    const entry = await inflight;
    return { entry, cached: true };
  }

  const buildPromise = (async (): Promise<DirectoryCacheEntry> => {
    const t0 = Date.now();
    const [groups, traceJobs] = await Promise.all([
      store.listOperatorGroups ? store.listOperatorGroups() : Promise.resolve([]),
      store.listAllOperatorTraceJobs ? store.listAllOperatorTraceJobs() : Promise.resolve([]),
    ]);
    const nowSec = Math.floor(nowMs / 1000);
    const rows = buildOperatorDirectoryRows(groups, traceJobs, nowSec);
    const totals = computeTotals(rows);
    const activeNow = sortOperatorDirectoryRows(
      rows.filter((r) => r.launchesLast60m > 0),
      'active',
    );
    const buildMs = Math.max(0, Date.now() - t0);
    const entry: DirectoryCacheEntry = {
      rows,
      totals,
      activeNow,
      builtAtMs: nowMs,
      buildMs,
    };
    directoryCache.set(store, entry);
    return entry;
  })().finally(() => {
    directoryInFlight.delete(store);
  });

  directoryInFlight.set(store, buildPromise);
  const entry = await buildPromise;
  return { entry, cached: false };
}

export async function queryOperatorsDirectory(
  store: AppStore,
  opts: {
    sort: OperatorDirectorySort;
    limit: number;
    offset: number;
    nowMs: number;
  },
): Promise<OperatorsDirectoryResponse> {
  const { entry, cached } = await loadDirectorySnapshot(store, opts.nowMs);
  const sorted = sortOperatorDirectoryRows(entry.rows, opts.sort);
  const clampedLimit = Math.max(1, Math.min(OPERATORS_DIRECTORY_MAX_LIMIT, Math.trunc(opts.limit)));
  const start = Math.max(0, Math.trunc(opts.offset));
  const page = sorted.slice(start, start + clampedLimit);
  const hasMore = start + page.length < sorted.length;
  const nextCursor = hasMore ? String(start + page.length) : null;

  return {
    sort: opts.sort,
    limit: clampedLimit,
    builtAtMs: entry.builtAtMs,
    cached,
    totals: entry.totals,
    activeNow: entry.activeNow,
    operators: page,
    hasMore,
    nextCursor,
  };
}
