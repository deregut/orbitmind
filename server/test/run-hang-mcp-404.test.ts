import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { openaiAdapter } from "../src/llm/openai";
import { embedTexts } from "../src/llm/embeddings";
import { MissingProviderKeyError, resolveProvider } from "../src/llm/config";
import { createMCPClient } from "../src/mcp/client";
import { LLMIdleTimeoutError } from "../src/llm/adapters";
import { isRetryableLLMError } from "../src/agent";
import type { LLMChunk } from "../src/llm";

// Regression tests for the "thinking forever / run never released" hang and
// the MCP-add 404. All network peers are real local HTTP servers that stall
// or 404 the way the failing providers did.
process.env.ALLOW_PRIVATE_NETWORK = "true";

const hasDb = !!process.env.DATABASE_URL;

let server: Server;
let base = "";
/** Paths the mock was hit on, in order. */
let hits: string[] = [];

function rpcResult(id: unknown, result: unknown) {
  return JSON.stringify({ jsonrpc: "2.0", id, result });
}

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const url = req.url ?? "";
      hits.push(`${req.method} ${url}`);
      if (url.startsWith("/stall/chat/completions")) {
        // Headers + one reasoning chunk, then silence forever.
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "thinking…" } }] })}\n\n`);
        return;
      }
      if (url.startsWith("/noheaders/chat/completions")) return; // never respond
      if (url.startsWith("/errstall/chat/completions")) {
        res.writeHead(500, { "content-type": "text/plain" });
        res.write("partial error");
        return; // error body stalls
      }
      if (url.startsWith("/ok/chat/completions")) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Hel" } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "lo" }, finish_reason: "stop" }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 2 } })}\n\n`);
        res.end("data: [DONE]\n\n");
        return;
      }
      if (url.startsWith("/embedstall/")) return; // embedding endpoint stalls
      if (url === "/mcp" && req.method === "DELETE") return; // close() stalls
      if (url === "/mcp") {
        const msg = JSON.parse(body || "{}") as { id?: number; method?: string };
        if (msg.method === "initialize") {
          res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "s1" });
          res.end(rpcResult(msg.id, { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "mock", version: "1" } }));
        } else if (msg.method === "tools/list") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(rpcResult(msg.id, { tools: [{ name: "echo", description: "echo", inputSchema: { type: "object" } }] }));
        } else {
          res.writeHead(202);
          res.end();
        }
        return;
      }
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(() => new Promise<void>((r) => { server.closeAllConnections?.(); server.close(() => r()); }));
afterEach(() => { hits = []; delete process.env.LLM_IDLE_TIMEOUT_MS; });

const chat = (path: string, signal?: AbortSignal) => {
  const chunks: LLMChunk[] = [];
  const p = openaiAdapter({ baseUrl: `${base}${path}`, apiKey: "k" })
    .chat({ model: "m", messages: [{ role: "user", content: "hi" }], signal }, (c) => chunks.push(c));
  return { p, chunks };
};

describe("LLM streaming idle timeout", () => {
  it("aborts a stream that stalls after the first chunk, with a clear error", async () => {
    process.env.LLM_IDLE_TIMEOUT_MS = "300";
    const t0 = Date.now();
    const { p, chunks } = chat("/stall");
    await expect(p).rejects.toThrow(/sent no data for 0\.3s \(idle timeout\)/);
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(chunks.some((c) => c.type === "reasoning")).toBe(true);
  });

  it("aborts when response headers never arrive (connect stall)", async () => {
    process.env.LLM_IDLE_TIMEOUT_MS = "300";
    const t0 = Date.now();
    await expect(chat("/noheaders").p).rejects.toThrow(/idle timeout/);
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  it("bounds reading a stalled error body", async () => {
    process.env.LLM_IDLE_TIMEOUT_MS = "300";
    const t0 = Date.now();
    await expect(chat("/errstall").p).rejects.toThrow(/OpenAI 500/);
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  it("idle timeouts are not retried by the agent loop", () => {
    expect(isRetryableLLMError(new LLMIdleTimeoutError("OpenAI", 120_000))).toBe(false);
  });

  it("a normal stream still completes in full", async () => {
    process.env.LLM_IDLE_TIMEOUT_MS = "5000";
    const { p, chunks } = chat("/ok");
    await p;
    expect(chunks.filter((c) => c.type === "text").map((c) => c.text).join("")).toBe("Hello");
    expect(chunks.find((c) => c.type === "done")?.finishReason).toBe("stop");
  });

  it("run stop still aborts a stalled stream immediately", async () => {
    process.env.LLM_IDLE_TIMEOUT_MS = "60000";
    const ctrl = new AbortController();
    const t0 = Date.now();
    const { p } = chat("/stall", ctrl.signal);
    setTimeout(() => ctrl.abort(), 100);
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
    expect(Date.now() - t0).toBeLessThan(3000);
  });
});

describe("embedding stall", () => {
  it("legacy embedTexts is released by the caller's signal", async () => {
    const ctrl = new AbortController();
    const t0 = Date.now();
    const p = embedTexts(
      { id: "custom", baseUrl: `${base}/embedstall`, embeddingModel: "e" } as never,
      "k",
      ["hello"],
      ctrl.signal,
    );
    setTimeout(() => ctrl.abort(), 100);
    await expect(p).rejects.toThrow();
    expect(Date.now() - t0).toBeLessThan(3000);
  });
});

describe("missing provider key", () => {
  it("error names the secret, the host, and where to fix it", () => {
    const e = new MissingProviderKeyError("my-key", "api.example.com");
    expect(e.message).toContain('"my-key"');
    expect(e.message).toContain('"api.example.com"');
    expect(e.message).toContain("Settings");
  });

  it.skipIf(!hasDb)("resolveProvider throws instead of returning an empty key", async () => {
    const { runMigrations } = await import("../src/db/migrate");
    await runMigrations();
    const settings = {
      models: [{ id: "p1", enabled: true, baseUrl: "https://api.example.com/v1", keyRef: "no-such-secret-xyz" }],
    } as never;
    await expect(resolveProvider("p1", settings)).rejects.toBeInstanceOf(MissingProviderKeyError);
  });
});

describe("MCP http 404 handling", () => {
  const conn = (url: string) => ({ id: "t", name: "t", transport: "http" as const, url, enabled: true, tools: [] });

  it("retries with /mcp appended when the base URL 404s, and reports the effective URL", async () => {
    const client = createMCPClient(conn(base), { timeoutMs: 2000 });
    const tools = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["echo"]);
    expect(client.effectiveUrl()).toBe(`${base}/mcp`);
    expect(hits[0]).toBe("POST /");
    await client.close();
  });

  it("a wrong path fails with a hint naming both tried URLs", async () => {
    const client = createMCPClient(conn(`${base}/nope`));
    await expect(client.listTools()).rejects.toThrow(/\/nope\/mcp/);
    await expect(client.listTools()).rejects.toThrow(/Hint:.*\/mcp/);
  });

  it("a 404 at /mcp itself is not retried and still hints", async () => {
    const client = createMCPClient(conn(`${base}/gone/mcp`));
    await expect(client.listTools()).rejects.toThrow(/Hint:/);
    expect(hits.filter((h) => h.includes("/gone/mcp/mcp"))).toEqual([]);
  });

  it("close() does not hang on a stalled DELETE", async () => {
    const client = createMCPClient(conn(`${base}/mcp`), { timeoutMs: 300 });
    await client.listTools();
    const t0 = Date.now();
    await client.close();
    expect(Date.now() - t0).toBeLessThan(3000);
  });
});

// Run-layer behaviour needs the agent_runs table; skipped without a DB
// (same convention as the other integration tests).
describe.skipIf(!hasDb)("run release / watchdog / reclaim", () => {
  it("a stalled LLM stream errors, releases the run, and the conversation can run again", async () => {
    const { runMigrations } = await import("../src/db/migrate");
    await runMigrations();
    const { startRun, getRun } = await import("../src/runs");
    process.env.LLM_IDLE_TIMEOUT_MS = "300";
    const conv = randomUUID();
    const events: Array<{ type?: string; message?: string }> = [];
    const run = await startRun(conv, async (signal, emit) => {
      await openaiAdapter({ baseUrl: `${base}/stall`, apiKey: "k" })
        .chat({ model: "m", messages: [{ role: "user", content: "hi" }], signal }, (c) => emit(c));
    });
    expect(run).not.toBeNull();
    run!.listeners.add((e) => events.push(e as { type?: string }));
    await run!.done;
    expect(events.some((e) => e.type === "error" && /idle timeout/.test(e.message ?? ""))).toBe(true);
    expect(getRun(conv)).toBeUndefined();
    // Same conversation accepts a new run immediately.
    const again = await startRun(conv, async (_signal, emit) => { emit({ type: "text", delta: "ok" }); });
    expect(again).not.toBeNull();
    await again!.done;
    expect(getRun(conv)).toBeUndefined();
  });

  it("watchdog aborts a no-progress run but not one freshly waiting on an interaction", async () => {
    const { startRun, getRun, checkRunWatchdogs } = await import("../src/runs");
    process.env.RUN_WATCHDOG_MS = "1000";
    try {
      const conv = randomUUID();
      let release!: () => void;
      const run = await startRun(conv, async (signal, emit) => {
        emit({ type: "interaction", interaction: { id: "i1", toolName: "ask_user" } });
        await new Promise<void>((resolve) => {
          release = resolve;
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
      });
      expect(run).not.toBeNull();
      // Idle past the watchdog threshold, but the interaction is fresh
      // (approval/question waits are capped at 10 min < watchdog default).
      expect(checkRunWatchdogs(Date.now() + 60_000)).toEqual([]);
      expect(run!.controller.signal.aborted).toBe(false);
      // Long past both: the watchdog fires.
      expect(checkRunWatchdogs(Date.now() + 20 * 60_000)).toEqual([conv]);
      expect(run!.controller.signal.aborted).toBe(true);
      await run!.done;
      expect(getRun(conv)).toBeUndefined();
      release?.();
    } finally {
      delete process.env.RUN_WATCHDOG_MS;
    }
  });

  it("an aborted run whose work never settles is reclaimed", async () => {
    const { startRun, getRun, stopRun } = await import("../src/runs");
    process.env.RUN_ABORT_GRACE_MS = "10";
    try {
      const conv = randomUUID();
      const run = await startRun(conv, async () => { await new Promise(() => {}); });
      expect(run).not.toBeNull();
      await stopRun(conv);
      expect(getRun(conv)).toBe(run); // still within the grace period
      await new Promise((r) => setTimeout(r, 30));
      expect(getRun(conv)).toBeUndefined(); // reclaimed
      const again = await startRun(conv, async () => {});
      expect(again).not.toBeNull();
      await again!.done;
    } finally {
      delete process.env.RUN_ABORT_GRACE_MS;
    }
  });
});
