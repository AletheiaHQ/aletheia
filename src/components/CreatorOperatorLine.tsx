// Stage 3 Part D1 / D1.2: Non-blocking creator funding-chain evidence line (arrives after report, never delays scan).
// Evidence-only (no points, no weight, score version stays 3). Every number opens its on-chain proof.
// Full sentence exposed via aria-label for screen readers alongside per-button labels.
import { useEffect, useState } from 'react';
import type { CreatorOperatorResponse } from '../lib/types';
import { api } from '../api/client';
import { short } from '../lib/address';
import {
  classifyOperatorGroupStructure,
  formatCreatorOperatorLine,
  formatWalletAge,
  isTraceStopTruncated,
} from '../scan/operators';
import { OperatorCard } from './OperatorCard';

const EXPLORER_ADDR = (a: string) => `https://elysium.kinetiq.xyz/address/${a}`;
const EXPLORER_TX = (tx: string) => `https://elysium.kinetiq.xyz/tx/${tx}`;

export interface CreatorOperatorLineProps {
  creator: string;
  createdBlock?: number | null;
}

type ProofPanel = null | 'age' | 'chain' | 'tokens' | 'dead';

export function CreatorOperatorLine({ creator, createdBlock }: CreatorOperatorLineProps) {
  const [data, setData] = useState<CreatorOperatorResponse | null>(null);
  const [openProof, setOpenProof] = useState<ProofPanel>(null);

  useEffect(() => {
    if (!creator || typeof api.creatorOperator !== 'function') return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ctrl = new AbortController();
    setData(null);
    setOpenProof(null);

    const load = async (attempt: number) => {
      const res = await api.creatorOperator(creator, createdBlock, ctrl.signal);
      if (!alive) return;
      if (!res) {
        if (attempt < 2) timer = setTimeout(() => void load(attempt + 1), 3_000);
        return;
      }
      setData(res);
      if (res.fundingStatus === 'pending' && attempt < 4) {
        timer = setTimeout(() => void load(attempt + 1), 4_000);
      } else if (res.traceInProgress && attempt < 10) {
        timer = setTimeout(() => void load(attempt + 1), 8_000);
      }
    };
    void load(0);

    return () => {
      alive = false;
      ctrl.abort();
      if (timer) clearTimeout(timer);
    };
  }, [creator, createdBlock]);

  if (!data) return null;
  if (data.fundingStatus === 'pending') {
    return <p className="op-line op-pending">Checking funding transfers in the background…</p>;
  }
  if (data.fundingStatus === 'not_read') {
    return <p className="op-line op-muted">Funding not read.</p>;
  }

  const toggle = (p: Exclude<ProofPanel, null>) => setOpenProof((cur) => (cur === p ? null : p));
  const ageLabel = formatWalletAge(data.walletAgeMinutes);
  const fullSentence = formatCreatorOperatorLine(data) ?? data.summaryLine ?? undefined;

  if (!data.operator) {
    return (
      <div className="op-wrap">
        <p className="op-line" data-testid="creator-operator-line" aria-label={fullSentence}>
          {ageLabel ? (
            <>
              This wallet is{' '}
              <button
                type="button"
                className="op-num"
                aria-label={ageLabel}
                onClick={() => toggle('age')}
              >
                {ageLabel}
              </button>{' '}
              old.{' '}
            </>
          ) : (
            'Wallet age not read. '
          )}
          {data.fundingStatus === 'not_direct'
            ? 'First funding was not a direct transfer.'
            : 'No funding links to other creator wallets were found.'}
        </p>
        {data.excludedFunderReason && <p className="op-excl">{data.excludedFunderReason}</p>}
        {openProof === 'age' && data.firstFunder && (
          <div className="op-proof-box" data-testid="operator-funding-proof">
            First funded at block #{data.firstFunder.block?.toLocaleString('en-US') ?? '—'}
            {data.firstFunder.funder && (
              <>
                {' '}by{' '}
                <a href={`/wallet/${data.firstFunder.funder.toLowerCase()}`} className="wlink">
                  {short(data.firstFunder.funder)}
                </a>{' '}
                <a
                  href={EXPLORER_ADDR(data.firstFunder.funder)}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={`View funder ${short(data.firstFunder.funder)} on Elysium explorer`}
                >
                  ↗
                </a>
              </>
            )}
            {data.firstFunder.valueHype !== null && <> ({data.firstFunder.valueHype.toFixed(3)} HYPE)</>}
            {data.firstFunder.txHash && (
              <>
                {' · '}
                <a href={EXPLORER_TX(data.firstFunder.txHash)} target="_blank" rel="noopener noreferrer">
                  tx {short(data.firstFunder.txHash)} ↗
                </a>
              </>
            )}
          </div>
        )}
      </div>
    );
  }

  const op = data.operator;
  const struct = classifyOperatorGroupStructure(op);
  const kind = data.groupKind ?? struct.groupKind;
  const t = op.totalTokens;
  const died = op.deadTokens + op.emptiedTokens;
  const tokLabel = `${t} ${t === 1 ? 'token' : 'tokens'}`;
  const diedLabel = `${died} died`;

  const renderAge = ageLabel ? (
    <>
      This wallet is{' '}
      <button
        type="button"
        className="op-num"
        aria-label={ageLabel}
        onClick={() => toggle('age')}
      >
        {ageLabel}
      </button>{' '}
      old.{' '}
    </>
  ) : (
    'Wallet age not read. '
  );

  const renderTokensAndDied = (
    <>
      <button
        type="button"
        className="op-num"
        aria-label={tokLabel}
        onClick={() => toggle('tokens')}
      >
        {tokLabel}
      </button>
      ,{' '}
      <button
        type="button"
        className="op-num"
        aria-label={diedLabel}
        onClick={() => toggle('dead')}
      >
        {diedLabel}
      </button>
      .
    </>
  );

  const tracing = Boolean(data.traceInProgress);
  const stopReason = data.traceStopReason ?? op.traceStopReason ?? null;
  const truncated = !tracing && Boolean(data.traceTruncated ?? op.traceTruncated ?? isTraceStopTruncated(stopReason));
  const showPlus = tracing || truncated;

  let bodySentence: JSX.Element;
  if (kind === 'shared_funder') {
    const others = Math.max(1, data.sharedFunderOtherCount ?? struct.sharedFunderOtherCount);
    const othersLabel = `${others} other creator ${others === 1 ? 'wallet' : 'wallets'}`;
    bodySentence = (
      <>
        It was funded by the same wallet, within a minute, as{' '}
        <button
          type="button"
          className="op-num"
          aria-label={othersLabel}
          onClick={() => toggle('chain')}
        >
          {othersLabel}
        </button>
        . Together they launched {renderTokensAndDied}
        {tracing && ' Still tracing.'}
      </>
    );
  } else {
    const mcCount = Math.max(
      1,
      kind === 'mixed'
        ? (data.moneyChainCreatorCount ?? struct.moneyChainCreatorCount)
        : (data.chainCreatorCount || data.moneyChainCreatorCount || struct.moneyChainCreatorCount),
    );
    const mcLabel = showPlus
      ? `${mcCount}+ creator wallets`
      : `${mcCount} creator ${mcCount === 1 ? 'wallet' : 'wallets'}`;
    const more = Math.max(1, data.sharedFunderOtherCount ?? struct.sharedFunderOtherCount);
    const moreLabel = `${more} more ${more === 1 ? 'wallet' : 'wallets'}`;

    bodySentence = (
      <>
        Its HYPE came through{' '}
        <button
          type="button"
          className="op-num"
          aria-label={mcLabel}
          onClick={() => toggle('chain')}
        >
          {mcLabel}
        </button>{' '}
        that launched {renderTokensAndDied}
        {kind === 'mixed' && (
          <>
            {' '}
            <button
              type="button"
              className="op-num"
              aria-label={moreLabel}
              onClick={() => toggle('chain')}
            >
              {moreLabel}
            </button>{' '}
            {more === 1 ? 'was' : 'were'} funded the same way.
          </>
        )}
        {tracing && ' Still tracing.'}
      </>
    );
  }

  return (
    <div className="op-wrap">
      <p className="op-line" data-testid="creator-operator-line" aria-label={fullSentence}>
        {renderAge}
        {bodySentence}
      </p>

      {openProof === 'age' && data.firstFunder && (
        <div className="op-proof-box" data-testid="operator-funding-proof">
          First funded at block #{data.firstFunder.block?.toLocaleString('en-US') ?? '—'}
          {data.firstFunder.funder && (
            <>
              {' '}by{' '}
              <a href={`/wallet/${data.firstFunder.funder.toLowerCase()}`} className="wlink">
                {short(data.firstFunder.funder)}
              </a>{' '}
              <a
                href={EXPLORER_ADDR(data.firstFunder.funder)}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={`View funder ${short(data.firstFunder.funder)} on Elysium explorer`}
              >
                ↗
              </a>
            </>
          )}
          {data.firstFunder.valueHype !== null && <> ({data.firstFunder.valueHype.toFixed(3)} HYPE)</>}
          {data.firstFunder.txHash && (
            <>
              {' · '}
              <a href={EXPLORER_TX(data.firstFunder.txHash)} target="_blank" rel="noopener noreferrer">
                tx {short(data.firstFunder.txHash)} ↗
              </a>
            </>
          )}
        </div>
      )}

      {(openProof === 'chain' || openProof === 'tokens' || openProof === 'dead') && (
        <OperatorCard
          key={openProof}
          operator={op}
          highlightWallet={creator}
          initialTab={openProof}
        />
      )}
    </div>
  );
}
