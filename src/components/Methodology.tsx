import { CREATOR, HOLDERS, LIQUIDITY, SCORE, RISKY_SELECTORS, usd } from '../scan/config';
import { LAUNCHPADS } from '../chain/launchpads';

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
            <div className="mtr" role="row"><b>Creator</b><span>{pct(w.creator)}</span><span>No earlier launch rugged (checked across Montra, Ascend &amp; Eleos)</span><span>One rugged, first launch, {CREATOR.serialLaunches}+ launches, or {CREATOR.uncheckableCaution}+ uncheckable launches alongside checkable ones</span><span>Two or more rugged</span></div>
            <div className="mtr" role="row"><b>Holders</b><span>{pct(w.holders)}</span><span>Top 10 hold ≤ {pct(HOLDERS.lowTop10)}</span><span>Top 10 hold {pct(HOLDERS.lowTop10)}–{pct(HOLDERS.highTop10)} or creator ≥ {pct(HOLDERS.creatorNote)}</span><span>Top 10 hold &gt; {pct(HOLDERS.highTop10)}, creator ≥ {pct(HOLDERS.creatorHigh)}, or &gt;{HOLDERS.maxFirstBlockBuyers} first-block buyers</span></div>
            <div className="mtr" role="row"><b>Liquidity</b><span>{pct(w.liquidity)}</span><span>{usd(LIQUIDITY.lowUsd)} or more</span><span>{usd(LIQUIDITY.highUsd)}–{usd(LIQUIDITY.lowUsd)}, or known to be unlocked</span><span>Under {usd(LIQUIDITY.highUsd)}</span></div>
            <div className="mtr" role="row"><b>Contract</b><span>{pct(w.contract)}</span><span>The launchpad's standard token, or custom code with no owner powers; the pool has no hook or the launchpad's own</span><span>Owner powers renounced, or a clean token trading through a custom pool hook</span><span>Active/unverified owner powers (mint, blacklist, pause, fees), any upgradeable EIP-1967/Beacon proxy, or a caution contract with a dynamic-fee hook</span></div>
            <div className="mtr" role="row"><b>Socials</b><span>{pct(w.socials)}</span><span>A website and a social account listed</span><span>Only one of them</span><span>None listed</span></div>
          </div>
        </div>
        <div className="mgrid">
          <div className="card in"><h3>The score</h3><p>Each check gives points: low {SCORE.points.low}, caution {SCORE.points.caution}, high {SCORE.points.high}. The base score is the weighted average from 0 (safest) to 100.</p><p><b>Risk floors:</b> a HIGH contract check (active/unverified owner powers or upgradeable proxy) floors the score at {SCORE.floors.contractHigh}; a HIGH liquidity check floors it at {SCORE.floors.liquidityHigh}; a HIGH holders check floors it at {SCORE.floors.holdersHigh}; two or more HIGH on-chain checks (creator, holders, liquidity, contract) floor it at {SCORE.floors.twoCriticalHigh}.</p><p><b className="g">0–{SCORE.bands.low} low risk</b> · <b className="y">{SCORE.bands.low + 1}–{SCORE.bands.caution} caution</b> · <b className="r">{SCORE.bands.caution + 1}–100 high risk</b></p><p>A check that cannot be read is left out and the others are weighted up. With fewer than {SCORE.minKnown} checks readable there is no score, only "Not enough data".</p></div>
          <div className="card in"><h3>Where the data comes from</h3><p><b>Elysium (chain 99901)</b>, read directly: launch events of Montra, Ascend and Eleos, token transfers, contract code.</p><p><b>DexScreener</b>: pool liquidity, prices, listed websites and socials.</p><p>Every scan runs in your browser and takes at most 15 seconds. Nothing is self-reported by a token's team.</p></div>
          <div className="card in"><h3>What counts as a rug</h3><p>An earlier token whose pool liquidity, as reported by DexScreener, is under {usd(CREATOR.deadLiquidityUsd)}. Tokens without a reported figure are left out and listed as "no data", never counted against the creator. Up to {CREATOR.maxHistory} earlier launches are read.</p></div>
          <div className="card in"><h3>Contract checks</h3><p>A token is "standard" when its code matches the launchpad's own token ({Object.values(LAUNCHPADS).filter((l) => l.standard.kind !== 'none').map((l) => l.name).join(', ')}). Otherwise the code is scanned for owner functions such as {[...new Set(Object.values(RISKY_SELECTORS).map((s) => s.split('(')[0]))].slice(0, 5).join(', ')}.</p></div>
          <div className="card in"><h3>What it does not check</h3><p>The age of X accounts (the X API is not free). Whether liquidity is locked (not yet verified on chain, so it shows as "lock unknown"). Funding links between wallets. The rules inside a custom pool hook (it is flagged, not read). Tokens launched outside Montra, Ascend and Eleos get no creator history.</p></div>
          <div className="card in"><h3>The AI</h3><p>The AI only puts the check results into plain words and answers questions about them. It is told to use no other facts and to never give buy or sell advice. When it is unavailable, a plain template summary is shown instead.</p></div>
        </div>
        <p className="disc" style={{ textAlign: 'left', marginTop: 26 }}>A score is a signal, not a guarantee. Clever rugs can still slip through. Not financial advice; always do your own research.</p>
      </div>
    </div></section>
  );
}
