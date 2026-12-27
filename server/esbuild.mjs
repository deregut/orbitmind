// Server build: bundle into production ESM.
//  - dist/index.js: Node entry (HTTP server + scheduler loop)
//  - dist/app.js:   the plain Hono app factory, for serverless wrappers
// quickjs-emscripten stays external because it loads its WASM at runtime;
// pg-native is an optional native addon pg never needs here.
import { build } from "esbuild";
import { rmSync, readFileSync } from "node:fs";

// Version and update-check repo come from the root package.json.
const rootPkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const repoField = typeof rootPkg.repository === "string" ? rootPkg.repository : rootPkg.repository?.url ?? "";
const repo = (repoField.match(/github\.com[/:]([^/]+\/[^/.]+)/) ?? [])[1] ?? "";

rmSync("dist", { recursive: true, force: true });

await build({
  entryPoints: { index: "src/index.ts", app: "src/app.ts" },
  bundle: true,
  splitting: true,
  platform: "node",
  format: "esm",
  target: "node20",
  outdir: "dist",
  sourcemap: true,
  external: ["quickjs-emscripten", "pg-native"],
  // Some bundled CJS deps call require(); give ESM output a working one.
  // import.meta.url is undefined on Cloudflare Workers, so fall back to a dummy file URL there.
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(typeof import.meta.url === 'string' ? import.meta.url : 'file:///worker.js');" },
  define: { __APP_VERSION__: JSON.stringify(rootPkg.version), __APP_REPO__: JSON.stringify(repo) },
  logLevel: "info",
});

console.log("[server] bundled → dist/index.js, dist/app.js");
