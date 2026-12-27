import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer, type Server } from "node:http";
import { fetchWithRedirectPolicy, isSecretHeader, stripSecretHeaders } from "../src/ssrf";
import { providerFetch } from "../src/providers/http";
import { serviceHostFor, SettingsPatch, ProjectCreate } from "../src/app";
import { validateBackupDump } from "../src/backup";
import { buildHybridQuery } from "../src/db/hybrid";
import { clampStaleTaskMinutes } from "../src/scheduler";
import { formatTodoPreamble } from "../src/agent";

/**
 * Regression tests for the PR #6 review fixes: redirect credential
 * stripping (real local servers), per-kind service hosts, finite
 * pricing, kbConfig/files validation, backup dump validation,
 * project-only hybrid scope, stale-task floor, todo read-back format.
 */

// ---------- redirect policy (two real local servers) ----------

describe("fetchWithRedirectPolicy", () => {
  let a: Server;
  let b: Server;
  let aBase = "";
  let bBase = "";
  const savedAllowPrivate = process.env.ALLOW_PRIVATE_NETWORK;

  const echo = (req: import("node:http").IncomingMessage, body: string) =>
    JSON.stringify({ method: req.method, headers: req.headers, body });

  beforeAll(async () => {
    b = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(echo(req, body));
      });
    });
    // "localhost" vs "127.0.0.1": different hostnames (cross-host for the
    // redirect policy) on the same loopback interface.
    await new Promise<void>((r) => b.listen(0, "127.0.0.1", r));
    bBase = `http://localhost:${(b.address() as { port: number }).port}`;

    a = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        const url = req.url ?? "/";
        if (url === "/same") { res.writeHead(302, { location: "/target" }); return res.end(); }
        if (url === "/cross") { res.writeHead(307, { location: `${bBase}/target` }); return res.end(); }
        if (url === "/loop") { res.writeHead(302, { location: "/loop" }); return res.end(); }
        if (url === "/post302") { res.writeHead(302, { location: "/target" }); return res.end(); }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(echo(req, body));
      });
    });
    await new Promise<void>((r) => a.listen(0, "127.0.0.1", r));
    aBase = `http://127.0.0.1:${(a.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    if (savedAllowPrivate === undefined) delete process.env.ALLOW_PRIVATE_NETWORK;
    else process.env.ALLOW_PRIVATE_NETWORK = savedAllowPrivate;
    await Promise.all([
      new Promise<void>((r) => a.close(() => r())),
      new Promise<void>((r) => b.close(() => r())),
    ]);
  });

  const secretHeaders = {
    authorization: "Bearer sekrit",
    "x-api-key": "sekrit",
    "x-goog-api-key": "sekrit",
    "api-key": "sekrit",
    cookie: "session=sekrit",
    "x-custom-token": "sekrit",
    "x-respond-with": "no-content",
  };

  it("same-host redirect keeps credential headers", async () => {
    const res = await fetchWithRedirectPolicy(`${aBase}/same`, { headers: secretHeaders });
    const seen = await res.json() as { headers: Record<string, string> };
    expect(seen.headers["x-api-key"]).toBe("sekrit");
    expect(seen.headers.authorization).toBe("Bearer sekrit");
  });

  it("cross-host redirect strips every credential header, keeps the rest and the body", async () => {
    process.env.ALLOW_PRIVATE_NETWORK = "true"; // let the SSRF guard pass localhost
    const res = await fetchWithRedirectPolicy(`${aBase}/cross`, {
      method: "POST",
      headers: { ...secretHeaders, "content-type": "application/json" },
      body: JSON.stringify({ hello: "world" }),
    });
    const seen = await res.json() as { method: string; headers: Record<string, string>; body: string };
    expect(seen.method).toBe("POST"); // 307 preserves method + body
    expect(seen.body).toBe(JSON.stringify({ hello: "world" }));
    for (const h of ["authorization", "x-api-key", "x-goog-api-key", "api-key", "cookie", "x-custom-token"]) {
      expect(seen.headers[h], h).toBeUndefined();
    }
    expect(seen.headers["x-respond-with"]).toBe("no-content");
    expect(seen.headers["content-type"]).toBe("application/json");
  });

  it("providerFetch applies the same policy", async () => {
    process.env.ALLOW_PRIVATE_NETWORK = "true";
    const seen = await providerFetch("Test", `${aBase}/cross`, {
      method: "POST",
      headers: { ...secretHeaders, "content-type": "application/json" },
      body: "{}",
    }) as { headers: Record<string, string> };
    expect(seen.headers["x-api-key"]).toBeUndefined();
    expect(seen.headers.authorization).toBeUndefined();
  });

  it("cross-host redirect into the internal network is refused", async () => {
    delete process.env.ALLOW_PRIVATE_NETWORK;
    await expect(fetchWithRedirectPolicy(`${aBase}/cross`, { headers: secretHeaders }))
      .rejects.toThrow(/Refusing cross-host redirect/);
  });

  it("302 turns POST into GET without a body", async () => {
    const res = await fetchWithRedirectPolicy(`${aBase}/post302`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    const seen = await res.json() as { method: string; body: string };
    expect(seen.method).toBe("GET");
    expect(seen.body).toBe("");
  });

  it("redirect loops hit the hop cap", async () => {
    await expect(fetchWithRedirectPolicy(`${aBase}/loop`, { maxRedirects: 3 }))
      .rejects.toThrow(/Too many redirects/);
  });

  it("isSecretHeader / stripSecretHeaders classify credential headers", () => {
    for (const h of ["authorization", "X-Api-Key", "x-goog-api-key", "api-key", "cookie", "x-auth-token", "x-my-secret"]) {
      expect(isSecretHeader(h), h).toBe(true);
    }
    for (const h of ["content-type", "accept", "anthropic-version", "x-respond-with"]) {
      expect(isSecretHeader(h), h).toBe(false);
    }
    const stripped = stripSecretHeaders(new Headers({ authorization: "x", accept: "application/json" }));
    expect(stripped.get("authorization")).toBeNull();
    expect(stripped.get("accept")).toBe("application/json");
  });
});

// ---------- service hosts ----------

describe("serviceHostFor", () => {
  it("binds Jina search to s.jina.ai and embedding/rerank to api.jina.ai", () => {
    expect(serviceHostFor("search", "jina")).toBe("s.jina.ai");
    expect(serviceHostFor("embedding", "jina")).toBe("api.jina.ai");
    expect(serviceHostFor("rerank", "jina")).toBe("api.jina.ai");
    expect(serviceHostFor("search", "tavily")).toBe("api.tavily.com");
    expect(serviceHostFor("image", "openai")).toBe("api.openai.com");
    expect(serviceHostFor("search", "duckduckgo")).toBe("");
  });
});

// ---------- settings / project validation ----------

describe("SettingsPatch pricing and files", () => {
  const provider = { id: "p", label: "P", enabled: true };
  it("rejects non-finite and negative pricing", () => {
    for (const pricing of [
      { input: Infinity, output: 1 },
      { input: 1, output: -Infinity },
      { input: -1, output: 1 },
      { input: Number.NaN, output: 1 },
    ]) {
      expect(SettingsPatch.safeParse({ models: [{ ...provider, pricing }] }).success).toBe(false);
    }
    expect(SettingsPatch.safeParse({ models: [{ ...provider, pricing: { input: 0, output: 2.5 } }] }).success).toBe(true);
  });

  it("rejects non-finite spend caps", () => {
    expect(SettingsPatch.safeParse({ spendCap: { daily: Infinity, monthly: 0 } }).success).toBe(false);
    expect(SettingsPatch.safeParse({ spendCap: { daily: 1, monthly: 10 } }).success).toBe(true);
  });

  it("accepts files:{} (trashDays optional, matching the shared type)", () => {
    expect(SettingsPatch.safeParse({ files: {} }).success).toBe(true);
    expect(SettingsPatch.safeParse({ files: { trashDays: 7 } }).success).toBe(true);
    expect(SettingsPatch.safeParse({ files: { trashDays: 366 } }).success).toBe(false);
  });
});

describe("ProjectCreate kbConfig", () => {
  it("accepts a well-typed kbConfig and null", () => {
    expect(ProjectCreate.safeParse({ name: "x", kbConfig: { enabled: true, global: false, topK: 6 } }).success).toBe(true);
    expect(ProjectCreate.safeParse({ name: "x", kbConfig: null }).success).toBe(true);
    expect(ProjectCreate.safeParse({ name: "x" }).success).toBe(true);
  });
  it("rejects mistyped kbConfig fields", () => {
    for (const kbConfig of [
      { enabled: "yes" },
      { global: "false" },
      { topK: 0 },
      { topK: 51 },
      { topK: 1.5 },
      { topK: "6" },
      { chunkSize: 10 },
      { rerankerProvider: "bogus" },
    ]) {
      expect(ProjectCreate.safeParse({ name: "x", kbConfig }).success, JSON.stringify(kbConfig)).toBe(false);
    }
  });
});

// ---------- backup dump validation ----------

describe("validateBackupDump", () => {
  const TABLES = [
    "settings", "projects", "conversations", "todos", "messages", "files",
    "file_versions", "kb_documents", "kb_chunks", "memories", "skills",
    "mcp_connections", "mcp_server_toolboxes", "agents", "tasks",
    "group_chats", "group_chat_messages", "approvals", "schedules",
    "usage_records", "secrets", "audit_logs", "remote_agents",
  ];
  const full = (version: number) => {
    const dump: Record<string, unknown> = { version };
    for (const t of TABLES) dump[t] = t === "settings" ? [{ id: "singleton" }] : [];
    return dump;
  };

  it("accepts a complete v3 dump", () => {
    expect(() => validateBackupDump(full(3))).not.toThrow();
  });
  it("accepts a v2 dump without todos", () => {
    const dump = full(2);
    delete dump.todos;
    expect(() => validateBackupDump(dump)).not.toThrow();
  });
  it("rejects a v3 dump missing a table", () => {
    const dump = full(3);
    delete dump.messages;
    expect(() => validateBackupDump(dump)).toThrow(/"messages" is missing/);
  });
  it("rejects a non-array table payload", () => {
    const dump = full(3);
    dump.agents = { nope: true };
    expect(() => validateBackupDump(dump)).toThrow(/"agents" is missing or not an array/);
  });
  it("rejects non-object rows", () => {
    const dump = full(3);
    dump.tasks = ["nope"];
    expect(() => validateBackupDump(dump)).toThrow(/"tasks" row 0 is not an object/);
  });
  it("rejects empty settings and newer formats", () => {
    const dump = full(3);
    dump.settings = [];
    expect(() => validateBackupDump(dump)).toThrow(/no settings row/);
    expect(() => validateBackupDump(full(99))).toThrow(/newer than this server/);
  });
});

// ---------- hybrid scope ----------

describe("buildHybridQuery projectOnly", () => {
  const base = { query: "hello", embedding: [], bigrams: ["hello"], topK: 6 };
  const projectId = "11111111-1111-1111-1111-111111111111";

  it("filters to the project in SQL, excluding global chunks", () => {
    const { sql, params } = buildHybridQuery({ ...base, projectId, projectOnly: true });
    expect(sql).toContain("c.project_id = $4");
    expect(sql).not.toContain("c.project_id IS NULL OR");
    expect(params).toContain(projectId);
  });
  it("projectOnly without a project matches nothing", () => {
    const { sql } = buildHybridQuery({ ...base, projectId: null, projectOnly: true });
    expect(sql).toContain("false");
    expect(sql).not.toContain("c.project_id IS NULL");
  });
  it("default scope still mixes global + project", () => {
    const { sql } = buildHybridQuery({ ...base, projectId });
    expect(sql).toContain("(c.project_id IS NULL OR c.project_id = $4)");
  });
});

// ---------- stale task floor ----------

describe("clampStaleTaskMinutes", () => {
  it("clamps below two heartbeat intervals up to 1 minute", () => {
    expect(clampStaleTaskMinutes(0.1)).toBe(1);
    expect(clampStaleTaskMinutes("0.5")).toBe(1);
    expect(clampStaleTaskMinutes(1)).toBe(1);
  });
  it("keeps sane values and defaults the rest to 5", () => {
    expect(clampStaleTaskMinutes(5)).toBe(5);
    expect(clampStaleTaskMinutes(30)).toBe(30);
    expect(clampStaleTaskMinutes(undefined)).toBe(5);
    expect(clampStaleTaskMinutes("abc")).toBe(5);
    expect(clampStaleTaskMinutes(0)).toBe(5);
    expect(clampStaleTaskMinutes(Infinity)).toBe(5);
  });
});

// ---------- todo read-back ----------

describe("formatTodoPreamble", () => {
  it("renders statuses for the system prompt", () => {
    const text = formatTodoPreamble([
      { content: "write code", status: "done" },
      { content: "test it", status: "in_progress" },
      { content: "ship", status: "pending" },
    ]);
    expect(text).toContain("- [x] write code");
    expect(text).toContain("- [~] test it");
    expect(text).toContain("- [ ] ship");
  });
  it("caps the list and tolerates junk", () => {
    const many = Array.from({ length: 60 }, (_, i) => ({ content: `item ${i}`, status: "pending" }));
    const text = formatTodoPreamble(many);
    expect(text).toContain("item 49");
    expect(text).not.toContain("item 50");
    expect(text).toContain("and 10 more");
    expect(formatTodoPreamble([])).toBe("");
    expect(formatTodoPreamble(null)).toBe("");
    expect(formatTodoPreamble([{ content: "  " }, { nope: 1 }])).toBe("");
  });
});
