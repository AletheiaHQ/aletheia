// Stage 3 D2: Pure deterministic operator-network scoring helpers (zero RPC calls, zero trace-logic changes).
import type {
  CheckResult,
  CreatorOperatorResponse,
  Level,
  OperatorGroup,
  OperatorLink,
  ScanReport,
} from '../lib/types';
import { SCORE } from './config';

export const OPERATOR_PENDING_EVIDENCE = 'Funding links not read yet.';

export interface OperatorNetworkImpact {
  operatorId: string;
  otherWallets: number;
  networkTotal: number;
  networkDied: number;
  networkAlive: number;
  minCreatorLevel: 'caution' | 'high' | null;
  applyFloor: boolean;
}

const LEVEL_RANK: Record<Level, number> = { unknown: 0, low: 1, caution: 2, high: 3 };

/** Returns true iff an operator link meets D1/D2 acceptance rules (money_chain, or shared_funder with a second signal). */
export function isAcceptedOperatorLink(link: OperatorLink): boolean {
  if (!link.fromWallet || !link.toWallet) return false;
  if (link.fromWallet.toLowerCase() === link.toWallet.toLowerCase()) return false;
  if (link.rule === 'money_chain') return true;
  if (link.rule === 'shared_funder') {
    return typeof link.secondSignal === 'string' && link.secondSignal.trim().length > 0;
  }
  return false;
}

/**
 * Evaluates an operator group's scoring impact for one creator wallet:
 * - Traverses ONLY accepted links (`money_chain`, or `shared_funder` with a non-empty `secondSignal`).
 * - Counts ONLY tokens launched by OTHER linked creator wallets (excludes `scannedToken` and `creator`'s own tokens).
 * - Rule 4: `networkDied >= 2` -> creator `'high'`; `networkDied === 1` -> at least `'caution'`.
 * - Rule 5: `otherWallets >= 3 && networkDied >= 10 && networkAlive <= 10% of networkTotal` -> floor `SCORE.floors.operatorNetwork` (65).
 */
export function evaluateOperatorNetworkForCreator(
  creator: string | null | undefined,
  scannedToken: string | null | undefined,
  group: OperatorGroup | null | undefined,
): OperatorNetworkImpact | null {
  if (!creator || !group) return null;
  const creatorLow = creator.toLowerCase();
  const scannedLow = scannedToken ? scannedToken.toLowerCase() : null;

  const adj = new Map<string, Set<string>>();
  for (const lnk of group.links ?? []) {
    if (!isAcceptedOperatorLink(lnk)) continue;
    const a = lnk.fromWallet.toLowerCase();
    const b = lnk.toWallet.toLowerCase();
    let sa = adj.get(a);
    if (!sa) { sa = new Set(); adj.set(a, sa); }
    sa.add(b);
    let sb = adj.get(b);
    if (!sb) { sb = new Set(); adj.set(b, sb); }
    sb.add(a);
  }

  const visited = new Set<string>([creatorLow]);
  const q: string[] = [creatorLow];
  for (let i = 0; i < q.length; i++) {
    const cur = q[i];
    for (const nxt of adj.get(cur) ?? []) {
      if (!visited.has(nxt)) {
        visited.add(nxt);
        q.push(nxt);
      }
    }
  }
  visited.delete(creatorLow);
  if (visited.size === 0) return null;

  const seenTokens = new Set<string>();
  let networkTotal = 0;
  let networkDied = 0;
  let networkAlive = 0;
  for (const t of group.tokens ?? []) {
    if (!t.token || !t.creator) continue;
    const tokLow = t.token.toLowerCase();
    const crLow = t.creator.toLowerCase();
    if (scannedLow && tokLow === scannedLow) continue;
    if (crLow === creatorLow) continue;
    if (!visited.has(crLow)) continue;
    if (seenTokens.has(tokLow)) continue;
    seenTokens.add(tokLow);
    networkTotal++;
    const out = t.outcome as string;
    if (out === 'dead' || out === 'emptied' || out === 'died') {
      networkDied++;
    } else if (out === 'alive' || out === 'live') {
      networkAlive++;
    }
  }

  const otherWallets = visited.size;
  const minCreatorLevel: 'caution' | 'high' | null =
    networkDied >= 2 ? 'high' : networkDied === 1 ? 'caution' : null;
  const applyFloor =
    otherWallets >= 3 &&
    networkDied >= 10 &&
    networkTotal > 0 &&
    networkAlive * 10 <= networkTotal;

  return {
    operatorId: group.id,
    otherWallets,
    networkTotal,
    networkDied,
    networkAlive,
    minCreatorLevel,
    applyFloor,
  };
}

/** Numeric progression rank for rescore deduplication: 0 = no raise, 1 = caution, 2 = high, 3 = high + floor 65. */
export function operatorImpactRank(impact: OperatorNetworkImpact | null | undefined): number {
  if (!impact) return 0;
  if (impact.applyFloor) return 3;
  if (impact.minCreatorLevel === 'high') return 2;
  if (impact.minCreatorLevel === 'caution') return 1;
  return 0;
}

/**
 * Applies a stored operator record to the Creator CheckResult (Stage 3 D2):
 * - Pending/unread record -> no level change, adds "Funding links not read yet.", never marks check incomplete.
 * - Proven accepted links -> raises level only (never lowers), appends factual value suffix & evidence lines,
 *   and sets `operatorFloor: true` when Rule 5 applies.
 */
export function applyOperatorToCreatorCheck(
  creatorCheck: CheckResult,
  input: {
    creator: string | null | undefined;
    scannedToken: string;
    operatorResp: CreatorOperatorResponse | null | undefined;
  },
): CheckResult {
  const { creator, scannedToken, operatorResp } = input;
  if (!creator || !operatorResp) return creatorCheck;

  if (!operatorResp.operator) {
    if (operatorResp.fundingStatus === 'pending' || operatorResp.fundingStatus === 'not_read') {
      const evidence = creatorCheck.evidence.includes(OPERATOR_PENDING_EVIDENCE)
        ? creatorCheck.evidence
        : [...creatorCheck.evidence, OPERATOR_PENDING_EVIDENCE];
      return { ...creatorCheck, evidence };
    }
    return creatorCheck;
  }

  const impact = evaluateOperatorNetworkForCreator(creator, scannedToken, operatorResp.operator);
  if (!impact) return creatorCheck;

  const nextLevel: Level =
    impact.minCreatorLevel && LEVEL_RANK[impact.minCreatorLevel] > LEVEL_RANK[creatorCheck.level]
      ? impact.minCreatorLevel
      : creatorCheck.level;

  const tokWord = impact.networkTotal === 1 ? 'token' : 'tokens';
  const suffix = ` · funding-linked to ${impact.operatorId}: ${impact.networkTotal} ${tokWord}, ${impact.networkDied} died`;
  const nextValue = creatorCheck.value.includes(`funding-linked to ${impact.operatorId}`)
    ? creatorCheck.value
    : `${creatorCheck.value}${suffix}`;

  const walletWord = impact.otherWallets === 1 ? 'wallet' : 'wallets';
  const linkLine =
    `Funding links tie this wallet to ${impact.otherWallets} other creator ${walletWord} (${impact.operatorId}). ` +
    `Their tokens: ${impact.networkTotal} launched, ${impact.networkDied} died, ${impact.networkAlive} still trading.`;
  const floorLine = `Score floor ${SCORE.floors.operatorNetwork}: a large funding-linked network whose tokens almost all died.`;

  const baseEv = creatorCheck.evidence.filter((e) => e !== OPERATOR_PENDING_EVIDENCE);
  const nextEvidence = [...baseEv];
  if (!nextEvidence.includes(linkLine)) nextEvidence.push(linkLine);
  if (impact.applyFloor && !nextEvidence.includes(floorLine)) nextEvidence.push(floorLine);

  return {
    ...creatorCheck,
    level: nextLevel,
    value: nextValue,
    evidence: nextEvidence,
    ...(impact.applyFloor ? { operatorFloor: true } : {}),
  };
}

/** True iff applying `impact` to `report` would raise the Creator level or raise score/band via the operator floor. */
export function wouldOperatorRaiseReport(
  report: Pick<ScanReport, 'score' | 'band' | 'checks'> | null | undefined,
  impact: OperatorNetworkImpact | null | undefined,
): boolean {
  if (!report || !impact) return false;
  const creatorCheck = report.checks.find((c) => c.id === 'creator');
  if (!creatorCheck) return false;
  const levelRaises =
    impact.minCreatorLevel !== null && LEVEL_RANK[impact.minCreatorLevel] > LEVEL_RANK[creatorCheck.level];
  const floorRaises =
    impact.applyFloor &&
    creatorCheck.operatorFloor !== true &&
    (report.score === null || report.score < SCORE.floors.operatorNetwork || report.band !== 'high');
  return levelRaises || floorRaises;
}
