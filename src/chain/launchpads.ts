// Launchpad contracts on Elysium (chain 99901) (details: docs/launchpads.md).
import type { Launchpad } from '../lib/types';

export interface RpcLog { address: string; topics: string[]; data: string; blockNumber: string; transactionHash: string; logIndex: string; blockTimestamp?: string }

/** Uniswap-v4 style `Initialize(PoolId indexed id, Currency indexed currency0, Currency indexed currency1, uint24 fee, int24 tickSpacing, IHooks hooks, uint160 sqrtPriceX96, int24 tick)` */
export const INITIALIZE_TOPIC = '0xdd466e674ea557f56295e2d0218a125ea4b4f0f6f3307b95f85e6110838d6438';
export const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
export const BLOCK_TIME_S = 0.1;

export interface LaunchpadInfo {
  name: string;
  poolManager: string;
  hook: string;
  launcher: string;
  /** event emitted by the launcher for each launch */
  launchTopic: string;
  /** where the creator sits in that event */
  creatorIn: { topic: number } | { dataWord: number };
  /** where the token sits in that event; null = read it from the Initialize log in the same tx */
  tokenIn: { topic: number } | null;
  /** how to recognise the launchpad's standard token */
  standard: { kind: 'exact'; reference: string } | { kind: 'similar'; reference: string; minSame: number } | { kind: 'none' };
  /** null = not verified on chain */
  lockedByLaunchpad: boolean | null;
}

export const LAUNCHPADS: Record<Launchpad, LaunchpadInfo> = {
  montra: {
    name: 'Montra',
    poolManager: '0xe2e105d3f7209a9da11f83ccf3e7398a753823f1',
    hook: '0x6b1216a40b65c83e9c9e18a562c446697b8cf8ec',
    launcher: '0x38d3ef3a06d18fa3286fb5deafe611be725fcd15',
    launchTopic: '0x4961817ce3ab7655aeb0a1693c07f08a5b793c56901461b33bb3753758244c6f',
    creatorIn: { topic: 2 },
    tokenIn: { topic: 1 },
    standard: { kind: 'exact', reference: '0x0dd03818a5cab874d2ff5d23fa9a36b6b11b1dff' },
    lockedByLaunchpad: null,
  },
  ascend: {
    name: 'Ascend',
    poolManager: '0xe2e105d3f7209a9da11f83ccf3e7398a753823f1',
    hook: '0xe0def4221b9840a610d4e7d55812a79a6431a8ec',
    launcher: '0x63f6a8a8d0257c0363251a50cde8a8b1046e4d19',
    launchTopic: '0x9f8b158a1c64e52870ee742661e36bb7f7c52b0cd660727a80af56907dab15ff',
    creatorIn: { dataWord: 0 },
    tokenIn: null,
    standard: { kind: 'none' },
    lockedByLaunchpad: null,
  },
  eleos: {
    name: 'Eleos',
    poolManager: '0x5c54a7293d96b11a29a0256ee8dfdbc3059637da',
    hook: '0x8680965555dcea2a4c0ed3a29e59a8aa424e6acc',
    launcher: '0x9c73d179b2911e89a4edc47cfd78765990bc6761',
    launchTopic: '0x225333abc1c897dfc3f94fd8f9d89f1f9b5a3674582e226bfaa2e07947dbfa96',
    creatorIn: { topic: 2 },
    tokenIn: { topic: 1 },
    standard: { kind: 'similar', reference: '0xaa5893a92e946bdca87f9a2b87b8bfc142ef88ec', minSame: 0.98 },
    lockedByLaunchpad: null,
  },
};

export const POOL_MANAGERS = [...new Set(Object.values(LAUNCHPADS).map((l) => l.poolManager))];

/** Launchpad for an Initialize log, by its hook (data word 2), or null for a pool outside the three launchpads. */
export function launchpadOfInit(log: Pick<RpcLog, 'data'>): Launchpad | null {
  const hook = '0x' + log.data.slice(2 + 64 * 2 + 24, 2 + 64 * 3).toLowerCase();
  for (const [k, v] of Object.entries(LAUNCHPADS)) if (v.hook === hook) return k as Launchpad;
  return null;
}

/** Standard EVM burn/sink addresses (never counted as human holders or pool liquidity). */
export const BURN_ADDRESSES: string[] = [
  '0x0000000000000000000000000000000000000000',
  '0x0000000000000000000000000000000000000001',
  '0x000000000000000000000000000000000000dead',
];

/** Holder-map / Holders check: addresses that hold tokens but are not people. The pool manager counts as "the pool". */
export const NON_HOLDER_ADDRESSES: string[] = [
  ...new Set([
    ...Object.values(LAUNCHPADS).flatMap((l) => [l.poolManager, l.hook, l.launcher]),
    ...BURN_ADDRESSES,
  ]),
];

/** Token page URL of each launchpad, token address in capture group 1 (verified in docs/launchpads.md). */
export const LAUNCHPAD_URLS: { launchpad: Launchpad; pattern: RegExp }[] = [
  { launchpad: 'montra', pattern: /montramarkets\.xyz\/token\/(0x[0-9a-fA-F]{40})(?:[/?#]|$)/i },
];
