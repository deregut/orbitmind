import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { getDb, closeDb } from "../src/db/client";
import { runMigrations } from "../src/db/migrate";
import { registerAdapter, type LLMChunk } from "../src/llm";
import type { LLMRunOptions } from "../src/llm/adapters";
import { runAgentTurn } from "../src/agent";
import { conversations, messages, agents, projects, settingsTable } from "../src/db/schema";
import { eq } from "drizzle-orm";

const hasDb = !!process.env.DATABASE_URL;

type Step = (emit: (c: LLMChunk) => void, req: LLMRunOptions) => void;
let queue: Step[] = [];
let requests: LLMRunOptions[] = [];
const big = (id: string) => (emit: (c: LLMChunk) => void) => {
  emit({ type: "tool_call", toolCall: { index: 0, id, function: { name: "code_run", arguments: JSON.stringify({ language: "javascript", code: "console.log('x'.repeat(19000))" }) } } });
  emit({ type: "done", finishReason: "tool_calls" });
};
const say = (text: string): Step => (emit) => { emit({ type: "text", text }); emit({ type: "done", finishReason: "stop" }); };

async function patchSettings(patch: Record<string, unknown>) {
  const db = getDb();
  const [row] = await db.select().from(settingsTable).limit(1);
  const data = { ...((row?.data as object) ?? { models: [], defaultModel: "", kb: { enabled: false, global: false, topK: 3 }, spendCap: { daily: 0, monthly: 0 }, locale: "en" }), memory: { enabled: false, topK: 3, autoExtract: false, autoSummarize: false }, ...patch };
  if (row) await db.update(settingsTable).set({ data }).where(eq(settingsTable.id, "singleton"));
  else await db.insert(settingsTable).values({ id: "singleton", data, updatedAt: new Date() });
  // Direct DB writes bypass the settings API; drop the read cache the
  // way PUT /api/settings does.
  (await import("../src/llm/config")).invalidateSettingsCache();
}

describe.skipIf(!hasDb)("context compaction, parameters and rules", () => {
  beforeAll(async () => {
    await runMigrations();
    registerAdapter("mock-ctx", () => ({
      id: "mock-ctx",
      async chat(req, emit) {
        requests.push(req);
        // Report a realistic prompt size so the agent's token estimate is calibrated.
        const promptTokens = Math.ceil((JSON.stringify(req.messages) + (req.system ?? "") + JSON.stringify(req.tools ?? [])).length / 4);
        if (req.system?.startsWith("You compress")) {
          emit({ type: "text", text: "Goal: print x. Done: 3 runs of code_run printed 19000 x each." });
          emit({ type: "done", finishReason: "stop" });
        } else {
          (queue.shift() ?? say("(end)"))(emit, req);
        }
        emit({ type: "usage", usage: { inputTokens: promptTokens, outputTokens: 10 } });
      },
    }));
  });
  afterAll(async () => { await patchSettings({ agent: {} }); await closeDb(); });

  it("summarizes the transcript at 90% of a small context window, shows it, and later turns start from it", async () => {
    await patchSettings({ agent: { maxOutputTokens: 512 } });
    requests = [];
    queue = [big("c1"), big("c2"), big("c3"), say("all done")];
    const db = getDb();
    // gpt-3.5 → 16,385-token window: three 19k-character outputs pass 90%.
    const [conv] = await db.insert(conversations).values({ title: "ctx", model: "mock-ctx:gpt-3.5-turbo", permissionMode: "root" }).returning();
    const events: Array<{ type: string }> = [];
    const r = await runAgentTurn({ conversationId: conv!.id, userInput: "print lots of x", onEvent: (e) => events.push(e) });
    expect(r.text).toBe("all done");
    const compaction = events.find((e) => e.type === "compaction") as { beforeTokens: number; afterTokens: number } | undefined;
    expect(compaction).toBeTruthy();
    expect(compaction!.afterTokens).toBeLessThan(compaction!.beforeTokens);
    const rows = await db.select().from(messages).where(eq(messages.conversationId, conv!.id));
    const summary = rows.find((m) => m.role === "summary");
    expect(summary?.content).toContain("print lots of x"); // the request is kept verbatim
    const after = requests.filter((q) => !q.system?.startsWith("You compress")).at(-1)!;
    expect(after.messages[0]!.content).toContain("Summary of the earlier part");
    // Usage with context fill is saved on each step.
    const step = rows.find((m) => m.role === "assistant" && (m.usage as { contextWindow?: number })?.contextWindow);
    expect((step!.usage as { contextWindow: number }).contextWindow).toBe(16_385);

    // Next turn: history starts at the summary, not at the first message.
    requests = [];
    queue = [say("ok")];
    await runAgentTurn({ conversationId: conv!.id, userInput: "and now?" });
    const first = requests[0]!.messages[0]!;
    expect(first.content).toContain("Summary of the earlier part");
    expect(requests[0]!.messages.some((m) => m.content === "print lots of x")).toBe(false);
  }, 60_000);

  it("passes merged generation parameters and stacks rules, project instructions and the agent prompt", async () => {
    await patchSettings({ agent: { generation: { temperature: 0.2, topP: 0.9 }, rules: "Always answer in Traditional Chinese." } });
    const db = getDb();
    const [project] = await db.insert(projects).values({ name: "p", defaultModel: "", instructions: "Project: keep a changelog.", generation: { reasoningEffort: "low" } }).returning();
    const [agent] = await db.insert(agents).values({ name: "writer", model: "mock-ctx:m", tools: [], systemPrompt: "You are Writer.", generation: { topP: 0.5 } }).returning();
    const [conv] = await db.insert(conversations).values({ title: "g", model: "mock-ctx:m", projectId: project!.id, agentId: agent!.id, generation: { temperature: 0.7 } }).returning();
    requests = [];
    queue = [say("好")];
    await runAgentTurn({ conversationId: conv!.id, userInput: "hi" });
    const q = requests[0]!;
    expect(q.temperature).toBe(0.7);
    expect(q.topP).toBe(0.5);
    expect(q.reasoningEffort).toBe("low");
    expect(q.system).toContain("You are Writer.");
    expect(q.system).toContain("Always answer in Traditional Chinese.");
    expect(q.system).toContain("Project: keep a changelog.");
    expect(q.system!.indexOf("You are Writer.")).toBeLessThan(q.system!.indexOf("Project: keep a changelog."));
  });
});
