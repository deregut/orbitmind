<p align="center"><img src="web/public/logo.svg" alt="OrbitMind" width="420"></p>

# 🛰️ OrbitMind

A **self-hosted, single-user AI agent workspace**. Chat with streaming
Markdown (syntax highlighting, KaTeX math, Mermaid diagrams), collapsible
reasoning, tool-call cards, branchable conversations, projects, files &
version history, a knowledge base with hybrid search, memory, Skills, MCP,
an agent console, scheduled tasks, a usage dashboard, a secrets vault, and
one-click backup/restore — all on a single port.

Current version: **0.5.3** (see [CHANGES.md](CHANGES.md); Settings shows
whether a newer [release](https://github.com/dogbro2/orbitmind/releases) exists).

**Data layer 100% Neon:** Postgres (serverless, pgvector + tsvector) for the
database **and** Neon Object Storage (S3-compatible) for files/backups.

---

## Quick start (Docker — primary deployment)

1. **Create a Neon project** (Postgres 17 + pgvector + Object Storage).
   - Copy your database connection string → `DATABASE_URL`.
   - Create Object Storage on a branch; note the S3 endpoint, access key,
     secret key, and bucket.

2. **Configure environment** — copy `.env.example` to `.env` and fill in:
   - `DATABASE_URL`, `S3_ENDPOINT`, `S3_ACCESS_KEY_ID`,
     `S3_SECRET_ACCESS_KEY`, `S3_BUCKET`
   - `ENCRYPTION_KEY` (run `openssl rand -hex 32`, or on Windows `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`)
   - `SESSION_SECRET` (run `openssl rand -base64 32`, or `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`)

3. **Run** (from the repository root). Either pull the prebuilt image
   (built by GitHub Actions for every release, amd64 and arm64):
   ```bash
   docker compose up -d
   ```
   or build it yourself:
   ```bash
   docker compose up --build -d
   ```
   Open **http://localhost:3000**. On first run you'll create the owner
   password (≥ 10 characters, PBKDF2) — that seeds the database and locks
   the app. Every API route requires that session from then on.

   The server refuses to boot when `SESSION_SECRET` or `ENCRYPTION_KEY` is
   missing or shorter than 32 characters.

> Everything else (provider keys, models, MCP, Skills, permissions, memory,
> schedules) is configured **in the web UI** and stored encrypted in the DB.
> You never edit environment files again after first setup.

---

## Local development

```bash
pnpm install
cp .env.example .env   # fill in DATABASE_URL, SESSION_SECRET, ENCRYPTION_KEY
# terminal 1: backend (API :3000, auto-runs migrations)
pnpm --filter @orbitmind/server dev
# terminal 2: frontend (Vite :5173, proxies /api → :3000)
pnpm --filter @orbitmind/web dev
```

Tests: `pnpm test` (server + web). Database integration tests run when
`DATABASE_URL` points at a Postgres with pgvector and pg_trgm; otherwise
they are skipped.

---

## Feature map

| Area | Provided |
|---|---|
| Chat | **token streaming (SSE)**, live reasoning + tool cards with inputs/outputs, inline approvals and questions, branches (edit / regenerate / switch), conversation list, per-chat model, export Markdown/JSON, sanitized Markdown (highlight.js, KaTeX, Mermaid) |
| Projects | per-project system prompt, default model, permission mode, own file-space folder, "new chat in project" |
| Files | presigned direct uploads (multipart ≥ 64 MB), download, delete; workspace files keep a version on every overwrite/edit/delete, with restore |
| Knowledge base | PDF (pdf.js), DOCX (mammoth), HTML and text/code files parsed in the browser; pgvector (any dimension) + keyword search fused with RRF; configurable chunking; re-embed all |
| Memory | global/project/conversation scopes, semantic recall, automatic fact extraction, rolling summary of long chats |
| Skills | SKILL.md load/create |
| MCP | client for remote Streamable-HTTP/SSE servers (token from the vault, tool refresh, enable/disable); server toolboxes exposing chosen tools to external clients with bearer tokens |
| Tools | web_search (configurable provider), web_fetch (SSRF-safe), file_*, kb_search, memory_*, skill_*, code_run (JavaScript in QuickJS and **Python via Pyodide, both on the server** by default; Python falls back to an open browser tab when server Pyodide is unavailable, or always with `CODE_RUN_PYTHON=browser`), image_generate, http_request with domain-bound secrets, subagent, todo, ask_user, a2a_call, mcp_call |
| Console | agents (model, system prompt, tool allow-list), task queue (dependencies/priority/concurrency), inbox for approvals and agent questions, remote A2A agents |
| Group chats | several agents in one room: round-robin, moderator-picks-next, or debate with conclusion; `@Name` to address one agent; streamed |
| Providers | chat: OpenAI-compatible / Anthropic / Gemini; search: DuckDuckGo, SearXNG, Tavily, Serper, Google CSE, Exa, Jina; embedding: OpenAI-compatible, Gemini, Cohere, Voyage, Jina; rerank: Jina, Cohere, Voyage, TEI cross-encoder; image: OpenAI-compatible — and **custom HTTP templates** for search, embedding, rerank and image |
| UI | installable PWA |
| Schedules | once (ISO) / interval (`30m`) / daily (`HH:MM`) / weekly (`DOW HH:MM`, 0 = Sunday) / standard 5-field cron; IANA time zones + DST; exactly-once claiming |
| Usage | tokens/cost by date/model/conversation/project/kind (cost from per-provider pricing, USD per 1M tokens, set in the Settings provider editor; empty/0 = unpriced); daily/monthly caps enforced before every LLM call |
| Vault | AES-256-GCM, every secret bound to ≥ 1 domain, injected server-side and redacted from responses |
| Backup | one-click full backup/restore (settings, conversations, files+versions **including file bodies**, KB, memory, Skills, MCP, schedules, secrets); latest 10 kept |

---

## Backup / restore

- **Backup:** Management panel → “Back up now”. The whole DB **and the
  bodies of workspace files and their versions** are serialized to a JSON
  object on Neon Object Storage (`backups/orbitmind-<ts>.json`, backup
  format v3), so a restore also brings back file contents, not just file
  records. Only the **latest 10 backups are kept**; older ones are pruned
  automatically (this is a fixed retention, not an environment setting).
- **Restore:** Management panel → “Restore” on a listed backup. **This
  overwrites current data.** A safety backup of the current state is taken
  automatically first. Vault secrets only decrypt with the same
  `ENCRYPTION_KEY` that created them.

Resolved approval/question records are likewise kept for **30 days** and
then pruned automatically (fixed retention, not configurable).

## Upgrade

```bash
git pull
docker compose build
docker compose up -d
```

Migrations are embedded and run automatically at boot (idempotent). No manual
`migrate` step.

---

## Deployment on serverless (Cloudflare / Vercel / Netlify) and Pxxl

`wrangler.toml`, `vercel.json` and `netlify.toml` are in the repository root,
so each platform picks up its config when you import the repo. Step-by-step
for every platform: [`DEPLOY.md`](DEPLOY.md). For [Pxxl](https://pxxl.app),
deploy the `pxxl` branch: it builds the Dockerfile and carries `pxxl.toml`
(see DEPLOY.md, "Pxxl").
The backend is a plain Hono app (Neon HTTP driver + `aws4fetch`), so it mounts
as a serverless function; the frontend is a static build. In serverless, drive
the scheduler with a platform cron calling `POST /api/scheduler/tick?wait=1`
with `Authorization: Bearer $SCHEDULER_TOKEN` (claims are atomic, so a
schedule never runs twice).

---

## Documentation

- [`ARCHITECTURE.md`](ARCHITECTURE.md) — design, data layer, security model,
  and how the parts fit.
- `.env.example` — the full environment contract.

## Repository layout

```
shared/              shared types, i18n catalog, permission/tool definitions
server/              Hono backend (auth, adapters, tools, scheduler, backup, vault)
web/                 React + Vite + Tailwind + shadcn/ui frontend (PWA)
Dockerfile, docker-compose.yml   Docker (any host)
wrangler.toml, worker.ts         Cloudflare Workers
vercel.json, api/                Vercel (main branch only)
netlify.toml, netlify/functions/ Netlify
```
