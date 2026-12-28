import { serve } from "@hono/node-server";
import { loadEnvConfig } from "./config";
import { createApp } from "./app";
import { runMigrations } from "./db/migrate";
import { probeObjectStorage } from "./storage";
import { syncWorkspaceToObjectStorage } from "./file-trash";
import { closeDb } from "./db/client";
import { schedulerTick, drainTasks } from "./scheduler";
import { drainRuns } from "./runs";

// PORT is what most platforms inject; SERVER_PORT is what game-style panels
// (Pterodactyl, Pelican) give a single-port server. Default 3000.
const PORT = Number(process.env.PORT || process.env.SERVER_PORT || 3000);

async function main() {
  console.log("[orbitmind] booting…");
  try {
    loadEnvConfig(); // fail fast on missing/weak secrets
  } catch (e) {
    console.error(`[orbitmind] ${(e as Error).message}`);
    process.exit(1);
  }
  try {
    await runMigrations();
    console.log("[orbitmind] migrations applied");
  } catch (e) {
    console.error("[orbitmind] migration failed:", (e as Error).message);
    process.exit(1);
  }

  await probeObjectStorage();
  syncWorkspaceToObjectStorage().catch((e) => console.warn("[storage] initial sync failed:", (e as Error).message));

  const app = createApp();
  const server = serve({ fetch: app.fetch, port: PORT, hostname: "0.0.0.0" }, (info) =>
    console.log(`[orbitmind] listening on :${info.port}`),
  );

  // Scheduler tick every 30s; ticks never overlap.
  let ticking = false;
  const tick = async () => {
    if (ticking) return;
    ticking = true;
    try { await schedulerTick(); } catch (e) { console.error("[orbitmind] scheduler error", e); }
    finally { ticking = false; }
  };
  const timer = setInterval(tick, 30_000);
  void tick();

  const shutdown = async (sig: string) => {
    console.log(`[orbitmind] ${sig}: shutting down…`);
    clearInterval(timer);
    server.close();
    await Promise.race([Promise.all([drainTasks(), drainRuns()]), new Promise((r) => setTimeout(r, 20_000))]);
    await closeDb().catch(() => {});
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
