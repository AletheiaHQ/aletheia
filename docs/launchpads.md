# Launchpad spike, 2026-12-02

How it was found:
- The Bitquery Elysium launchpad docs (https://docs.bitquery.io/docs/blockchain/elysium/elysium-launchpads-api/) give the pool managers, hooks and launchers.
- Every address was then checked on the chain itself (RPC `https://rpc.elysium.kinetiq.xyz`, head ≈ 14.73M).
- Scripts are in the session scratchpad `spike/`: `inits.mjs`, `receipt.mjs`, `events.mjs`, `codehash.mjs`.

**Block time varies (not constant):** measured between 2026-12-03 and 2026-12-16 at roughly **0.108 s to 0.150 s per block** (~24,000 to ~33,000 blocks/hour; earlier 2026-12-02 estimate was 0.100 s). Never assume a fixed constant for ages, hour buckets, or 24 h windows — always read real block timestamps and interpolate across each range.

## How a launch is detected (all three)

Every launch creates a Uniswap-v4-style pool and emits `Initialize` on a pool manager:
- topic0 `0xdd466e674ea557f56295e2d0218a125ea4b4f0f6f3307b95f85e6110838d6438`;
- topics = [poolId, currency0, currency1];
- data = fee, tickSpacing, **hooks**, sqrtPriceX96, tick.

The **hook** (data word 2) says which launchpad it is.

| Pad | Pool manager | Hook | Launches in 300,000 blocks (8.3 h) |
|---|---|---|---|
| Montra | `0xe2e105d3f7209a9da11f83ccf3e7398a753823f1` (shared v4) | `0x6b1216a40b65c83e9c9e18a562c446697b8cf8ec` | **5,952** (~715 an hour, ~17k a day) |
| Ascend | `0xe2e105d3…3823f1` (shared v4) | `0xe0def4221b9840a610d4e7d55812a79a6431a8ec` | 32 |
| Eleos | `0x5c54a7293d96b11a29a0256ee8dfdbc3059637da` (its own) | `0x8680965555dcea2a4c0ed3a29e59a8aa424e6acc` | 459 |

Other hooks on the shared manager are not in scope:
- `0x3ea9581a…887beacc` (launcher `0xca111dcd…`; its tokens end in `cccc`);
- `0xf46ce7cf…bcf6f8ec`;
- hook `0x0` = plain Uniswap pools (`PositionManager 0x1d1c51b9…`).

Bitquery's FAQ also names Kleos, BOXA, Volta and ElysPump. These are candidates for later.

**The new token** is the currency whose mint (Transfer from `0x0`) happens in the same transaction. For Montra and Eleos it is always `currency1`, paired with native HYPE (`currency0 = 0x0`). Ascend pairs tokens with other tokens, so always use the mint rule.

## Creator, and creator history

| Pad | Launcher (tx.to) | Event with the creator | Layout | History query |
|---|---|---|---|---|
| Montra | `0x38d3ef3a06d18fa3286fb5deafe611be725fcd15` (proxy) | topic0 `0x4961817ce3ab7655aeb0a1693c07f08a5b793c56901461b33bb3753758244c6f` | topic1 = **token**, topic2 = **creator** | `getLogs({address: launcher, topics: [t0, null, pad(creator)]})`: one query |
| Eleos | `0x9c73d179b2911e89a4edc47cfd78765990bc6761` | topic0 `0x225333abc1c897dfc3f94fd8f9d89f1f9b5a3674582e226bfaa2e07947dbfa96` | topic1 = **token**, topic2 = **creator** | same, one query |
| Ascend | `0x63f6a8a8d0257c0363251a50cde8a8b1046e4d19` (Bitquery's launcher; txs also go through the helper `0xbdb8d644…fea0b1`) | topic0 `0x9f8b158a1c64e52870ee742661e36bb7f7c52b0cd660727a80af56907dab15ff` | creator = **data word 0** (not indexed); the token is not in the event, so read it from the `Initialize` in the same tx | get every Ascend event (≈100 a day), then filter on the creator in the browser |

Counts match `Initialize`: Montra 5,962 events, Eleos 458, Ascend 32.

Eleos also has `DevBuy` on its hook: topic0 `0x84d429ed8af1c9cfe8bb07b556e4120e976c9f4c9232a7f50a15d31d83e232a9`, creator = topic2, per Bitquery `(token, creator, quoteIn, tokensOut)`. It can feed "creator bought at launch".

## Standard token code (Contract check)

- **Montra:** every token is a 45-byte EIP-1167 minimal proxy with the same code, so "standard" = exact code equality with the reference.
- **Eleos:** 6,455-byte tokens whose hashes differ per token, because immutables (name, symbol and so on) are embedded. "Standard" = same length and at least 98% of bytes identical to the reference token.
- **Ascend:** token code varies (835 / 2,202 / 2,551 bytes). There is no single template, so the Contract check falls back to the selector scan for every Ascend token.

Reference tokens: Montra `0x0dd03818a5cab874d2ff5d23fa9a36b6b11b1dff`, Eleos `0xaa5893a92e946bdca87f9a2b87b8bfc142ef88ec`.

## Addresses that are not holders

Pool managers, hooks and launchers above, plus `0x0000…0000` and `0x…dEaD`. In v4 the pool's tokens sit in the **pool manager**, so the pool manager is "the pool" in the Holders check and the holder map.

## Liquidity lock (verified on chain, 2026-12-16)

All three launchpad hooks are **immutable (non-upgradeable)** contracts: `DELEGATECALL = false`, `SELFDESTRUCT = false`, EIP-1967 implementation (`0x3608...2bbc`) and admin (`0xb531...6103`) storage slots are `0x0`. On all three pads, the launch `ModifyLiquidity` event has **`sender = hook`** and `salt = 0x0` (zero ERC-721 `PositionManager` NFTs minted). Because Uniswap v4 `PoolManager` keys positions by `(owner, tickLower, tickUpper, salt)`, only the hook contract itself can ever call `modifyLiquidity` on the launch position.

| Pad | Hook (low 14 bits) | Launch position owner | `beforeRemoveLiquidity` (bit 9) | Historical `ModifyLiquidity` adds / removals | Bytecode `modifyLiquidity` (`0x5a6bcfda`) audit | Launch LP tx proof |
|---|---|---|---|---|---|---|
| **Eleos** | `0x8680…acc` (`0x2acc`) | `EleosHook` (`salt = 0`) | **Set (`1`)** — unconditionally reverts `Refused()` (`0x8ac5ff0b`) for **every** caller (`pc 0x4067..0x40d0`) | 12,656 adds / 0 removals (3M blocks) | Hook blocks all removals via `beforeRemoveLiquidity` for everyone (tested live from `ELEOS_PM` for random user, `EleosHook`, `EleosLauncher`, `0x1`: all revert `0x8ac5ff0b`) | `0xbd99661171c72b5f14ef2406c657f6b6778853e197d35cf0373dee1ede681910` (blk `25980022`) |
| **Montra** | `0x6b12…8ec` (`0x38ec`) | `MontraHook` (`salt = 0`) | Not set (`0`) — does **not** block third-party LPs from removing their own positions | 756 adds / 0 removals (400k blocks) | Only 2 call sites in bytecode (`unlockCallback` `0x3205`): action `0` (`0x330e`, seed) masks `liquidityDelta` to unsigned `uint128` (`>= 0`); action `2` (`0x3517`, `harvestSeed`) hardcodes `liquidityDelta = 0` (`PUSH0`) for fee harvest. `sweep(poolId)` only settles ERC-6909 swap fees via `take`. No negative-delta path exists. | `0xc8784d1900ab59af60d95e78e1b901817b4d794f1b9d1985d4b93662b8ad3597` (blk `25926998`) |
| **Ascend** | `0xe0de…8ec` (`0x28ec`) | `AscendHook` (`salt = 0`) | Not set (`0`) — does **not** block third-party LPs from removing their own positions | 33 adds / 0 removals (3M blocks) | Only 1 call site in bytecode (`0x2382`), masking `liquidityDelta` with `(1 << 128) - 1` (unsigned `uint128 >= 0`). `collect(poolId)` only claims ERC-6909 swap fees via `burn` + `take`. No negative-delta path exists. | `0xaebc6053b9f2c6a78daaf2cbf2cad1ca4ab79b51765108c1148bac62d2153b4f` (blk `25359132`) |

**Summary:**
- **Eleos:** Liquidity removal is **blocked by the hook for everyone** (unconditional `Refused()` in `beforeRemoveLiquidity`).
- **Montra & Ascend:** The **launch position** is held by the immutable hook contract with no negative `modifyLiquidity` code path (neither creator nor hook owner can pull the launch LP), while `beforeRemoveLiquidity` is not enabled so separately added third-party liquidity is not blocked by the hook. Note `MontraHook` also sets `beforeAddLiquidity` (bit 11) with `LiquiditySealed()` (`0x1a69cf65`) after seeding.

## On-chain sell quote paths (`eth_call` with hook callbacks, verified 2026-12-16)

Both PoolManagers have deployed on-chain quoters that execute `PoolManager.unlock` + `swap` + hook `beforeSwap`/`afterSwap` callbacks (including hook return deltas) via plain `eth_call` — **no state overrides required** (although `https://rpc.elysium.kinetiq.xyz` also supports both historical archive `eth_call` and state overrides).

| PoolManager | Launchpads | Quoter contract | Function & selector | Notes |
|---|---|---|---|---|
| Shared (`0xe2e105d3f7209a9da11f83ccf3e7398a753823f1`) | Montra, Ascend, custom Shared v4 pools | `0xc6e9a8e1a99023b67067b8a3605403b8d7b3a157` | `quoteExactIn((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, bool zeroForOne, uint128 amountIn) external returns (uint256)` (`0x9efe7d00`) | `zeroForOne = !tokenIs1` (handles both `currency0 = quote` and `currency0 = token`, e.g. Ascend or `$MONTRA`). `amountIn` is `uint128` — guard `< 2^128` before encoding. |
| Eleos (`0x5c54a7293d96b11a29a0256ee8dfdbc3059637da`) | Eleos | `0x787344f1ac74d78772b5d9314551b3b727ee914b` | `quoteV4(address poolManager, (address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, bool isBuy, uint256 amountIn) external returns (uint256)` (`0x62d3ef2a`) | 3rd arg is `isBuy` (`false` = sell `currency1` token -> `currency0` HYPE; `true` = buy `currency1` with `currency0`). Do **not** use for Ascend where token can be `currency0`. |

### Real-sell `block - 1` accuracy proofs

| Pad | Token | Real sell tx | Block | Real net quote out (wei) | Quoted at `block - 1` (wei) | Diff |
|---|---|---|---|---|---|---|
| Montra | `0x8d03c99a…1fb7d` | `0xe83f6ed4f617c077b0a3e7602fd9f36735ec35ad7d1881fa592148cb1f0620e1` | `25981040` | `156981075353533767` | `156981075353533767` | **0.0000%** |
| Montra | `0x8d03c99a…1fb7d` | `0xbadcea6ea0194bf723d7de11ace968b1d8d394aef9aaa5e48dc35e16168c123f` | `25981036` | `359166706842706759` | `359166706842706759` | **0.0000%** |
| Ascend (`tokenIs1`) | `0xdb002d65…56d73b` | `0x5027c9463a59c2298fa609e3177a3db05a035e1277a337c3219fca57ce72573a` | `25389403` | `1484999999999999999` (pool+hook out) | `1484999999999999999` | **0.0000%** |
| Ascend (`!tokenIs1`) | `0xb4e38471…7a713a` | `0x3d4be223ad721c7b6c2ff85a9f96ba1b4efe7ac7d5f646a71dbc729f4dcf1212` | `25349338` | `1390567801678756` | `1391981406007178` | **+0.10%** (11 swaps in same blk) |
| Eleos | `0x4cb05a21…a3642` | `0x0a9dcbf83893ea806da99bdfdcca717261eb8a77920e3e34659ccb4549be9677` | `25981034` | `975697200090364672` | `975697200090364672` | **0.0000%** |
| Eleos | `0x88f015cf…d0df` | `0x9a77a864ea7084290599cdca07e95b4e3dcbe7594c838e21db65f11a287307a3` | `25981031` | `44973637107147302` | `44973637107147302` | **0.0000%** |

### Quoter revert selectors & failure modes

- `0xc47bc67c` = `UnexpectedRevert(bytes)` (wrapper from Montra quoter `0xc6e9…`)
- `0x90bfb865` = `WrappedError(address target, bytes4 selector, bytes reason, bytes details)` (Uniswap v4 `CustomRevert`)
- `0xa9e35b2f` = `HookCallFailed()`
- **`0xa1b44d46` = `PartialFillRejected()`** (thrown by `MontraHook.afterSwap` `0xb47b2fb1` whenever a sell cannot be fully filled — both on `$0`-quote fresh launches and on sells larger than the pool's quote liquidity! **Must NEVER be classified as "cannot sell".**)
- `0x486aa307` = `PoolNotInitialized()`
- On **Ascend** (`0xc6e9…`) and **Eleos** (`0x7873…`), `$0`-quote fresh launches return `0x0…0` (`0n`, no revert), while active pools given an oversized or over-supply sell input **partially fill to the pool boundary and return all remaining quote in the pool** (no revert) — so the exit simulator must pre-check `usdSize <= quoteLiquidityUsd`, `amountIn <= circulatingSupply`, and `amountIn < 2^128` before quoting.
- Real hook/token sell blocks return JSON-RPC `code: 3` with revert data that does **not** unwrap to `PartialFillRejected` or `PoolNotInitialized` (e.g. `WrappedError(hook, beforeSwap [0x575e24b4], <reason>, HookCallFailed)`). RPC rate limits (`-32017`), node errors (`-32000`), HTTP 429/5xx, and timeouts never return `code: 3` with contract revert data.

## Hook permissions & swap fees (verified 2026-12-16)

All three launchpads set `Swap.fee = 0` (0% LP fee) and collect swap fees via **hook return deltas** (`beforeSwapReturnsDelta` bit 3 and `afterSwapReturnsDelta` bit 2). Standard Montra and Eleos tokens have **0%** ERC-20 transfer tax.

| Pad | Hook bits | Active permissions | Pool `fee` field | Typical sell fee | Buy fee / age decay |
|---|---|---|---|---|---|
| **Montra** | `0x38ec` | `beforeInitialize`, `afterInitialize`, `beforeAddLiquidity`, `beforeSwap`, `afterSwap`, `beforeSwapReturnsDelta`, `afterSwapReturnsDelta` | `0x800000` (dynamic) | **3.00%** default (per-pool configurable up to `MAX_TOTAL_FEE_PIPS = 10%`; e.g. `$MONTRA` lowered to `1.00%`, some pools `2.00%`–`10.00%`). Flat across age. | Optional linear early-buy anti-snipe fee up to `MAX_EARLY_BUY_FEE_PIPS = 99%` over up to `MAX_EARLY_BUY_FEE_WINDOW = 1800s` (30 min; observed 99% -> 3% linear over 300s on `0x38ce…1739`, while `curFee`/sell fee stayed 3%). |
| **Ascend** | `0x28ec` | `beforeInitialize`, `beforeAddLiquidity`, `beforeSwap`, `afterSwap`, `beforeSwapReturnsDelta`, `afterSwapReturnsDelta` | `0x800000` (dynamic) | **1.00%** (`currentFee(poolId) = 10000` pips; flat from `+1s` to `+18h`). | **1.00%** flat across age (`STAKERS_BPS = 2000`, 20% of hook fees). Note UniversalRouter UI may add a separate 0.25% frontend fee on top of pool output. |
| **Eleos** | `0x2acc` | `beforeInitialize`, `beforeAddLiquidity`, `beforeRemoveLiquidity`, `beforeSwap`, `afterSwap`, `beforeSwapReturnsDelta`, `afterSwapReturnsDelta` | `0` | **0.00%** on classic launches (150/150 recent launches had `taxNow = [0, 0]`). Contract supports configurable token tax up to `MAX_TAX_BPS = 10%` (`platformBps = 20%` of tax, max `30%`). | **0.00%** on classic launches; contract includes optional anti-snipe decay constants `SNIPE_START_BPS = 50%` over `MAX_SNIPE_SECS = 600s` (10 min). |

## Launchpad website URLs ("paste a link")

- **Montra:** verified live token page URL format `https://montramarkets.xyz/token/<0x40-hex-address>` (wired in `LAUNCHPAD_URLS`).
- **Ascend / Eleos:** token-page URL formats are not yet verified; left out of `LAUNCHPAD_URLS` until confirmed.

## On-chain Uniswap v4 pool state (`extsload`, verified 2026-12-16)

Both the Shared PoolManager (`0xe2e105d3f7209a9da11f83ccf3e7398a753823f1`) and Eleos PoolManager (`0x5c54a7293d96b11a29a0256ee8dfdbc3059637da`) use Uniswap v4 `StateLibrary` storage with **`POOLS_SLOT = 6`**, readable directly via `extsload(bytes32)` (`0x1e2eaeaf`):
- `baseSlot = keccak256(abi.encode(poolId, uint256(6)))`
- `slot0` at `baseSlot + 0`: `sqrtPriceX96` (lower 160 bits), signed `int24 tick` (bits 160..183), `protocolFee`, `lpFee`.
- `liquidity` (`uint128`) at `baseSlot + 3`.

### On-chain quote price oracles (Shared PoolManager)
- `HYPE (0x0) / USDC (0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65, 6 dec)`: pool `0xb3032695ffb0a66e6342876dd2386835471466cb2bb70f341947d98a69e265cc` (fee 3000, tickSpacing 60, hook `0x0`).
- `HYPE (0x0) / KNTQ (0xe45a355d9e9cad2ad85f2d03e3ee3102a036acf0, 18 dec)`: pool `0xf9b8a9101438145d62c9f03156b203c6c573931167e2d36f9061a32575706c8a`.
- Ascend pairs new tokens with `WHYPE` (`0xba876237b0f021a6c6d852d6c26e107997cc5e81`, 18 dec), `fee = 0x800000` (dynamic), `tickSpacing = 200`.

### Single-sided launch curve liquidity per launchpad (critical for death detection)
All three launchpads seed pools **single-sided** (1,000,000,000 tokens on the curve and **$0 real quote HYPE/WHYPE** at launch):
- **Montra:** range `[-887200, 166400..169800]`, `$0` real quote HYPE at launch (~`$2,620–$3,685` two-sided virtual value at `$62/HYPE`). At `tick == tickUpper`, `pool.liquidity` storage is `0` until the first buy.
- **Eleos:** range `[-887200, 173200]`, `L = 173459393557747126646573`, `$0` real quote HYPE at launch (~`$1,866` two-sided virtual value at `$62/HYPE`). Because DexScreener reports two-sided `token * spot + quote`, even dead Eleos tokens with `$0` real HYPE still report `~$1,865` on DexScreener.
- **Ascend:** range `[-166000, 34000]` (when token is `currency0`) or `[-34800, 165200]` (when token is `currency1`), `$0` real quote WHYPE at launch (~`$3,845–$4,160` two-sided virtual value).

Because healthy brand-new launches start with `$0` real quote liquidity, a naive `liquidity < $500` rule would misclassify healthy fresh launches as dead. Instead, Aletheia's calibrated death rule requires either (a) a ≥90% drop from peak with `<$50` quote or ≥24h without swaps, or (b) age ≥24h with `<$100` quote and either at launch floor or ≥24h without swaps. Brand-new tokens (<24h) at launch floor are classified `too_new`, never `died`.

## Design consequences (feed back into the plan)

1. **Volume.** Montra makes ~17,000 tokens a day. Downloading 24 h of `Initialize` logs in the browser for Pulse would be about 10 MB, which is too heavy.
   - Proposal: a Worker **Cron Trigger** every 10 minutes reads only the last 6,000 blocks (≈150 logs, a few ms of CPU), counts launches per hook, and stores hourly counts in D1.
   - `/api/pulse` then serves them.
   - Cron Triggers are part of Workers Free; check the limit when deploying.
2. **Radar / Latest launches** only need the newest few logs: a 600-block window (1 minute) already holds ~12 Montra launches.
3. **Creator history** is one indexed query for Montra and Eleos, and a small scan for Ascend.
4. **`getLogs` errors.** Ranges are refused with `invalid block range params`, and with -32005 over 10,000 logs. The client halves the range.

## Found while scanning live (2026-12-02)

- The MONTRA token's DexScreener entry lists `https://montramarkets.xyz/` as its website. That is likely the Montra launchpad site. Its token-page URL format is still unchecked.
- DexScreener leaves `liquidity` out for many v4 pools. The Liquidity check reports "liquidity not reported" (unknown), and the Creator check skips such tokens instead of counting them as rugged. Before this fix, a real creator showed as "7 of 12 rugged"; the correct figure is "0 of 5", with 7 tokens not checkable.
- The public RPC answers HTTP 429 under load. The client keeps at most 4 requests in flight and retries 429 and 5xx with backoff. A network failure is reported as "chain unavailable", never as "not a token".
- Big tokens such as $MONTRA, with tens of thousands of transfers, hit the 15 s budget on Holders. That check shows "timed out" while the other four still score.
