import { Link } from 'react-router-dom';
import { SOCIALS } from '../config';
import { useSession } from '../wallet/session';

/** Footer: links only to pages that exist; community links appear once they are set in src/config.ts. */
export function Footer() {
  const { launched } = useSession();
  const social = [['X', SOCIALS.x], ['Telegram', SOCIALS.telegram], ['GitHub', SOCIALS.github]].filter(([, u]) => u);
  return (
    <footer><div className="wrap">
      <div className="fgrid">
        <div><Link className="logo" to="/" style={{ padding: 0 }}><svg width="24" height="22" viewBox="0 0 24 22" aria-hidden="true"><path d="M12 1.5 22.5 20.5h-21Z" fill="none" stroke="#f3f2ee" strokeWidth="1.5" strokeLinejoin="round" /><path d="M12 8.5 17 17.5H7Z" fill="#f3f2ee" /></svg>ALETHEIA</Link><p>The truth layer for new launches on Elysium. Signals, not financial advice.</p></div>
        <div><h5>PRODUCT</h5><Link to="/">Scan</Link><Link to="/intel">Intel</Link><Link to="/live">Live radar</Link>{launched && <Link to="/holders">Holders</Link>}<Link to="/live#walletCard">Wallet check</Link><Link to="/live#radar">Arena · locked</Link></div>
        <div><h5>RESOURCES</h5><Link to="/docs">Docs</Link><Link to="/track-record">Track record</Link><Link to="/api">API &amp; agents</Link><Link to="/docs#howworks">How it works</Link><Link to="/docs#faq">FAQ</Link></div>
        {social.length > 0 && <div><h5>COMMUNITY</h5>{social.map(([n, u]) => <a key={n} href={u} target="_blank" rel="noopener noreferrer">{n}</a>)}</div>}
      </div>
      <div className="bigmark">ALETHEIA</div>
      <div className="fbot"><span>© 2026 ALETHEIA · ELYSIUM 99901</span><span>A score is a signal, not a guarantee.</span></div>
    </div></footer>
  );
}
