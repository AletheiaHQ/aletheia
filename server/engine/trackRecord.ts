// Stage 3 D6 / D6.1 / D6.2 / D6.3: Public Track record (/v1/track-record).
// Decides each ready >= 24 h first-scored token ONCE in paced <= 500-token batches once watch24 has
// processed past its 24 h window end in time (`watch24LastBlockTs >= watchUntil + 120`, read once per
// job run via cached blockTimestamp at watch24 priority; skips the run on RPC failure), stores late
// first scores (> 60 min after launch) write-once as `scored_late`, separates ready `backlog` from
// in-window/watcher-delayed `waiting`, and aggregates with unlimited SQL GROUP BY cached for 10 min.
import { BLOCK_TIME_S, LAUNCHPADS } from '../../src/chain/launchpads';
import { blockTimestamp } from '../../src/chain/rpc';
import { runWithRpcPriority } from './rpcPriority';
import type {
  Band,
  Launchpad,
  OperatorGroup,
  TokenEvent,
  TrackRecordBandRow,
  TrackRecordBandTable,
  TrackRecordFarmSplit,
  TrackRecordHealth,
  TrackRecordLaunchpadSplit,
  TrackRecordOutcome,
  TrackRecordResponse,
  TrackRecordVersionSplit,
  TrackRecordWindow,
  WatchGap,
} from '../../src/lib/types';
import { CURRENT_SCORE_VERSION } from '../../src/scan/config';
import { isAcceptedOperatorLink } from '../../src/scan/operatorScore';
import { classifyOperatorTokenOutcome } from '../../src/scan/operators';
import type {
  AppStore,
  TokenOutcomeRow,
  TrackRecordAggregateBundle,
  TrackRecordAggregateRow,
  TrackRecordSourceToken,
} from '../types';

export const TRACK_RECORD_TTL_MS = 10 * 60 * 1000;
export const TRACK_RECORD_AGE_SEC = 86_400;
export const TRACK_RECORD_MIN_SAMPLE = 20;
export const TRACK_RECORD_MAX_MISSES = 20;
export const TRACK_RECORD_BATCH_SIZE = 500;
export const TRACK_RECORD_BACKLOG_PAUSE_MS = 2_000;
export const TRACK_RECORD_WAITING_RETRY_MS = 60_000;
export const TRACK_RECORD_MAX_SCORE_DELAY_SEC = 3_600;
export const WATCH24_END_MARGIN_SEC = 120;

export type BlockTimestampReader = (blockNum: number) => Promise<number>;

const defaultGetBlockTimestamp: BlockTimestampReader = (blockNum) =>
  runWithRpcPriority('watch24', () => blockTimestamp(blockNum));

const BAND_ORDER: readonly Band[] = ['low', 'caution', 'high'];
const LAUNCHPAD_ORDER: readonly Launchpad[] = ['montra', 'ascend', 'eleos'];
const WINDOW_DAYS: Record<TrackRecordWindow, number | null> = {
  '7d': 7,
  '30d': 30,
  all: null,
};

export function parseTrackRecordWindow(raw: string | null): TrackRecordWindow | null {
  if (raw === null || raw.trim() === '') return '30d';
  const v = raw.trim().toLowerCase();
  if (v === '7d' || v === '30d' || v === 'all') return v;
  return null;
}

export function scoreVersionLabel(version: number): string {
  if (version === CURRENT_SCORE_VERSION) return `v${version} · current (7 checks + operator networks)`;
  if (version === 3) return 'v3 · earlier (7 checks, pre-operator scoring)';
  if (version === 2) return 'v2 · earlier (6 checks, pre-24h watcher)';
  if (version === 1) return 'v1 · earlier (5 checks)';
  return `v${version} · earlier`;
}

function fmtPct(pct: number): string {
  const r = Math.round(pct * 10) / 10;
  return Number.isInteger(r) ? String(r) : r.toFixed(1);
}

interface ParsedWatchedState {
  diedFired: boolean;
  gapStopped: { fromBlock: number; toBlock: number; reason: string } | null;
  dataStopped: { reason: string } | null;
  pools: Array<{ quoteHuman: number; quoteIsUsdStable: boolean }>;
  hadTrades: boolean;
  peakQuote: number;
  creator1hSoldPct: number;
  creator1hForcedFired: boolean;
}

function parseWatchedState(raw: string | null): ParsedWatchedState | null {
  if (!raw) return null;
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    if (!obj || typeof obj !== 'object') return null;
    const rawPools = Array.isArray(obj.pools) ? obj.pools : [];
    const pools: Array<{ quoteHuman: number; quoteIsUsdStable: boolean }> = [];
    for (const p of rawPools) {
      if (!p || typeof p !== 'object') continue;
      const pr = p as Record<string, unknown>;
      const qh = typeof pr.quoteHuman === 'number' && Number.isFinite(pr.quoteHuman) ? pr.quoteHuman : 0;
      const stable = Boolean(pr.quoteIsUsdStable ?? pr.usdc ?? false);
      pools.push({ quoteHuman: qh, quoteIsUsdStable: stable });
    }
    const gapRaw = obj.gapStopped as { fromBlock?: unknown; toBlock?: unknown; reason?: unknown } | null | undefined;
    const gapStopped =
      gapRaw && typeof gapRaw === 'object' && typeof gapRaw.fromBlock === 'number' && typeof gapRaw.toBlock === 'number'
        ? { fromBlock: gapRaw.fromBlock, toBlock: gapRaw.toBlock, reason: String(gapRaw.reason ?? 'gap') }
        : null;
    const dataRaw = obj.dataStopped as { reason?: unknown } | null | undefined;
    const dataStopped =
      dataRaw && typeof dataRaw === 'object' ? { reason: String(dataRaw.reason ?? 'data_error') } : null;
    return {
      diedFired: Boolean(obj.diedFired),
      gapStopped,
      dataStopped,
      pools,
      hadTrades: Boolean(obj.hadTrades),
      peakQuote: typeof obj.peakQuote === 'number' && Number.isFinite(obj.peakQuote) ? obj.peakQuote : 0,
      creator1hSoldPct:
        typeof obj.creator1hSoldPct === 'number' && Number.isFinite(obj.creator1hSoldPct)
          ? obj.creator1hSoldPct
          : 0,
      creator1hForcedFired: Boolean(obj.creator1hForcedFired),
    };
  } catch {
    return null;
  }
}

/** Builds wallet -> D1 accepted-link sibling set (same 2-wallet accepted-link rule as D2 & D5). */
export function buildLinkedWalletMap(operatorGroups: ReadonlyArray<OperatorGroup>): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>();
  for (const g of operatorGroups) {
    if (!g || !Array.isArray(g.links) || g.links.length === 0) continue;
    const accepted = g.links.filter(isAcceptedOperatorLink);
    if (accepted.length === 0) continue;
    const wallets = new Set<string>();
    for (const lnk of accepted) {
      wallets.add(lnk.fromWallet.toLowerCase());
      wallets.add(lnk.toWallet.toLowerCase());
    }
    if (wallets.size < 2) continue;
    for (const w of wallets) {
      const existing = map.get(w);
      if (existing) {
        for (const peer of wallets) existing.add(peer);
      } else {
        map.set(w, new Set(wallets));
      }
    }
  }
  return map;
}

export function isLaunchFarmToken(src: TrackRecordSourceToken): boolean {
  if (src.radarLaunchFarm) return true;
  const creatorCheck = src.firstScore.checks.find((c) => c.id === 'creator');
  return Boolean(creatorCheck && /^launch farm\b/i.test(creatorCheck.value.trim()));
}

function hasWatchGapOverlap(
  src: TrackRecordSourceToken,
  state: ParsedWatchedState | null,
  gaps: ReadonlyArray<WatchGap>,
): boolean {
  if (state?.gapStopped || state?.dataStopped) return true;
  if (!gaps.length) return false;

  const createdAt = src.createdAt;
  const watchUntil = src.watchUntil ?? (createdAt !== null ? createdAt + TRACK_RECORD_AGE_SEC : null);
  const startBlock = src.createdBlock;
  const spanSec =
    createdAt !== null && watchUntil !== null && watchUntil > createdAt
      ? watchUntil - createdAt
      : TRACK_RECORD_AGE_SEC;
  const endBlock =
    startBlock !== null ? startBlock + Math.ceil(spanSec / BLOCK_TIME_S) : null;

  for (const gap of gaps) {
    if (startBlock !== null && endBlock !== null) {
      if (gap.toBlock >= startBlock && gap.fromBlock <= endBlock) return true;
    } else if (createdAt !== null && watchUntil !== null) {
      if (gap.recordedAt >= createdAt && gap.recordedAt <= watchUntil + 3_600) return true;
    }
  }
  return false;
}

/**
 * D6.3 #1: Readiness is by processed block time, not fixed block-time math:
 * a watched token is ready only when `watch24LastBlockTs >= watchUntil + 120` (and `nowSec >= watchUntil`).
 * Late scores (> 60 min), unwatched tokens, and gap/data-stopped tokens do not depend on watcher catch-up.
 */
export function isTokenReadyToDecide(
  src: TrackRecordSourceToken,
  watch24LastBlockTs: number | null,
  nowSec: number,
): boolean {
  if (src.firstScore.scoredAt > nowSec - TRACK_RECORD_AGE_SEC) return false;
  // Tokens scored > 60 min after launch are permanently scored_late regardless of watcher position.
  if (src.createdAt !== null && src.firstScore.scoredAt - src.createdAt > TRACK_RECORD_MAX_SCORE_DELAY_SEC) {
    return true;
  }
  // Unwatched tokens (never watched or watched_tokens absent) will never receive watcher coverage.
  if (!src.watchedFromLaunch || src.watchUntil === null) {
    return true;
  }
  // Tokens permanently stopped by a recorded gap or PG data error will never receive more events.
  const state = parseWatchedState(src.watchedStateJson);
  if (state?.gapStopped || state?.dataStopped) {
    return true;
  }
  if (nowSec < src.watchUntil) return false;
  return (
    watch24LastBlockTs !== null &&
    Number.isFinite(watch24LastBlockTs) &&
    watch24LastBlockTs >= src.watchUntil + WATCH24_END_MARGIN_SEC
  );
}

export interface EvaluatedTokenOutcome {
  token: string;
  symbol: string;
  launchpad: Launchpad | null;
  band: Band;
  firstScore: number;
  scoreVersion: number;
  createdAt: number | null;
  scoredAt: number;
  launchFarm: boolean;
  outcome: TrackRecordOutcome;
  reason: string;
}

/**
 * Evaluates a single >= 24 h old first-scored token strictly from stored data:
 * - `died` if within 24 h of launch: liquidity was removed or fell below the "emptied" level
 *   used by classifyOperatorTokenOutcome, OR the creator (or a D1-linked wallet) sold > 50%
 *   of what it received at launch;
 * - `alive` if neither happened and the watcher covered the full 24 h with no gap;
 * - `not_checked` if the watcher had a gap or the token was never watched from launch.
 */
export function evaluateTrackRecordOutcome(
  src: TrackRecordSourceToken,
  events: ReadonlyArray<TokenEvent>,
  linkedWalletMap: Map<string, Set<string>>,
  gaps: ReadonlyArray<WatchGap>,
  nowSec: number,
  watch24LastBlockTs: number | null,
): EvaluatedTokenOutcome {
  const tok = src.firstScore.token.toLowerCase();
  const band = src.firstScore.band as Band;
  const firstScore = src.firstScore.score as number;
  const scoreVersion = src.firstScore.scoreVersion;
  const scoredAt = src.firstScore.scoredAt;
  const launchFarm = isLaunchFarmToken(src);

  const state = parseWatchedState(src.watchedStateJson);
  const createdAt = src.createdAt;
  const watchUntil = src.watchUntil ?? (createdAt !== null ? createdAt + TRACK_RECORD_AGE_SEC : null);

  // D6.2 #2: Only scores given within 60 minutes of launch count as predictions; later first scores
  // are stored once as `scored_late` and excluded from every table and misses list.
  if (createdAt !== null && scoredAt - createdAt > TRACK_RECORD_MAX_SCORE_DELAY_SEC) {
    return {
      token: tok,
      symbol: src.symbol,
      launchpad: src.launchpad,
      band,
      firstScore,
      scoreVersion,
      createdAt,
      scoredAt,
      launchFarm,
      outcome: 'scored_late',
      reason: 'first scored more than 60 min after launch',
    };
  }

  const inWindow = events.filter((e) => {
    if (watchUntil !== null && e.eventAt > watchUntil) return false;
    if (createdAt !== null && e.eventAt < createdAt - 60) return false;
    return true;
  });

  const hasGap = hasWatchGapOverlap(src, state, gaps);
  const wasWatchedFromLaunch = Boolean(src.watchedFromLaunch && src.watchUntil !== null);
  const watcherCoveredEnd =
    wasWatchedFromLaunch &&
    watch24LastBlockTs !== null &&
    Number.isFinite(watch24LastBlockTs) &&
    watch24LastBlockTs >= src.watchUntil! + WATCH24_END_MARGIN_SEC;
  const coveredFull24h =
    wasWatchedFromLaunch && !hasGap && src.watchUntil! <= nowSec && watcherCoveredEnd;

  // Branch 1: Liquidity removed or fell below the "emptied" level (reusing classifyOperatorTokenOutcome).
  const diedEv = inWindow.find((e) => e.type === 'died');
  const liqRemovedEv = inWindow.find(
    (e) => e.type === 'liquidity_drop' && e.data?.viaModifyLiquidity === true,
  );
  const liqEmptiedEv = inWindow.find((e) => {
    if (e.type !== 'liquidity_drop') return false;
    const dropPct = typeof e.data?.dropPct === 'number' && Number.isFinite(e.data.dropPct) ? e.data.dropPct : 0;
    const quoteUsd =
      typeof e.data?.quoteUsd === 'number' && Number.isFinite(e.data.quoteUsd) ? e.data.quoteUsd : null;
    return dropPct >= 95 || (quoteUsd !== null && quoteUsd < 1);
  });

  let emptiedQuoteUsd: number | null = null;
  for (const e of inWindow) {
    if (e.type !== 'liquidity_drop') continue;
    const q = typeof e.data?.quoteUsd === 'number' && Number.isFinite(e.data.quoteUsd) ? e.data.quoteUsd : null;
    if (q !== null && q < 1 && (emptiedQuoteUsd === null || q < emptiedQuoteUsd)) {
      emptiedQuoteUsd = q;
    }
  }
  if (
    emptiedQuoteUsd === null &&
    coveredFull24h &&
    state !== null &&
    state.pools.length > 0 &&
    state.pools.every((p) => (p.quoteIsUsdStable ? p.quoteHuman < 1 : p.quoteHuman <= 0))
  ) {
    emptiedQuoteUsd = 0;
  }

  const fate = classifyOperatorTokenOutcome({
    hasDiedEvent: Boolean(diedEv || state?.diedFired),
    hasEmptiedEvent: Boolean(liqRemovedEv || liqEmptiedEv),
    quoteLiquidityUsd: emptiedQuoteUsd,
  });

  if (fate === 'dead' || fate === 'emptied') {
    const reason =
      diedEv?.sentence ||
      liqRemovedEv?.sentence ||
      liqEmptiedEv?.sentence ||
      (state?.diedFired ? 'Pool emptied within 24 h' : 'Pool emptied (<$1 quote left at 24 h)');
    return {
      token: tok,
      symbol: src.symbol,
      launchpad: src.launchpad,
      band,
      firstScore,
      scoreVersion,
      createdAt,
      scoredAt,
      launchFarm,
      outcome: 'died',
      reason,
    };
  }

  // Branch 2: Creator (or a wallet D1 links to the creator) sold > 50% of what it got at launch within 24 h.
  const creatorLow = src.creator ? src.creator.toLowerCase() : null;
  const walletList: string[] = [];
  if (creatorLow) {
    walletList.push(creatorLow);
    const linked = linkedWalletMap.get(creatorLow);
    if (linked) {
      for (const peer of linked) {
        if (peer !== creatorLow) walletList.push(peer);
      }
    }
  }

  if (walletList.length > 0) {
    const soldSupplyByWallet = new Map<string, number>();
    for (const ev of inWindow) {
      if (ev.type === 'creator_sell') {
        const seller = (typeof ev.data?.seller === 'string' && ev.data.seller ? ev.data.seller : creatorLow)?.toLowerCase();
        const pct = typeof ev.data?.pct === 'number' && Number.isFinite(ev.data.pct) ? ev.data.pct : 0;
        if (seller && pct > 0) soldSupplyByWallet.set(seller, (soldSupplyByWallet.get(seller) ?? 0) + pct);
      } else if (ev.type === 'top10_sell' && typeof ev.data?.seller === 'string' && ev.data.seller) {
        const seller = ev.data.seller.toLowerCase();
        const pct = typeof ev.data?.pct === 'number' && Number.isFinite(ev.data.pct) ? ev.data.pct : 0;
        if (pct > 0) soldSupplyByWallet.set(seller, (soldSupplyByWallet.get(seller) ?? 0) + pct);
      }
    }
    if (creatorLow && state && state.creator1hSoldPct > 0) {
      const prev = soldSupplyByWallet.get(creatorLow) ?? 0;
      if (state.creator1hSoldPct > prev) soldSupplyByWallet.set(creatorLow, state.creator1hSoldPct);
    }

    const fb = src.firstBuyers;
    const fbByWallet = new Map<string, { pctSupply: number; soldPct: number | null }>();
    if (fb && Array.isArray(fb.buyers)) {
      for (const b of fb.buyers) {
        if (!b || typeof b.wallet !== 'string') continue;
        fbByWallet.set(b.wallet.toLowerCase(), {
          pctSupply: typeof b.pctSupply === 'number' && Number.isFinite(b.pctSupply) ? b.pctSupply : 0,
          soldPct: typeof b.soldPct === 'number' && Number.isFinite(b.soldPct) ? b.soldPct : null,
        });
      }
    }

    for (const w of walletList) {
      const isCreator = w === creatorLow;
      const who = isCreator ? 'Creator' : 'Linked wallet';
      const soldSupplyPct = soldSupplyByWallet.get(w) ?? 0;

      if (soldSupplyPct > 50) {
        return {
          token: tok,
          symbol: src.symbol,
          launchpad: src.launchpad,
          band,
          firstScore,
          scoreVersion,
          createdAt,
          scoredAt,
          launchFarm,
          outcome: 'died',
          reason: `${who} sold ${fmtPct(soldSupplyPct)}% of supply within 24 h`,
        };
      }

      const buyer = fbByWallet.get(w);
      if (buyer && buyer.pctSupply > 0) {
        if (soldSupplyPct > buyer.pctSupply * 0.5) {
          const shareOfGot = Math.min(100, Math.round((soldSupplyPct / buyer.pctSupply) * 100));
          return {
            token: tok,
            symbol: src.symbol,
            launchpad: src.launchpad,
            band,
            firstScore,
            scoreVersion,
            createdAt,
            scoredAt,
            launchFarm,
            outcome: 'died',
            reason: `${who} sold ${shareOfGot}% of launch tokens within 24 h`,
          };
        }
        if (
          buyer.soldPct !== null &&
          buyer.soldPct > 50 &&
          fb !== null &&
          fb.balancesBlockTs !== null &&
          watchUntil !== null &&
          fb.balancesBlockTs <= watchUntil
        ) {
          return {
            token: tok,
            symbol: src.symbol,
            launchpad: src.launchpad,
            band,
            firstScore,
            scoreVersion,
            createdAt,
            scoredAt,
            launchFarm,
            outcome: 'died',
            reason: `${who} sold ${fmtPct(buyer.soldPct)}% of launch tokens within 24 h`,
          };
        }
      }
    }
  }

  // Branch 3 & 4: Alive only if full 24 h watch completed without gaps; otherwise not_checked.
  if (coveredFull24h) {
    return {
      token: tok,
      symbol: src.symbol,
      launchpad: src.launchpad,
      band,
      firstScore,
      scoreVersion,
      createdAt,
      scoredAt,
      launchFarm,
      outcome: 'alive',
      reason: 'alive at 24 h',
    };
  }

  return {
    token: tok,
    symbol: src.symbol,
    launchpad: src.launchpad,
    band,
    firstScore,
    scoreVersion,
    createdAt,
    scoredAt,
    launchFarm,
    outcome: 'not_checked',
    reason: hasGap ? 'watcher gap' : 'not watched from launch',
  };
}

function calcDiedShare(died: number, checked: number): number | null {
  if (checked < TRACK_RECORD_MIN_SAMPLE) return null;
  return Math.round((died / checked) * 1000) / 10;
}

export function buildBandTableFromAggregateRows(
  groups: ReadonlyArray<TrackRecordAggregateRow>,
): TrackRecordBandTable {
  const counts: Record<Band, { tokens: number; died: number; alive: number; notChecked: number }> = {
    low: { tokens: 0, died: 0, alive: 0, notChecked: 0 },
    caution: { tokens: 0, died: 0, alive: 0, notChecked: 0 },
    high: { tokens: 0, died: 0, alive: 0, notChecked: 0 },
  };
  for (const g of groups) {
    const c = counts[g.band];
    if (!c) continue;
    c.tokens += g.tokens;
    c.died += g.died;
    c.alive += g.alive;
    c.notChecked += g.notChecked;
  }

  const rows: TrackRecordBandRow[] = BAND_ORDER.map((band) => {
    const c = counts[band];
    const checked = c.died + c.alive;
    return {
      band,
      tokens: c.tokens,
      died: c.died,
      alive: c.alive,
      notChecked: c.notChecked,
      checked,
      diedShare: calcDiedShare(c.died, checked),
    };
  });

  const totTokens = rows.reduce((a, r) => a + r.tokens, 0);
  const totDied = rows.reduce((a, r) => a + r.died, 0);
  const totAlive = rows.reduce((a, r) => a + r.alive, 0);
  const totNotChecked = rows.reduce((a, r) => a + r.notChecked, 0);
  const totChecked = totDied + totAlive;

  return {
    rows,
    totals: {
      tokens: totTokens,
      died: totDied,
      alive: totAlive,
      notChecked: totNotChecked,
      checked: totChecked,
      diedShare: calcDiedShare(totDied, totChecked),
    },
  };
}

export function buildResponseFromAggregates(
  agg: TrackRecordAggregateBundle,
  opts: { window: TrackRecordWindow; nowMs: number; cached: boolean },
): TrackRecordResponse {
  const overall = buildBandTableFromAggregateRows(agg.groups);

  const byLaunchpad: TrackRecordLaunchpadSplit[] = [];
  if (overall.totals.tokens > 0) {
    for (const lp of LAUNCHPAD_ORDER) {
      const subset = agg.groups.filter((g) => g.launchpad === lp);
      if (subset.length > 0) {
        byLaunchpad.push({
          launchpad: lp,
          label: LAUNCHPADS[lp]?.name ?? lp,
          table: buildBandTableFromAggregateRows(subset),
        });
      }
    }
    const other = agg.groups.filter((g) => g.launchpad === null);
    if (other.length > 0) {
      byLaunchpad.push({
        launchpad: 'other',
        label: 'Other / custom pool',
        table: buildBandTableFromAggregateRows(other),
      });
    }
  }

  const byFarm: TrackRecordFarmSplit[] = [];
  if (overall.totals.tokens > 0) {
    const nonFarm = agg.groups.filter((g) => !g.launchFarm);
    const farm = agg.groups.filter((g) => g.launchFarm);
    byFarm.push(
      { kind: 'not_farm', label: 'Not a launch farm', table: buildBandTableFromAggregateRows(nonFarm) },
      {
        kind: 'launch_farm',
        label: 'Launch farm (20+ launches / 24 h)',
        table: buildBandTableFromAggregateRows(farm),
      },
    );
  }

  const byScoreVersion: TrackRecordVersionSplit[] = [];
  if (overall.totals.tokens > 0) {
    const versions = new Set<number>();
    for (const g of agg.groups) versions.add(g.scoreVersion);
    const ordered: number[] = [CURRENT_SCORE_VERSION];
    const others = [...versions]
      .filter((v) => v !== CURRENT_SCORE_VERSION)
      .sort((a, b) => b - a);
    ordered.push(...others);
    for (const v of ordered) {
      const subset = agg.groups.filter((g) => g.scoreVersion === v);
      if (v !== CURRENT_SCORE_VERSION && subset.length === 0) continue;
      byScoreVersion.push({
        scoreVersion: v,
        label: scoreVersionLabel(v),
        current: v === CURRENT_SCORE_VERSION,
        table: buildBandTableFromAggregateRows(subset),
      });
    }
  }

  return {
    window: opts.window,
    windowDays: WINDOW_DAYS[opts.window],
    minSampleForShare: TRACK_RECORD_MIN_SAMPLE,
    builtAtMs: opts.nowMs,
    cached: opts.cached,
    backlog: agg.backlog,
    scoredLate: agg.scoredLate,
    overall,
    byLaunchpad,
    byFarm,
    byScoreVersion,
    misses: {
      lowDied: agg.lowDied,
      highAlive: agg.highAlive,
    },
  };
}

interface WindowCacheEntry {
  response: TrackRecordResponse;
  builtAtMs: number;
  buildMs: number;
}

interface TrackRecordStoreState {
  windows: Partial<Record<TrackRecordWindow, WindowCacheEntry>>;
  inFlight: Partial<Record<TrackRecordWindow, Promise<WindowCacheEntry>>>;
  batchInFlight: Promise<TrackRecordBatchResult> | null;
  lastWatch24BlockTs: number | null;
  health: TrackRecordHealth;
}

let storeStates = new WeakMap<AppStore, TrackRecordStoreState>();

function getState(store: AppStore): TrackRecordStoreState {
  let st = storeStates.get(store);
  if (!st) {
    st = {
      windows: {},
      inFlight: {},
      batchInFlight: null,
      lastWatch24BlockTs: null,
      health: {
        decided: 0,
        backlog: 0,
        waiting: 0,
        lastBatchMs: null,
        builtAtMs: null,
        buildMs: null,
      },
    };
    storeStates.set(store, st);
  }
  return st;
}

export function resetTrackRecordCache(): void {
  storeStates = new WeakMap<AppStore, TrackRecordStoreState>();
}

export function getTrackRecordHealth(store: AppStore): TrackRecordHealth {
  const st = storeStates.get(store);
  if (!st) {
    return { decided: 0, backlog: 0, waiting: 0, lastBatchMs: null, builtAtMs: null, buildMs: null };
  }
  return { ...st.health };
}

export interface TrackRecordBatchResult {
  processed: number;
  inserted: number;
  backlog: number;
  waiting: number;
  lastBatchMs: number;
  skippedRpcError?: boolean;
}

/**
 * Decides at most `batchSize` (capped at 500) READY undecided >= 24 h tokens and writes their
 * immutable outcomes into `token_outcomes`. Resolves `watch24_last_block`'s timestamp once via cached
 * `blockTimestamp()` at `watch24` priority; if that lookup fails, skips the entire run (0 decisions).
 */
export async function decideTrackRecordBatch(
  store: AppStore,
  opts: {
    nowMs: number;
    batchSize?: number;
    excludeToken?: string | null;
    getBlockTimestamp?: BlockTimestampReader;
  },
): Promise<TrackRecordBatchResult> {
  const st = getState(store);
  if (st.batchInFlight) return st.batchInFlight;

  const p = (async (): Promise<TrackRecordBatchResult> => {
    const t0 = Date.now();
    const nowSec = Math.floor(opts.nowMs / 1000);
    const cutoffSec = nowSec - TRACK_RECORD_AGE_SEC;
    const limit = Math.max(1, Math.min(TRACK_RECORD_BATCH_SIZE, Math.trunc(opts.batchSize ?? TRACK_RECORD_BATCH_SIZE)));

    if (!store.loadTrackRecordPendingBatch || !store.insertTokenOutcomes) {
      const lastBatchMs = Math.max(0, Date.now() - t0);
      st.health.lastBatchMs = lastBatchMs;
      st.health.backlog = 0;
      st.health.waiting = 0;
      return { processed: 0, inserted: 0, backlog: 0, waiting: 0, lastBatchMs };
    }

    const getBlockTs = opts.getBlockTimestamp ?? defaultGetBlockTimestamp;
    const watch24LastBlock = await store.getState('watch24_last_block');
    let watch24LastBlockTs: number | null = null;
    if (watch24LastBlock !== null) {
      try {
        const ts = await getBlockTs(watch24LastBlock);
        if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) {
          throw new Error('invalid_block_timestamp');
        }
        watch24LastBlockTs = Math.floor(ts);
        st.lastWatch24BlockTs = watch24LastBlockTs;
      } catch {
        // D6.3 #1: Never decide on a guess when blockTimestamp fails — skip the entire run.
        const lastBatchMs = Math.max(0, Date.now() - t0);
        st.health.lastBatchMs = lastBatchMs;
        return {
          processed: 0,
          inserted: 0,
          backlog: st.health.backlog,
          waiting: st.health.waiting,
          lastBatchMs,
          skippedRpcError: true,
        };
      }
    }

    const batch = await store.loadTrackRecordPendingBatch({
      cutoffSec,
      nowSec,
      watch24LastBlockTs,
      limit,
      excludeToken: opts.excludeToken ?? null,
    });

    let inserted = 0;
    let skippedWaiting = 0;
    let readyCount = 0;
    if (batch.tokens.length > 0) {
      const linkedMap = buildLinkedWalletMap(batch.operatorGroups);
      const rows: TokenOutcomeRow[] = [];
      for (const src of batch.tokens) {
        if (!isTokenReadyToDecide(src, watch24LastBlockTs, nowSec)) {
          skippedWaiting++;
          continue;
        }
        readyCount++;
        const tok = src.firstScore.token.toLowerCase();
        const evs = batch.eventsByToken.get(tok) ?? [];
        const res = evaluateTrackRecordOutcome(src, evs, linkedMap, batch.gaps, nowSec, watch24LastBlockTs);
        rows.push({
          token: res.token,
          symbol: res.symbol,
          band: res.band,
          score: res.firstScore,
          scoreVersion: res.scoreVersion,
          launchpad: res.launchpad,
          launchFarm: res.launchFarm,
          createdAt: res.createdAt,
          scoredAt: res.scoredAt,
          outcome: res.outcome,
          reason: res.reason,
          decidedAt: nowSec,
        });
      }
      if (rows.length > 0) {
        inserted = await store.insertTokenOutcomes(rows);
      }
    }

    const lastBatchMs = Math.max(0, Date.now() - t0);
    const remainingBacklog = Math.max(0, batch.readyPendingBeforeBatch - readyCount - skippedWaiting);
    const waiting = batch.waitingCount + skippedWaiting;
    st.health.lastBatchMs = lastBatchMs;
    st.health.backlog = remainingBacklog;
    st.health.waiting = waiting;
    st.health.decided += inserted;
    if (inserted > 0) {
      st.windows = {};
    }
    return {
      processed: readyCount,
      inserted,
      backlog: remainingBacklog,
      waiting,
      lastBatchMs,
    };
  })().finally(() => {
    st.batchInFlight = null;
  });

  st.batchInFlight = p;
  return p;
}

async function loadWindowEntry(
  store: AppStore,
  opts: { window: TrackRecordWindow; nowMs: number; excludeToken?: string | null; force?: boolean },
): Promise<{ entry: WindowCacheEntry; cached: boolean }> {
  const st = getState(store);
  const hit = st.windows[opts.window];
  if (!opts.force && hit && opts.nowMs - hit.builtAtMs < TRACK_RECORD_TTL_MS) {
    return { entry: hit, cached: true };
  }

  const inflight = st.inFlight[opts.window];
  if (inflight) {
    const entry = await inflight;
    return { entry, cached: true };
  }

  const buildPromise = (async (): Promise<WindowCacheEntry> => {
    const t0 = Date.now();
    const nowSec = Math.floor(opts.nowMs / 1000);
    const cutoffSec = nowSec - TRACK_RECORD_AGE_SEC;
    const days = WINDOW_DAYS[opts.window];
    const minScoredAt = days !== null ? nowSec - days * 86_400 : null;

    const agg: TrackRecordAggregateBundle = store.queryTrackRecordAggregates
      ? await store.queryTrackRecordAggregates({
          minScoredAt,
          cutoffSec,
          nowSec,
          watch24LastBlockTs: st.lastWatch24BlockTs,
          excludeToken: opts.excludeToken ?? null,
        })
      : { groups: [], lowDied: [], highAlive: [], scoredLate: 0, decidedTotal: 0, backlog: 0, waiting: 0 };

    const response = buildResponseFromAggregates(agg, {
      window: opts.window,
      nowMs: opts.nowMs,
      cached: false,
    });
    const buildMs = Math.max(0, Date.now() - t0);
    const entry: WindowCacheEntry = { response, builtAtMs: opts.nowMs, buildMs };
    st.windows[opts.window] = entry;
    st.health.decided = agg.decidedTotal;
    st.health.backlog = agg.backlog;
    st.health.waiting = agg.waiting;
    st.health.builtAtMs = opts.nowMs;
    st.health.buildMs = buildMs;
    return entry;
  })().finally(() => {
    delete st.inFlight[opts.window];
  });

  st.inFlight[opts.window] = buildPromise;
  const entry = await buildPromise;
  return { entry, cached: false };
}

export async function queryTrackRecord(
  store: AppStore,
  opts: { window: TrackRecordWindow; nowMs: number; excludeToken?: string | null },
): Promise<TrackRecordResponse> {
  const { entry, cached } = await loadWindowEntry(store, opts);
  return { ...entry.response, cached };
}

export interface TrackRecordJob {
  stop: () => void;
  /** Runs one bounded decision batch (<= 500 tokens) and refreshes the default aggregate cache when needed. */
  runStep: () => Promise<TrackRecordBatchResult & { health: TrackRecordHealth }>;
}

/**
 * Starts the paced D6.1 Track record background worker:
 * - Decides undecided >= 24 h tokens in batches of at most 500 per run (0 RPC calls).
 * - If a backlog remains, yields and continues after `backlogPauseMs` (default 2 s) without blocking requests.
 * - Once caught up, runs every 10 minutes (`TRACK_RECORD_TTL_MS`) and keeps `/health.trackRecord` updated.
 */
export function startTrackRecordJob(
  store: AppStore,
  opts: {
    intervalMs?: number;
    initialDelayMs?: number;
    backlogPauseMs?: number;
    batchSize?: number;
    now?: () => number;
    excludeToken?: string | null;
    isBusy?: () => boolean;
    getBlockTimestamp?: BlockTimestampReader;
    log?: (event: string, extra?: Record<string, unknown>) => void;
  } = {},
): TrackRecordJob {
  const intervalMs = Math.max(TRACK_RECORD_TTL_MS, opts.intervalMs ?? TRACK_RECORD_TTL_MS);
  const initialDelayMs = Math.max(0, opts.initialDelayMs ?? 5_000);
  const backlogPauseMs = Math.max(10, opts.backlogPauseMs ?? TRACK_RECORD_BACKLOG_PAUSE_MS);
  const batchSize = Math.max(1, Math.min(TRACK_RECORD_BATCH_SIZE, opts.batchSize ?? TRACK_RECORD_BATCH_SIZE));
  const now = opts.now ?? Date.now;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const scheduleNext = (delayMs: number) => {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void tick();
    }, delayMs);
    if (typeof timer.unref === 'function') timer.unref();
  };

  const runStep = async (): Promise<TrackRecordBatchResult & { health: TrackRecordHealth }> => {
    const nowMs = now();
    const res = await decideTrackRecordBatch(store, {
      nowMs,
      batchSize,
      excludeToken: opts.excludeToken ?? null,
      getBlockTimestamp: opts.getBlockTimestamp,
    });
    if (res.skippedRpcError) {
      const health = getTrackRecordHealth(store);
      opts.log?.('track_record_rpc_skip', {
        backlog: health.backlog,
        waiting: health.waiting,
        decided: health.decided,
        lastBatchMs: res.lastBatchMs,
      });
      return { ...res, health };
    }
    const st = getState(store);
    const needsWarm =
      st.health.builtAtMs === null ||
      nowMs - st.health.builtAtMs >= TRACK_RECORD_TTL_MS ||
      (res.inserted > 0 && res.backlog === 0);
    if (needsWarm) {
      await loadWindowEntry(store, {
        window: '30d',
        nowMs,
        excludeToken: opts.excludeToken ?? null,
        force: res.inserted > 0,
      });
    }
    const health = getTrackRecordHealth(store);
    if (res.processed > 0 || needsWarm) {
      opts.log?.('track_record_batch', {
        processed: res.processed,
        inserted: res.inserted,
        backlog: health.backlog,
        waiting: health.waiting,
        decided: health.decided,
        lastBatchMs: res.lastBatchMs,
        buildMs: health.buildMs,
      });
    }
    return { ...res, health };
  };

  const tick = async () => {
    if (stopped) return;
    if (opts.isBusy?.()) {
      scheduleNext(backlogPauseMs);
      return;
    }
    try {
      const res = await runStep();
      if (!stopped) {
        const nextDelay = res.skippedRpcError
          ? Math.min(intervalMs, TRACK_RECORD_WAITING_RETRY_MS)
          : res.backlog > 0
            ? res.inserted > 0
              ? backlogPauseMs
              : Math.min(intervalMs, TRACK_RECORD_WAITING_RETRY_MS)
            : intervalMs;
        scheduleNext(nextDelay);
      }
    } catch (e) {
      opts.log?.('track_record_error', { error: String((e as Error)?.message ?? e).slice(0, 200) });
      if (!stopped) scheduleNext(intervalMs);
    }
  };

  scheduleNext(initialDelayMs);

  return {
    stop() {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
    runStep,
  };
}
