// Netlify Function: every /api/* request lands here (see netlify.toml).
// The web UI (web/dist) is served by Netlify as static files.
import { createApp, runMigrations } from "../../server/dist/app.js";

// Only /tmp is writable on Netlify; use object storage (S3_*) for durable files.
process.env.WORKSPACE_ROOT ??= "/tmp/orbitmind";

const app = createApp();
let ready = null;

export default async (request) => {
  ready ??= runMigrations().catch((e) => { ready = null; throw e; });
  await ready;
  return app.fetch(request);
};

export const config = { path: "/api/*" };
