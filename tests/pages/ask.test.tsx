import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import type { ScanReport } from '../../src/lib/types';
import { CHECK_IDS } from '../../src/lib/types';

const { askMock } = vi.hoisted(() => ({ askMock: vi.fn() }));
vi.mock('../../src/api/client', () => ({ api: { ask: askMock } }));
import { AskPane } from '../../src/components/AskPane';

const report: ScanReport = { token: { address: '0x' + 'a'.repeat(40), name: 'M', symbol: 'MOONRA', launchpad: 'montra', createdBlock: 1 }, checks: CHECK_IDS.map((id) => ({ id, level: id === 'creator' ? 'high' : 'low', value: id + ' value', evidence: [] })), score: 74, band: 'high', scannedAt: '', durationMs: 1 };
beforeEach(() => { askMock.mockReset(); sessionStorage.clear(); });

describe('AskPane', () => {
  it('a chip asks; the answer shows and its sources light up', async () => {
    askMock.mockResolvedValue({ answer: 'The creator rugged before.', sources: ['creator'], left: 4 });
    const { container } = render(<AskPane report={report} />);
    fireEvent.click(screen.getByText('What are the biggest risks?'));
    await screen.findByText('The creator rugged before.');
    expect(container.querySelector('.src.lit')?.textContent).toContain('Creator');
    expect(container.querySelector('.quota')?.textContent).toContain('4 left today');
  });
  it('busy keeps the earlier answers and says why', async () => {
    askMock.mockResolvedValueOnce({ answer: 'First answer.', sources: [], left: 4 }).mockResolvedValueOnce('busy');
    render(<AskPane report={report} />);
    fireEvent.click(screen.getByText('What did the creator launch before?'));
    await screen.findByText('First answer.');
    fireEvent.click(screen.getByText('How deep is the liquidity?'));
    await screen.findByText(/Aletheia is busy right now/);
    expect(screen.getByText('First answer.')).toBeTruthy();
  });
  it('shows the answer while it is still being written', async () => {
    let finish: ((v: unknown) => void) | undefined;
    askMock.mockImplementationOnce((_r: unknown, _q: unknown, _h: unknown, onText?: (s: string) => void) => {
      onText?.('The creator has');
      return new Promise((res) => { finish ??= res; });
    });
    render(<AskPane report={report} />);
    fireEvent.click(screen.getByText('Who holds the most?'));
    await screen.findByText('The creator has');
    finish!({ answer: 'The creator has 5 rugs.', sources: ['creator'], left: 4 });
    await screen.findByText('The creator has 5 rugs.');
  });
  it('the daily limit locks the input', async () => {
    askMock.mockResolvedValue('limit');
    render(<AskPane report={report} />);
    fireEvent.change(screen.getByLabelText('Your question'), { target: { value: 'hello?' } });
    fireEvent.submit(screen.getByLabelText('Your question').closest('form')!);
    await screen.findByText(/used today.s questions/);
    await waitFor(() => expect((screen.getByLabelText('Your question') as HTMLInputElement).disabled).toBe(true));
  });
  it('sends the last two exchanges as history', async () => {
    askMock.mockResolvedValue({ answer: 'A.', sources: [], left: 3 });
    render(<AskPane report={report} />);
    for (const c of ['What did the creator launch before?', 'How deep is the liquidity?', 'Should I buy it?']) { fireEvent.click(screen.getByText(c)); await waitFor(() => expect(document.querySelectorAll('.think').length).toBe(0)); }
    expect(askMock.mock.calls[2][2]).toHaveLength(2);
  });
});
