import { Route, Routes, Link } from 'react-router-dom';
import { Shell } from './components/Shell';
import Home from './pages/Home';
import LivePage from './pages/LivePage';
import DocsPage from './pages/DocsPage';
import ScanPage from './pages/ScanPage';
import OperatorPage from './pages/OperatorPage';
import OperatorsPage from './pages/OperatorsPage';
import TrackRecordPage from './pages/TrackRecordPage';
import WalletPage from './pages/WalletPage';
import ApiPage from './pages/ApiPage';
import IntelPage from './pages/IntelPage';
import HoldersPage from './pages/HoldersPage';

function NotFound() {
  return <section className="notfound"><div className="wrap"><h1>Page not found</h1><p><Link to="/">Back to Aletheia</Link></p></div></section>;
}


/** Menu pages Home, Intel, Live, Docs (Holders on launch day) plus /scan, /wallet, /creator, /compare from later tasks. */
export function AppRoutes() {
  return (
    <Shell>
      <Routes>
        <Route path="/" element={<Home />} />
        <Route path="/live" element={<LivePage />} />
        <Route path="/docs" element={<DocsPage />} />
        <Route path="/intel" element={<IntelPage />} />
        <Route path="/holders" element={<HoldersPage />} />
        <Route path="/scan/:address" element={<ScanPage />} />
        <Route path="/operators" element={<OperatorsPage />} />
        <Route path="/operator/:id" element={<OperatorPage />} />
        <Route path="/track-record" element={<TrackRecordPage />} />
        <Route path="/wallet/:address" element={<WalletPage />} />
        <Route path="/api" element={<ApiPage />} />
        <Route path="*" element={<NotFound />} />
      </Routes>
    </Shell>
  );
}
