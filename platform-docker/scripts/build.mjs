// Platform build helper (Docker): orchestrates the monorepo build in the
// correct dependency order. In production this is driven by the Dockerfile's
// `pnpm -r build`; this file documents and validates the ordering.
import { execSync } from "node:child_process";
import { existsSync } from "node:fs";

const steps = [
  ["shared", "pnpm --filter @orbitmind/shared build"],
  ["server", "pnpm --filter @orbitmind/server build"],
  ["web", "pnpm --filter @orbitmind/web build"],
];

for (const [name, cmd] of steps) {
  console.log(`[platform-docker] building ${name}…`);
  execSync(cmd, { stdio: "inherit", env: { ...process.env, NODE_ENV: "production" } });
}

// Validate artifacts
for (const [name, artifact] of [
  ["shared", "shared/dist/index.js"],
  ["server", "server/dist/index.js"],
  ["web", "web/dist/index.html"],
]) {
  if (!existsSync(artifact)) {
    throw new Error(`Build artifact missing: ${artifact}`);
  }
  console.log(`[platform-docker] ✓ ${name} → ${artifact}`);
}
console.log("[platform-docker] build complete");
