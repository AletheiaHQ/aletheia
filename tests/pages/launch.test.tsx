import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { CHECK_IDS, type ScanReport } from '../../src/lib/types';

const { scanMock, apiMock } = vi.hoisted(() => ({ scanMock: vi.fn(), apiMock: { scan: vi.fn(), summary: vi.fn(), scanLog: vi.fn(), stats: vi.fn(), health: vi.fn() } }));
vi.mock('../../src/scan/scanToken', () => ({ scanToken: (...a: any[]) => scanMock(...a), decodeString: (s: string) => s }));
vi.mock('../../src/api/client', () => ({ api: apiMock }));
vi.mock('../../src/wallet/token', () => ({ useTokenMeta: () => ({ name: 'Aletheia', symbol: 'ALE', decimals: 18, supply: 10n ** 27n }), tokenMeta: async () => null }));

import ScanPage from '../../src/pages/ScanPage';
import HoldersPage from '../../src/pages/HoldersPage';
import IntelPage from '../../src/pages/IntelPage';
import { SessionProvider, PRELAUNCH, pagesFor, type SiteConfig } from '../../src/wallet/session';
import { formatSupply } from '../../src/components/TokenFacts';
import { Footer } from '../../src/components/Footer';
import { resetRadar } from '../../src/scan/radar';

const TOKEN = '0x' + 'e'.repeat(40), TOKEN_MIXED = '0x' + 'Ee'.repeat(20), TREASURY = '0x' + 'd'.repeat(40);
const LAUNCHED: SiteConfig = { token: TOKEN_MIXED, treasury: TREASURY, feeBps: 300, tiers: true, thresholds: '100000,500000,2000000', wcProjectId: null };
const report: ScanReport = { token: { address: TOKEN, name: 'Aletheia', symbol: 'ALE', launchpad: 'montra', createdBlock: 1 }, checks: CHECK_IDS.map((id) => ({ id, level: 'low', value: id + ' raw value', evidence: [] })), score: 12, band: 'low', scannedAt: '', durationMs: 1 };
const at = (path: string, el: JSX.Element, cfg: SiteConfig) => render(<SessionProvider initial={cfg}><MemoryRouter initialEntries={[path]}><Routes><Route path="/scan/:address" element={el} /><Route path="/holders" element={el} /><Route path="/intel" element={el} /></Routes></MemoryRouter></SessionProvider>);

beforeEach(() => { scanMock.mockReset().mockResolvedValue(report); apiMock.scan.mockReset().mockResolvedValue(null); apiMock.scanLog.mockReset(); apiMock.summary.mockReset().mockResolvedValue({ fallback: true }); resetRadar(); localStorage.clear(); });

describe('launch switch', () => {
  it('Holders is in the menu only after launch', () => {
    expect(pagesFor(false).map((p) => p.name)).toEqual(['Home', 'Intel', 'Live', 'Docs']);
    expect(pagesFor(true).map((p) => p.name)).toEqual(['Home', 'Intel', 'Live', 'Holders', 'Docs']);
  });
  it('before launch /holders is a not-found page', () => {
    at('/holders', <HoldersPage />, PRELAUNCH);
    expect(screen.getByText('Page not found')).toBeTruthy();
  });
  it('after launch /holders shows the real thresholds and no preview label', () => {
    const { container } = at('/holders', <HoldersPage />, LAUNCHED);
    expect(container.textContent).toContain('100,000');
    expect(container.textContent).toContain('$ALE or more');
    expect(container.textContent).not.toContain('PREVIEW');
    expect(container.querySelector('.tier.mine')?.getAttribute('data-tier')).toBe('scout');
  });
  it('before launch the token address is scanned like any other token', async () => {
    at('/scan/' + TOKEN, <ScanPage />, PRELAUNCH);
    await screen.findByText('$ALE');
    expect(document.body.textContent).toContain('RISK SCORE');
  });
  it('after launch the own token (even checksummed in config) gets facts on /scan and /intel, never a score', async () => {
    at('/scan/' + TOKEN, <ScanPage />, LAUNCHED);
    await screen.findByText(/doesn.t grade its own token/);
    await waitFor(() => expect(document.body.textContent).toContain('creator raw value'));
    expect(document.body.textContent).toContain('3% fee on trades goes to the treasury wallet');
    expect(document.body.textContent).not.toContain('RISK SCORE');
    expect(apiMock.scanLog).not.toHaveBeenCalled();
    expect(apiMock.summary).not.toHaveBeenCalled();
  });
  it('after launch /intel?t=<ownToken> blocks grading and renders TokenFacts', async () => {
    at('/intel?t=' + TOKEN, <IntelPage />, LAUNCHED);
    await screen.findByText(/doesn.t grade its own token/);
    expect(apiMock.scan).not.toHaveBeenCalled();
  });
  it('honors server ownToken: true even before /api/config finishes loading (Important #4)', async () => {
    apiMock.scan.mockResolvedValue({ ownToken: true, report: null, cached: false });
    at('/scan/' + TOKEN, <ScanPage />, PRELAUNCH);
    await screen.findByText(/doesn.t grade its own token/);
    expect(document.body.textContent).not.toContain('RISK SCORE');
    expect(apiMock.summary).not.toHaveBeenCalled();
  });
  it('formats token supply accurately across decimals 0, 1, 2, and 18', () => {
    expect(formatSupply(1000n, 0)).toBe('1,000');
    expect(formatSupply(1000n, 1)).toBe('100');
    expect(formatSupply(1005n, 1)).toBe('100.5');
    expect(formatSupply(1005n, 2)).toBe('10.05');
    expect(formatSupply(10n ** 27n, 18)).toBe('1,000,000,000');
  });
  it('Footer includes /intel always and /holders only after launch', () => {
    const { container: pre } = render(<SessionProvider initial={PRELAUNCH}><MemoryRouter><Footer /></MemoryRouter></SessionProvider>);
    expect([...pre.querySelectorAll('a')].map((a) => a.getAttribute('href'))).toContain('/intel');
    expect([...pre.querySelectorAll('a')].map((a) => a.getAttribute('href'))).not.toContain('/holders');

    const { container: post } = render(<SessionProvider initial={LAUNCHED}><MemoryRouter><Footer /></MemoryRouter></SessionProvider>);
    expect([...post.querySelectorAll('a')].map((a) => a.getAttribute('href'))).toContain('/intel');
    expect([...post.querySelectorAll('a')].map((a) => a.getAttribute('href'))).toContain('/holders');
  });
});
