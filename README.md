# ALETHEIA

**Truth before you trade.** An on-chain + AI risk scanner for new tokens on Elysium (Kinetiq L2, chain 99901). Paste a token, get five on-chain checks, one score, and a plain-words summary in seconds.

Covers launches from **Montra**, **Ascend**, and **Eleos**.

## What it does

| Page | Features |
|---|---|
| **Home** | Scan box (token, wallet or DexScreener link), live 3D globe with real-time launches, the five checks, and inline report |
| **Intel** | Ask Aletheia (AI answers strictly from the server-verified scan), creator dossier, holder map, compare two tokens |
| **Live** | Elysium in numbers, Elysium Pulse (launches per hour), watchlist, live launch radar over WebSocket, wallet check |
| **Docs** | How it works, full methodology, trust, FAQ |
| **/scan/:address** | Full report: score ring, evidence per check, AI summary, save card (PNG), watch, share link with dynamic OG preview |

**The five checks** (weights): creator history 30% · holders 25% · liquidity 20% · contract 15% · socials 10%. Score 0–100: 0–30 low, 31–60 caution, 61–100 high. Every rule is in `src/scan/config.ts` and documented on the Docs page.

## Architecture (Railway-Only)

Single persistent Node.js 20+ service (`server/`) paired with **Railway Postgres** and an OpenAI-compatible AI provider (**Groq** by default):

| Part | Where | Notes |
|---|---|---|
| Frontend | `src/` → `dist/` | Vite + React 18 + TypeScript + Three.js + Viem. Served directly by the unified Node server with immutable `/assets/*` caching and SPA fallback. |
| Unified Server | `server/` → `server/dist/main.mjs` | Serves static `dist/`, dynamic `/scan/:address` OG tags, all `/api/*` routes, Engine `/v1/*` scan/launch endpoints, real-time `WS /ws`, 2s Elysium watcher, 2-lane scan queue, and atomic Pulse aggregation. |
| Database | `server/db/` | Railway Postgres (`DATABASE_URL`, `BIGINT` timestamps, auto-migrated on boot). Falls back to in-memory store locally when `DATABASE_URL` is unset. |
| AI | `server/ai.ts` | OpenAI-compatible streaming client (`AI_API_KEY`, `AI_BASE_URL`, `AI_MODELS`), defaulting to Groq Llama 3.1 8B Instant with automatic template fallback when unset. |

## Run Locally

Requires Node 20+.

```bash
npm install
npm run build
npm start                     # unified server on http://localhost:8080
```

For frontend hot-reload during UI work:

```bash
npm run dev                   # Vite dev server on http://localhost:5173
```

Copy `.env.example` → `.env` for optional local environment variables (never commit `.env`).

## Deploy to Railway

1. Connect this repository to Railway (Railway reads `Dockerfile` and `railway.json`, healthcheck `/health`).
2. Add a **PostgreSQL** database in the same Railway project (`DATABASE_URL` is injected automatically).
3. Set `AI_API_KEY` (from Groq or any OpenAI-compatible provider) and optionally `RPC_CALL_URL` and `SITE_DOMAIN` in Railway Variables.

## API & WebSocket

| Route | Purpose |
|---|---|
| `GET /health` | Server health, DB/AI status, head/indexed block, lag, cache sizes, queue depth |
| `GET /v1/launches?limit=20` | Newest launches with scores once scanned |
| `GET /v1/scan/:address` | Cached or priority-queued scan report (`?fresh=1` forces rescan) |
| `WS /ws` | Push stream: `hello`, `launch`, `scan`, `head` events |
| `POST /api/summary` | Cached 1-paragraph AI summary built from server-verified scan facts |
| `POST /api/ask` | Streaming SSE Q&A grounded in server-verified scan facts |
| `GET /api/stats` · `GET /api/pulse` | Visitor scan counts, recent scans, and 24h Elysium Pulse metrics |
| `GET /api/config` · SIWE auth | Pre-launch / post-launch config, SIWE login, and synced watchlist |

## Tests

```bash
npm test           # vitest suite (chain, scan, server, frontend)
npm run typecheck  # TypeScript check for src + server
```

## Launch Switch

Everything about the project's own token (Holders page, tiers, connect wallet, own-token facts page, fee disclosure) stays hidden until `TOKEN_ADDRESS` is set. Set `TOKEN_ADDRESS`, `TIER_THRESHOLDS`, `TREASURY_ADDRESS`, `TOKEN_FEE_BPS`, and `SESSION_SECRET` in Railway Variables, redeploy, and they activate automatically.

## Notes

- A score is a signal, not a guarantee. Not financial advice.
- The project's own token is never scored; it gets a factual on-chain overview instead.
- Independent tool; not affiliated with Kinetiq, Montra, Ascend, or Eleos.

MIT licensed.
