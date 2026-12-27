# OrbitMind — serverless adapter

The backend is a plain Hono app. `pnpm --filter @orbitmind/server build`
emits two entries:

- `server/dist/index.js` — Node server (HTTP + scheduler loop), used by Docker
- `server/dist/app.js` — `createApp()`, `runMigrations()` and
  `schedulerTick()` for serverless wrappers

## Cloudflare Workers

Use `platform-docker/workers-wrapper.ts` as the entry. Requirements:

- `compatibility_flags = ["nodejs_compat"]` in `wrangler.toml`
- `DATABASE_URL` must be a **Neon** URL (HTTP driver; no TCP sockets)
- set `SESSION_SECRET`, `ENCRYPTION_KEY` (≥ 32 chars) and the `S3_*` vars as
  secrets
- add a Cron Trigger (e.g. every minute); the wrapper's `scheduled` handler
  runs the scheduler tick and the tasks it starts
- the local `file_*` tools have no durable filesystem on Workers; keep files
  in object storage

Migrations run once per isolate on first request.

## Vercel / Netlify

Export the app from a function, e.g. Vercel `api/[[...route]].ts`:

```ts
import { handle } from "hono/vercel";
import { createApp } from "../server/dist/app.js";
export default handle(createApp());
```

Deploy `web/dist` as static files with `/api/*` routed to the function, and
run migrations once (`node -e "import('./server/dist/app.js').then(m=>m.runMigrations())"`).

## Scheduler in serverless

There is no long-lived process, so a platform cron must call:

```
POST /api/scheduler/tick?wait=1
Authorization: Bearer $SCHEDULER_TOKEN
```

Claims are atomic conditional updates, so concurrent pings never run a
schedule twice. `wait=1` keeps the invocation alive until the tasks it
started finish (mind your platform's max duration).
