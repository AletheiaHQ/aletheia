// Stage 3 Part D1: Non-blocking creator funding-chain evidence line (arrives after report, never delays scan).
// Evidence-only (no points, no weight, score version stays 3). Every number opens its on-chain proof.
import { useEffect, useState } from 'react';
import type { CreatorOperatorResponse } from '../lib/types';
import { api } from '../api/client';
import { short } from '../lib/address';
import { formatWalletAge } from '../scan/operators';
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
      if (!alive || !res) return;
      setData(res);
      if (res.fundingStatus === 'pending' && attempt < 4) {
        timer = setTimeout(() => void load(attempt + 1), 4_000);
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

  if (!data.operator) {
    return (
      <div className="op-wrap">
        <p className="op-line">
          {ageLabel ? (
            <>
              This wallet is{' '}
              <button type="button" className="op-num" onClick={() => toggle('age')}>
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
                <a href={EXPLORER_ADDR(data.firstFunder.funder)} target="_blank" rel="noopener noreferrer">
                  {short(data.firstFunder.funder)}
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
  const k = Math.max(1, data.chainCreatorCount);
  const t = op.totalTokens;
  const died = op.deadTokens + op.emptiedTokens;

  return (
    <div className="op-wrap">
      <p className="op-line" data-testid="creator-operator-line">
        {ageLabel ? (
          <>
            This wallet is{' '}
            <button type="button" className="op-num" onClick={() => toggle('age')}>
              {ageLabel}
            </button>{' '}
            old.{' '}
          </>
        ) : null}
        Its HYPE came through{' '}
        <button type="button" className="op-num" onClick={() => toggle('chain')}>
          {k} creator {k === 1 ? 'wallet' : 'wallets'}
        </button>{' '}
        that launched{' '}
        <button type="button" className="op-num" onClick={() => toggle('tokens')}>
          {t} {t === 1 ? 'token' : 'tokens'}
        </button>
        ,{' '}
        <button type="button" className="op-num" onClick={() => toggle('dead')}>
          {died} died
        </button>
        .
      </p>

      {openProof === 'age' && data.firstFunder && (
        <div className="op-proof-box" data-testid="operator-funding-proof">
          First funded at block #{data.firstFunder.block?.toLocaleString('en-US') ?? '—'}
          {data.firstFunder.funder && (
            <>
              {' '}by{' '}
              <a href={EXPLORER_ADDR(data.firstFunder.funder)} target="_blank" rel="noopener noreferrer">
                {short(data.firstFunder.funder)}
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
