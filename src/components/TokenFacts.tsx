import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { scanToken } from '../scan/scanToken';
import { LAUNCHPADS } from '../chain/launchpads';
import { short } from '../lib/address';
import { useSession } from '../wallet/session';
import { useTokenMeta } from '../wallet/token';
import { copyText } from './copy';
import type { HoldersResult } from '../scan/checks/holders';
import type { CheckResult, ScanReport } from '../lib/types';

const NAME: Record<CheckResult['id'], string> = { creator: 'Creator', holders: 'Holders', exit: 'Exit', liquidity: 'Liquidity', contract: 'Contract + hook', socials: 'Socials', live: 'Live behaviour' };

/** Exact bigint supply formatting across any ERC-20 decimals (including 0 and 1). */
export function formatSupply(supply: bigint, decimals: number): string {
  const d = Math.max(0, Math.floor(decimals));
  const scale = 10n ** BigInt(d);
  const whole = supply / scale;
  const frac = d === 0 ? 0n : ((supply % scale) * 100n) / scale;
  const wholeStr = whole.toLocaleString('en-US');
  if (frac === 0n) return wholeStr;
  return `${wholeStr}.${frac.toString().padStart(2, '0').replace(/0+$/, '')}`;
}

/**
 * Aletheia's own token: raw facts, never a score. It is not logged, not summarised by the AI
 * and never appears in Pulse, so it cannot be shown as "clean" anywhere on the site.
 */
export function TokenFacts({ address }: { address: string }) {
  const { config } = useSession();
  const meta = useTokenMeta(address);
  const [r, setR] = useState<ScanReport | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  useEffect(() => { let alive = true; scanToken(address).then((x) => alive && setR(x)); return () => { alive = false; }; }, [address]);
  const copy = async (v: string) => { if (await copyText(v)) { setCopied(v); setTimeout(() => setCopied(null), 1500); } else setCopied('failed:' + v); };
  const h = r?.checks.find((c) => c.id === 'holders') as HoldersResult | undefined;
  const fee = config.feeBps > 0 ? (config.feeBps / 100).toLocaleString('en-US', { maximumFractionDigits: 2 }) + '%' : null;

  return (
    <div className="facts">
      <div className="card in">
        <div className="rhead"><span>TOKEN FACTS · ELYSIUM</span><span>{r?.token?.launchpad ? LAUNCHPADS[r.token.launchpad].name.toUpperCase() : ''}</span></div>
        <div className="tkr"><div className="av">{(meta?.symbol ?? 'A').slice(0, 1)}</div><div><h4>${meta?.symbol ?? '…'}</h4><small>{meta?.name ?? 'Reading the chain…'}</small></div></div>
        <p className="ai">Aletheia doesn&apos;t grade its own token. Here are the raw facts so you can judge.</p>
        <div className="frows">
          <div><span>Contract</span><b className="mono">{address}</b><button type="button" className="bchip" onClick={() => copy(address)}>{copied === address ? 'COPIED' : copied === 'failed:' + address ? 'SELECT IT' : 'COPY'}</button></div>
          {meta && <div><span>Total supply</span><b>{formatSupply(meta.supply, meta.decimals)}</b></div>}
          <div><span>Launchpad</span><b>{r ? (r.token?.launchpad ? LAUNCHPADS[r.token.launchpad].name : 'Not launched through Montra, Ascend or Eleos') : '…'}</b></div>
          {fee && <div><span>Trading fee</span><b>{fee}</b></div>}
          {config.treasury && <div><span>Treasury wallet</span><b className="mono">{config.treasury}</b><button type="button" className="bchip" onClick={() => copy(config.treasury!)}>{copied === config.treasury ? 'COPIED' : copied === 'failed:' + config.treasury ? 'SELECT IT' : 'COPY'}</button></div>}
        </div>
        {fee && config.treasury && <p className="fee">{fee} fee on trades goes to the treasury wallet {short(config.treasury)}, which pays for servers and AI.</p>}
      </div>
      <div className="card in">
        <div className="rhead"><span>RAW CHECK VALUES</span><span>NO SCORE</span></div>
        <div className="frows">
          {r ? r.checks.map((c) => <div key={c.id}><span>{NAME[c.id]}</span><b>{c.value}</b></div>) : <p className="cnote">Reading the chain…</p>}
        </div>
        {h?.holders && h.holders.length > 0 && (
          <>
            <div className="rhead" style={{ marginTop: 22 }}><span>TOP HOLDERS</span><span>SHARE OF SUPPLY</span></div>
            <div className="frows">
              {h.holders.slice(0, 10).map((x, i) => <div key={x.address}><span>{String(i + 1).padStart(2, '0')}</span><b className="mono">{short(x.address)}</b><b>{(x.share * 100).toFixed(2)}%</b></div>)}
            </div>
            {(h.poolShare ?? 0) > 0 && <p className="cnote">The pool holds {((h.poolShare ?? 0) * 100).toFixed(1)}% of supply (not listed above).</p>}
          </>
        )}
        <p className="disc" style={{ textAlign: 'left' }}>These are the same raw readings the scanner takes for any token, shown without a grade. Not financial advice. <Link to="/holders">What holding unlocks →</Link></p>
      </div>
    </div>
  );
}
