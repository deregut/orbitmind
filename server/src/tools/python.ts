/**
 * Server-side Python for the code_run tool (Pyodide / WebAssembly), so
 * Python no longer needs an open browser tab and unattended runs can use it.
 *
 * Each run is a fresh child process under Node's permission model: it can
 * read the Pyodide files, write only its package cache, and start no
 * processes, workers or native addons. Code generation from strings is
 * disabled (so Python can't reach Node through `js.eval`), network access is
 * limited to the Pyodide package CDN, and the process is killed on timeout
 * or when it exceeds its memory cap.
 */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const PACKAGE_CDN = "https://cdn.jsdelivr.net/pyodide/";

let pyodideDir: string | null | undefined;
function findPyodide(): string | null {
  if (pyodideDir !== undefined) return pyodideDir;
  try {
    const req = createRequire(import.meta.url);
    pyodideDir = path.dirname(req.resolve("pyodide/package.json"));
  } catch {
    pyodideDir = process.env.PYODIDE_DIR || null;
  }
  return pyodideDir;
}

export function serverPythonAvailable(): boolean {
  return process.env.CODE_RUN_PYTHON !== "browser" && !!findPyodide();
}

const RUNNER = `
import { constants as fsConstants } from "node:fs";
const send = process.send.bind(process);
// Emscripten's NODEFS reads fs flags through process.binding, which the
// permission model forbids; hand it the same constants.
process.binding = (name) => { if (name === "constants") return { fs: fsConstants }; throw new Error("process.binding is disabled"); };
const realFetch = globalThis.fetch;
globalThis.fetch = (u, init) => {
  const url = String(u && u.url ? u.url : u);
  if (url.startsWith(${JSON.stringify(PACKAGE_CDN)})) return realFetch(u, init);
  return Promise.reject(new Error("Network access is disabled in code_run"));
};
process.once("message", async ({ code, dir, cache }) => {
  let out = "";
  const MAX = 100000;
  const append = (s) => { if (out.length < MAX) out += s + "\\n"; };
  try {
    const { loadPyodide } = await import(new URL("file://" + dir + "/pyodide.mjs").href);
    const py = await loadPyodide({ indexURL: dir + "/", packageCacheDir: cache, stdout: append, stderr: append });
    try { await py.loadPackagesFromImports(code); } catch (e) { append("[packages] " + (e && e.message || e)); }
    // Python can see JS globals through the js module: take away what could
    // reach outside this process.
    const off = () => { throw new Error("disabled in code_run"); };
    for (const k of ["kill", "dlopen", "chdir", "setuid", "setgid", "setegid", "seteuid", "setgroups", "initgroups", "abort"]) { try { process[k] = off; } catch {} }
    try { process.env = {}; } catch {}
    const r = await py.runPythonAsync(code);
    let text = "";
    if (r !== undefined && r !== null) { try { text = String(r); } catch { text = "[unprintable result]"; } }
    send({ stdout: out, result: text.slice(0, 20000) }, () => process.exit(0));
  } catch (e) {
    send({ stdout: out, error: String(e && e.message || e).slice(0, 20000) }, () => process.exit(0));
  }
});
`;

let runnerPath: Promise<string> | null = null;
function runnerFile(): Promise<string> {
  runnerPath ??= (async () => {
    const dir = path.join(os.tmpdir(), "orbitmind-python");
    await mkdir(path.join(dir, "cache"), { recursive: true });
    const file = path.join(dir, "runner.mjs");
    await writeFile(file, RUNNER);
    return file;
  })();
  return runnerPath;
}

export interface PythonResult { stdout?: string; result?: string; error?: string }

export async function runPythonOnServer(code: string, timeoutSec: number, signal?: AbortSignal): Promise<PythonResult> {
  const dir = findPyodide();
  if (!dir) throw new Error("Pyodide is not installed on the server");
  const file = await runnerFile();
  const cache = path.join(path.dirname(file), "cache");
  const major = Number(process.versions.node.split(".")[0]);
  const permission = major >= 23 ? "--permission" : "--experimental-permission";
  const child = spawn(process.execPath, [
    permission,
    `--allow-fs-read=${dir}`,
    `--allow-fs-read=${path.dirname(file)}`,
    `--allow-fs-write=${cache}`,
    "--disallow-code-generation-from-strings",
    "--max-old-space-size=512",
    "--no-warnings",
    file,
  ], { stdio: ["ignore", "ignore", "pipe", "ipc"], env: { PATH: process.env.PATH ?? "" } });
  let stderr = "";
  child.stderr?.on("data", (d) => { if (stderr.length < 4000) stderr += String(d); });
  return new Promise<PythonResult>((resolve) => {
    let settled = false;
    const finish = (r: PythonResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (child.exitCode === null) child.kill("SIGKILL");
      resolve(r);
    };
    const timer = setTimeout(() => finish({ error: `Timed out after ${timeoutSec}s` }), Math.max(1, timeoutSec) * 1000 + 8_000);
    const onAbort = () => finish({ error: "Aborted" });
    signal?.addEventListener("abort", onAbort, { once: true });
    child.on("message", (m) => finish(m as PythonResult));
    child.on("exit", (codeNum) => finish({ error: `Python process exited (${codeNum ?? "killed"})${stderr ? `: ${stderr.trim().slice(0, 500)}` : ""}` }));
    child.on("error", (e) => finish({ error: e.message }));
    child.send({ code, dir, cache });
  });
}
