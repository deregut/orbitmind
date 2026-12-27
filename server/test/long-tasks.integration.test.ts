import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { getDb, closeDb } from "../src/db/client";
import { runMigrations } from "../src/db/migrate";
import { registerAdapter, type LLMChunk } from "../src/llm";
import { ProviderError } from "../src/llm/adapters";
import { runAgentTurn } from "../src/agent";
import { conversations, messages, approvals, agents, tasks } from "../src/db/schema";
import { eq } from "drizzle-orm";

const hasDb = !!process.env.DATABASE_URL;

/** A scripted model: each call takes the next function from the queue. */
type Step = (emit: (c: LLMChunk) => void, req: { tools?: unknown[]; messages: Array<{ role: string; content: string }> }) => void | Promise<void>;
let queue: Step[] = [];
const calls: Array<{ tools: number; last: string }> = [];
const toolCall = (id: string, name: string, args: string): Step => (emit) => {
  emit({ type: "tool_call", toolCall: { index: 0, id, function: { name, arguments: args } } });
  emit({ type: "done", finishReason: "tool_calls" });
};
const say = (text: string, finish = "stop"): Step => (emit) => { emit({ type: "text", text }); emit({ type: "done", finishReason: finish }); };

async function conv(mode = "auto") {
  const [c] = await getDb().insert(conversations).values({ title: "long", model: "mock-long:m", permissionMode: mode }).returning();
  return c!.id;
}
const history = async (id: string) => (await getDb().select().from(messages).where(eq(messages.conversationId, id))).sort((a, b) => +a.createdAt - +b.createdAt);

describe.skipIf(!hasDb)("long tasks", () => {
  beforeAll(async () => {
    await runMigrations();
    registerAdapter("mock-long", () => ({
      id: "mock-long",
      async chat(req, emit) {
        calls.push({ tools: req.tools?.length ?? 0, last: req.messages[req.messages.length - 1]?.content ?? "" });
        const step = queue.shift() ?? say("(script ended)");
        await step(emit, req as never);
        emit({ type: "usage", usage: { inputTokens: 1, outputTokens: 1 } });
      },
    }));
  });
  afterAll(async () => { await closeDb(); });

  it("runs past the old 12-step ceiling", async () => {
    queue = [...Array.from({ length: 30 }, (_, i) => toolCall(`t${i}`, "todo", JSON.stringify({ items: [{ content: `s${i}`, status: "pending" }] }))), say("all 30 done")];
    const r = await runAgentTurn({ conversationId: await conv(), userInput: "go", providerId: "mock-long", model: "m" });
    expect(r.stoppedReason).toBe("completed");
    expect(r.toolCalls).toBe(30);
    expect(r.text).toBe("all 30 done");
  });

  it("writes a wrap-up message when the step limit is reached", async () => {
    queue = [toolCall("a", "todo", "{\"items\":[]}"), toolCall("b", "todo", "{\"items\":[]}"), say("Did 2 of 5 steps; reply continue.")];
    calls.length = 0;
    const id = await conv();
    const r = await runAgentTurn({ conversationId: id, userInput: "go", providerId: "mock-long", model: "m", maxSteps: 2 });
    expect(r.stoppedReason).toBe("max_steps");
    expect(r.text).toBe("Did 2 of 5 steps; reply continue.");
    expect(calls[calls.length - 1]!.tools).toBe(0); // wrap-up call runs without tools
    const last = (await history(id)).at(-1)!;
    expect(last.role).toBe("assistant");
    expect(last.content).toBe("Did 2 of 5 steps; reply continue.");
  });

  it("continues a reply cut off by the output limit", async () => {
    queue = [say("first half ", "length"), say("second half")];
    calls.length = 0;
    const r = await runAgentTurn({ conversationId: await conv(), userInput: "write", providerId: "mock-long", model: "m" });
    expect(r.stoppedReason).toBe("completed");
    expect(calls[1]!.last).toContain("cut off by the output token limit");
  });

  it("does not run a tool call whose arguments were cut off", async () => {
    queue = [(emit) => {
      emit({ type: "tool_call", toolCall: { index: 0, id: "x", function: { name: "todo", arguments: "{\"items\":[{\"con" } } });
      emit({ type: "done", finishReason: "length" });
    }, say("ok")];
    calls.length = 0;
    const r = await runAgentTurn({ conversationId: await conv(), userInput: "go", providerId: "mock-long", model: "m" });
    expect(r.toolCalls).toBe(0);
    expect(calls[1]!.last).toContain("cut off by the output token limit");
  });

  it("retries a rate-limited model call", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 500 });
    try {
      queue = [() => { throw new ProviderError("OpenAI 429: slow down", 429, 10); }, say("recovered")];
      const r = await runAgentTurn({ conversationId: await conv(), userInput: "go", providerId: "mock-long", model: "m" });
      expect(r.text).toBe("recovered");
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves a visible message when the model call fails for good", async () => {
    queue = [() => { throw new ProviderError("OpenAI 401: bad key", 401); }];
    const id = await conv();
    await expect(runAgentTurn({ conversationId: id, userInput: "go", providerId: "mock-long", model: "m" })).rejects.toThrow(/401/);
    const last = (await history(id)).at(-1)!;
    expect(last.role).toBe("assistant");
    expect(last.content).toContain("401");
  });

  it("root mode runs dangerous tools without creating approvals, and ask_user does not wait", async () => {
    queue = [toolCall("q", "ask_user", JSON.stringify({ question: "Which one?" })), toolCall("d", "file_delete", JSON.stringify({ path: "nope-not-there.txt" })), say("finished")];
    const id = await conv("root");
    const started = Date.now();
    const r = await runAgentTurn({ conversationId: id, userInput: "go", providerId: "mock-long", model: "m", approvalTimeoutMs: 60_000 });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(r.text).toBe("finished");
    const pending = await getDb().select().from(approvals).where(eq(approvals.conversationId, id));
    expect(pending.length).toBe(0);
    const tools = (await history(id)).filter((m) => m.role === "tool");
    expect(tools[0]!.content).toContain("unattended");
    expect(tools[1]!.content).not.toContain("approve");
  });

  it("an agent's own permission and step budget apply to its tasks", async () => {
    const { dispatchTasks, drainTasks } = await import("../src/scheduler");
    const db = getDb();
    const [agent] = await db.insert(agents).values({ name: "night-bot", model: "mock-long:m", tools: [], permissionMode: "root", maxSteps: 3 }).returning();
    const [task] = await db.insert(tasks).values({ agentId: agent!.id, title: "nightly", prompt: "go" }).returning();
    queue = [toolCall("1", "todo", "{\"items\":[]}"), toolCall("2", "todo", "{\"items\":[]}"), toolCall("3", "todo", "{\"items\":[]}"), say("wrap up")];
    await dispatchTasks();
    await drainTasks();
    const [row] = await db.select().from(tasks).where(eq(tasks.id, task!.id));
    expect(row!.status).toBe("done");
    expect(row!.result).toContain("step limit of 3");
  });
});
