// Stage 3 D8: Public API & agents page (/api).
// Documents Aletheia's read-only HTTP endpoints and stateless Streamable HTTP MCP server (/mcp).
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { copyText } from '../components/copy';

const BASE_URL = 'https://aletheiascan.xyz';
const MCP_URL = `${BASE_URL}/mcp`;

const MCP_CLIENT_CONFIG = `{
  "mcpServers": {
    "aletheia": {
      "type": "streamable-http",
      "url": "https://aletheiascan.xyz/mcp"
    }
  }
}`;

const MCP_CURL_EXAMPLE = `curl -sS -X POST ${MCP_URL} \\
  -H "content-type: application/json" \\
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"scan_token","arguments":{"address":"0x597e37295e8ee74d55969def5007dd5afb3a6b2a"}}}'`;

interface McpToolDoc {
  name: string;
  inputs: string;
  summary: string;
  limits: string;
}

const MCP_TOOLS_DOC: ReadonlyArray<McpToolDoc> = [
  {
    name: 'scan_token',
    inputs: 'address (string, required), fresh (boolean, optional, default false)',
    summary:
      'Returns the risk report summary: score, band, all 7 checks with level and one-line value, forced rules, linked operator line, scannedAt, and report URL.',
    limits: 'Uses cache by default; cache miss 20/min, fresh=true 10/min per IP',
  },
  {
    name: 'get_operator',
    inputs: 'id (string, required, e.g. "B017" or "Operator #B017")',
    summary:
      'Looks up a funding-linked creator network by neutral ID (resolving merged aliases): wallet count, token counts by fate, and recent tokens.',
    limits: '40/min per IP',
  },
  {
    name: 'get_wallet',
    inputs: 'address (string, required)',
    summary:
      'Returns stored activity for a wallet (proven labels, launches + 24 h outcomes, funding links, early participation) plus live HYPE balance and transaction count.',
    limits: '40/min per IP · 60 s cache',
  },
  {
    name: 'list_operators',
    inputs: 'sort ("active" | "tokens" | "wallets" | "recent", optional), limit (1–50, optional, default 20)',
    summary: 'Lists funding-linked creator networks from the operators directory with summary totals and sample wallets.',
    limits: '40/min per IP · 60 s cache',
  },
  {
    name: 'recent_launches',
    inputs: 'limit (1–50, optional, default 20), hideFarms (boolean, optional, default true)',
    summary: 'Lists recent Montra, Ascend, and Eleos launches from Live Radar with scores, bands, and farm flags.',
    limits: '2 s cache · covered by 30/min MCP limit',
  },
  {
    name: 'track_record',
    inputs: 'window ("7d" | "30d" | "all", optional, default "all")',
    summary: 'Returns first-score vs. 24-hour outcome counts broken down by band, launchpad, and launch-farm status.',
    limits: '40/min per IP · 10 min cache',
  },
];

interface EndpointDoc {
  method: 'GET';
  path: string;
  purpose: string;
  params: string;
  limit: string;
  example: string;
}

const PUBLIC_ENDPOINTS: ReadonlyArray<EndpointDoc> = [
  {
    method: 'GET',
    path: '/v1/scan/:address',
    purpose: 'On-chain risk report for any Elysium token (7 checks, score, band, forced rules, evidence).',
    params: 'fresh=1 (force new chain read), waitRefresh=1 (wait on shared background refresh)',
    limit: 'Cached hits unthrottled; cache miss 20/min per IP; fresh=1 10/min per IP',
    example: `{
  "cached": true,
  "report": {
    "token": { "address": "0x597e...6b2a", "symbol": "Troy", "launchpad": "montra" },
    "score": 27,
    "band": "low",
    "checks": [
      { "id": "creator", "level": "caution", "value": "first launch" },
      { "id": "exit", "level": "caution", "value": "$50 and $500 quoted" }
    ],
    "scannedAt": "2026-12-19T14:41:00.000Z"
  }
}`,
  },
  {
    method: 'GET',
    path: '/v1/launches',
    purpose: 'Live Radar feed of recent launches across Montra, Ascend, and Eleos with filter support.',
    params: 'limit (1–100, default 20), launchpad, hideFarms (1 | 0, default 1), band, minLiq, maxTop10, minAge, before',
    limit: '2 s shared response cache · fair use',
    example: `{
  "launches": [
    { "token": "0xed8e...d6ee", "symbol": "FARTMAS", "launchpad": "eleos", "score": 65, "band": "high", "launchFarm": true }
  ],
  "totalMatching": 48,
  "hiddenFarmsCount": 612,
  "nextCursor": "27826400:0xed8e...d6ee"
}`,
  },
  {
    method: 'GET',
    path: '/v1/events',
    purpose: 'Global Rug Feed of severe live events detected during tokens’ first 24 hours.',
    params: 'limit (1–50, default 30), before (cursor)',
    limit: '60/min per IP · 3 s cache',
    example: `{
  "items": [
    { "token": "0xfbc0...162e", "symbol": "Sandhill", "type": "died", "sentence": "Pool emptied: price fell 92.5% from peak" }
  ],
  "nextCursor": "1797690000:27825100:4:died:...",
  "watcherBehind": false
}`,
  },
  {
    method: 'GET',
    path: '/v1/events/:address',
    purpose: '24-hour live watcher timeline, coverage gaps, and watch state for one token.',
    params: 'Path parameter :address (0x token address)',
    limit: 'Database read · fair use',
    example: `{
  "token": "0x597e...6b2a",
  "status": "ended",
  "watchedFromLaunch": true,
  "watcherBehind": false,
  "gaps": [],
  "events": []
}`,
  },
  {
    method: 'GET',
    path: '/v1/buyers/:address',
    purpose: 'First 70 distinct launch-pool buyers in chain order with current balance status.',
    params: 'Path parameter :address (0x token address)',
    limit: '20/min per IP · 60 s balance cache',
    example: `{
  "token": "0x597e...6b2a",
  "readStatus": "complete_70",
  "summary": { "buyerCount": 70, "sniperCount": 6, "bundleCount": 0, "holding": 18 },
  "buyers": [
    { "rank": 1, "wallet": "0x359d...7bd4", "pctSupply": 2.4, "status": "holding" }
  ]
}`,
  },
  {
    method: 'GET',
    path: '/v1/operators',
    purpose: 'Operators directory of funding-linked creator networks across Elysium.',
    params: 'sort (active | tokens | wallets | recent, default active), limit (1–50, default 50), cursor',
    limit: '40/min per IP · 60 s cache',
    example: `{
  "sort": "active",
  "totals": { "operators": 21, "wallets": 842, "tokens": 4890, "died": 4812 },
  "operators": [
    { "id": "Operator #B017", "code": "B017", "walletsDisplay": "434+", "tokens": 1745, "died": 1744 }
  ],
  "hasMore": false
}`,
  },
  {
    method: 'GET',
    path: '/v1/operator/:id',
    purpose: 'Full evidence record for one operator ID (wallets, funding transfer links, launched tokens).',
    params: 'Path parameter :id (e.g. B017 or Operator #B017; merged aliases resolve automatically)',
    limit: '40/min per IP',
    example: `{
  "id": "Operator #B017",
  "anchorWallet": "0xbbbf...f70b",
  "wallets": ["0xbbbf...f70b", "0xe7a8...05c8"],
  "totalTokens": 1745,
  "deadTokens": 1744,
  "aliveTokens": 1
}`,
  },
  {
    method: 'GET',
    path: '/v1/operator/creator/:address',
    purpose: 'Creator funding provenance (wallet age, first HYPE funder, linked operator group).',
    params: 'Path parameter :address (0x creator address); optional hintBlock',
    limit: '40/min per IP',
    example: `{
  "wallet": "0x359d...7bd4",
  "walletAgeMinutes": 31915,
  "fundingStatus": "found",
  "firstFunder": { "funder": "0x20e2...d06a", "valueHype": 15.735, "block": 11516349 },
  "operator": null
}`,
  },
  {
    method: 'GET',
    path: '/v1/wallet/:address',
    purpose: 'Wallet profile built from stored launches, funding links, early buys, plus live balance and nonce.',
    params: 'Path parameter :address (0x wallet address); limit (1–50, default 50), cursor',
    limit: '40/min per IP · 60 s cache (at most 2 RPC reads)',
    example: `{
  "address": "0xbbbf...f70b",
  "hasStoredActivity": true,
  "chain": { "status": "ok", "balanceHype": 0.00001, "txCount": 21 },
  "labels": [{ "kind": "operator_member", "text": "Operator #B017 · money chain" }],
  "summary": { "tokens": 3, "died": 0, "alive": 0, "notChecked": 3 }
}`,
  },
  {
    method: 'GET',
    path: '/v1/track-record',
    purpose: 'Public track record comparing first risk scores against 24-hour outcomes.',
    params: 'window (7d | 30d | all, default all)',
    limit: '40/min per IP · 10 min shared cache',
    example: `{
  "window": "all",
  "overall": {
    "totals": { "tokens": 3355, "died": 2952, "alive": 71, "notChecked": 332, "diedShare": 97.7 }
  },
  "scoredLate": 27,
  "backlog": 0
}`,
  },
  {
    method: 'GET',
    path: '/api/pulse',
    purpose: '24-hour Elysium launchpad activity, risk-band split, and farm launch counts.',
    params: 'None',
    limit: '30 s shared cache · fair use',
    example: `{
  "launches24h": 640,
  "farmLaunches24h": 410,
  "bands": { "low": 4, "caution": 42, "high": 594 }
}`,
  },
  {
    method: 'GET',
    path: '/health',
    purpose: 'Live engine status, database reachability, watcher lag, 5-minute RPC and MCP telemetry.',
    params: 'None',
    limit: 'Fair use',
    example: `{
  "ok": true,
  "degraded": false,
  "head": 27826473,
  "watch24": { "behind": false, "lagBlocks": 0 },
  "mcp": { "callsLast5Min": 12, "errorsLast5Min": 0 }
}`,
  },
];

export default function ApiPage() {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const handleCopy = async (key: string, text: string) => {
    if (await copyText(text)) {
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1800);
    }
  };

  return (
    <section className="api-page">
      <div className="wrap">
        <div className="api-head">
          <div>
            <div className="kicker">API &amp; AGENTS</div>
            <h1>
              Public API &amp; <em>MCP server.</em>
            </h1>
            <p className="api-sub">
              Read-only on-chain token risk data for Elysium (chain 99901). No accounts, no API
              keys, and no paid tiers. Base URL: <code>{BASE_URL}</code>
            </p>
          </div>
          <div className="api-head-chips">
            <span className="bchip">Read-only</span>
            <span className="bchip">No API key</span>
            <span className="bchip">JSON-RPC 2.0 MCP</span>
          </div>
        </div>

        <div className="card api-card" data-testid="api-mcp-section">
          <div className="api-sec-head">
            <div>
              <h2>MCP server for AI agents</h2>
              <p className="api-sec-desc">
                Stateless Streamable HTTP endpoint speaking JSON-RPC 2.0 (
                <code>initialize</code>, <code>ping</code>, <code>tools/list</code>,{' '}
                <code>tools/call</code>).
              </p>
            </div>
            <button
              type="button"
              className="btn ghost"
              onClick={() => void handleCopy('mcp-url', MCP_URL)}
            >
              {copiedKey === 'mcp-url' ? 'Copied ✓' : 'Copy endpoint URL'}
            </button>
          </div>

          <div className="api-endpoint-bar">
            <span className="api-method api-method-post">POST</span>
            <code className="api-url" data-testid="api-mcp-url">
              {MCP_URL}
            </code>
            <span className="api-limit-pill">30 MCP calls/min per IP · 16 KB body cap</span>
          </div>

          <div className="api-code-grid">
            <div className="api-code-block">
              <div className="api-code-head">
                <span>MCP client JSON config</span>
                <button
                  type="button"
                  className="api-copy-mini"
                  onClick={() => void handleCopy('mcp-cfg', MCP_CLIENT_CONFIG)}
                >
                  {copiedKey === 'mcp-cfg' ? 'Copied ✓' : 'Copy JSON'}
                </button>
              </div>
              <pre data-testid="api-mcp-config">
                <code>{MCP_CLIENT_CONFIG}</code>
              </pre>
            </div>

            <div className="api-code-block">
              <div className="api-code-head">
                <span>Quick curl test</span>
                <button
                  type="button"
                  className="api-copy-mini"
                  onClick={() => void handleCopy('mcp-curl', MCP_CURL_EXAMPLE)}
                >
                  {copiedKey === 'mcp-curl' ? 'Copied ✓' : 'Copy curl'}
                </button>
              </div>
              <pre>
                <code>{MCP_CURL_EXAMPLE}</code>
              </pre>
            </div>
          </div>

          <h3 className="api-subhead">Available MCP tools (6 read-only)</h3>
          <div className="wp-table-wrap">
            <table className="wp-table api-tools-table" aria-label="Aletheia MCP tools">
              <thead>
                <tr>
                  <th>Tool</th>
                  <th>Inputs</th>
                  <th>Returns</th>
                  <th>Rate limit</th>
                </tr>
              </thead>
              <tbody>
                {MCP_TOOLS_DOC.map((t) => (
                  <tr key={t.name}>
                    <td data-label="Tool" className="wp-cell-main">
                      <code className="api-tool-name">{t.name}</code>
                    </td>
                    <td data-label="Inputs" className="wp-mono wp-dim">
                      {t.inputs}
                    </td>
                    <td data-label="Returns">{t.summary}</td>
                    <td data-label="Rate limit" className="wp-mono wp-dim">
                      {t.limits}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <div className="card api-card" data-testid="api-endpoints-section">
          <div className="api-sec-head">
            <div>
              <h2>Public HTTP endpoints</h2>
              <p className="api-sec-desc">
                All endpoints below are public read-only JSON routes served from{' '}
                <code>{BASE_URL}</code>. Rate-limited responses return HTTP <code>429</code> with a{' '}
                <code>Retry-After</code> header.
              </p>
            </div>
          </div>

          <div className="api-ep-list">
            {PUBLIC_ENDPOINTS.map((ep) => (
              <article key={ep.path} className="api-ep-item" data-testid={`api-ep-${ep.path}`}>
                <div className="api-ep-top">
                  <div className="api-ep-route">
                    <span className="api-method">{ep.method}</span>
                    <code className="api-ep-path">{ep.path}</code>
                  </div>
                  <span className="api-ep-limit">{ep.limit}</span>
                </div>
                <p className="api-ep-purpose">{ep.purpose}</p>
                <p className="api-ep-params">
                  <b>Params:</b> {ep.params}
                </p>
                <pre className="api-ep-pre">
                  <code>{ep.example}</code>
                </pre>
              </article>
            ))}
          </div>
        </div>

        <div className="card api-card api-fair-use" data-testid="api-fair-use">
          <h2>Fair use &amp; limits</h2>
          <p>
            Aletheia is an open public good on Elysium. Please cache responses on your side, avoid
            polling uncached or <code>fresh=1</code> scans in tight loops, and honor HTTP{' '}
            <code>429</code> and <code>Retry-After</code> headers. All scoring rules are documented
            in <Link to="/docs">Methodology &amp; Docs</Link> and checked live on{' '}
            <Link to="/track-record">Track record</Link>.
          </p>
          <p className="api-disclaimer" data-testid="api-disclaimer">
            A score is a signal, not a guarantee. Not financial advice.
          </p>
        </div>
      </div>
    </section>
  );
}
