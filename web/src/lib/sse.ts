/* POST + Server-Sent Events reader (EventSource can't POST or send JSON). */
import { ApiError } from "./client";

export async function streamPost<E = unknown>(
  url: string,
  body: unknown,
  onEvent: (e: E) => void,
  signal?: AbortSignal,
): Promise<void> {
  return streamRequest(url, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }, onEvent, signal);
}

/** GET + Server-Sent Events (re-attaching to a run in progress). */
export async function streamGet<E = unknown>(url: string, onEvent: (e: E) => void, signal?: AbortSignal): Promise<void> {
  return streamRequest(url, { method: "GET" }, onEvent, signal);
}

async function streamRequest<E>(
  url: string,
  init: { method: string; body?: string; headers?: Record<string, string> },
  onEvent: (e: E) => void,
  signal?: AbortSignal,
): Promise<void> {
  const res = await fetch(url, {
    method: init.method,
    headers: { ...(init.headers ?? {}), accept: "text/event-stream" },
    credentials: "same-origin",
    body: init.body,
    signal,
  });
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try { msg = (await res.json()).error ?? msg; } catch {}
    throw new ApiError(res.status, msg);
  }
  if (!res.body) return;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const flush = (block: string) => {
    const data = block
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).replace(/^ /, ""))
      .join("\n");
    if (!data) return;
    try { onEvent(JSON.parse(data) as E); } catch { /* ignore malformed */ }
  };
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
    let idx;
    while ((idx = buf.indexOf("\n\n")) >= 0) {
      flush(buf.slice(0, idx));
      buf = buf.slice(idx + 2);
    }
  }
  if (buf.trim()) flush(buf);
}
