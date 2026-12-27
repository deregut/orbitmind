/* Browser-side Python (Pyodide in a worker) for the agent's code_run tool. */
import { api } from "./client";

interface Job { id: string; kind: string; payload?: { code?: string; timeoutSec?: number } }
export interface PyResult { stdout: string; result?: string; error?: string }

let worker: Worker | null = null;
function getWorker(): Worker {
  worker ??= new Worker(new URL("../workers/python.worker.ts", import.meta.url), { type: "module" });
  return worker;
}

export function runPython(code: string, timeoutSec = 30): Promise<PyResult> {
  return new Promise((resolve) => {
    const w = getWorker();
    const id = Math.random().toString(36).slice(2);
    // The first run also downloads Pyodide, so allow extra time.
    const timer = setTimeout(() => {
      w.terminate();
      worker = null;
      resolve({ stdout: "", error: `Timed out after ${timeoutSec}s` });
    }, (timeoutSec + 60) * 1000);
    const onMsg = (ev: MessageEvent<PyResult & { id: string }>) => {
      if (ev.data.id !== id) return;
      clearTimeout(timer);
      w.removeEventListener("message", onMsg);
      const { id: _id, ...rest } = ev.data;
      resolve(rest);
    };
    w.addEventListener("message", onMsg);
    w.postMessage({ id, code });
  });
}

/**
 * Poll for Python jobs the agent queued and run them (one tab at a time).
 * Every poll is a database query on the server, so poll every 5 s (a job
 * waits at most that long for a tab to pick it up) and not at all while
 * the tab is hidden — a background tab cannot run Pyodide usefully
 * anyway. Returning to the tab polls immediately.
 */
export function startPythonRunner(): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const running = new Set<string>();
  const tick = async () => {
    if (stopped) return;
    if (document.hidden) return; // visibilitychange re-arms below
    try {
      const jobs = await api.get<Job[]>("/api/approvals?kind=client_exec");
      for (const job of jobs) {
        if (running.has(job.id)) continue;
        running.add(job.id);
        const exec = async () => {
          const out = await runPython(job.payload?.code ?? "", job.payload?.timeoutSec ?? 30);
          await api.post(`/api/approvals/${job.id}/respond`, { response: out }).catch(() => {});
        };
        const locks = (navigator as Navigator & { locks?: LockManager }).locks;
        if (locks) {
          void locks.request(`orbitmind-py-${job.id}`, { ifAvailable: true }, async (lock) => { if (lock) await exec(); });
        } else {
          void exec();
        }
      }
    } catch { /* offline / signed out */ }
    if (!stopped && !document.hidden) timer = setTimeout(tick, 5000);
  };
  const onVisible = () => {
    if (stopped || document.hidden) return;
    if (timer) clearTimeout(timer);
    void tick();
  };
  document.addEventListener("visibilitychange", onVisible);
  void tick();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    document.removeEventListener("visibilitychange", onVisible);
  };
}
