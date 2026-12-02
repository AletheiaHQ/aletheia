import { useEffect, useState } from 'react';
import { discoverWallets, signIn, type WalletInfo } from '../wallet/connect';
import { useSession } from '../wallet/session';

/** "Connect wallet": pick a wallet, sign one free message. Only rendered after launch. */
export function ConnectModal({ onClose }: { onClose: () => void }) {
  const { setSession } = useSession();
  const [wallets, setWallets] = useState<WalletInfo[] | null>(null);
  const [state, setState] = useState<{ busy?: string; err?: string }>({});
  const [open, setOpen] = useState(false);
  useEffect(() => { const r = requestAnimationFrame(() => setOpen(true)); return () => cancelAnimationFrame(r); }, []);
  useEffect(() => { discoverWallets().then(setWallets); }, []);
  useEffect(() => { const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose(); window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k); }, [onClose]);

  async function go(w: WalletInfo) {
    setState({ busy: w.id });
    try { const s = await signIn(w.provider); setSession({ wallet: s.wallet, tier: s.tier }); onClose(); }
    catch (e) { setState({ err: (e as { code?: number })?.code === 4001 ? 'You declined in the wallet. Nothing was signed.' : 'Sign-in did not go through. Try again.' }); }
  }

  return (
    <div className={'cmodal' + (open ? ' open' : '')} role="dialog" aria-modal="true" aria-label="Connect wallet" onClick={onClose}>
      <div className="card cbox" onClick={(e) => e.stopPropagation()}>
        <div className="ch"><h4>Connect wallet</h4><button type="button" aria-label="Close" onClick={onClose}>×</button></div>
        <p className="cfine">Free. Signing proves the wallet is yours. Nothing leaves it.</p>
        <div className="cstep on">
          {wallets === null && <p className="cnote">Looking for wallets…</p>}
          {wallets?.length === 0 && <p className="cnote">No browser wallet found. Install MetaMask, Rabby or OKX Wallet, then reload this page.</p>}
          {wallets?.map((w) => (
            <button key={w.id} type="button" className="wopt" disabled={!!state.busy} onClick={() => go(w)}>
              {w.icon ? <img className="wi" src={w.icon} alt="" width={34} height={34} /> : <span className="wi" style={{ ['--wc' as string]: '#f3f2ee' }}>{w.name.slice(0, 1)}</span>}
              <b>{w.name}</b><small className={state.busy === w.id ? '' : 'm'}>{state.busy === w.id ? 'CHECK YOUR WALLET' : 'SIGN IN →'}</small>
            </button>
          ))}
        </div>
        {state.err && <p className="cnote" style={{ color: 'var(--c1)' }}>{state.err}</p>}
        <p className="cfine">No transaction, no approval, no recovery phrase. Holding unlocks tools on this site only.</p>
      </div>
    </div>
  );
}
