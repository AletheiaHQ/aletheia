import { CREATOR, EXIT, HOLDERS, LIQUIDITY, LIVE, SCORE, RISKY_SELECTORS, usd } from '../scan/config';
import { LAUNCHPADS } from '../chain/launchpads';
import { OPERATOR_RULES } from '../scan/operators';

const totalWeight = Object.values(SCORE.weights).reduce((a, b) => a + b, 0);
const effPct = (x: number) => Math.round((x / totalWeight) * 100) + '%';
const pct = (x: number) => Math.round(x * 100) + '%';

/** Docs: how every check and the score are worked out. All numbers come from the same config the scanner uses. */
export function Methodology() {
  const w = SCORE.weights;
  return (
    <section id="method" style={{ paddingTop: 130 }}><div className="wrap">
      <div className="shead"><div><div className="kicker in">METHODOLOGY</div><h2>Every rule, <em>written out.</em></h2></div><p className="sub2">The score is plain arithmetic over seven checks. Nothing here is hidden, and nothing is paid for.</p></div>
      <div className="method">
        <div className="card in mrow2">
          <h3>The seven checks</h3>
          <div className="mtable" role="table">
            <div className="mtr mth" role="row"><span>Check</span><span>Weight</span><span>Low</span><span>Caution</span><span>High</span></div>
            <div className="mtr" role="row">
              <b>Creator</b>
              <span data-label="Weight">{effPct(w.creator)}</span>
              <span data-label="Low">No earlier launch died on chain (checked across Montra, Ascend &amp; Eleos)</span>
              <span data-label="Caution">One died, first launch, or {CREATOR.serialLaunches}+ earlier launches</span>
              <span data-label="High">Two or more died, or launch farm ({CREATOR.launchFarm24h}+ launches in 24 h)</span>
            </div>
            <div className="mtr" role="row">
              <b>Holders</b>
              <span data-label="Weight">{effPct(w.holders)}</span>
              <span data-label="Low">Top 10 hold ≤ {pct(HOLDERS.lowTop10)} (requires ≥ {HOLDERS.minHoldersForLow} holders)</span>
              <span data-label="Caution">Top 10 hold {pct(HOLDERS.lowTop10)}–{pct(HOLDERS.highTop10)} or creator ≥ {pct(HOLDERS.creatorNote)}</span>
              <span data-label="High">Top 10 hold &gt; {pct(HOLDERS.highTop10)}, creator ≥ {pct(HOLDERS.creatorHigh)} (including tokens parked in secondary pools), &gt;{HOLDERS.maxFirstBlockBuyers} first-block buyers, or non-organic / wash volume</span>
            </div>
            <div className="mtr" role="row">
              <b>Exit</b>
              <span data-label="Weight">{effPct(w.exit)}</span>
              <span data-label="Low">$50 and $500 simulated sells both quote, fee &lt; {EXIT.feeCautionPct}%, $500 impact ≤ {EXIT.impact500CautionPct}%, no tested holder transfer reverted</span>
              <span data-label="Caution">Measured sell fee {EXIT.feeCautionPct}–{EXIT.feeHighPct}%, $500 impact &gt; {EXIT.impact500CautionPct}%, or $50/$500 exceeds pool depth</span>
              <span data-label="High">Measured sell fee &gt; {EXIT.feeHighPct}%, drained pool (traded before, under $1 quote left), confirmed sell revert, or transfers blocked</span>
            </div>
            <div className="mtr" role="row">
              <b>Liquidity</b>
              <span data-label="Weight">{effPct(w.liquidity)}</span>
              <span data-label="Low">{usd(LIQUIDITY.lowUsd)} or more in pool depth (launch LP lock never lowers the level)</span>
              <span data-label="Caution">{usd(LIQUIDITY.highUsd)}–{usd(LIQUIDITY.lowUsd)}, or known to be unlocked</span>
              <span data-label="High">Under {usd(LIQUIDITY.highUsd)} (or under {usd(LIQUIDITY.highUsd)} real quote on a single-sided launchpad curve)</span>
            </div>
            <div className="mtr" role="row">
              <b>Contract + hook</b>
              <span data-label="Weight">{effPct(w.contract)}</span>
              <span data-label="Low">Standard launchpad token or custom code with no owner powers on a known immutable hook</span>
              <span data-label="Caution">Owner powers renounced, custom pool hook (with or without dynamic fee), or upgradeable hook</span>
              <span data-label="High">Active/unverified owner powers (mint, blacklist, pause, fees), upgradeable token proxy, or returns-delta hook taking above stated fee</span>
            </div>
            <div className="mtr" role="row">
              <b>Socials</b>
              <span data-label="Weight">{effPct(w.socials)}</span>
              <span data-label="Low">A website and a social account listed (base token pairs only)</span>
              <span data-label="Caution">Only one listed, or none listed (weak signal, never HIGH alone)</span>
              <span data-label="High">Not used (socials alone cannot push a token to HIGH)</span>
            </div>
            <div className="mtr" role="row">
              <b>Live behaviour</b>
              <span data-label="Weight">{effPct(w.live)}</span>
              <span data-label="Low">At least {Math.round(LIVE.minHistorySec / 60)} min of watched first-24 h history with no creator sell, sniper dump, liquidity drop or pool drain</span>
              <span data-label="Caution">Any creator sell event under {LIVE.creatorSellHighPct}%, sniper dump, or liquidity drop under {LIVE.liquidityDropHighPct}%</span>
              <span data-label="High">Creator sold ≥ {LIVE.creatorSellHighPct}% of supply in total, liquidity fell ≥ {LIVE.liquidityDropHighPct}%, or pool emptied (died = 100% drop)</span>
            </div>
          </div>
          <p className="cnote" style={{ marginTop: 10 }}>Base weights are Creator {Math.round(w.creator * 100)}, Holders {Math.round(w.holders * 100)}, Exit {Math.round(w.exit * 100)}, Liquidity {Math.round(w.liquidity * 100)}, Contract + hook {Math.round(w.contract * 100)}, Socials {Math.round(w.socials * 100)}, Live behaviour {Math.round(w.live * 100)}, renormalised over whichever checks are readable (tokens under 1 h old, launched before the watcher started, stopped by a gap, or scanned browser-only leave Live behaviour unknown without marking the scan PARTIAL).</p>
        </div>
        <div className="mgrid">
          <div className="card in">
            <h3>The score</h3>
            <p>Each check gives points: low {SCORE.points.low}, caution {SCORE.points.caution}, high {SCORE.points.high}. The base score is the weighted average from 0 (lowest risk) to 100.</p>
            <p><b>Risk floors &amp; forced HIGH:</b> a HIGH contract + hook check floors the score at {SCORE.floors.contractHigh}; a HIGH exit, liquidity or holders check floors it at {SCORE.floors.exitHigh}; two or more HIGH on-chain checks (creator, holders, exit, liquidity, contract + hook) floor it at {SCORE.floors.twoCriticalHigh}. Four <b>Forced HIGH</b> overrides set the score to at least {SCORE.forcedHighFloor} (even with fewer than {SCORE.minKnown} readable checks), listed in priority order: (1) <b>cannot sell</b> — sell simulation reverts on every fitting size across two blocks while a control pool succeeds; (2) <b>transfers blocked</b> — at least 2 real EOA holders revert on simulated ERC-20 transfer to the pool manager or a fresh address; (3) <b>creator sold ≥ {LIVE.forcedHighCreator1hPct}% within the first hour</b> — sums all creator sells inside the first {Math.round(LIVE.forcedHighWindowSec / 60)} minutes after launch (including micro-sells under 1% and the creator&apos;s own share in multi-wallet swaps), triggers a one-time re-score, and stays true after the 24 h watch ends; (4) <b>&gt;{SCORE.firstBlockForcedHighPct}% launch-block buying</b> (net of sells) during the first {SCORE.firstBlockForcedHighMaxAgeDays} days after launch (or when age cannot be read; after {SCORE.firstBlockForcedHighMaxAgeDays} days the share stays in Holders evidence without forcing HIGH).</p>
            <p><b className="g">0–{SCORE.bands.low} low risk</b> · <b className="y">{SCORE.bands.low + 1}–{SCORE.bands.caution} caution</b> · <b className="r">{SCORE.bands.caution + 1}–100 high risk</b></p>
            <p>A check that cannot be read is left out and the others are weighted up. Tokens with fewer than {HOLDERS.minHoldersForLow} exact holders mark Holders as "too early" (unknown) rather than LOW. Never-traded pools with under $1 quote mark Exit as "no buyers yet" (unknown), whereas drained pools that traded before mark Exit as HIGH ("pool is empty"). With fewer than {SCORE.minKnown} checks readable and no Forced HIGH, there is no score, only "Not enough data".</p>
          </div>
          <div className="card in">
            <h3>Where the data comes from</h3>
            <p><b>Elysium (chain 99901)</b>, read directly: launch events of Montra, Ascend and Eleos, Uniswap v4 pool state via <code>PoolManager.extsload</code> (slot 6) with on-chain HYPE/USDC and HYPE/KNTQ price pools, on-chain v4 Quoter sell simulations pinned to a single fresh block, holder <code>transfer</code> simulations, token transfers, and contract + hook bytecode.</p>
            <p><b>DexScreener</b>: fallback only when on-chain pool state is unavailable, plus listed websites, socials (strictly filtered to base-token pairs), and 24 h volume.</p>
            <p>Scans run on Aletheia's server engine and are shared with visitors (with a direct browser fallback if the server is unavailable). Typical scans take 5–15 seconds; very busy tokens with thousands of transfers can take longer. Nothing is self-reported by a token's team.</p>
          </div>
          <div className="card in">
            <h3>What counts as died &amp; launch farms</h3>
            <p>Montra, Ascend and Eleos seed single-sided curves starting at <b>$0 real quote</b> (HYPE/WHYPE) alongside virtual token-side curve value (~$1.9k–$4.2k). Because healthy new launches start below $500 real quote, brand-new tokens (&lt;24 h) are excluded from the died count unless they already pumped and collapsed.</p>
            <p>An earlier token counts as <b>died</b> when read on chain if either: (1) its price dropped ≥ 90% from peak with &lt;$50 real quote or ≥24 h without swaps; (2) it is ≥24 h old with &lt;$100 real quote at launch floor or ≥24 h without swaps; or (3) for non-launchpad pools, liquidity fell under {usd(CREATOR.deadLiquidityUsd)} after 1 h. Up to {CREATOR.maxHistory} newest earlier tokens are checked via batched <code>extsload</code>.</p>
            <p><b>Launch farm:</b> any creator wallet launching <b>{CREATOR.launchFarm24h} or more tokens in 24 h</b> is flagged HIGH automatically.</p>
          </div>
          <div className="card in">
            <h3>Organic volume &amp; wash trading</h3>
            <p>The Holders check flags <b>"volume not organic"</b> (HIGH) when on-chain activity looks circular rather than real buyer demand:</p>
            <p>1. 24 h volume ÷ liquidity exceeds <b>{HOLDERS.washVolToLiq}×</b>; or</p>
            <p>2. Non-pool holders together hold under <b>{(HOLDERS.washMaxNonPoolShare * 100).toFixed(1)}%</b> of supply across <b>{HOLDERS.washMinTransfers.toLocaleString('en-US')}+</b> transfers; or</p>
            <p>3. <b>{HOLDERS.roundTripMinWallets}+</b> wallets buy and sell back within ~5 minutes while non-pool holders hold under 1%.</p>
          </div>
          <div className="card in">
            <h3>Contract, hook &amp; LP lock</h3>
            <p>A token is "standard" when its code matches the launchpad's own token ({Object.values(LAUNCHPADS).filter((l) => l.standard.kind !== 'none').map((l) => l.name).join(', ')}). Otherwise the code is scanned for owner functions such as {[...new Set(Object.values(RISKY_SELECTORS).map((s) => s.split('(')[0]))].slice(0, 5).join(', ')} and EIP-1967 / Beacon proxy slots. The Hook panel decodes the low 14 v4 permission bits in plain English (what the hook <i>can</i> do), dynamic fees (<code>0x800000</code>), upgradeability, and measured sell fee.</p>
            <p><b>Liquidity lock:</b> Montra and Ascend launch liquidity is locked in their immutable launchpad hooks; Eleos blocks liquidity removal in its hook; custom pools show "lock status unknown". In every case, locking LP never lowers the Liquidity risk level because holders selling can still empty a pool.</p>
          </div>
          <div className="card in">
            <h3>24 h live activity &amp; timeline</h3>
            <p>One shared block-range reader watches Montra, Ascend and Eleos pool managers (plus secondary pools created for watched tokens) for the first <b>24 hours</b> after launch and pushes events live to the token&apos;s timeline:</p>
            <p><b>Creator or top-10 sell:</b> selling <b>&gt; 1%</b> of supply (single sell or split sells summed within a rolling <b>60-minute</b> window), using live balance ranking at the moment of the sell and resolved from the token transfer into the pool manager (or transaction sender when routed through a contract). Plain wallet-to-wallet transfers without a swap never count as sells. Neighbouring top-10 sells are grouped into one expandable row on the timeline.</p>
            <p><b>Sniper dump:</b> <b>3+</b> launch-block buyers selling within 2 minutes. <b>Liquidity drop:</b> pool quote depth (measured in quote currency, HYPE or USDC, so HYPE price swings never create false drops) falls <b>≥ 30%</b> from peak via swaps or in-range/quote-bearing <code>ModifyLiquidity</code> removals; after an alert, a new row is written only if liquidity falls another 30 points of peak below the lowest level already reported, and re-arms only after staying ≥ 80% of peak for 10 continuous minutes. <b>Fee change:</b> swap fee changes by ≥ 0.1%. <b>Wash pattern:</b> 10+ wallets each buying and selling back ≥ 50% within the same 5-minute window, or price up ≥ 50% over 20+ swaps with ≤ 3 unique buyers. <b>Emptied (died):</b> traded pool drops ≥ 90% from peak with &lt;$50 quote left, or liquidity is pulled to 0 leaving &lt;$1.</p>
            <p><b>Limits:</b> tokens created before the watcher&apos;s first recorded block (or outside Montra, Ascend and Eleos) say &quot;Not watched from launch&quot;. If the watcher falls behind or misses a block range, the timeline says so explicitly instead of showing an empty history. Creator-funded wallets and bridge/exchange labels are not traced yet.</p>
          </div>
          <div className="card in">
            <h3>First 70 buyers</h3>
            <p>Reads the first 70 distinct wallets that bought from the launch pool in chain order (stopping at 70 buyers or 24 hours after launch). Buyers are resolved from token transfers out of the pool manager in the swap transaction, or transaction sender when routed through a contract. Launchers, hooks, pool managers, burn addresses, and liquidity removals are excluded; the creator counts if the creator bought.</p>
            <p><b>Tags:</b> <b>creator</b> (token creator wallet); <b>sniper</b> (bought within the first 10 blocks after launch); <b>bundle</b> (3 or more distinct buyers in the same transaction); <b>from creator</b> (received the token straight from the creator via ERC-20 transfer — native HYPE funding links are not traced yet).</p>
            <p><b>Status now:</b> all buyer balances are read at one pinned block via Multicall3. <b>Hold (H)</b>: ≥ 90% of bought amount left. <b>Sold all (S)</b>: &lt; 1% left with proven sells (transfer into a pool manager in a swap transaction). <b>Sold part (P)</b>: 1%–90% left with proven sells. <b>Moved out (M)</b>: tokens left without a proven swap sale (never called &quot;sold&quot;; when both selling and moving happened, the larger one is named and both shares are shown). <b>Not read (?)</b>: balance or outflow history could not be read. Sniper and bundle shares appear in Holders evidence as facts without changing C3 weights or points.</p>
          </div>
          <div className="card in" id="operators">
            <h3>Operators</h3>
            <p>Wallets are grouped into a neutral operator ID (for example <code>Operator #B017</code>) only when on-chain native HYPE funding transfers join at least two wallets under one of two rules:</p>
            <p><b>1. Money chain:</b> a wallet&apos;s first incoming HYPE transfer moves at least <b>{OPERATOR_RULES.moneyChainMinPct}%</b> of the sending wallet&apos;s pre-transfer balance. <b>2. Shared funder:</b> two creator wallets receive their first HYPE from the same non-contract wallet with at most <b>{OPERATOR_RULES.busyFunderMaxNonce}</b> transactions, backed by a second independent signal (funded within {OPERATOR_RULES.sameMinuteWindowSec} s and {Math.round(OPERATOR_RULES.sameAmountTolerance * 100)}% of the same amount, an identical token symbol, or a shared sell recipient).</p>
            <p>Known bridges, routers, launchpad contracts, and busy non-creator wallets are excluded so unrelated users are never merged. Deep chain traces stop at a cap of {OPERATOR_RULES.maxDeepTraceHops} hops (shown with a <code>+</code> on the wallet count). An operator entry states on-chain funding links only. <a href="/operators" className="op-dir-inline-link">Browse all operators →</a></p>
          </div>
          <div className="card in" id="track-record">
            <h3>Track record outcome rule</h3>
            <p>Only tokens first scored within <b>60 minutes</b> of launch count as predictions; tokens first scored more than an hour after launch are excluded from the tables and counted separately. Once a token&apos;s 24-hour window has ended and the 24 h watcher has processed past the end of that window, its outcome is decided once from stored on-chain records:</p>
            <p><b>Died:</b> within 24 h of launch, liquidity was removed or fell below the emptied level used for operator fates, or the creator (or a wallet linked to the creator by on-chain funding transfers) sold more than 50% of what it received at launch.</p>
            <p><b>Alive:</b> neither happened and the 24 h watcher covered the full 24 h without a gap.</p>
            <p><b>Not checked:</b> the watcher recorded a gap, the launch time was unknown, or the token was never watched from launch. Not-checked tokens are counted and shown, never folded into alive. Percentages are shown only when at least 20 tokens are checked. <a href="/track-record" className="op-dir-inline-link">View public track record →</a></p>
          </div>
          <div className="card in" id="api">
            <h3>Public API &amp; MCP server</h3>
            <p>Every public read-only endpoint under <code>/v1</code> and Aletheia&apos;s stateless Streamable HTTP MCP endpoint at <code>POST /mcp</code> (for bots and AI agents) are open with no keys or accounts required. <a href="/api" className="op-dir-inline-link">Open API &amp; agents docs →</a></p>
          </div>
          <div className="card in">
            <h3>What it does not check yet</h3>
            <p>The age of X accounts (the X API is not free). Funding links between wallets. Token-level ERC-20 transfer taxes on non-standard token contracts (noted as "token transfer tax not measured"). Tokens launched outside Montra, Ascend and Eleos get no creator history. Exit numbers are simulated at one block and never guaranteed.</p>
          </div>
        </div>
        <p className="disc" style={{ textAlign: 'left', marginTop: 26 }}>A score is a signal, not a guarantee. Clever rugs can still slip through. Not financial advice; always do your own research.</p>
      </div>
    </div></section>
  );
}
