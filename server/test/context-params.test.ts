import { describe, it, expect, vi, afterEach } from "vitest";
import { contextWindowFor } from "@orbitmind/shared";
import { estimateTokens, mergeGeneration, effectiveBranch, safeCut, toChatHistory } from "../src/agent";
import { samplingParams, toAnthropicMessages } from "../src/llm/anthropic";
import { geminiGenerationConfig } from "../src/llm/gemini";
import { openaiAdapter } from "../src/llm/openai";
import type { ChatMessage } from "../src/llm/adapters";

describe("token estimate and context windows", () => {
  it("counts CJK per character and other text per ~4 chars", () => {
    expect(estimateTokens("你好世界")).toBe(4);
    expect(estimateTokens("a".repeat(400))).toBe(100);
  });
  it("knows common context windows and prefers the configured one", () => {
    expect(contextWindowFor("claude-sonnet-4-5")).toBe(200_000);
    expect(contextWindowFor("gemini-2.5-pro")).toBe(1_048_576);
    expect(contextWindowFor("deepseek-chat")).toBe(128_000);
    expect(contextWindowFor("anything", 32_000)).toBe(32_000);
  });
});

describe("generation parameters", () => {
  it("merge field by field, most specific level wins, empty values ignored", () => {
    const g = mergeGeneration({ temperature: 0.2, topP: 0.9 }, { temperature: undefined }, { reasoningEffort: "high" }, { temperature: 0.8, topP: null });
    expect(g).toEqual({ temperature: 0.8, topP: 0.9, reasoningEffort: "high" });
  });
  it("Claude: thinking replaces temperature and raises max_tokens; never temperature and top_p together", () => {
    expect(samplingParams({ model: "c", messages: [], thinkingBudget: 4000, temperature: 0.3, maxTokens: 2000 }))
      .toEqual({ max_tokens: 5024, thinking: { type: "enabled", budget_tokens: 4000 } });
    expect(samplingParams({ model: "c", messages: [], temperature: 0.3, topP: 0.5 })).toEqual({ max_tokens: 4096, temperature: 0.3 });
    expect(samplingParams({ model: "c", messages: [], topP: 0.5 })).toEqual({ max_tokens: 4096, top_p: 0.5 });
  });
  it("Gemini: thinking level on Gemini 3, budget on 2.5", () => {
    expect(geminiGenerationConfig({ model: "gemini-3-pro", messages: [], reasoningEffort: "low", topP: 0.8 }))
      .toMatchObject({ topP: 0.8, thinkingConfig: { thinkingLevel: "low" } });
    expect(geminiGenerationConfig({ model: "gemini-2.5-flash", messages: [], thinkingBudget: 0 }))
      .toMatchObject({ thinkingConfig: { thinkingBudget: 0 } });
  });
  describe("OpenAI request body", () => {
    afterEach(() => vi.unstubAllGlobals());
    const capture = async (model: string, opts: Record<string, unknown>) => {
      let body: Record<string, unknown> = {};
      vi.stubGlobal("fetch", async (_u: string, init: { body: string }) => {
        body = JSON.parse(init.body);
        return new Response("data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
      });
      await openaiAdapter({ baseUrl: "", apiKey: "k" }).chat({ model, messages: [{ role: "user", content: "hi" }], ...opts }, () => {});
      return body;
    };
    it("sends temperature and top_p to chat models", async () => {
      const b = await capture("gpt-4o", { temperature: 0.1, topP: 0.5 });
      expect(b.temperature).toBe(0.1);
      expect(b.top_p).toBe(0.5);
    });
    it("sends reasoning_effort, not temperature, to reasoning models", async () => {
      const b = await capture("o4-mini", { temperature: 0.1, reasoningEffort: "high" });
      expect(b.temperature).toBeUndefined();
      expect(b.reasoning_effort).toBe("high");
    });
  });
});

describe("Anthropic extended thinking round-trip", () => {
  it("puts the signed thinking block first in a tool-use turn", () => {
    const out = toAnthropicMessages([
      { role: "user", content: "go" },
      { role: "assistant", content: "", reasoning: "plan", reasoningSignature: "SIG", tool_calls: [{ id: "t1", type: "function", function: { name: "todo", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "t1", name: "todo", content: "ok" },
    ] as ChatMessage[]);
    expect(out[1]!.content[0]).toEqual({ type: "thinking", thinking: "plan", signature: "SIG" });
  });
});

describe("compaction boundaries", () => {
  const row = (id: string, role: string, extra: Record<string, unknown> = {}) =>
    ({ id, role, content: id, parts: [], toolCalls: [], hidden: false, reasoning: null, ...extra }) as never;
  it("a saved summary replaces everything before the message it keeps from", () => {
    const branch = [row("u1", "user"), row("a1", "assistant"), row("u2", "user"), row("a2", "assistant"),
      row("s", "summary", { parts: [{ type: "meta", keepFrom: "a2" }] }), row("a3", "assistant")];
    expect(effectiveBranch(branch).map((m: { id: string }) => m.id)).toEqual(["s", "a2", "a3"]);
    const hist = toChatHistory(effectiveBranch(branch));
    expect(hist[0]!.role).toBe("user");
    expect(hist[0]!.content).toContain("Summary of the earlier part");
  });
  it("never keeps a tool result without its call", () => {
    const msgs: ChatMessage[] = [
      { role: "user", content: "x" },
      { role: "assistant", content: "", tool_calls: [{ id: "1", type: "function", function: { name: "a", arguments: "{}" } }] },
      { role: "tool", content: "r", tool_call_id: "1" },
      { role: "tool", content: "r", tool_call_id: "1" },
    ];
    expect(safeCut(msgs, 3)).toBe(1);
  });
});
