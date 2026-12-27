# Deploying OrbitMind

Every platform reads its own file from the repository root, so connecting the
repo is enough. All of them need the same variables:

| Variable | Value |
| --- | --- |
| `DATABASE_URL` | Neon connection string (pgvector is enabled by the migrations) |
| `SESSION_SECRET` | `openssl rand -base64 32` |
| `ENCRYPTION_KEY` | `openssl rand -hex 32` |
| `S3_ENDPOINT`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_BUCKET` | Object storage (e.g. Neon). When set and the bucket passes the startup check (write, read back, delete a test object), every workspace file, version and upload is stored there and the disk is only a cache. Not set, or the check fails: files are kept in `WORKSPACE_ROOT` (`/workspace`), and the Files page says why. |
| `SCHEDULER_TOKEN` | Only for Vercel (see below) |

On Windows without openssl:

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

The owner password is not a variable: you set it the first time you open the
app, so open it yourself right after deploying.

## Docker (any VPS, Render, Railway, Fly.io, Koyeb, Coolify, Zeabur…)

`Dockerfile` and `docker-compose.yml` are in the root, so every Docker
platform detects them without a path setting.

```bash
docker compose up -d          # prebuilt image ghcr.io/dogbro2/orbitmind:latest
docker compose up --build -d  # or build locally
```

Compose reads `.env` from the root. The port is 3000 unless you set `PORT` (for example `PORT=8080` in `.env`); panels that hand out one port as `SERVER_PORT` (Pterodactyl, Pelican) work without changes. A platform that takes an image
instead of a repo can use `ghcr.io/dogbro2/orbitmind:latest` directly.

## Cloudflare Workers — `wrangler.toml`

```bash
pnpm install
npx wrangler secret put DATABASE_URL     # repeat for SESSION_SECRET, ENCRYPTION_KEY, S3_*
npx wrangler deploy
```

Or connect the repo under Workers & Pages → Create → Import a repository
(build command `pnpm install`, deploy command `npx wrangler deploy`). The web
UI is served as static assets and a Cron Trigger runs the scheduler every
minute. Workers needs a Neon URL (it talks to Neon over HTTP). The `file_*`
tools have no disk here, so keep files in object storage.

## Vercel — `vercel.json`

Import the repo; no settings to change. `/api/*` runs in `api/index.mjs`, the
UI is static. Vercel's free plan allows cron only once a day, so to run
schedules and queued tasks point any external cron (for example
cron-job.org, every minute) at:

```
POST https://<your-app>/api/scheduler/tick?wait=1
Authorization: Bearer <SCHEDULER_TOKEN>
```

## Netlify — `netlify.toml`

Import the repo; no settings to change. `/api/*` runs in
`netlify/functions/api.mjs`, the UI is static, and
`netlify/functions/scheduler.mjs` runs the scheduler every minute.

## Notes for all serverless platforms

- Migrations run automatically on the first request.
- Function time limits apply (Vercel up to 300 s as configured in
  `vercel.json`, lower if your plan caps it; Netlify about 26 s for normal
  functions and 30 s for scheduled ones). A chat turn or task that outlives
  the limit is cut off by the platform: the conversation then ends with a
  note, and replying "continue" picks up from there.
- Runs that keep going after the browser disconnects, re-attaching to a run
  from another tab, and cancelling a running task work in the Docker /
  Node deployment, where one process owns the run. Long or unattended agent
  tasks belong there.
- A task still marked running whose heartbeat is older than
  `STALE_TASK_MINUTES` (default 5, clamped to a minimum of 1; tasks
  heartbeat every 30 s) is recorded
  as interrupted.
- Behind a reverse proxy (the usual Docker/VPS setup), set
  `TRUST_PROXY=true` only if that proxy sets and strips client-supplied
  `X-Forwarded-For` / `X-Real-IP` headers; the login throttle then buckets
  by the real client IP. Directly exposed, leave it unset. **Warning:**
  behind a proxy with `TRUST_PROXY` unset, all clients share one login
  throttle bucket (the proxy's address), so a few failed logins from
  anyone can lock everyone out until the window passes. See
  `.env.example` for every optional variable.
