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

  it("a chat run survives the client leaving, can be re-attached and stopped", async () => {
    const { registerAdapter } = await import("../src/llm");
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    registerAdapter("mock-slow", () => ({
      id: "mock-slow",
      async chat(p, emit) {
        emit({ type: "text", text: "working" });
        await Promise.race([gate, new Promise((_, rej) => p.signal?.addEventListener("abort", () => rej(Object.assign(new Error("a"), { name: "AbortError" }))))]);
        emit({ type: "done" } as never);
      },
    }));
    const conv = await (await call("/api/conversations", { method: "POST", json: { title: "bg", model: "mock-slow:m" } })).json();
    const ac = new AbortController();
    const res = await call("/api/chat/stream", { method: "POST", json: { conversationId: conv.id, prompt: "hi" }, signal: ac.signal });
    expect(res.status).toBe(200);
    await new Promise((r) => setTimeout(r, 50));
    ac.abort(); // the tab goes away
    await res.body?.cancel().catch(() => {});
    await new Promise((r) => setTimeout(r, 50));
    const active = await (await call("/api/chat/active")).json();
    expect(active.some((a: { conversationId: string }) => a.conversationId === conv.id)).toBe(true);
    // A second turn on the same conversation is refused while it runs.
    expect((await call("/api/chat/stream", { method: "POST", json: { conversationId: conv.id, prompt: "again" } })).status).toBe(409);
    // Re-attach: gets the step in progress, then follows to the end.
    const again = call(`/api/chat/stream/${conv.id}`);
    await new Promise((r) => setTimeout(r, 50));
    release();
    const events = (await (await again).text()).split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)));
    expect(events[0].type).toBe("attached");
    expect(events.some((e) => e.type === "text" && e.delta === "working")).toBe(true);
    expect(events.at(-1).type).toBe("done");
    // Nothing running now.
    const idle = (await (await call(`/api/chat/stream/${conv.id}`)).text());
    expect(idle).toContain("idle");
  });

  it("stop aborts a run on the server", async () => {
    const { registerAdapter } = await import("../src/llm");
    registerAdapter("mock-hang", () => ({
      id: "mock-hang",
      async chat(p) {
        await new Promise((_, rej) => p.signal?.addEventListener("abort", () => rej(Object.assign(new Error("a"), { name: "AbortError" }))));
      },
    }));
    const conv = await (await call("/api/conversations", { method: "POST", json: { title: "stop", model: "mock-hang:m" } })).json();
    const res = call("/api/chat/stream", { method: "POST", json: { conversationId: conv.id, prompt: "hi" } });
    await new Promise((r) => setTimeout(r, 50));
    expect((await (await call(`/api/chat/stop/${conv.id}`, { method: "POST", json: {} })).json()).ok).toBe(true);
    const text = await (await res).text();
    expect(text).toContain("aborted");
    const msgs = await (await call(`/api/conversations/${conv.id}/messages`)).json();
    expect(msgs.at(-1).content).toContain("Stopped");
  });

  it("projects inherit the global mode by default, and picking a mode replaces a stored policy", async () => {
    const { policyFor } = await import("../src/agent");
    const { isUnattended } = await import("@orbitmind/shared");
    const project = await (await call("/api/projects", { method: "POST", json: { name: "inherits" } })).json();
    expect(project.defaultPermissionMode).toBe("inherit");
    // A rule policy saved through the API, then the picker sets a mode.
    expect((await call("/api/settings", { method: "PUT", json: { permission: { default: "deny", rules: [] } } })).status).toBe(200);
    expect((await call("/api/settings", { method: "PUT", json: { permissionMode: "root" } })).status).toBe(200);
    const { loadSettings } = await import("../src/llm/config");
    const s = await loadSettings();
    expect(s?.permission).toBeUndefined();
    const policy = policyFor({ mode: "inherit" }, null, { permission: project.permission, mode: project.defaultPermissionMode }, { permission: s?.permission, mode: s?.permissionMode });
    expect(isUnattended(policy)).toBe(true);
    // Agents accept a mode and a step budget.
    const agent = await (await call("/api/agents", { method: "POST", json: { name: "a", permissionMode: "root", maxSteps: 200 } })).json();
    expect(agent.permissionMode).toBe("root");
    expect(agent.maxSteps).toBe(200);
    expect((await call("/api/settings", { method: "PUT", json: { permissionMode: "ask", agent: { maxSteps: 80 } } })).status).toBe(200);
    expect((await loadSettings())?.agent?.maxSteps).toBe(80);
  });

  it("coordinates runs across server instances through the database", async () => {
    const { runRaw } = await import("../src/db/client");
    const conv = await (await call("/api/conversations", { method: "POST", json: { title: "multi", model: "mock-sse:m" } })).json();
    // Another instance owns a live run on this conversation.
    await runRaw(`INSERT INTO agent_runs (conversation_id, instance_id) VALUES ($1, 'other-instance')`, [conv.id]);
    expect((await call("/api/chat/stream", { method: "POST", json: { conversationId: conv.id, prompt: "hi" } })).status).toBe(409);
    const active = await (await call("/api/chat/active")).json();
    expect(active.find((a: { conversationId: string }) => a.conversationId === conv.id)?.local).toBe(false);
    // Stop is handed to the owner through the table.
    expect((await (await call(`/api/chat/stop/${conv.id}`, { method: "POST", json: {} })).json()).ok).toBe(true);
    const [row] = (await runRaw(`SELECT stop_requested FROM agent_runs WHERE conversation_id = $1`, [conv.id])) as Array<{ stop_requested: boolean }>;
    expect(row!.stop_requested).toBe(true);
    // Attaching from this instance follows the remote run until it ends.
    const follow = call(`/api/chat/stream/${conv.id}`);
    await new Promise((r) => setTimeout(r, 300));
    await runRaw(`DELETE FROM agent_runs WHERE conversation_id = $1`, [conv.id]);
    const events = (await (await follow).text()).split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)));
    expect(events[0]).toMatchObject({ type: "attached", remote: true });
    expect(events.at(-1).type).toBe("remote_end");
    // A dead instance's claim (no heartbeat) is taken over.
    await runRaw(`INSERT INTO agent_runs (conversation_id, instance_id, heartbeat_at) VALUES ($1, 'dead', now() - interval '5 minutes')`, [conv.id]);
    const res = await call("/api/chat/stream", { method: "POST", json: { conversationId: conv.id, prompt: "hi" } });
    expect(res.status).toBe(200);
    await res.text();
  }, 20_000);

  it("hides subagent conversations from the chat list", async () => {
    const { getDb } = await import("../src/db/client");
    const schema = await import("../src/db/schema");
    await getDb().insert(schema.conversations).values({ title: "Subagent: look something up", model: "" });
    const list = await (await call("/api/conversations")).json();
    expect(list.some((c: { title: string }) => c.title.startsWith("Subagent: "))).toBe(false);
  });

  it("gives every project its own folder, and lists files per project", async () => {
    const fs = await import("node:fs/promises");
    const project = await (await call("/api/projects", { method: "POST", json: { name: "Acme Site", filesRoot: "" } })).json();
    expect(project.filesRoot).toMatch(/^projects\/acme-site-[0-9a-f]{8}$/);
    await fs.stat(path.join(process.env.WORKSPACE_ROOT!, project.filesRoot)); // created
    const cjk = await (await call("/api/projects", { method: "POST", json: { name: "我的專案" } })).json();
    expect(cjk.filesRoot).toMatch(/^projects\/[0-9a-f]{8}$/);
    // A file the agent writes in a project chat goes into that folder.
    const conv = await (await call("/api/conversations", { method: "POST", json: { title: "f", projectId: project.id, permissionMode: "root" } })).json();
    const w = await (await call("/api/chat/run", { method: "POST", json: { conversationId: conv.id, tool: "file_write", input: { path: "notes.md", content: "hi" } } })).json();
    expect(w.ok).toBe(true);
    expect(await fs.readFile(path.join(process.env.WORKSPACE_ROOT!, project.filesRoot, "notes.md"), "utf8")).toBe("hi");
    const listed = await (await call(`/api/files?projectId=${project.id}`)).json();
    expect(listed.map((f: { name: string }) => f.name)).toContain("notes.md");
    const other = await (await call(`/api/files?projectId=${cjk.id}`)).json();
    expect(other.length).toBe(0);
    // Older projects without a folder are given one.
    const { runRaw } = await import("../src/db/client");
    const [old] = (await runRaw(`INSERT INTO projects (name, default_model) VALUES ('Legacy One', '') RETURNING id`)) as Array<{ id: string }>;
    await runRaw(`DELETE FROM _orbitmind_migrations WHERE id = '0016_project_folders'`);
    const { runMigrations } = await import("../src/db/migrate");
    await runMigrations();
    const fixed = await (await call(`/api/projects/${old!.id}`)).json();
    expect(fixed.filesRoot).toMatch(/^projects\/legacy-one-[0-9a-f]{8}$/);
  });

  it("returns only new messages with ?since, and a light conversation list", async () => {
    const conv = await (await call("/api/conversations", { method: "POST", json: { title: "since" } })).json();
    const a = await (await call(`/api/conversations/${conv.id}/messages`, { method: "POST", json: { role: "user", content: "first" } })).json();
    await new Promise((r) => setTimeout(r, 20));
    const b = await (await call(`/api/conversations/${conv.id}/messages`, { method: "POST", json: { role: "assistant", content: "second", parentId: a.id } })).json();
    const all = await (await call(`/api/conversations/${conv.id}/messages`)).json();
    expect(all.length).toBe(2);
    const newer = await (await call(`/api/conversations/${conv.id}/messages?since=${encodeURIComponent(b.createdAt)}`)).json();
    expect(newer.map((m: { id: string }) => m.id)).toEqual([b.id]);
    expect((await call(`/api/conversations/${conv.id}/messages?since=nope`)).status).toBe(400);
    const list = await (await call("/api/conversations")).json();
    const row = list.find((c: { id: string }) => c.id === conv.id);
    expect(row.title).toBe("since");
    expect(row).not.toHaveProperty("summary");
  });
});
