// Every threshold of the checks and the score lives here.
export const CREATOR = {
  serialLaunches: 10,
  launchFarm24h: 20,
  deadLiquidityUsd: 500,
  deadQuoteUsd: 100,
  deadDropPct: 90,
  maxHistory: 50,
  uncheckableCaution: 3,
};
/** exactLogs: replay every transfer when there are at most this many; above it, read balances of up to maxSampled wallets taken from the earliest transfers and the newest recentLogs. */
export const HOLDERS = {
  lowTop10: 0.25,
  highTop10: 0.45,
  maxFirstBlockBuyers: 20,
  exactLogs: 8_000,
  recentLogs: 6_000,
  maxSampled: 1_500,
  busyProbe: 300,
  creatorNote: 0.05,
  creatorHigh: 0.2,
  minHoldersForLow: 5,
  washVolToLiq: 50,
  washMaxNonPoolShare: 0.001,
  washMinTransfers: 1000,
  roundTripMaxBlocks: 3000,
  roundTripMinWallets: 5,
};
export const LIQUIDITY = { lowUsd: 5000, highUsd: 1000 };
export const EXIT = {
  sizesUsd: [50, 500, 5000] as const,
  /** >= 3% sell fee counts as caution (exact 3% is caution per 8.2 & Letter 13 §4 #5). */
  feeCautionPct: 3,
  /** > 10% sell fee is high. */
  feeHighPct: 10,
  /** $500 price impact > 30% is caution. */
  impact500CautionPct: 30,
  /** Below $1 of real quote in the pool is treated as empty / no buyers yet. */
  minQuoteUsd: 1,
  /** Shared server cache TTL for Refresh Exit (30 seconds). */
  cacheTtlMs: 30_000,
  /** Loss >= 95% when a size clearly fits the pool triggers high-fee / zero-quote confirmation. */
  zeroQuoteLossPct: 95,
};
/** Scoring schema version stored in `scans.score_version` so pre-B2 (null, 1) and current (2, six checks) scores never mix. */
export const CURRENT_SCORE_VERSION = 2;

export const SCORE = {
  weights: { creator: 0.25, holders: 0.20, exit: 0.15, liquidity: 0.15, contract: 0.15, socials: 0.05 },
  points: { low: 10, caution: 50, high: 90 },
  bands: { low: 30, caution: 60 }, // 0-30 low, 31-60 caution, 61-100 high
  minKnown: 3,
  /** Forced HIGH override floor (B1.3), launch-block net buy threshold % (B1.1), and age window in days (V3). */
  forcedHighFloor: 65,
  firstBlockForcedHighPct: 50,
  firstBlockForcedHighMaxAgeDays: 7,
  /** Deterministic floors so critical rug vectors cannot hide behind a low weighted average. */
  floors: {
    contractHigh: 65,
    exitHigh: 45,
    holdersHigh: 45,
    liquidityHigh: 45,
    twoCriticalHigh: 65,
  },
};

/** Selectors that give the owner power over holders. */
export const RISKY_SELECTORS: Record<string, string> = {
  '0x40c10f19': 'mint(address,uint256)',
  '0xa0712d68': 'mint(uint256)',
  '0x44337ea1': 'blacklist(address)',
  '0xf9f92be4': 'blacklist(address)',
  '0x0ecb93c0': 'addBlackList(address)',
  '0x8456cb59': 'pause()',
  '0x69fe0e2d': 'setFee(uint256)',
  '0x8ee88c53': 'setSellFee(uint256)',
  '0xc0246668': 'excludeFromFees(address,bool)',
};

const one = (x: number) => (Math.round(x * 10) / 10).toString();
export const usd = (n: number): string =>
  n >= 1_000_000 ? '$' + one(n / 1_000_000) + 'M' : n >= 1000 ? '$' + one(n / 1000) + 'k' : '$' + Math.round(n);
