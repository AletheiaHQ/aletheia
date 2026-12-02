import { useMemo, useState, type MouseEvent } from 'react';
import { Link } from 'react-router-dom';
import { Section } from '../components/Section';
import { ConnectModal } from '../components/ConnectModal';
import { mount as common } from '../widgets/common';
import { useSession } from '../wallet/session';
import { useTokenMeta } from '../wallet/token';
import holdersHtml from '../sections/holders.html?raw';

const fmt = (n: string) => Number(n).toLocaleString('en-US');

/** Holders page (launch day only): the tier table with the real thresholds, your tier highlighted, connect. */
export default function HoldersPage() {
  const { launched, config, tier, wallet } = useSession();
  const meta = useTokenMeta(config.token);
  const [open, setOpen] = useState(false);
  const html = useMemo(() => {
    const th = (config.thresholds ?? '').split(',').map((s) => s.trim());
    let i = 0;
    return holdersHtml
      .replace(/<span class="pvlabel[^>]*>[^<]*<\/span>/, '')
      .replace(/<div class="amt">Hold —<small>Amount set at token launch<\/small><\/div>/g, () => {
        const n = th[i++];
        return n && /^\d+$/.test(n) ? `<div class="amt">${fmt(n)}<small>${meta?.symbol ? '$' + meta.symbol : 'tokens'} or more</small></div>` : '<div class="amt">Hold —<small>Amount set at token launch</small></div>';
      })
      .replace(/Full \+ links/g, 'Full history')
      .replace(`data-tier="${tier}"`, `data-tier="${tier}" data-mine`)
      .replace(/<div class="tier([^"]*)"([^>]*)data-mine/, '<div class="tier$1 mine"$2')
      .replace('Connect wallet <span>→</span>', wallet ? 'Connected <span>✓</span>' : 'Connect wallet <span>→</span>');
  }, [config.thresholds, meta?.symbol, tier, wallet]);
  if (!launched) return <section className="notfound"><div className="wrap"><h1>Page not found</h1><p><Link to="/">Back to Aletheia</Link></p></div></section>;
  const onClick = (e: MouseEvent) => {
    if ((e.target as HTMLElement).closest('[data-connect]')) { e.preventDefault(); if (!wallet) setOpen(true); }
  };
  return (
    <div onClick={onClick} style={{ display: 'contents' }}>
      <Section key={html} html={html} widgets={[common]} />
      {config.token && <div className="wrap"><p className="tnote" style={{ marginTop: 0 }}>Token facts, contract and fee: <Link to={'/scan/' + config.token}>${meta?.symbol ?? 'token'} →</Link></p></div>}
      {open && <ConnectModal onClose={() => setOpen(false)} />}
    </div>
  );
}
