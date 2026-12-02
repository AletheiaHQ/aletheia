import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { ScanReport, CheckResult } from '../../src/lib/types';
import { CHECK_IDS } from '../../src/lib/types';

const { scanMock, apiMock } = vi.hoisted(() => ({
  scanMock: vi.fn(),
  apiMock: { scan: vi.fn(), summary: vi.fn(), scanLog: vi.fn(), stats: vi.fn(), health: vi.fn() },
}));
vi.mock('../../src/scan/scanToken', () => ({ scanToken: (...a: any[]) => scanMock(...a) }));
vi.mock('../../src/api/client', () => ({ api: apiMock }));

import ScanPage from '../../src/pages/ScanPage';
import { resetRadar } from '../../src/scan/radar';

const ADDR = '0x' + 'a'.repeat(40);
const checks: CheckResult[] = CHECK_IDS.map((id) => ({ id, level: id === 'creator' ? 'high' : 'low', value: id === 'creator' ? '5 of 6 rugged' : id + ' fine', evidence: [id + ' evidence line'] }));
const report = (over: Partial<ScanReport> = {}): ScanReport => ({ token: { address: ADDR, name: 'Moonra', symbol: 'MOONRA', launchpad: 'montra', createdBlock: 100, creator: '0x' + 'c'.repeat(40) }, checks, score: 34, band: 'caution', scannedAt: new Date().toISOString(), durationMs: 4000, ...over });
const open = (addr = ADDR) => render(<MemoryRouter initialEntries={['/scan/' + addr]}><Routes><Route path="/scan/:address" element={<ScanPage />} /></Routes></MemoryRouter>);

beforeEach(() => { vi.clearAllMocks(); localStorage.clear(); resetRadar(); apiMock.scan.mockResolvedValue(null); apiMock.summary.mockResolvedValue({ text: 'AI says this is caution.' }); });

describe('ScanPage', () => {
  it('a wallet or non-token → "This address is not a token on Elysium", no score ring, resets document.title', async () => {
    document.title = '$STALE · 10 · Aletheia';
    scanMock.mockResolvedValue(report({ token: null, score: null, band: null }));
    const { container } = open();
    await screen.findByText('This address is not a token on Elysium');
    expect(container.querySelector('.ring')).toBeNull();
    expect(document.title).toBe('Report · Aletheia');
  });
  it('score null → "—" and "Not enough data"', async () => {
    scanMock.mockResolvedValue(report({ score: null, band: null }));
    open();
    await screen.findByText('Not enough data');
    expect(document.querySelector('.ring .v b')?.textContent).toBe('—');
  });
  it('AI fallback → the template summary is shown', async () => {
    scanMock.mockResolvedValue(report());
    apiMock.summary.mockResolvedValue({ fallback: true });
    open();
    await waitFor(() => expect(document.querySelector('.ai')?.textContent).toContain('$MOONRA scores 34'));
  });
  it('shows the AI text when it arrives', async () => {
    scanMock.mockResolvedValue(report());
    open();
    await waitFor(() => expect(document.querySelector('.ai')?.textContent).toContain('AI says this is caution.'));
  });
  it('always shows both disclaimers', async () => {
    scanMock.mockResolvedValue(report());
    open();
    await screen.findByText(/A score is a signal, not a guarantee\./);
    expect(document.body.textContent).toContain('Not financial advice.');
  });
  it('uses server api.scan first (without browser scanToken or client scanLog) and updates document.title', async () => {
    apiMock.scan.mockResolvedValue({ report: report(), cached: true });
    open();
    await screen.findByText('$MOONRA');
    expect(scanMock).not.toHaveBeenCalled();
    expect(apiMock.scanLog).not.toHaveBeenCalled();
    expect(document.title).toContain('$MOONRA');
  });
  it('lists each check with its value and evidence', async () => {
    scanMock.mockResolvedValue(report());
    open();
    await screen.findByText('5 of 6 rugged');
    expect(document.body.textContent).toContain('creator evidence line');
  });
  it('an RPC outage says so and offers a retry, never "not a token"', async () => {
    scanMock.mockResolvedValue(report({ token: null, score: null, band: null, error: 'unavailable' }));
    open();
    await screen.findByText('Elysium is not answering right now');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(document.body.textContent).not.toContain('not a token');
  });
  it('an invalid address in the URL is rejected without scanning and resets document.title (Important #11)', async () => {
    document.title = '$STALE · 10 · Aletheia';
    open('0x123');
    await screen.findByText('That is not a valid Elysium address');
    expect(scanMock).not.toHaveBeenCalled();
    expect(document.title).toBe('Report · Aletheia');
  });
});

describe('ScanPage cache', () => {
  it('a scan from this browser in the last 10 minutes opens instantly, without reading the chain', async () => {
    const { radar } = await import('../../src/scan/radar');
    radar().put(ADDR, report());
    open();
    await screen.findByText('$MOONRA');
    expect(scanMock).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('SAVED SCAN');
  });
});
