// Stage 3 D7: Wallet profile (/v1/wallet/:address).
// Database-first profile built strictly from stored Aletheia rows + at most 2 cheap RPC reads
// (eth_getBalance + eth_getTransactionCount at user priority, cached 60 s; "unavailable" on failure).
import { rpc } from '../../src/chain/rpc';
import type {
  WalletChainState,
  WalletEarlyBuy,
  WalletFirstFunderInfo,
  WalletFundedCreator,
  WalletLabel,
  WalletLaunchOutcome,
  WalletLaunchRow,
  WalletOperatorInfo,
  WalletProfileResponse,
  WalletSummary,
} from '../../src/lib/types';
import { isAcceptedOperatorLink } from '../../src/scan/operatorScore';
import { isTraceStopTruncated } from '../../src/scan/operators';
import type { AppStore, WalletProfileDbBundle } from '../types';
import { extractOperatorCode } from './operatorDirectory';
import { runWithRpcPriority } from './rpcPriority';

export const WALLET_CACHE_TTL_MS = 60_000;
export const WALLET_LAUNCH_DEFAULT_LIMIT = 50;
export const WALLET_LAUNCH_MAX_LIMIT = 50;
export const WALLET_MIN_CHECKED_FOR_SHARE = 5;
const WALLET_CACHE_MAX_ENTRIES = 1_500;
const WALLET_WINDOW_SEC = 86_400;

export interface WalletLaunchCursor {
  ts: number;
  blk: number;
  token: string;
}

export type WalletChainReader = (address: string) => Promise<Omit<WalletChainState, 'cached'>>;

export function parseWalletLimit(raw: string | null): number | null {
  if (raw === null || raw.trim() === '') return WALLET_LAUNCH_DEFAULT_LIMIT;
  if (!/^\d+$/.test(raw.trim())) return null;
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n) || n < 1 || n > WALLET_LAUNCH_MAX_LIMIT) return null;
  return n;
}

export function parseWalletCursor(raw: string | null): WalletLaunchCursor | null | 'invalid' {
  if (raw === null || raw.trim() === '') return null;
  const m = /^(\d{1,12}):(\d{1,12}):(0x[0-9a-fA-F]{40})$/.exec(raw.trim());
  if (!m) return 'invalid';
  const ts = Number(m[1]);
  const blk = Number(m[2]);
  if (!Number.isSafeInteger(ts) || !Number.isSafeInteger(blk)) return 'invalid';
  return { ts, blk, token: m[3].toLowerCase() };
}

export function formatWalletCursor(row: Pick<WalletLaunchRow, 'launchedAt' | 'createdBlock' | 'token'>): string {
  const ts = Math.max(0, Math.floor(row.launchedAt ?? 0));
  const blk = Math.max(0, Math.floor(row.createdBlock ?? 0));
  return `${ts}:${blk}:${row.token.toLowerCase()}`;
}

export async function defaultReadWalletChainState(
  address: string,
): Promise<Omit<WalletChainState, 'cached'>> {
  const addr = address.toLowerCase();
  const [balRes, nonceRes] = await runWithRpcPriority('user', () =>
    Promise.allSettled([
      rpc<string>('eth_getBalance', [addr, 'latest']),
      rpc<string>('eth_getTransactionCount', [addr, 'latest']),
    ]),
  );

  let balanceHype: number | null = null;
  let txCount: number | null = null;

  if (balRes.status === 'fulfilled' && typeof balRes.value === 'string' && /^0x[0-9a-fA-F]+$/.test(balRes.value)) {
    try {
      const wei = BigInt(balRes.value);
      const whole = wei / 1_000_000_000_000_000_000n;
      const frac = wei % 1_000_000_000_000_000_000n;
      const val = Number(whole) + Number(frac) / 1e18;
      if (Number.isFinite(val) && val >= 0) balanceHype = val;
    } catch { /* keep null */ }
  }

  if (nonceRes.status === 'fulfilled' && typeof nonceRes.value === 'string' && /^0x[0-9a-fA-F]+$/.test(nonceRes.value)) {
    const n = Number.parseInt(nonceRes.value, 16);
    if (Number.isSafeInteger(n) && n >= 0) txCount = n;
  }

  return {
    status: balanceHype !== null && txCount !== null ? 'ok' : 'unavailable',
    balanceHype,
    txCount,
  };
}

function fmtCount(n: number): string {
  return n.toLocaleString('en-US');
}

function formatRuleText(rules: ReadonlyArray<'money_chain' | 'shared_funder'>): string {
  const hasMc = rules.includes('money_chain');
  const hasSf = rules.includes('shared_funder');
  if (hasMc && hasSf) return 'money chain + shared funder';
  if (hasMc) return 'money chain';
  return 'shared funder';
}

export function buildWalletProfile(
  address: string,
  bundle: WalletProfileDbBundle,
  chain: WalletChainState,
  opts: {
    nowMs: number;
    limit: number;
    cursor: WalletLaunchCursor | null;
    cached: boolean;
  },
): WalletProfileResponse {
  const addr = address.toLowerCase();
  const nowSec = Math.floor(opts.nowMs / 1000);

  // 1. Launches (newest first) + summary counts over ALL launches
  const allLaunches: WalletLaunchRow[] = bundle.launches.map((r) => {
    const launchedAt = r.createdAt ?? r.firstScoredAt ?? null;
    let outcome: WalletLaunchOutcome;
    let outcomeReason: string | null = null;
    if (r.outcome !== null) {
      outcome = r.outcome;
      outcomeReason = r.outcomeReason;
    } else if (
      (r.createdAt !== null && nowSec - r.createdAt < WALLET_WINDOW_SEC) ||
      (r.firstScoredAt !== null && nowSec - r.firstScoredAt < WALLET_WINDOW_SEC)
    ) {
      outcome = 'in_window';
      outcomeReason = 'still inside 24 h';
    } else {
      outcome = 'not_checked';
      outcomeReason = null;
    }
    return {
      token: r.token.toLowerCase(),
      symbol: r.symbol,
      launchpad: r.launchpad,
      launchedAt,
      createdBlock: r.createdBlock,
      firstScore: r.firstScore,
      firstBand: r.firstBand,
      scoreVersion: r.scoreVersion,
      outcome,
      outcomeReason,
    };
  });

  allLaunches.sort(
    (a, b) =>
      (b.launchedAt ?? 0) - (a.launchedAt ?? 0) ||
      (b.createdBlock ?? 0) - (a.createdBlock ?? 0) ||
      a.token.localeCompare(b.token),
  );

  let died = 0;
  let alive = 0;
  let notChecked = 0;
  let scoredLate = 0;
  let inWindow = 0;
  for (const l of allLaunches) {
    if (l.outcome === 'died') died++;
    else if (l.outcome === 'alive') alive++;
    else if (l.outcome === 'scored_late') scoredLate++;
    else if (l.outcome === 'in_window') inWindow++;
    else notChecked++;
  }
  const checked = died + alive;
  const diedShare =
    checked >= WALLET_MIN_CHECKED_FOR_SHARE
      ? Math.round((died / checked) * 1000) / 10
      : null;

  const summary: WalletSummary = {
    tokens: allLaunches.length,
    died,
    alive,
    notChecked,
    scoredLate,
    inWindow,
    checked,
    diedShare,
  };

  const afterCursor = opts.cursor
    ? allLaunches.filter((row) => {
        const ts = Math.max(0, Math.floor(row.launchedAt ?? 0));
        const blk = Math.max(0, Math.floor(row.createdBlock ?? 0));
        if (ts !== opts.cursor!.ts) return ts < opts.cursor!.ts;
        if (blk !== opts.cursor!.blk) return blk < opts.cursor!.blk;
        return row.token > opts.cursor!.token;
      })
    : allLaunches;

  const hasMore = afterCursor.length > opts.limit;
  const pageItems = afterCursor.slice(0, opts.limit);
  const nextCursor =
    hasMore && pageItems.length > 0
      ? formatWalletCursor(pageItems[pageItems.length - 1])
      : null;

  // 2. Operator membership (only via accepted links in a >=2-wallet group)
  let operator: WalletOperatorInfo | null = null;
  for (const g of bundle.operatorGroups) {
    if (!g || !g.id || !Array.isArray(g.links) || g.links.length === 0) continue;
    const accepted = g.links.filter(isAcceptedOperatorLink);
    if (accepted.length === 0) continue;
    const linkedWallets = new Set<string>();
    const touchingRules = new Set<'money_chain' | 'shared_funder'>();
    for (const lnk of accepted) {
      const f = lnk.fromWallet.toLowerCase();
      const t = lnk.toWallet.toLowerCase();
      linkedWallets.add(f);
      linkedWallets.add(t);
      if (f === addr || t === addr) touchingRules.add(lnk.rule);
    }
    if (linkedWallets.size < 2 || touchingRules.size === 0) continue;
    const candidate: WalletOperatorInfo = {
      id: g.id,
      code: extractOperatorCode(g.id),
      rules: [...touchingRules].sort(),
      wallets: linkedWallets.size,
      walletsCapped: Boolean(g.traceTruncated || isTraceStopTruncated(g.traceStopReason)),
    };
    if (!operator || candidate.wallets > operator.wallets) {
      operator = candidate;
    }
  }

  // 3. Funding (both directions, strictly from stored facts & accepted links)
  const ff = bundle.firstFunder;
  const firstFunder: WalletFirstFunderInfo | null =
    ff && ff.status === 'found' && ff.funder
      ? {
          funder: ff.funder.toLowerCase(),
          valueHype: ff.valueHype,
          pctMoved: ff.funderPctMoved,
          block: ff.block,
          blockTs: ff.blockTs,
          txHash: ff.txHash ? ff.txHash.toLowerCase() : null,
        }
      : null;

  const fundedByMeMap = new Map<string, typeof bundle.fundedByMeRecords[number]>();
  for (const rec of bundle.fundedByMeRecords) {
    if (rec.status === 'found' && rec.funder?.toLowerCase() === addr) {
      fundedByMeMap.set(rec.wallet.toLowerCase(), rec);
    }
  }

  const fundedCreatorsMap = new Map<string, WalletFundedCreator>();
  for (const lnk of bundle.directFundedLinks) {
    if (!isAcceptedOperatorLink(lnk)) continue;
    if (lnk.rule !== 'money_chain') continue;
    if (lnk.fromWallet.toLowerCase() !== addr) continue;
    const target = lnk.toWallet.toLowerCase();
    if (target === addr || fundedCreatorsMap.has(target)) continue;
    const launchCount = bundle.fundedCreatorLaunchCounts.get(target) ?? 0;
    if (launchCount <= 0) continue;
    fundedCreatorsMap.set(target, {
      wallet: target,
      launchCount,
      rule: 'money_chain',
      valueHype: lnk.valueHype,
      pctMoved: lnk.pctMoved,
      block: lnk.block,
      blockTs: lnk.blockTs,
      txHash: lnk.txHash ? lnk.txHash.toLowerCase() : null,
    });
  }

  const viaSuffix = ` via ${addr}`;
  for (const lnk of bundle.sharedFunderLinks) {
    if (!isAcceptedOperatorLink(lnk)) continue;
    if (lnk.rule !== 'shared_funder') continue;
    if (!lnk.secondSignal?.toLowerCase().endsWith(viaSuffix)) continue;
    for (const rawW of [lnk.fromWallet, lnk.toWallet]) {
      const target = rawW.toLowerCase();
      if (target === addr || fundedCreatorsMap.has(target)) continue;
      const launchCount = bundle.fundedCreatorLaunchCounts.get(target) ?? 0;
      if (launchCount <= 0) continue;
      const rec = fundedByMeMap.get(target) ?? null;
      fundedCreatorsMap.set(target, {
        wallet: target,
        launchCount,
        rule: 'shared_funder',
        valueHype: rec?.valueHype ?? lnk.valueHype,
        pctMoved: rec?.funderPctMoved ?? lnk.pctMoved,
        block: rec?.block ?? lnk.block,
        blockTs: rec?.blockTs ?? lnk.blockTs,
        txHash: rec?.txHash?.toLowerCase() ?? (lnk.txHash ? lnk.txHash.toLowerCase() : null),
      });
    }
  }

  const fundedCreators = [...fundedCreatorsMap.values()].sort(
    (a, b) =>
      b.launchCount - a.launchCount ||
      (b.block ?? 0) - (a.block ?? 0) ||
      a.wallet.localeCompare(b.wallet),
  );

  // 4. Early buys (already filtered & sorted)
  const earlyBuys: WalletEarlyBuy[] = bundle.earlyBuys;

  // 5. Proven labels strictly from stored rows
  const labels: WalletLabel[] = [];
  if (allLaunches.length > 0) {
    labels.push({
      kind: 'creator',
      text: `Creator · launched ${fmtCount(allLaunches.length)} ${allLaunches.length === 1 ? 'token' : 'tokens'}`,
    });
  }
  if (bundle.radarFarmMarked) {
    labels.push({
      kind: 'launch_farm',
      text: 'Launch farm',
    });
  }
  if (operator) {
    labels.push({
      kind: 'operator_member',
      text: `${operator.id} · ${formatRuleText(operator.rules)}`,
      href: `/operator/${encodeURIComponent(operator.code)}?wallet=${encodeURIComponent(addr)}`,
    });
  }
  if (fundedCreators.length > 0) {
    labels.push({
      kind: 'funder_of_creators',
      text: `Funder of creators · funded ${fmtCount(fundedCreators.length)} creator ${fundedCreators.length === 1 ? 'wallet' : 'wallets'}`,
    });
  }
  if (earlyBuys.length > 0) {
    labels.push({
      kind: 'early_buyer',
      text: `Early buyer · ${fmtCount(earlyBuys.length)} ${earlyBuys.length === 1 ? 'token' : 'tokens'}`,
    });
  }

  const hasStoredActivity =
    allLaunches.length > 0 ||
    firstFunder !== null ||
    fundedCreators.length > 0 ||
    earlyBuys.length > 0 ||
    operator !== null;

  return {
    address: addr,
    builtAtMs: opts.nowMs,
    cached: opts.cached,
    hasStoredActivity,
    chain,
    labels,
    operator,
    summary,
    launches: {
      items: pageItems,
      total: allLaunches.length,
      hasMore,
      nextCursor,
    },
    funding: {
      firstFunder,
      fundedCreators,
    },
    earlyBuys: {
      items: earlyBuys,
      total: earlyBuys.length,
    },
  };
}

interface ChainCacheEntry {
  value: Omit<WalletChainState, 'cached'>;
  atMs: number;
}

interface ResponseCacheEntry {
  response: WalletProfileResponse;
  atMs: number;
}

interface WalletStoreCache {
  chain: Map<string, ChainCacheEntry>;
  chainInFlight: Map<string, Promise<Omit<WalletChainState, 'cached'>>>;
  responses: Map<string, ResponseCacheEntry>;
}

let storeCaches = new WeakMap<AppStore, WalletStoreCache>();

function getCache(store: AppStore): WalletStoreCache {
  let c = storeCaches.get(store);
  if (!c) {
    c = {
      chain: new Map(),
      chainInFlight: new Map(),
      responses: new Map(),
    };
    storeCaches.set(store, c);
  }
  return c;
}

export function resetWalletProfileCache(): void {
  storeCaches = new WeakMap<AppStore, WalletStoreCache>();
}

async function getChainStateCached(
  store: AppStore,
  addr: string,
  nowMs: number,
  reader: WalletChainReader,
): Promise<WalletChainState> {
  const c = getCache(store);
  const hit = c.chain.get(addr);
  if (hit && nowMs - hit.atMs < WALLET_CACHE_TTL_MS) {
    return { ...hit.value, cached: true };
  }

  let inflight = c.chainInFlight.get(addr);
  if (!inflight) {
    inflight = reader(addr)
      .catch((): Omit<WalletChainState, 'cached'> => ({
        status: 'unavailable',
        balanceHype: null,
        txCount: null,
      }))
      .finally(() => {
        c.chainInFlight.delete(addr);
      });
    c.chainInFlight.set(addr, inflight);
  }

  const val = await inflight;
  if (val.status === 'ok') {
    if (c.chain.size >= WALLET_CACHE_MAX_ENTRIES) c.chain.clear();
    c.chain.set(addr, { value: val, atMs: nowMs });
  }
  return { ...val, cached: false };
}

export async function queryWalletProfile(
  store: AppStore,
  opts: {
    address: string;
    nowMs: number;
    limit?: number;
    cursor?: WalletLaunchCursor | null;
    excludeToken?: string | null;
    readChainState?: WalletChainReader;
  },
): Promise<WalletProfileResponse> {
  const addr = opts.address.toLowerCase();
  const limit = Math.max(1, Math.min(WALLET_LAUNCH_MAX_LIMIT, opts.limit ?? WALLET_LAUNCH_DEFAULT_LIMIT));
  const cursor = opts.cursor ?? null;
  const cursorKey = cursor ? `${cursor.ts}:${cursor.blk}:${cursor.token}` : '';
  const respKey = `${addr}|${limit}|${cursorKey}|${opts.excludeToken?.toLowerCase() ?? ''}`;
  const c = getCache(store);

  const hit = c.responses.get(respKey);
  if (hit && opts.nowMs - hit.atMs < WALLET_CACHE_TTL_MS) {
    return {
      ...hit.response,
      cached: true,
      chain: { ...hit.response.chain, cached: true },
    };
  }

  const emptyBundle: WalletProfileDbBundle = {
    launches: [],
    radarFarmMarked: false,
    firstFunder: null,
    directFundedLinks: [],
    fundedByMeRecords: [],
    sharedFunderLinks: [],
    fundedCreatorLaunchCounts: new Map(),
    operatorGroups: [],
    earlyBuys: [],
  };

  const reader = opts.readChainState ?? defaultReadWalletChainState;
  const [bundle, chain] = await Promise.all([
    store.loadWalletProfileData
      ? store.loadWalletProfileData({ address: addr, excludeToken: opts.excludeToken ?? null })
      : Promise.resolve(emptyBundle),
    getChainStateCached(store, addr, opts.nowMs, reader),
  ]);

  const response = buildWalletProfile(addr, bundle, chain, {
    nowMs: opts.nowMs,
    limit,
    cursor,
    cached: false,
  });

  if (chain.status === 'ok') {
    if (c.responses.size >= WALLET_CACHE_MAX_ENTRIES) c.responses.clear();
    c.responses.set(respKey, { response, atMs: opts.nowMs });
  }

  return response;
}
