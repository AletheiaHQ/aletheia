import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { AppRoutes } from './App';
import { SessionProvider } from './wallet/session';
import './styles/tokens.css';
import './styles/base.css';
import './styles/site.css';
import './styles/app.css';

// No StrictMode: the ported animations rewrite their own markup once (word masks, rays) and must not mount twice.
createRoot(document.getElementById('root')!).render(<BrowserRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}><SessionProvider><AppRoutes /></SessionProvider></BrowserRouter>);
