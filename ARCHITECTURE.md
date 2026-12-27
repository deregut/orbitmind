# OrbitMind — architecture

## Overview

OrbitMind is a **single-process** application: web UI + API + background
worker + scheduler all run in one Node process (default deployment is one
Docker container exposing one port). The architecture is transport-agnostic
(a plain Hono app), so the same code mounts on serverless platforms.

```
┌─────────────────────────────── single container (port 3000) ───────────────────────────────┐
│  web/ (React+Vite static)  ──►  Hono app (server/)  ──►  Neon Postgres (serverless HTTP)   │
│        │                            │   │   │            └─ pgvector HNSW + tsvector/RRF     │
│        └────────── /api ────────────┤   │   │                                              │
│                                     │   │   └─ Scheduler (cron/tz, lease-based)            │
│                                     │   └────── Agent loop (LLM adapters, tools, memory)    │
│                                     └────────── Management API (vault, backup, usage)       │
│  KB chunks + vault secrets (ciphertext) live in Postgres;                                 │
│  files + backups ⇄ Neon Object Storage (S3, SigV4 via aws4fetch)                          │
└───────────────────────────────────────────────────────────────────────────────────────────┘
```

## Configuration split

| Source | What lives there |
|---|---|
| Env | `DATABASE_URL`, `S3_*`, `ENCRYPTION_KEY`, `SESSION_SECRET`, `WEB_ORIGIN`, plus optional runtime/network knobs (`PORT`/`SERVER_PORT`, `TRUST_PROXY`, `STALE_TASK_MINUTES`, …) — see `.env.example` for the full contract |
| Web UI → DB (encrypted) | providers/models (incl. pricing), MCP, Skills, permissions, memory, schedules, secrets, project/auth settings, UI language (`locale`) |

This means the operator touches environment files exactly once (first run).

## Data layer (Neon)

- **Database:** `@neondatabase/serverless` HTTP driver (Neon URLs) or
  node-postgres (any other Postgres) + Drizzle ORM. Migrations
  (`server/src/db/migrate.ts`) create every table from scratch.
  - pgvector for embeddings with a **partial HNSW index per dimension**
    (384/768/1024/1536, migration `0010`, vector_cosine_ops); other
    dimensions work without an index.
  - Postgres **tsvector** for full-text; CJK text is split into **bigrams
    app-side** (see `server/src/db/hybrid.ts`), so Neon needs no extra
    extension.
  - Hybrid fusion = **RRF** (reciprocal rank fusion) over the two rankings.
  - Knowledge-base documents/chunks (text + embeddings) and vault secrets
    (AES-256-GCM ciphertext) live **in the database**, not object storage.
- **Object storage:** Neon Object Storage via `aws4fetch` (SigV4), checked
  at startup. When it works it holds the whole workspace under
  `workspace/<path>`: agent writes, version snapshots (`.versions/`), browser
  uploads (presigned PUT / multipart straight into the project's
  `uploads/`), generated images and backups. `WORKSPACE_ROOT` is then a cache
  filled on first read. Without it (or when the check fails) the workspace
  lives in `WORKSPACE_ROOT`.
- **File lifecycle:** delete → trash (restorable, Settings → files.trashDays,
  default 7) → purge of the record, every version and the bytes (bucket and
  disk), from the scheduler tick. Listing a project's files reconciles the
  index with the folder. Deleting a project deletes its folder.
- **Backups** are single JSON objects in object storage (`backups/…`, format
  v3): every DB table plus the bodies of workspace files and their versions,
  so restore recovers contents, not just records. Retention is fixed: the
  latest 10 backups are kept, older ones pruned by the scheduler tick.
  Resolved approval/question rows are pruned after 30 days.

## Security model

- **Auth:** single owner password, PBKDF2-SHA256 (210k iterations), HS256 JWT
  in an HttpOnly + SameSite=Lax cookie. `authMiddleware` protects every
  `/api` route except health and the auth endpoints; changing the password
  (Settings → Change password, `POST /api/auth/password`) invalidates all
  other sessions. Login is rate-limited with exponential backoff, bucketed
  by client IP — the TCP peer by default, or the `X-Forwarded-For` /
  `X-Real-IP` value only when `TRUST_PROXY=true` (trusted reverse proxy).
  State-changing requests from a foreign `Origin` are rejected (CSRF).
- **Config:** `server/src/config.ts` validates the environment at boot.
- **Secrets vault:** AES-256-GCM with a master key from `ENCRYPTION_KEY`.
  Every secret is bound to at least one domain and is only injected
  server-side into `http_request` calls to those hosts; injected values are
  redacted from the response and never follow a cross-origin redirect.
- **SSRF protection:** `server/src/ssrf.ts` blocks private, loopback,
  link-local, reserved and multicast ranges (IPv4, IPv6 and IPv4 embedded in
  IPv6). The check repeats at connect time through a pinned DNS lookup
  (no rebinding window), redirects are followed manually and re-checked per
  hop, and bodies are size-capped.
- **Permission gates:** shared `TOOL_RISKS` table + policy (conversation → agent →
  project → global). "ask" creates an approval in the inbox and blocks the
  call until the owner approves or it times out (= denied). The policy comes
  from stored settings, never from the request. MCP tools and subagents go
  through the same gate; subagents inherit the parent policy, depth ≤ 2.
  Modes: ask, auto, read-only, and root (unattended: every tool allowed,
  nothing waits for a person). Each level can inherit the next one.
- **Code execution:** server-side JS runs in QuickJS WASM (no network, hard
  time, memory and stack limits). Python runs in Pyodide in a short-lived
  child process under Node's permission model (read-only Pyodide files, no
  child processes, no code generation from strings, network limited to the
  package CDN, timeout and memory cap). That server-side Pyodide is the
  default; the browser Pyodide worker is only a fallback (see
  `client_exec` below).
- **Frontend:** Markdown is sanitized with DOMPurify (no scripts/handlers,
  http(s)/mailto links only); a strict CSP is sent with every response.

## Streaming and human-in-the-loop

`POST /api/chat/stream` runs the agent loop and sends Server-Sent Events:
`start`, `step`, `text` / `reasoning` deltas, `tool_call`, `tool_result`,
`interaction`, `usage`, `message`, `done` / `error`. Closing the connection
aborts the run. Group chats stream the same way.

Interactions (`approvals` table, `kind` column) block a tool call until a
person answers: `approval` (gated tool), `question` (`ask_user`) and
`client_exec` (the Python browser fallback, used only when server-side
Pyodide is unavailable or `CODE_RUN_PYTHON=browser`: an open OrbitMind tab
runs it in a Pyodide worker and posts the result back). They show inline in
the chat and in the Console inbox.

Conversations are trees (`messages.parent_id`); `conversations.active_leaf_id`
is the branch being continued. Editing a message adds a sibling, regenerating
adds a sibling answer, and history sent to the model is the path to the leaf.

## Pluggable services

`server/src/providers/` holds search, embedding and image providers
(`llm/rerank.ts` for rerankers), configured in Settings with vault key
references. Every kind also accepts a custom HTTP template (`{{var}}`
placeholders, JSON result paths), so any API can be plugged in without code.

## Agent loop

The `server/src/tools` runner wires built-in tools to the model adapters.
Adapters cover three protocols over native fetch: **OpenAI** Chat
Completions, **Anthropic** Messages, **Gemini** generateContent — all with
SSE streaming, including reasoning deltas and tool-call deltas.

Runs belong to the server (`server/src/runs.ts`): a stream only subscribes,
so a client can disconnect and re-attach (`GET /api/chat/stream/:id`), and
`POST /api/chat/stop/:id` aborts. The loop retries transient model errors,
continues output cut off by the token limit, keeps the transcript under a
context budget, and on hitting the step limit writes a progress summary.
Limits live in Settings → `agent`. Before each call the loop estimates the
prompt (calibrated by the provider's reported input tokens); at
`compactAt` (default 90%) of the model's context window it has the model
summarize the older steps and saves that as a `summary` message, which
later turns start from. With several instances, the `agent_runs` table
holds one run per conversation, heartbeats and stop requests.

## Scheduler

Own dependency-free cron/tz engine (standard 5-field cron, Sunday = 0,
dom/dow OR semantics, DST-aware, day-stepping so sparse schedules are cheap).
A due schedule is claimed with a conditional `UPDATE … WHERE next_run =
<value read>`, so exactly one replica wins without session locks (which the
Neon HTTP driver cannot hold). The same tick claims queued tasks whose
dependencies are done and runs them through the agent loop with a
concurrency limit. In serverless, an external cron pings
`/api/scheduler/tick?wait=1` with the `SCHEDULER_TOKEN`.

## Observability & errors

- Structured `console` logging via Hono logger; centralized `onError` handler.
- `GET /api/health` smoke-checks the DB connection.
- Audit log table for management actions.

## Frontend

React + Vite + TypeScript + Tailwind + shadcn/ui. Heavy modules (Markdown,
KaTeX, Mermaid, PDF parsing) are **lazy-loaded**. PWA via `vite-plugin-pwa`.
All UI strings pass through a key-based catalog (`t()`) backed by a locale
registry in `shared/src/i18n.ts`. Only English (`en`) ships today; the
persisted `settings.locale` is resolved against the registry at startup
(unknown codes fall back to English) and the Settings language selector
lists whatever the registry offers, so adding a language is adding one
bundle entry — no component changes.
