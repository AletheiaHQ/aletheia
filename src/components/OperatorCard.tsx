// Stage 3 Part D1: Neutral Operator card (local only; factual copy: "linked by funding transfers", no accusatory labels).
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import type { OperatorGroup, OperatorTokenOutcome } from '../lib/types';
import { short } from '../lib/address';
import { usd } from '../scan/config';
import { formatOperatorTraceStopNote, isTraceStopTruncated } from '../scan/operators';

const EXPLORER_ADDR = (a: string) => `https://elysium.kinetiq.xyz/address/${a}`;
const EXPLORER_TX = (tx: string) => `https://elysium.kinetiq.xyz/tx/${tx}`;

const OUTCOME_LABEL: Record<OperatorTokenOutcome, string> = {
  alive: 'alive',
  dead: 'dead',
  emptied: 'emptied',
  unknown: 'no data',
};

export interface OperatorCardProps {
  operator: OperatorGroup;
  highlightWallet?: string | null;
  initialTab?: 'chain' | 'tokens' | 'dead';
}

const ALIAS_PREVIEW_LIMIT = 5;

export function OperatorCard({ operator, highlightWallet, initialTab = 'chain' }: OperatorCardProps) {
  const [tab, setTab] = useState<'chain' | 'tokens' | 'dead'>(initialTab);
  const [showAllTokens, setShowAllTokens] = useState(false);
  const [showAllAliases, setShowAllAliases] = useState(false);

  useEffect(() => {
    setShowAllAliases(false);
  }, [operator.id]);

  const hasExtraAliases = operator.aliases.length > ALIAS_PREVIEW_LIMIT;
  const visibleAliases =
    showAllAliases || !hasExtraAliases
      ? operator.aliases
      : operator.aliases.slice(0, ALIAS_PREVIEW_LIMIT);

  const deadList = operator.tokens.filter((t) => t.outcome === 'dead' || t.outcome === 'emptied');
  const diedTotal = operator.deadTokens + operator.emptiedTokens;
  const shownTokens = tab === 'dead' ? deadList : operator.tokens;
  const visibleTokens = showAllTokens ? shownTokens : shownTokens.slice(0, 12);
  const hl = highlightWallet?.toLowerCase() ?? null;
  const stopNote = formatOperatorTraceStopNote(operator.traceStopReason, operator.wallets.length);
  const isTruncated = Boolean(operator.traceTruncated ?? isTraceStopTruncated(operator.traceStopReason));
  const plus = isTruncated ? '+' : '';
  const allTokensLabel =
    operator.tokens.length < operator.totalTokens
      ? operator.tokens.length > 0
        ? `All tokens (${operator.totalTokens}, latest ${operator.tokens.length} shown)`
        : `All tokens (${operator.totalTokens}, 0 shown)`
      : `All tokens (${operator.totalTokens})`;
  const diedTabLabel =
    deadList.length < diedTotal
      ? deadList.length > 0
        ? `Died (${diedTotal}, latest ${deadList.length} shown)`
        : `Died (${diedTotal}, 0 shown)`
      : `Died (${diedTotal})`;

  return (
    <div className="op-card" data-testid="operator-card">
      <div className="op-head">
        <div>
          <strong className="op-id">{operator.id}</strong>
          <span className="op-sub">Linked by funding transfers</span>
        </div>
        <div className="op-stats">
          <span>{operator.wallets.length}{plus} wallets</span>
          <span>{operator.totalTokens} tokens</span>
          <span>{diedTotal} died</span>
          <span>{operator.aliveTokens} alive</span>
        </div>
      </div>

      {operator.aliases.length > 0 && (
        <div className="op-alias-wrap" data-testid="operator-aliases">
          <p className="op-alias">
            Previous IDs kept valid: {visibleAliases.join(', ')}
            {hasExtraAliases && !showAllAliases ? '…' : ''}
          </p>
          {hasExtraAliases && (
            <button
              type="button"
              className="op-alias-btn"
              aria-expanded={showAllAliases}
              onClick={() => setShowAllAliases((v) => !v)}
            >
              {showAllAliases ? 'Show fewer' : `Show all ${operator.aliases.length}`}
            </button>
          )}
        </div>
      )}

      {stopNote && (
        <p className="op-trace-stop" data-testid="operator-trace-stop">{stopNote}</p>
      )}

      <div className="op-tabs" role="tablist" aria-label="Operator evidence views">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'chain'}
          className={'op-tab' + (tab === 'chain' ? ' on' : '')}
          onClick={() => setTab('chain')}
        >
          Funding chain ({operator.links.length}{plus})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'tokens'}
          className={'op-tab' + (tab === 'tokens' ? ' on' : '')}
          onClick={() => setTab('tokens')}
        >
          {allTokensLabel}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'dead'}
          className={'op-tab' + (tab === 'dead' ? ' on' : '')}
          onClick={() => setTab('dead')}
        >
          {diedTabLabel}
        </button>
      </div>

      {tab === 'chain' && (
        <div className="op-chain" aria-label="Wallet funding chain over time">
          {operator.links.length === 0 ? (
            <p className="op-empty">No transfer links stored.</p>
          ) : (
            <ol className="op-chain-list">
              {operator.links.map((lnk) => (
                <li key={lnk.linkKey} className="op-hop">
                  <div className="op-hop-wallets">
                    <span className="op-w-pair">
                      <Link
                        to={`/wallet/${lnk.fromWallet.toLowerCase()}`}
                        className={'op-w' + (hl === lnk.fromWallet.toLowerCase() ? ' hl' : '')}
                      >
                        {short(lnk.fromWallet)}
                      </Link>
                      <a
                        href={EXPLORER_ADDR(lnk.fromWallet)}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="op-ext"
                        aria-label={`View wallet ${short(lnk.fromWallet)} on Elysium explorer`}
                      >
                        ↗
                      </a>
                    </span>
                    <span className="op-arrow" aria-hidden="true">→</span>
                    <span className="op-w-pair">
                      <Link
                        to={`/wallet/${lnk.toWallet.toLowerCase()}`}
                        className={'op-w' + (hl === lnk.toWallet.toLowerCase() ? ' hl' : '')}
                      >
                        {short(lnk.toWallet)}
                      </Link>
                      <a
                        href={EXPLORER_ADDR(lnk.toWallet)}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="op-ext"
                        aria-label={`View wallet ${short(lnk.toWallet)} on Elysium explorer`}
                      >
                        ↗
                      </a>
                    </span>
                  </div>
                  <div className="op-hop-meta">
                    <span>
                      {lnk.valueHype !== null ? `${lnk.valueHype.toFixed(2)} HYPE` : 'HYPE transfer'}
                      {lnk.pctMoved !== null ? ` (${Math.round(lnk.pctMoved)}% of balance)` : ''}
                    </span>
                    <span className="op-rule">
                      {lnk.rule === 'money_chain' ? 'money chain' : `shared funder · ${lnk.secondSignal ?? 'second signal'}`}
                    </span>
                    <a href={EXPLORER_TX(lnk.txHash)} target="_blank" rel="noopener noreferrer" className="op-tx">
                      tx {short(lnk.txHash)} ↗
                    </a>
                  </div>
                </li>
              ))}
            </ol>
          )}
        </div>
      )}

      {(tab === 'tokens' || tab === 'dead') && (
        <div className="op-tokens">
          {visibleTokens.length === 0 ? (
            <p className="op-empty">No tokens in this view.</p>
          ) : (
            <div className="op-tok-list" role="table" aria-label="Operator launched tokens">
              {visibleTokens.map((t) => (
                <div key={t.token} className="op-tok-row" role="row">
                  <Link to={`/scan/${t.token}`} className="op-tok-sym" role="cell">
                    ${t.symbol}
                  </Link>
                  <span className="op-tok-lp" role="cell">{t.launchpad}</span>
                  <Link
                    to={`/wallet/${t.creator.toLowerCase()}`}
                    className="op-tok-cr wlink"
                    role="cell"
                  >
                    {short(t.creator)}
                  </Link>
                  <span className="op-tok-liq" role="cell">
                    {t.liquidityUsd !== null ? usd(t.liquidityUsd) : '—'}
                  </span>
                  <span className={'op-out op-out-' + t.outcome} role="cell">
                    {OUTCOME_LABEL[t.outcome]}
                  </span>
                </div>
              ))}
            </div>
          )}
          {shownTokens.length > 12 && (
            <button type="button" className="op-more" onClick={() => setShowAllTokens((v) => !v)}>
              {showAllTokens ? 'Show fewer' : `Show all ${shownTokens.length} tokens`}
            </button>
          )}
        </div>
      )}

      <p className="op-note">
        Linked by on-chain funding transfers only. A score is a signal, not a guarantee.
      </p>
    </div>
  );
}
