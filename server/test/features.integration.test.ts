import { describe, it, expect, beforeAll, afterAll } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { getDb } from "../src/db/client";
import { runMigrations } from "../src/db/migrate";
import { registerAdapter, type LLMAdapter, type LLMChunk } from "../src/llm";
import { runAgentTurn, loadBranch, type AgentEvent } from "../src/agent";
import { agents, approvals, conversations, groupChats, remoteAgents, settingsTable } from "../src/db/schema";
import { respondInteraction } from "../src/approvals";

const hasDb = !!process.env.DATABASE_URL;

// ---- scripted mock LLM: each step can depend on the conversation so far ----
type Step = { text?: string; reasoning?: string; toolCalls?: Array<{ id: string; name: string; arguments: string }> };
let script: (msgs: Array<{ role: string; content: unknown }>, step: number) => Step = () => ({ text: "ok" });

function mockAdapter(): LLMAdapter {
  let step = 0;
  return {
    id: "mock-feat",
    async chat(params, emit) {
      const s = script(params.messages as never, step++);
      if (s.reasoning) emit({ type: "reasoning", reasoning: s.reasoning });
      if (s.text) for (const part of s.text.match(/.{1,4}/gs) ?? []) emit({ type: "text", text: part });
      (s.toolCalls ?? []).forEach((tc, i) =>
        emit({ type: "tool_call", toolCall: { id: tc.id, index: i, function: { name: tc.name, arguments: tc.arguments } } }));
      emit({ type: "usage", usage: { inputTokens: 3, outputTokens: 2 } } as LLMChunk);
      emit({ type: "done" } as LLMChunk);
    },
  };
}

// ---- one local HTTP server standing in for every external provider ----
let base = "";
let server: http.Server;
let a2aPolls = 0;
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4f40000000049454e44ae426082", "hex");

function startServer(): Promise<void> {
  server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : null;
    const url = new URL(req.url!, "http://x");
    const send = (v: unknown) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(v)); };
    if (url.pathname === "/search") {
      return send({ results: [{ title: "SearX hit", url: "https://a.example", content: `about ${url.searchParams.get("q")}` }] });
    }
    if (url.pathname === "/custom-search") {
      expect(req.headers["x-key"]).toBe("sk-test-1234567890");
      return send({ data: { hits: [{ name: "Custom hit", link: "https://b.example", desc: body.q }] } });
    }
    if (url.pathname === "/v1/embeddings") {
      return send({ data: body.input.map((_: string, i: number) => ({ index: i, embedding: [1, i, 0.5, 0.25] })) });
    }
    if (url.pathname === "/custom-embed") {
      return send({ out: body.texts.map((t: string) => ({ vec: [t.length, 1, 2] })) });
    }
    if (url.pathname === "/rerank") {
      return send(body.texts.map((t: string, i: number) => ({ index: i, score: t.includes("Paris") ? 0.9 : 0.1 })));
    }
    if (url.pathname === "/custom-rerank") {
      return send({ ranking: body.docs.map((t: string, i: number) => ({ i, s: t.includes("Paris") ? 5 : 1 })) });
    }
    if (url.pathname === "/v1/images/generations") {
      return send({ data: [{ b64_json: PNG.toString("base64") }] });
    }
    if (url.pathname === "/.well-known/agent-card.json") {
      return send({ name: "Echo", description: "echoes", url: `${base}/a2a`, version: "1.0" });
    }
    if (url.pathname === "/a2a") {
      if (body.method === "message/send") {
        a2aPolls = 0;
        return send({ jsonrpc: "2.0", id: body.id, result: { kind: "task", id: "t1", contextId: "ctx1", status: { state: "working" } } });
      }
      if (body.method === "tasks/get") {
        a2aPolls++;
        return send({ jsonrpc: "2.0", id: body.id, result: {
          kind: "task", id: "t1", contextId: "ctx1", status: { state: "completed" },
          artifacts: [{ parts: [{ kind: "text", text: "echo: hello agent" }] }],
        } });
      }
    }
    res.statusCode = 404;
    res.end("{}");
  });
  return new Promise((r) => server.listen(0, "127.0.0.1", () => { base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; r(); }));
}

async function setSettings(patch: Record<string, unknown>) {
  const db = getDb();
  const [row] = await db.select().from(settingsTable).limit(1);
  const data = { ...((row?.data as object) ?? {}), memory: { enabled: false, topK: 5, autoExtract: false, autoSummarize: false }, ...patch };
  if (row) await db.update(settingsTable).set({ data }).where(eq(settingsTable.id, "singleton"));
  else await db.insert(settingsTable).values({ id: "singleton", data, updatedAt: new Date() });
  // Direct DB writes bypass the settings API; drop the read cache the
  // way PUT /api/settings does.
  (await import("../src/llm/config")).invalidateSettingsCache();
}

async function newConversation(title: string) {
  const [c] = await getDb().insert(conversations).values({ title, model: "mock-feat:m", permissionMode: "auto" }).returning();
  return c!.id;
}

async function waitPending(kind: string, conversationId: string) {
  for (let i = 0; i < 100; i++) {
    const rows = await getDb().select().from(approvals).where(eq(approvals.conversationId, conversationId));
    const p = rows.find((r) => r.kind === kind && r.status === "pending");
    if (p) return p;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`no pending ${kind}`);
}

describe.skipIf(!hasDb)("new features", () => {
  beforeAll(async () => {
    process.env.ENCRYPTION_KEY = "e".repeat(64); // same key as the other DB tests (they share the vault table)
    process.env.WORKSPACE_ROOT = await mkdtemp(path.join(os.tmpdir(), "om-feat-"));
    await runMigrations();
    registerAdapter("mock-feat", () => mockAdapter());
    await startServer();
    await setSettings({});
  });
  afterAll(async () => { server?.close(); });

  it("streams text, reasoning, tool calls and results as events", async () => {
    script = (_m, step) => step === 0
      ? { reasoning: "thinking", toolCalls: [{ id: "c1", name: "todo", arguments: JSON.stringify({ items: [{ content: "x" }] }) }] }
      : { text: "final answer here" };
    const events: AgentEvent[] = [];
    const id = await newConversation("stream");
    const r = await runAgentTurn({ conversationId: id, userInput: "go", onEvent: (e) => events.push(e) });
    expect(r.text).toBe("final answer here");
    const types = events.map((e) => e.type);
    expect(types[0]).toBe("message"); // the user message
    expect(types).toContain("start");
    expect(types).toContain("reasoning");
    expect(types.indexOf("tool_call")).toBeLessThan(types.indexOf("tool_result"));
    expect(events.filter((e) => e.type === "text").length).toBeGreaterThan(1); // incremental deltas
    expect(types[types.length - 1]).toBe("done");
  });

  it("branches: regenerate and edit create siblings with separate histories", async () => {
    let seen: string[] = [];
    script = (msgs) => {
      seen = msgs.map((m) => `${m.role}:${typeof m.content === "string" ? m.content : ""}`);
      return { text: `answer #${Math.random().toString(36).slice(2, 6)}` };
    };
    const id = await newConversation("branches");
    await runAgentTurn({ conversationId: id, userInput: "first question" });
    await runAgentTurn({ conversationId: id, userInput: "follow up" });
    const db = getDb();
    let [conv] = await db.select().from(conversations).where(eq(conversations.id, id));
    let branch = await loadBranch(id, conv!.activeLeafId);
    expect(branch.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);

    // Regenerate the second answer.
    const secondUser = branch[2]!;
    const oldAnswer = branch[3]!.id;
    await runAgentTurn({ conversationId: id, parentId: secondUser.id, regenerate: true });
    [conv] = await db.select().from(conversations).where(eq(conversations.id, id));
    branch = await loadBranch(id, conv!.activeLeafId);
    expect(branch).toHaveLength(4);
    expect(branch[2]!.id).toBe(secondUser.id);
    expect(branch[3]!.id).not.toBe(oldAnswer);
    expect(branch[3]!.parentId).toBe(secondUser.id);

    // Edit the first question: new root branch that does not see the old one.
    await runAgentTurn({ conversationId: id, parentId: null, userInput: "edited question" });
    expect(seen).toEqual(["user:edited question"]);
    [conv] = await db.select().from(conversations).where(eq(conversations.id, id));
    branch = await loadBranch(id, conv!.activeLeafId);
    expect(branch.map((m) => m.content)[0]).toBe("edited question");
    expect(branch).toHaveLength(2);
  });

  it("ask_user waits for the user's answer", async () => {
    script = (msgs, step) => step === 0
      ? { toolCalls: [{ id: "q1", name: "ask_user", arguments: JSON.stringify({ question: "Favourite colour?", choices: ["red", "blue"] }) }] }
      : { text: String((msgs.at(-1) as { content: string }).content) };
    const id = await newConversation("ask");
    const run = runAgentTurn({ conversationId: id, userInput: "ask me", approvalTimeoutMs: 10_000 });
    const pending = await waitPending("question", id);
    expect((pending.payload as { choices: string[] }).choices).toEqual(["red", "blue"]);
    await respondInteraction(pending.id, { answer: "blue" });
    expect((await run).text).toContain("User answered: blue");
  });

  it("python code_run runs on the server without a browser", async () => {
    script = (msgs, step) => step === 0
      ? { toolCalls: [{ id: "p0", name: "code_run", arguments: JSON.stringify({ language: "python", code: "print(6*7)" }) }] }
      : { text: String((msgs.at(-1) as { content: string }).content) };
    const id = await newConversation("python-server");
    expect((await runAgentTurn({ conversationId: id, userInput: "compute" })).text.trim()).toBe("42");
  }, 60_000);

  it("python code_run falls back to a browser when the server has no Pyodide", async () => {
    process.env.CODE_RUN_PYTHON = "browser";
    try {
      script = (msgs, step) => step === 0
        ? { toolCalls: [{ id: "p1", name: "code_run", arguments: JSON.stringify({ language: "python", code: "print(6*7)" }) }] }
        : { text: String((msgs.at(-1) as { content: string }).content) };
      const id = await newConversation("python");
      const run = runAgentTurn({ conversationId: id, userInput: "compute", approvalTimeoutMs: 10_000 });
      const job = await waitPending("client_exec", id);
      expect((job.payload as { code: string }).code).toBe("print(6*7)");
      await respondInteraction(job.id, { stdout: "42" });
      expect((await run).text).toBe("42");
    } finally {
      delete process.env.CODE_RUN_PYTHON;
    }
  });

  it("group chat: round-robin, @mention and debate", async () => {
    script = (msgs) => {
      const last = String((msgs.at(-1) as { content: string }).content);
      const me = last.match(/you are (\w+)/)?.[1] ?? "?";
      return { text: `${me} says hi` };
    };
    const db = getDb();
    const [a] = await db.insert(agents).values({ name: "Alice", model: "mock-feat:m", tools: [] }).returning();
    const [b] = await db.insert(agents).values({ name: "Bob", model: "mock-feat:m", tools: [] }).returning();
    const [chat] = await db.insert(groupChats).values({ name: "team", agentIds: [a!.id, b!.id], mode: "round-robin" }).returning();
    const { postGroupMessage } = await import("../src/groupchat");
    let out = await postGroupMessage(chat!.id, "hello team");
    expect(out.map((m) => m.content)).toEqual(["hello team", "Alice says hi", "Bob says hi"]);
    out = await postGroupMessage(chat!.id, "@Bob only you");
    expect(out.map((m) => m.authorName)).toEqual(["User", "Bob"]);
    await db.update(groupChats).set({ mode: "debate" }).where(eq(groupChats.id, chat!.id));
    out = await postGroupMessage(chat!.id, "debate this", { rounds: 1 });
    expect(out.map((m) => m.authorName)).toEqual(["User", "Alice", "Bob", "Alice"]);
  });

  it("search, embedding, rerank and image providers are configurable (incl. custom HTTP)", async () => {
    const { createSecret } = await import("../src/vault");
    await createSecret(`k${Date.now()}`, "sk-test-1234567890", ["127.0.0.1"]).catch(() => {});
    const { listSecrets } = await import("../src/vault");
    const keyRef = (await listSecrets()).at(-1)!.name;

    const { searchWeb } = await import("../src/providers/search");
    expect((await searchWeb({ provider: "searxng", baseUrl: base }, "cats"))[0]).toMatchObject({ title: "SearX hit", snippet: "about cats" });
    const custom = await searchWeb({
      provider: "custom", keyRef,
      custom: { method: "POST", url: `${base}/custom-search`, headers: { "x-key": "{{key}}" }, body: '{"q": {{query}}}', resultPath: "data.hits", fields: { title: "name", url: "link", snippet: "desc" } },
    }, "dogs");
    expect(custom[0]).toEqual({ title: "Custom hit", url: "https://b.example", snippet: "dogs" });

    const { embed } = await import("../src/providers/embedding");
    const e1 = await embed(["a", "bb"], "document", { embedding: { provider: "openai", baseUrl: `${base}/v1`, model: "m" } } as never);
    expect(e1.vectors).toEqual([[1, 0, 0.5, 0.25], [1, 1, 0.5, 0.25]]);
    const e2 = await embed(["abc"], "query", { embedding: { provider: "custom", custom: { url: `${base}/custom-embed`, body: '{"texts": {{texts}}}', resultPath: "out[*].vec" } } } as never);
    expect(e2.vectors).toEqual([[3, 1, 2]]);

    const { rerankDocuments } = await import("../src/llm/rerank");
    const docs = ["Berlin", "Paris is the capital"];
    expect((await rerankDocuments({ query: "q", documents: docs, config: { strategy: "cross-encoder", baseUrl: base } }))[0]!.index).toBe(1);
    const rc = await rerankDocuments({ query: "q", documents: docs, config: { strategy: "custom", custom: { url: `${base}/custom-rerank`, body: '{"docs": {{documents}}}', resultPath: "ranking", fields: { index: "i", score: "s" } } } });
    expect(rc[0]).toEqual({ index: 1, score: 5 });

    const { generateImage } = await import("../src/providers/image");
    const img = await generateImage({ provider: "openai", baseUrl: `${base}/v1`, model: "img" }, "a cat");
    expect(img.mime).toBe("image/png");
    expect(img.url).toMatch(/^\/api\/files\/[0-9a-f-]{36}\/raw$/);
  });

  it("A2A: discovers a remote agent and waits for its task", async () => {
    const { fetchAgentCard, sendToRemoteAgent } = await import("../src/a2a");
    const card = await fetchAgentCard(base);
    expect(card.name).toBe("Echo");
    const name = `echo-${Date.now()}`;
    await getDb().insert(remoteAgents).values({ name, url: base, card });
    const r = await sendToRemoteAgent(name, "hello agent");
    expect(r).toMatchObject({ text: "echo: hello agent", contextId: "ctx1", state: "completed" });
    expect(a2aPolls).toBe(1);
  });

  it("auto-summarizes history beyond the window", async () => {
    // 31 turns = 62 messages: past a 60-message window.
    await setSettings({ memory: { enabled: false, topK: 5, autoExtract: false, autoSummarize: true }, agent: { historyMessages: 60 } });
    let system = "";
    script = (msgs) => msgs.length === 1 && String((msgs[0] as { content: string }).content).startsWith("Previous summary")
      ? { text: "SUMMARY: user talked about apples" }
      : { text: "reply" };
    const id = await newConversation("long");
    for (let i = 0; i < 31; i++) await runAgentTurn({ conversationId: id, userInput: `apples ${i}` });
    const adapter = mockAdapter();
    registerAdapter("mock-feat", () => ({ ...adapter, chat: async (p, emit) => { if (p.system?.includes("Summary of earlier")) system = p.system; return adapter.chat(p, emit); } }));
    await runAgentTurn({ conversationId: id, userInput: "and now?" });
    registerAdapter("mock-feat", () => mockAdapter());
    expect(system).toContain("SUMMARY: user talked about apples");
    const [conv] = await getDb().select().from(conversations).where(eq(conversations.id, id));
    expect(conv!.summary).toContain("apples");
    await setSettings({ agent: {} });
  }, 60_000);
});
