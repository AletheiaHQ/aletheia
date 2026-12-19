// Stage 2 C3.6: Shared Radar filter parser, serializer, and evaluator used IDENTICALLY on server and client.
// Never throws on invalid URL params — invalid values are collected in `ignored` and reported to the user.
import type { Band, ForcedHigh, Launchpad, ScanReport } from '../lib/types';
import type { HoldersResult } from '../scan/checks/holders';
import { forcedHighList, isReportComplete } from '../scan/score';

export interface RadarFilters {
  launchpad: Launchpad | null;
  maxCreatorPct: number | null;
  maxTop10Pct: number | null;
  maxFirstBlockPct: number | null;
  minLiquidityUsd: number | null;
  minAgeMin: number | null;
  band: Band | null;
  hideFarms: boolean;
}

export interface RadarLaunchItem {
  token: string;
  symbol: string;
  launchpad: Launchpad;
  creator: string;
  block: number;
  timestamp: number;
  launchFarm: boolean;
  creatorLaunches24h: number;
  score: number | null;
  band: Band | null;
  forcedHigh: ForcedHigh | null;
  forcedHighs: ForcedHigh[];
  scanned: boolean;
  liquidityUsd: number | null;
  quoteLiquidityUsd: number | null;
  creatorHoldingPct: number | null;
  top10Pct: number | null;
  firstBlockBuyPct: number | null;
  operatorId?: string | null;
  operatorLevel?: 'caution' | 'high' | null;
}

export interface RadarCursor {
  block: number;
  token: string;
}

export interface RadarBackfillStatus {
  active: boolean;
  done: number;
  total: number;
}

export interface RadarQueryResponse {
  launches: RadarLaunchItem[];
  freshness: { head: number; indexed: number; ts: number } | null;
  nextCursor: string | null;
  totalMatching: number;
  hiddenFarmsCount: number;
  missingDataCount: number;
  ignoredFilters: string[];
  backfill?: RadarBackfillStatus | null;
}

export const DEFAULT_RADAR_FILTERS: RadarFilters = {
  launchpad: null,
  maxCreatorPct: null,
  maxTop10Pct: null,
  maxFirstBlockPct: null,
  minLiquidityUsd: null,
  minAgeMin: null,
  band: null,
  hideFarms: true,
};

const VALID_LAUNCHPADS = new Set<string>(['montra', 'ascend', 'eleos']);
const VALID_BANDS = new Set<string>(['low', 'caution', 'high']);
const RADAR_PARAM_KEYS = ['launchpad', 'maxCreator', 'maxTop10', 'maxLaunchBuy', 'minLiq', 'minAge', 'band', 'hideFarms'] as const;
const NUM_RE = /^\d+(?:\.\d+)?$/;

function parseBoundedNumber(raw: string, min: number, max: number): number | null {
  const s = raw.trim();
  if (!NUM_RE.test(s)) return null;
  const n = Number(s);
  if (!Number.isFinite(n) || n < min || n > max) return null;
  return n;
}

export function parseRadarFilters(
  params: URLSearchParams,
  defaultHideFarms = true,
): { filters: RadarFilters; ignored: string[] } {
  const filters: RadarFilters = { ...DEFAULT_RADAR_FILTERS, hideFarms: defaultHideFarms };
  const ignored: string[] = [];

  const rawLp = params.get('launchpad');
  if (rawLp !== null && rawLp.trim() !== '') {
    const low = rawLp.trim().toLowerCase();
    if (VALID_LAUNCHPADS.has(low)) filters.launchpad = low as Launchpad;
    else ignored.push(`launchpad=${rawLp}`);
  }

  const rawCreator = params.get('maxCreator');
  if (rawCreator !== null && rawCreator.trim() !== '') {
    const v = parseBoundedNumber(rawCreator, 0, 100);
    if (v !== null) filters.maxCreatorPct = v;
    else ignored.push(`maxCreator=${rawCreator}`);
  }

  const rawTop10 = params.get('maxTop10');
  if (rawTop10 !== null && rawTop10.trim() !== '') {
    const v = parseBoundedNumber(rawTop10, 0, 100);
    if (v !== null) filters.maxTop10Pct = v;
    else ignored.push(`maxTop10=${rawTop10}`);
  }

  const rawLaunchBuy = params.get('maxLaunchBuy');
  if (rawLaunchBuy !== null && rawLaunchBuy.trim() !== '') {
    const v = parseBoundedNumber(rawLaunchBuy, 0, 100);
    if (v !== null) filters.maxFirstBlockPct = v;
    else ignored.push(`maxLaunchBuy=${rawLaunchBuy}`);
  }

  const rawLiq = params.get('minLiq');
  if (rawLiq !== null && rawLiq.trim() !== '') {
    const v = parseBoundedNumber(rawLiq, 0, 1_000_000_000);
    if (v !== null) filters.minLiquidityUsd = v;
    else ignored.push(`minLiq=${rawLiq}`);
  }

  const rawAge = params.get('minAge');
  if (rawAge !== null && rawAge.trim() !== '') {
    const v = parseBoundedNumber(rawAge, 0, 1_440);
    if (v !== null) filters.minAgeMin = v;
    else ignored.push(`minAge=${rawAge}`);
  }

  const rawBand = params.get('band');
  if (rawBand !== null && rawBand.trim() !== '') {
    const low = rawBand.trim().toLowerCase();
    if (VALID_BANDS.has(low)) filters.band = low as Band;
    else ignored.push(`band=${rawBand}`);
  }

  const rawHide = params.get('hideFarms');
  if (rawHide !== null && rawHide.trim() !== '') {
    const low = rawHide.trim().toLowerCase();
    if (low === '1' || low === 'true') filters.hideFarms = true;
    else if (low === '0' || low === 'false') filters.hideFarms = false;
    else ignored.push(`hideFarms=${rawHide}`);
  }

  return { filters, ignored };
}

export function serializeRadarFilters(filters: RadarFilters, existing?: URLSearchParams): URLSearchParams {
  const out = new URLSearchParams(existing ? existing.toString() : '');
  for (const k of RADAR_PARAM_KEYS) out.delete(k);
  if (filters.launchpad) out.set('launchpad', filters.launchpad);
  if (filters.maxCreatorPct !== null) out.set('maxCreator', String(filters.maxCreatorPct));
  if (filters.maxTop10Pct !== null) out.set('maxTop10', String(filters.maxTop10Pct));
  if (filters.maxFirstBlockPct !== null) out.set('maxLaunchBuy', String(filters.maxFirstBlockPct));
  if (filters.minLiquidityUsd !== null) out.set('minLiq', String(filters.minLiquidityUsd));
  if (filters.minAgeMin !== null) out.set('minAge', String(filters.minAgeMin));
  if (filters.band) out.set('band', filters.band);
  if (!filters.hideFarms) out.set('hideFarms', '0');
  return out;
}

export function countActiveRadarFilters(filters: RadarFilters): number {
  let n = 0;
  if (filters.launchpad !== null) n++;
  if (filters.maxCreatorPct !== null) n++;
  if (filters.maxTop10Pct !== null) n++;
  if (filters.maxFirstBlockPct !== null) n++;
  if (filters.minLiquidityUsd !== null) n++;
  if (filters.minAgeMin !== null) n++;
  if (filters.band !== null) n++;
  return n;
}

export function parseRadarCursor(raw: string | null | undefined): RadarCursor | null {
  if (!raw) return null;
  const m = /^(\d{1,14}):(0x[0-9a-fA-F]{40})$/.exec(raw.trim());
  if (!m) return null;
  const block = Number(m[1]);
  if (!Number.isSafeInteger(block) || block < 0) return null;
  return { block, token: m[2].toLowerCase() };
}

export function formatRadarCursor(cur: RadarCursor): string {
  return `${cur.block}:${cur.token.toLowerCase()}`;
}

export function hasActiveDataFilters(filters: RadarFilters): boolean {
  return (
    filters.maxCreatorPct !== null ||
    filters.maxTop10Pct !== null ||
    filters.maxFirstBlockPct !== null ||
    filters.minLiquidityUsd !== null ||
    filters.band !== null
  );
}

/**
 * Shared pure filter evaluation used identically on server & client.
 * Rules:
 * 1. If `hideFarms` is ON and item is a launch farm -> excluded (`hiddenByFarm: true`).
 * 2. If any active filter fails against a KNOWN value -> excluded (`missingData: false`).
 * 3. Else if any active data filter has a missing (`null`) value on this launch -> excluded (`missingData: true`).
 * 4. Otherwise -> match!
 */
export function evaluateRadarFilter(
  item: RadarLaunchItem,
  filters: RadarFilters,
  nowSec: number,
): { match: boolean; missingData: boolean; hiddenByFarm: boolean } {
  if (filters.launchpad !== null && item.launchpad !== filters.launchpad) {
    return { match: false, missingData: false, hiddenByFarm: false };
  }
  if (filters.minAgeMin !== null) {
    const ageSec = nowSec - item.timestamp;
    if (ageSec < filters.minAgeMin * 60) {
      return { match: false, missingData: false, hiddenByFarm: false };
    }
  }
  if (filters.hideFarms && item.launchFarm) {
    return { match: false, missingData: false, hiddenByFarm: true };
  }

  let hasMissing = false;

  if (filters.maxCreatorPct !== null) {
    if (item.creatorHoldingPct === null || item.creatorHoldingPct === undefined) hasMissing = true;
    else if (item.creatorHoldingPct > filters.maxCreatorPct) return { match: false, missingData: false, hiddenByFarm: false };
  }
  if (filters.maxTop10Pct !== null) {
    if (item.top10Pct === null || item.top10Pct === undefined) hasMissing = true;
    else if (item.top10Pct > filters.maxTop10Pct) return { match: false, missingData: false, hiddenByFarm: false };
  }
  if (filters.maxFirstBlockPct !== null) {
    if (item.firstBlockBuyPct === null || item.firstBlockBuyPct === undefined) hasMissing = true;
    else if (item.firstBlockBuyPct > filters.maxFirstBlockPct) return { match: false, missingData: false, hiddenByFarm: false };
  }
  if (filters.minLiquidityUsd !== null) {
    if (item.liquidityUsd === null || item.liquidityUsd === undefined) hasMissing = true;
    else if (item.liquidityUsd < filters.minLiquidityUsd) return { match: false, missingData: false, hiddenByFarm: false };
  }
  if (filters.band !== null) {
    if (item.band === null || item.band === undefined) hasMissing = true;
    else if (item.band !== filters.band) return { match: false, missingData: false, hiddenByFarm: false };
  }

  if (hasMissing) return { match: false, missingData: true, hiddenByFarm: false };
  return { match: true, missingData: false, hiddenByFarm: false };
}

export function matchesRadarFilter(item: RadarLaunchItem, filters: RadarFilters, nowSec: number): boolean {
  return evaluateRadarFilter(item, filters, nowSec).match;
}

const round1 = (n: number) => Math.round(n * 10) / 10;

/** Extracts Radar filterable columns from a ScanReport (null whenever a metric is unread/incomplete). */
export function extractReportRadarMetrics(report: ScanReport | null | undefined): {
  score: number | null;
  band: Band | null;
  forcedHigh: ForcedHigh | null;
  forcedHighs: ForcedHigh[];
  scanned: boolean;
  liquidityUsd: number | null;
  quoteLiquidityUsd: number | null;
  creatorHoldingPct: number | null;
  top10Pct: number | null;
  firstBlockBuyPct: number | null;
} {
  if (!report || !report.token) {
    return {
      score: null,
      band: null,
      forcedHigh: null,
      forcedHighs: [],
      scanned: false,
      liquidityUsd: null,
      quoteLiquidityUsd: null,
      creatorHoldingPct: null,
      top10Pct: null,
      firstBlockBuyPct: null,
    };
  }
  const fhs = forcedHighList(report);
  const hc = report.checks.find((c) => c.id === 'holders') as HoldersResult | undefined;
  const holdersReadable = Boolean(hc && Array.isArray(hc.holders) && !(hc.incomplete && hc.level === 'unknown'));

  let top10Pct: number | null = null;
  let creatorHoldingPct: number | null = null;
  if (holdersReadable && hc?.holders) {
    const sum10 = hc.holders.slice(0, 10).reduce((acc, h) => acc + h.share, 0);
    top10Pct = round1(Math.min(100, Math.max(0, sum10 * 100)));
    const cr = report.token.creator?.toLowerCase();
    if (cr) {
      const hit = hc.holders.find((h) => h.address.toLowerCase() === cr);
      creatorHoldingPct = hit ? round1(Math.min(100, Math.max(0, hit.share * 100))) : 0;
    }
  }

  const firstBlockBuyPct =
    report.firstBlockIncomplete || typeof report.firstBlockBuyPct !== 'number' || !Number.isFinite(report.firstBlockBuyPct)
      ? null
      : round1(report.firstBlockBuyPct);

  const liquidityUsd = report.token.twoSidedLiquidityUsd ?? report.token.quoteLiquidityUsd ?? null;
  const quoteLiquidityUsd = report.token.quoteLiquidityUsd ?? null;

  return {
    score: isReportComplete(report) ? report.score : report.score,
    band: report.band,
    forcedHigh: fhs[0] ?? null,
    forcedHighs: fhs,
    scanned: true,
    liquidityUsd,
    quoteLiquidityUsd,
    creatorHoldingPct,
    top10Pct,
    firstBlockBuyPct,
  };
}
