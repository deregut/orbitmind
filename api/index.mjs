// Vercel Function: every /api/* request lands here (see vercel.json).
// The web UI (web/dist) is served by Vercel as static files.
import { createApp, runMigrations } from "../server/dist/app.js";

// Only /tmp is writable on Vercel; use object storage (S3_*) for durable files.
process.env.WORKSPACE_ROOT ??= "/tmp/orbitmind";

const app = createApp();
let ready = null;

async function handler(request) {
  ready ??= runMigrations().catch((e) => { ready = null; throw e; });
  await ready;
  return app.fetch(request);
}

export const GET = handler;
export const POST = handler;
export const PUT = handler;
export const PATCH = handler;
export const DELETE = handler;
export const OPTIONS = handler;
export const HEAD = handler;
