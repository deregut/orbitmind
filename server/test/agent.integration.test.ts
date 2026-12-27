import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { getDb, closeDb } from "../src/db/client";
import { runMigrations } from "../src/db/migrate";
import { registerAdapter, type LLMAdapter, type LLMChunk } from "../src/llm";
import { runAgentTurn } from "../src/agent";
import { conversations, messages } from "../src/db/schema";
import { eq } from "drizzle-orm";

const hasDb = !!process.env.DATABASE_URL;

// ------- mock LLM adapter driven by a scripted sequence of chunks -------
type ScriptStep = { text?: string; toolCalls?: Array<{ id: string; name: string; arguments: string }> };
let currentScript: ScriptStep[] = [];

function makeMockAdapter(): LLMAdapter {
  let step = 0;
  return {
    async chat(params, emit) {
      const s = currentScript[Math.min(step, currentScript.length - 1)];
      step++;
      if (s?.text) emit({ type: "text", text: s.text });
      for (const tc of s?.toolCalls ?? []) {
        emit({ type: "tool_call", toolCall: { id: tc.id, index: 0, function: { name: tc.name, arguments: tc.arguments } } });
      }
      emit({ type: "done", finishReason: s?.toolCalls?.length ? "tool_calls" : "stop" });
      emit({ type: "usage", usage: { inputTokens: 10, outputTokens: 5 } } as LLMChunk);
    },
  };
}

describe.skipIf(!hasDb)("agent loop", () => {
  beforeAll(async () => {
    await runMigrations();
    registerAdapter("mock-agent", () => makeMockAdapter());
  });

  it("runs a tool-calling loop to completion", async () => {
    currentScript = [
      { toolCalls: [{ id: "call1", name: "todo", arguments: JSON.stringify({ items: [{ content: "hi", status: "pending" }] }) }] },
      { text: "done with task" },
    ];

    const db = getDb();
    const conv = await db.insert(conversations).values({
      title: "agent loop test",
      model: "mock:mock-agent",
      permissionMode: "auto",
    }).returning();
    const conversationId = conv[0]!.id;

    const result = await runAgentTurn({
      conversationId,
      userInput: "do something",
      providerId: "mock-agent",
      model: "mock",
      maxSteps: 5,
    });

    expect(result.turns).toBeLessThanOrEqual(5);
    expect(result.toolCalls).toBeGreaterThanOrEqual(1);
    expect(result.text).toBe("done with task");

    const msgs = await db.select().from(messages).where(eq(messages.conversationId, conversationId));
    const roles = msgs.map((m) => m.role);
    expect(roles).toContain("user");
    expect(roles).toContain("assistant");
    expect(roles).toContain("tool");
  });
});

describe.skipIf(!hasDb)("task runner, KB and memory", () => {
  beforeAll(async () => {
    await runMigrations();
    registerAdapter("mock-agent", () => makeMockAdapter());
  });
  afterAll(async () => { await closeDb(); });

  it("runs queued tasks respecting dependencies", async () => {
    const { agents, tasks } = await import("../src/db/schema");
    const { dispatchTasks, drainTasks } = await import("../src/scheduler");
    const db = getDb();
    currentScript = [{ text: "task finished" }];
    const [agent] = await db.insert(agents).values({ name: "bot", model: "mock-agent:mock", tools: [] }).returning();
    const [first] = await db.insert(tasks).values({ agentId: agent!.id, title: "first", prompt: "go" }).returning();
    const [second] = await db.insert(tasks).values({ agentId: agent!.id, title: "second", prompt: "go", dependsOn: [first!.id] }).returning();

    await dispatchTasks();
    await drainTasks();
    let [s2] = await db.select().from(tasks).where(eq(tasks.id, second!.id));
    const [s1] = await db.select().from(tasks).where(eq(tasks.id, first!.id));
    expect(s1!.status).toBe("done");
    expect(s1!.result).toBe("task finished");
    expect(s2!.status).toBe("queued"); // dependency only just finished

    await dispatchTasks();
    await drainTasks();
    [s2] = await db.select().from(tasks).where(eq(tasks.id, second!.id));
    expect(s2!.status).toBe("done");
  });

  it("finds English and CJK text in the knowledge base", async () => {
    const { ingestDocument } = await import("../src/kb");
    const { hybridSearch, tokenizeBigrams } = await import("../src/db/hybrid");
    const { embedTexts } = await import("../src/llm/embeddings");
    await ingestDocument({ filename: "en.txt", text: "Quarterly revenue grew because of the enterprise plan.", provider: null });
    await ingestDocument({ filename: "zh.txt", text: "知識庫支援混合搜尋與重新排序。", provider: null });
    for (const q of ["enterprise revenue", "混合搜尋"]) {
      const [e] = await embedTexts(null, "", [q]);
      const res = await hybridSearch({ query: q, embedding: e!.embedding, bigrams: tokenizeBigrams(q), topK: 3 });
      expect(res.length).toBeGreaterThan(0);
      expect(res[0]!.content).toContain(q === "enterprise revenue" ? "enterprise" : "混合搜尋");
    }
  });

  it("scopes memory recall", async () => {
    const { saveMemory, searchMemories } = await import("../src/memory");
    const db = getDb();
    const [c1] = await db.insert(conversations).values({ title: "a", model: "" }).returning();
    const [c2] = await db.insert(conversations).values({ title: "b", model: "" }).returning();
    await saveMemory({ content: "User prefers dark roast coffee", scope: "global" });
    await saveMemory({ content: "Secret plan for conversation one", scope: "conversation", conversationId: c1!.id });
    const fromC2 = await searchMemories("secret plan", { conversationId: c2!.id });
    expect(fromC2.some((m) => m.content.includes("conversation one"))).toBe(false);
    const fromC1 = await searchMemories("secret plan", { conversationId: c1!.id });
    expect(fromC1.some((m) => m.content.includes("conversation one"))).toBe(true);
  });
});
