# Launchpad spike, 2026-12-02

How it was found:
- The Bitquery Elysium launchpad docs (https://docs.bitquery.io/docs/blockchain/elysium/elysium-launchpads-api/) give the pool managers, hooks and launchers.
- Every address was then checked on the chain itself (RPC `https://rpc.elysium.kinetiq.xyz`, head ≈ 14.73M).
- Scripts are in the session scratchpad `spike/`: `inits.mjs`, `receipt.mjs`, `events.mjs`, `codehash.mjs`.

**Block time: 0.100 s**, so 36,000 blocks an hour and 864,000 a day.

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

## Liquidity lock

**Not verified.** The earlier claim that "Montra locks 100% by design" was not confirmed on chain. Until it is verified (who owns the v4 position: hook, launcher or creator), `lockedByLaunchpad` is `null` and the Liquidity check reports depth only: "lock status unknown".

## Launchpad website URLs ("paste a link")

No site domains or token-page URL formats were found. `LAUNCHPAD_URLS` stays empty. Ask the team for each pad's site, then fill it in.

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
