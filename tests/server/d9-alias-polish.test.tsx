// Stage 3 D9: Operator alias polish on /operator/:id and MCP get_operator.
// Tests: 5 vs 6 aliases (toggle button appears only at 6+), expand/collapse with aria-expanded,
// alias URL resolution unchanged, /v1/operator/:id unchanged, MCP get_operator caps aliases to 5
// with aliasCount and places all summary fields before any list.
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { createMemoryStore } from '../../server/db/memoryStore';
import { createReportCache } from '../../server/engine/cache';
import { dispatchRoute, type RouteCtx } from '../../server/routes/context';
import { resetScanDedup } from '../../server/routes/engine';
import { MCP_DISCLAIMER } from '../../server/routes/mcp';
import { loadConfig, type AppStore } from '../../server/types';
import { api } from '../../src/api/client';
import { OperatorCard } from '../../src/components/OperatorCard';
import OperatorPage from '../../src/pages/OperatorPage';
import type { OperatorGroup, OperatorLink } from '../../src/lib/types';

function addr(n: number): string {
  return '0x' + n.toString(16).padStart(40, '0');
}

function tx(n: number): string {
  return '0x' + n.toString(16).padStart(64, '0');
}

function makeAliases(count: number): string[] {
  const out: string[] = [];
  for (let i = 1; i <= count; i++) {
    out.push(`Operator #${i.toString(16).toUpperCase().padStart(4, '0')}`);
  }
  return out;
}

function makeGroup(aliases: string[]): OperatorGroup {
  const w1 = addr(0x101);
  const w2 = addr(0x102);
  const w3 = addr(0x103);
  const links: OperatorLink[] = [
    {
      linkKey: `mc:${w1}:${w2}`,
      fromWallet: w1,
      toWallet: w2,
      rule: 'money_chain',
      txHash: tx(1),
      block: 27_000_000,
      blockTs: 1_995_000_000,
      valueHype: 10,
      pctMoved: 99,
      secondSignal: null,
      createdAt: 1_995_000_000,
    },
    {
      linkKey: `sf:${w2}:${w3}`,
      fromWallet: w2,
      toWallet: w3,
      rule: 'shared_funder',
      txHash: tx(2),
      block: 27_000_010,
      blockTs: 1_995_000_010,
      valueHype: 5,
      pctMoved: 25,
      secondSignal: `same minute & amount via ${w1}`,
      createdAt: 1_995_000_010,
    },
  ];
  return {
    id: 'Operator #B017',
    aliases,
    anchorWallet: w1,
    wallets: [w1, w2, w3],
    links,
    tokens: [
      {
        token: addr(0x9001),
        symbol: 'TOK1',
        launchpad: 'eleos',
        creator: w2,
        block: 27_001_000,
        timestamp: 1_995_010_000,
        score: 76,
        band: 'high',
        liquidityUsd: 0,
        outcome: 'emptied',
      },
    ],
    totalTokens: 10,
    deadTokens: 2,
    emptiedTokens: 6,
    aliveTokens: 1,
    unknownTokens: 1,
    traceTruncated: true,
    traceStopReason: 'max_hops_200',
    updatedAt: 1_995_020_000,
  };
}

function makeCtx(store: AppStore, grp: OperatorGroup): RouteCtx {
  return {
    config: loadConfig({ SITE_DOMAIN: 'aletheiascan.xyz' }),
    dbConfigured: false,
    store,
    ai: { configured: false, complete: async () => null, stream: async () => false },
    cache: createReportCache(),
    scan: async () => null,
    getOperatorById: async (raw) => {
      const clean = raw.replace(/^(?:Operator\s+)?#/i, '').toUpperCase();
      if (clean === 'B017') return grp;
      const full = `Operator #${clean}`;
      if (grp.aliases.includes(full)) return grp;
      return null;
    },
    freshness: () => ({ head: 27_900_000, indexed: 27_900_000, ts: 1_995_020_000 }),
    lastTickAgeSec: () => 1,
    queueInfo: () => ({ user: 0, auto: 0, running: 0 }),
    tierOf: async () => 'scout',
    htmlTemplate: () => '<!doctype html><html><head><title>Aletheia</title></head><body><div id="root"></div></body></html>',
    clientIp: () => '10.9.0.1',
    now: () => 1_995_020_000_000,
  };
}

beforeEach(() => {
  resetScanDedup();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Stage 3 D9: Operator aliases collapse/expand & MCP get_operator summary-first ordering', () => {
  it('shows all 5 aliases without a toggle button when count is 5, and collapses to 5 + keyboard-accessible "Show all 6" button when count is 6', () => {
    // 5 aliases: all 5 visible, NO button
    const grp5 = makeGroup(makeAliases(5));
    const { unmount } = render(
      <MemoryRouter>
        <OperatorCard operator={grp5} />
      </MemoryRouter>,
    );
    const box5 = screen.getByTestId('operator-aliases');
    expect(box5.textContent).toContain('Operator #0001');
    expect(box5.textContent).toContain('Operator #0005');
    expect(screen.queryByRole('button', { name: /Show all/i })).toBeNull();
    unmount();

    // 6 aliases: first 5 visible, 6th hidden, button "Show all 6" with aria-expanded=false
    const grp6 = makeGroup(makeAliases(6));
    render(
      <MemoryRouter>
        <OperatorCard operator={grp6} />
      </MemoryRouter>,
    );
    const box6 = screen.getByTestId('operator-aliases');
    expect(box6.textContent).toContain('Operator #0001');
    expect(box6.textContent).toContain('Operator #0005');
    expect(box6.textContent).not.toContain('Operator #0006');

    const toggle = screen.getByRole('button', { name: 'Show all 6' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.tagName).toBe('BUTTON');
    toggle.focus();
    expect(document.activeElement).toBe(toggle);

    // Click -> expands all 6 and sets aria-expanded="true"
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(toggle.textContent).toBe('Show fewer');
    expect(box6.textContent).toContain('Operator #0006');

    // Click again -> collapses back to 5
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.textContent).toBe('Show all 6');
    expect(box6.textContent).not.toContain('Operator #0006');
  });

  it('resolves alias URLs on /operator/:id and /v1/operator/:id unchanged, while MCP get_operator returns summary fields first with aliasCount and <=5 aliases', async () => {
    const store = createMemoryStore();
    const aliases12 = makeAliases(12);
    const grp = makeGroup(aliases12);
    const ctx = makeCtx(store, grp);

    // 1. /v1/operator/0009 (an alias beyond index 5) still resolves and returns ALL 12 aliases unchanged
    const apiRes = await dispatchRoute(new Request('https://aletheiascan.xyz/v1/operator/0009'), ctx);
    expect(apiRes?.status).toBe(200);
    const apiBody = (await apiRes!.json()) as OperatorGroup;
    expect(apiBody.id).toBe('Operator #B017');
    expect(apiBody.aliases).toEqual(aliases12);
    expect(apiBody.aliases.length).toBe(12);

    // 2. OperatorPage rendered at alias URL /operator/0009 resolves and shows collapsed 5 + "Show all 12"
    vi.spyOn(api, 'operatorById').mockResolvedValueOnce(grp);
    render(
      <MemoryRouter initialEntries={['/operator/0009']}>
        <Routes>
          <Route path="/operator/:id" element={<OperatorPage />} />
        </Routes>
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByTestId('operator-aliases')).toBeTruthy());
    expect(screen.getByRole('button', { name: 'Show all 12' })).toBeTruthy();
    expect(screen.getByTestId('operator-aliases').textContent).not.toContain('Operator #0009');

    // 3. MCP tools/call get_operator on alias "0009" returns summary fields BEFORE any list, aliasCount=12, aliases.length=5
    const mcpRes = await dispatchRoute(
      new Request('https://aletheiascan.xyz/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'get_operator', arguments: { id: '0009' } },
        }),
      }),
      ctx,
    );
    expect(mcpRes?.status).toBe(200);
    const mcpJson = await mcpRes!.json();
    expect(mcpJson.result.isError).toBe(false);
    const text: string = mcpJson.result.content[0].text;
    expect(text.endsWith(MCP_DISCLAIMER)).toBe(true);

    const sc = mcpJson.result.structuredContent as Record<string, unknown>;
    expect(sc).toMatchObject({
      id: 'Operator #B017',
      wallets: 3,
      walletsCapped: true,
      tokens: 10,
      died: 8,
      alive: 1,
      notChecked: 1,
      traceState: 'capped',
      traceStopReason: 'max_hops_200',
      linkRules: { money_chain: 1, shared_funder: 1 },
      aliasCount: 12,
      aliases: aliases12.slice(0, 5),
      operatorUrl: 'https://aletheiascan.xyz/operator/B017',
    });
    expect((sc.aliases as string[]).length).toBe(5);

    // Verify key ordering: EVERY summary field appears strictly before EVERY list field
    const keys = Object.keys(sc);
    const summaryKeys = ['id', 'wallets', 'tokens', 'died', 'alive', 'notChecked', 'traceState', 'linkRules', 'aliasCount'];
    const listKeys = ['aliases', 'sampleWallets', 'latestTokens'];
    const maxSummaryIdx = Math.max(...summaryKeys.map((k) => keys.indexOf(k)));
    const minListIdx = Math.min(...listKeys.map((k) => keys.indexOf(k)));
    expect(maxSummaryIdx).toBeGreaterThan(-1);
    expect(minListIdx).toBeGreaterThan(maxSummaryIdx);

    // Also confirm raw text JSON places "linkRules" and "aliasCount" before "\"aliases\""
    expect(text.indexOf('"id"')).toBeLessThan(text.indexOf('"aliases"'));
    expect(text.indexOf('"wallets"')).toBeLessThan(text.indexOf('"aliases"'));
    expect(text.indexOf('"tokens"')).toBeLessThan(text.indexOf('"aliases"'));
    expect(text.indexOf('"died"')).toBeLessThan(text.indexOf('"aliases"'));
    expect(text.indexOf('"alive"')).toBeLessThan(text.indexOf('"aliases"'));
    expect(text.indexOf('"notChecked"')).toBeLessThan(text.indexOf('"aliases"'));
    expect(text.indexOf('"traceState"')).toBeLessThan(text.indexOf('"aliases"'));
    expect(text.indexOf('"linkRules"')).toBeLessThan(text.indexOf('"aliases"'));
    expect(text.indexOf('"aliasCount"')).toBeLessThan(text.indexOf('"aliases"'));
  });
});
