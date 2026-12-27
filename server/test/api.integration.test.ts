import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// In-memory object storage so backup/restore runs without S3.
const objects = new Map<string, Uint8Array>();
vi.mock("../src/storage", async (orig) => {
  const real = await orig<typeof import("../src/storage")>();
  return {
    ...real,
    putObject: async (key: string, body: Uint8Array) => { objects.set(key, body); },
    getObject: async (key: string) => {
      const v = objects.get(key);
      if (!v) throw new Error("S3 GET failed: 404");
      return v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength);
    },
  };
});

const hasDb = !!process.env.DATABASE_URL;

describe.skipIf(!hasDb)("HTTP API (auth, permissions, approvals, schedules, backup)", () => {
  let app: { request: (p: string, init?: RequestInit) => Promise<Response> };
  let cookie = "";
  const PASSWORD = "correct horse battery";

  const call = (p: string, init: RequestInit & { json?: unknown } = {}) => {
    const headers = new Headers(init.headers);
    if (cookie) headers.set("cookie", cookie);
    if (init.json !== undefined) headers.set("content-type", "application/json");
    return app.request(`http://localhost${p}`, {
      ...init,
      headers,
      body: init.json !== undefined ? JSON.stringify(init.json) : init.body,
    });
  };

  beforeAll(async () => {
    process.env.SESSION_SECRET = "s".repeat(40);
    process.env.ENCRYPTION_KEY = "e".repeat(64);
    process.env.WORKSPACE_ROOT = await mkdtemp(path.join(os.tmpdir(), "om-api-"));
    const { runMigrations } = await import("../src/db/migrate");
    const { runRaw } = await import("../src/db/client");
    await runMigrations();
    for (const t of ["settings", "approvals", "schedules", "tasks", "agents", "conversations", "files", "file_versions", "backups"]) {
      await runRaw(`DELETE FROM ${t}`);
    }
    const { createApp } = await import("../src/app");
    app = createApp() as never;
  });

  afterAll(async () => {
    const { closeDb } = await import("../src/db/client");
    await closeDb();
  });

  it("rejects unauthenticated access to every protected route", async () => {
    for (const p of ["/api/settings", "/api/vault", "/api/backups", "/api/conversations"]) {
      expect((await call(p)).status).toBe(401);
    }
    expect((await call("/api/chat/run", { method: "POST", json: { conversationId: crypto.randomUUID(), tool: "file_write" } })).status).toBe(401);
    expect((await call("/api/health")).status).toBe(200);
  });

  it("sets up once, then logs in; settings never expose ownerAuth", async () => {
    const res = await call("/api/auth/setup", { method: "POST", json: { password: PASSWORD } });
    expect(res.status).toBe(200);
    cookie = (res.headers.get("set-cookie") ?? "").split(";")[0]!;
    expect((await call("/api/auth/setup", { method: "POST", json: { password: PASSWORD } })).status).toBe(409);

    const s = await (await call("/api/settings")).json();
    expect(s).not.toHaveProperty("ownerAuth");

    // A PUT cannot overwrite the owner password hash.
    expect((await call("/api/settings", { method: "PUT", json: { ownerAuth: { hash: "x" } } })).status).toBe(422);
    expect((await call("/api/settings", { method: "PUT", json: { defaultModel: "", permissionMode: "ask" } })).status).toBe(200);

    const saved = cookie;
    cookie = "";
    expect((await call("/api/auth/login", { method: "POST", json: { password: "wrong password" } })).status).toBe(401);
    const ok = await call("/api/auth/login", { method: "POST", json: { password: PASSWORD } });
    expect(ok.status).toBe(200);
    cookie = saved;
    expect((await (await call("/api/auth/status")).json())).toEqual({ setup: true, authed: true });
  });

  it("rejects cross-origin state changes", async () => {
    const res = await call("/api/projects", { method: "POST", json: { name: "x" }, headers: { origin: "https://evil.example" } });
    expect(res.status).toBe(403);
  });

  it("accepts same-site requests behind a reverse proxy", async () => {
    // The server sees http://localhost (internal); the browser is on https://orbit.example.com.
    const viaHost = await call("/api/projects", { method: "POST", json: { name: "proxy-a" }, headers: { origin: "https://orbit.example.com", host: "orbit.example.com" } });
    expect(viaHost.status).toBe(200);
    const viaForwarded = await call("/api/projects", { method: "POST", json: { name: "proxy-b" }, headers: { origin: "https://orbit.example.com", "x-forwarded-host": "orbit.example.com" } });
    expect(viaForwarded.status).toBe(200);
    const evil = await call("/api/projects", { method: "POST", json: { name: "x" }, headers: { origin: "https://evil.example", "x-forwarded-host": "orbit.example.com" } });
    expect(evil.status).toBe(403);
  });

  it("validates request bodies (no mass assignment)", async () => {
    const res = await call("/api/projects", { method: "POST", json: { name: "p", id: "00000000-0000-0000-0000-000000000000", bogus: 1 } });
    expect(res.status).toBe(200);
    const p = await res.json();
    expect(p.id).not.toBe("00000000-0000-0000-0000-000000000000");
    expect((await call("/api/agents", { method: "POST", json: { name: "a", projectId: "" } })).status).toBe(200);
  });

  it("gates writes behind an approval the owner must answer", async () => {
    const conv = await (await call("/api/conversations", { method: "POST", json: { title: "t" } })).json();
    // Caller-supplied permissionMode is ignored; global policy is "ask".
    const pending = call("/api/chat/run", {
      method: "POST",
      json: { conversationId: conv.id, tool: "file_write", input: { path: "a.txt", content: "v1" }, permissionMode: "auto" },
    });
    let approvals: Array<{ id: string; toolName: string }> = [];
    for (let i = 0; i < 40 && approvals.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 100));
      approvals = await (await call("/api/approvals")).json();
    }
    expect(approvals[0]?.toolName).toBe("file_write");
    expect((await call(`/api/approvals/${approvals[0]!.id}/answer`, { method: "POST", json: { decision: "approved" } })).status).toBe(200);
    const result = await (await pending).json();
    expect(result).toMatchObject({ ok: true, output: "Wrote a.txt" });

    // Second write keeps a version of the first.
    const second = call("/api/chat/run", { method: "POST", json: { conversationId: conv.id, tool: "file_write", input: { path: "a.txt", content: "v2" } } });
    let ap2: Array<{ id: string }> = [];
    for (let i = 0; i < 40 && ap2.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 100));
      ap2 = await (await call("/api/approvals")).json();
    }
    await call(`/api/approvals/${ap2[0]!.id}/answer`, { method: "POST", json: { decision: "approved" } });
    await second;
    const files = await (await call("/api/files")).json();
    const f = files.find((x: { name: string }) => x.name === "a.txt");
    const versions = await (await call(`/api/files/${f.id}/versions`)).json();
    expect(versions.length).toBe(1);

    // A denied approval refuses the call.
    const denied = call("/api/chat/run", { method: "POST", json: { conversationId: conv.id, tool: "file_delete", input: { path: "a.txt" } } });
    let ap3: Array<{ id: string }> = [];
    for (let i = 0; i < 40 && ap3.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 100));
      ap3 = await (await call("/api/approvals")).json();
    }
    await call(`/api/approvals/${ap3[0]!.id}/answer`, { method: "POST", json: { decision: "denied" } });
    expect((await (await denied).json()).ok).toBe(false);
  }, 30_000);

  it("computes next_run on create and claims due schedules exactly once", async () => {
    const bad = await call("/api/schedules", { method: "POST", json: { name: "x", type: "cron", spec: "61 * * * *" } });
    expect(bad.status).toBe(422);
    const res = await call("/api/schedules", { method: "POST", json: { name: "w", type: "weekly", spec: "1 09:00", timezone: "Asia/Taipei" } });
    const s = await res.json();
    expect(s.nextRun).toBeTruthy();

    const { runRaw } = await import("../src/db/client");
    await runRaw(`UPDATE schedules SET next_run = now() - interval '1 minute' WHERE id = $1`, [s.id]);
    const { schedulerTick } = await import("../src/scheduler");
    const [a, b] = await Promise.all([schedulerTick(), schedulerTick()]);
    expect(a + b).toBe(1);
  });

  it("vault refuses secrets without a domain binding", async () => {
    expect((await call("/api/vault", { method: "POST", json: { name: "k", value: "v", allowedDomains: [] } })).status).toBe(422);
    expect((await call("/api/vault", { method: "POST", json: { name: "k", value: "secret-value", allowedDomains: ["api.example.com"] } })).status).toBe(200);
    const list = await (await call("/api/vault")).json();
    expect(JSON.stringify(list)).not.toContain("secret-value");
  });

  it("backs up and restores every table without locking the owner out", async () => {
    const b = await (await call("/api/backups", { method: "POST" })).json();
    expect(b.key).toMatch(/^backups\//);
    await call("/api/projects", { method: "POST", json: { name: "after-backup" } });
    const r = await call("/api/backups/restore", { method: "POST", json: { storageKey: b.key } });
    expect(r.status).toBe(200);
    const projects = await (await call("/api/projects")).json();
    expect(projects.some((p: { name: string }) => p.name === "after-backup")).toBe(false);
    expect((await call("/api/settings")).status).toBe(200); // still logged in
    expect((await call("/api/backups/restore", { method: "POST", json: { storageKey: "backups/../../etc" } })).status).toBe(404);
  });

  it("MCP toolboxes expose only their tools to bearer-token clients", async () => {
    const res = await call("/api/mcp-toolboxes", { method: "POST", json: { name: "readonly", toolNames: ["todo", "kb_search"] } });
    expect(res.status).toBe(200);
    const tb = await res.json();
    const saved = cookie;
    cookie = "";
    const rpc = (token: string) => call(tb.path, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      json: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    });
    expect((await rpc("wrong-token-wrong-token-wrong")).status).toBe(401);
    const ok = await rpc(tb.token);
    expect(ok.status).toBe(200);
    const names = (await ok.json()).result.tools.map((t: { name: string }) => t.name).sort();
    expect(names).toEqual(["kb_search", "todo"]);
    // The token does not unlock anything else.
    expect((await call("/api/settings", { headers: { authorization: `Bearer ${tb.token}` } })).status).toBe(401);
    cookie = saved;
    const list = await (await call("/api/mcp-toolboxes")).json();
    expect(JSON.stringify(list)).not.toContain(tb.token);
  });

  it("streams a chat turn over SSE", async () => {
    const { registerAdapter } = await import("../src/llm");
    registerAdapter("mock-sse", () => ({
      id: "mock-sse",
      async chat(_p, emit) {
        emit({ type: "text", text: "Hel" });
        emit({ type: "text", text: "lo" });
        emit({ type: "done" } as never);
      },
    }));
    const conv = await (await call("/api/conversations", { method: "POST", json: { title: "sse", model: "mock-sse:m" } })).json();
    const res = await call("/api/chat/stream", { method: "POST", json: { conversationId: conv.id, prompt: "hi" } });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const text = await res.text();
    const events = text.split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)));
    expect(events.filter((e) => e.type === "text").map((e) => e.delta).join("")).toBe("Hello");
    expect(events.at(-1).type).toBe("done");
    const msgs = await (await call(`/api/conversations/${conv.id}/messages`)).json();
    expect(msgs.map((m: { role: string }) => m.role)).toEqual(["user", "assistant"]);
  });
});
