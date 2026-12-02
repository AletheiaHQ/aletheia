import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { AppRoutes } from '../src/App';
import { ScanBox } from '../src/components/ScanBox';

const at = (path: string) => render(<MemoryRouter initialEntries={[path]}><AppRoutes /></MemoryRouter>);

describe('pages', () => {
  it('home shows the hero, five truths, the report and the final call, with no example data before a scan', () => {
    const { container } = at('/');
    expect(container.querySelector('h1')?.textContent).toMatch(/See what.s inside\s*every token\./);
    for (const sel of ['.hero', '.decomp', '#report', '.final']) expect(container.querySelector(sel)).toBeTruthy();
    expect(container.textContent).not.toMatch(/EXAMPLE|MOONRA|74/);
    expect(container.textContent).toContain('WAITING FOR A SCAN');
    expect(container.textContent).toContain('No token scanned yet');
  });
  it('the menu lists Home, Intel, Live, Docs and no Holders before launch', () => {
    at('/');
    const links = [...document.querySelectorAll('#pages a')].map((a) => a.textContent);
    expect(links).toEqual(['Home', 'Intel', 'Live', 'Docs']);
    expect([...document.querySelectorAll('#tabbar a')].length).toBe(4);
    const footerHrefs = [...document.querySelectorAll('footer a')].map((a) => a.getAttribute('href'));
    expect(footerHrefs).toContain('/intel');
    expect(footerHrefs).not.toContain('/holders');
  });
  it('live page: numbers, radar, wallet check and the locked cards with the exact copy', () => {
    const { container } = at('/live');
    expect(container.querySelector('.nums')).toBeTruthy();
    expect(container.querySelector('#radarCard')).toBeTruthy();
    expect(container.textContent).toContain('Unlocks at the community milestone');
    expect(container.textContent).not.toContain('Daily Brief');
  });
  it('docs page: how it works, trust and FAQ', () => {
    const { container } = at('/docs');
    for (const sel of ['#howworks', '#trust', '#faq']) expect(container.querySelector(sel)).toBeTruthy();
  });
  it('unknown paths show the not-found page', () => {
    at('/nope');
    expect(screen.getByText('Page not found')).toBeTruthy();
  });
  it('no page shows the preview-only label or sample-data chip', () => {
    for (const p of ['/', '/live', '/docs']) {
      const { container, unmount } = at(p);
      expect(container.textContent).not.toMatch(/PREVIEW · sample data|SHOWN AFTER TOKEN LAUNCH/);
      unmount();
    }
  });
});

describe('ScanBox', () => {
  it('rejects 0x123 with a clear message and does not submit', () => {
    const onSubmit = vi.fn();
    render(<ScanBox onSubmit={onSubmit} />);
    fireEvent.change(screen.getByLabelText('Token address'), { target: { value: '0x123' } });
    fireEvent.submit(screen.getByRole('button').closest('form')!);
    expect(screen.getByRole('alert').textContent).toBe('Enter a token or wallet address (0x… 40 characters) or a DexScreener Elysium link');
    expect(onSubmit).not.toHaveBeenCalled();
  });
  it('submits a valid address lowercased and trimmed', () => {
    const onSubmit = vi.fn();
    render(<ScanBox onSubmit={onSubmit} />);
    fireEvent.change(screen.getByLabelText('Token address'), { target: { value: '  0xABCDEF' + '0'.repeat(34) + ' ' } });
    fireEvent.submit(screen.getByRole('button').closest('form')!);
    expect(onSubmit).toHaveBeenCalledWith('0xabcdef' + '0'.repeat(34));
  });
});
