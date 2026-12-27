// Cloudflare Workers entry for OrbitMind.
//
// Requirements (see serverless/README.md):
//  - wrangler.toml: compatibility_flags = ["nodejs_compat"]
//  - DATABASE_URL must be a Neon URL (HTTP driver); node-postgres needs TCP.
//  - The local file_* tools have no durable filesystem here; use object
//    storage for files.
//  - Drive the scheduler with a Cron Trigger (scheduled handler below).
//
// Build the server first (`pnpm --filter @orbitmind/server build`), which
// emits dist/app.js alongside the Node entry.

import { createApp } from "../server/dist/app.js";
import { runMigrations } from "../server/dist/app.js";
import { schedulerTick } from "../server/dist/app.js";

type Env = Record<string, string>;

let app: ReturnType<typeof createApp> | null = null;
let migrated: Promise<void> | null = null;

function init(env: Env) {
  // Workers expose bindings on `env`; the server reads process.env.
  for (const [k, v] of Object.entries(env)) if (typeof v === "string") process.env[k] = v;
  migrated ??= runMigrations();
  app ??= createApp();
  return migrated;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    await init(env);
    return app!.fetch(request);
  },
  async scheduled(_event: unknown, env: Env, ctx: { waitUntil(p: Promise<unknown>): void }): Promise<void> {
    await init(env);
    ctx.waitUntil(schedulerTick({ awaitTasks: true }));
  },
};
