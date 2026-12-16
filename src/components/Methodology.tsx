import { CREATOR, HOLDERS, LIQUIDITY, SCORE, RISKY_SELECTORS, usd } from '../scan/config';
import { LAUNCHPADS } from '../chain/launchpads';

const totalWeight = Object.values(SCORE.weights).reduce((a, b) => a + b, 0);
const effPct = (x: number) => Math.round((x / totalWeight) * 100) + '%';
const pct = (x: number) => Math.round(x * 100) + '%';

/** Docs: how every check and the score are worked out. All numbers come from the same config the scanner uses. */
export function Methodology() {
  const w = SCORE.weights;
  return (
    <section id="method" style={{ paddingTop: 130 }}><div className="wrap">
      <div className="shead"><div><div className="kicker in">METHODOLOGY</div><h2>Every rule, <em>written out.</em></h2></div><p className="sub2">The score is plain arithmetic over five checks. Nothing here is hidden, and nothing is paid for.</p></div>
      <div className="method">
        <div className="card in mrow2">
          <h3>The five checks</h3>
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
              <b>Liquidity</b>
              <span data-label="Weight">{effPct(w.liquidity)}</span>
              <span data-label="Low">{usd(LIQUIDITY.lowUsd)} or more in pool depth</span>
              <span data-label="Caution">{usd(LIQUIDITY.highUsd)}–{usd(LIQUIDITY.lowUsd)}, or known to be unlocked</span>
              <span data-label="High">Under {usd(LIQUIDITY.highUsd)} (or under {usd(LIQUIDITY.highUsd)} real quote on a single-sided launchpad curve)</span>
            </div>
            <div className="mtr" role="row">
              <b>Contract</b>
              <span data-label="Weight">{effPct(w.contract)}</span>
              <span data-label="Low">The launchpad's standard token, or custom code with no owner powers (dynamic fees are noted when present)</span>
              <span data-label="Caution">Owner powers renounced, or a clean token trading through a custom pool hook</span>
              <span data-label="High">Active/unverified owner powers (mint, blacklist, pause, fees), any upgradeable EIP-1967/Beacon proxy, or a caution contract with a dynamic-fee hook</span>
            </div>
            <div className="mtr" role="row">
              <b>Socials</b>
              <span data-label="Weight">{effPct(w.socials)}</span>
              <span data-label="Low">A website and a social account listed (base token pairs only)</span>
              <span data-label="Caution">Only one listed, or none listed (weak signal, never HIGH alone)</span>
              <span data-label="High">Not used (socials alone cannot push a token to HIGH)</span>
            </div>
          </div>
          <p className="cnote" style={{ marginTop: 10 }}>Base weights are Creator {Math.round(w.creator * 100)}, Holders {Math.round(w.holders * 100)}, Liquidity {Math.round(w.liquidity * 100)}, Contract {Math.round(w.contract * 100)}, Socials {Math.round(w.socials * 100)}, renormalised over whichever checks are readable.</p>
        </div>
        <div className="mgrid">
          <div className="card in">
            <h3>The score</h3>
            <p>Each check gives points: low {SCORE.points.low}, caution {SCORE.points.caution}, high {SCORE.points.high}. The base score is the weighted average from 0 (lowest risk) to 100.</p>
            <p><b>Risk floors &amp; forced HIGH:</b> a HIGH contract check (active/unverified owner powers or upgradeable proxy) floors the score at {SCORE.floors.contractHigh}; a HIGH liquidity check floors it at {SCORE.floors.liquidityHigh}; a HIGH holders check floors it at {SCORE.floors.holdersHigh}; two or more HIGH on-chain checks (creator, holders, liquidity, contract) floor it at {SCORE.floors.twoCriticalHigh}. If more than {SCORE.firstBlockForcedHighPct}% of total supply is bought in the launch block (net of sells in that block) during the first {SCORE.firstBlockForcedHighMaxAgeDays} days after launch (or when launch age cannot be read), a <b>Forced HIGH</b> override sets the score to at least {SCORE.forcedHighFloor} even when fewer than {SCORE.minKnown} checks could be read. After {SCORE.firstBlockForcedHighMaxAgeDays} days, the score is no longer forced, while the launch-block share stays in the Holders evidence.</p>
            <p><b className="g">0–{SCORE.bands.low} low risk</b> · <b className="y">{SCORE.bands.low + 1}–{SCORE.bands.caution} caution</b> · <b className="r">{SCORE.bands.caution + 1}–100 high risk</b></p>
            <p>A check that cannot be read is left out and the others are weighted up. Tokens with fewer than {HOLDERS.minHoldersForLow} exact holders mark Holders as "too early" (unknown) rather than LOW. With fewer than {SCORE.minKnown} checks readable there is no score, only "Not enough data".</p>
          </div>
          <div className="card in">
            <h3>Where the data comes from</h3>
            <p><b>Elysium (chain 99901)</b>, read directly: launch events of Montra, Ascend and Eleos, Uniswap v4 pool state via <code>PoolManager.extsload</code> (slot 6) with on-chain HYPE/USDC and HYPE/KNTQ price pools, token transfers, and contract bytecode.</p>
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
            <h3>Contract checks</h3>
            <p>A token is "standard" when its code matches the launchpad's own token ({Object.values(LAUNCHPADS).filter((l) => l.standard.kind !== 'none').map((l) => l.name).join(', ')}). Otherwise the code is scanned for owner functions such as {[...new Set(Object.values(RISKY_SELECTORS).map((s) => s.split('(')[0]))].slice(0, 5).join(', ')} and EIP-1967 / Beacon proxy slots. Dynamic pool fees (<code>0x800000</code>) are shown even on known launchpad hooks.</p>
          </div>
          <div className="card in">
            <h3>What it does not check yet</h3>
            <p>The age of X accounts (the X API is not free). Whether launchpad liquidity is permanently locked (not yet verified on chain, so it shows as "lock unknown"). Funding links between wallets. Rules inside custom pool hooks (flagged, not simulated). Tokens launched outside Montra, Ascend and Eleos get no creator history.</p>
          </div>
        </div>
        <p className="disc" style={{ textAlign: 'left', marginTop: 26 }}>A score is a signal, not a guarantee. Clever rugs can still slip through. Not financial advice; always do your own research.</p>
      </div>
    </div></section>
  );
}
