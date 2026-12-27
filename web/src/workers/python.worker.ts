/// <reference lib="webworker" />
/* Runs Python with Pyodide in a dedicated worker (no DOM access). The page
 * terminates the worker on timeout, so runaway code can't hang the app. */

const PYODIDE_VERSION = "0.27.2";
const INDEX_URL = `https://cdn.jsdelivr.net/pyodide/v${PYODIDE_VERSION}/full/`;

type Pyodide = {
  runPythonAsync(code: string): Promise<unknown>;
  loadPackagesFromImports(code: string): Promise<void>;
  setStdout(o: { batched: (s: string) => void }): void;
  setStderr(o: { batched: (s: string) => void }): void;
};

let ready: Promise<Pyodide> | null = null;

function load(): Promise<Pyodide> {
  ready ??= (async () => {
    const mod = (await import(/* @vite-ignore */ `${INDEX_URL}pyodide.mjs`)) as { loadPyodide: (o: { indexURL: string }) => Promise<Pyodide> };
    return mod.loadPyodide({ indexURL: INDEX_URL });
  })();
  return ready;
}

self.onmessage = async (ev: MessageEvent<{ id: string; code: string }>) => {
  const { id, code } = ev.data;
  let stdout = "";
  const MAX = 100_000;
  const append = (s: string) => { if (stdout.length < MAX) stdout += s + "\n"; };
  try {
    const py = await load();
    py.setStdout({ batched: append });
    py.setStderr({ batched: append });
    await py.loadPackagesFromImports(code);
    const result = await py.runPythonAsync(code);
    let text = "";
    if (result !== undefined && result !== null) {
      try { text = String(result); } catch { text = "[unprintable result]"; }
    }
    (self as unknown as Worker).postMessage({ id, stdout: stdout.slice(0, MAX), result: text.slice(0, 20_000) });
  } catch (e) {
    (self as unknown as Worker).postMessage({ id, stdout: stdout.slice(0, MAX), error: String((e as Error)?.message ?? e).slice(0, 20_000) });
  }
};
