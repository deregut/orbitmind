import { describe, it, expect, afterEach, vi } from "vitest";
import { openaiAdapter } from "../src/llm/openai";
import { anthropicAdapter, toAnthropicMessages } from "../src/llm/anthropic";
import { toGeminiContents } from "../src/llm/gemini";
import { aggregateToolCalls } from "../src/agent";
import type { ChatMessage, LLMChunk } from "../src/llm";

const history: ChatMessage[] = [
  { role: "user", content: "hi" },
  { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "todo", arguments: '{"items":[]}' } }] },
  { role: "tool", content: "ok", tool_call_id: "c1", name: "todo" },
];

function sse(events: string[]): Response {
  const body = new ReadableStream({
    start(ctrl) {
      for (const e of events) ctrl.enqueue(new TextEncoder().encode(`data: ${e}\n\n`));
      ctrl.close();
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

afterEach(() => vi.restoreAllMocks());

describe("OpenAI adapter", () => {
  it("sends tool_calls / tool_call_id and reads the trailing usage chunk", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(sse([
      JSON.stringify({ choices: [{ delta: { content: "Hel" } }] }),
      JSON.stringify({ choices: [{ delta: { content: "lo" }, finish_reason: "stop" }] }),
      JSON.stringify({ choices: [], usage: { prompt_tokens: 7, completion_tokens: 2 } }),
      "[DONE]",
    ]));
    const chunks: LLMChunk[] = [];
    await openaiAdapter({ baseUrl: "https://x/v1", apiKey: "k" }).chat({ model: "m", messages: history }, (c) => chunks.push(c));
    const sent = JSON.parse(spy.mock.calls[0]![1]!.body as string);
    expect(sent.messages[1].tool_calls[0].id).toBe("c1");
    expect(sent.messages[2]).toMatchObject({ role: "tool", tool_call_id: "c1" });
    expect(sent.stream_options).toEqual({ include_usage: true });
    expect(chunks.filter((c) => c.type === "text").map((c) => c.text).join("")).toBe("Hello");
    expect(chunks.find((c) => c.type === "usage")?.usage).toEqual({ inputTokens: 7, outputTokens: 2 });
  });
});

describe("Anthropic adapter", () => {
  it("maps tool history to tool_use / tool_result blocks with alternating roles", () => {
    const m = toAnthropicMessages(history);
    expect(m.map((x) => x.role)).toEqual(["user", "assistant", "user"]);
    expect(m[1]!.content[0]).toMatchObject({ type: "tool_use", id: "c1", name: "todo", input: { items: [] } });
    expect(m[2]!.content[0]).toMatchObject({ type: "tool_result", tool_use_id: "c1" });
  });

  it("sends tools and parses streamed tool_use + usage", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(sse([
      JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 11, output_tokens: 1 } } }),
      JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu1", name: "web_search" } }),
      JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"query":' } }),
      JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '"x"}' } }),
      JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 9 } }),
    ]));
    const chunks: LLMChunk[] = [];
    await anthropicAdapter({ baseUrl: "", apiKey: "k" }).chat(
      { model: "m", messages: [{ role: "user", content: "q" }], tools: [{ name: "web_search", description: "d", parameters: { type: "object" } }] },
      (c) => chunks.push(c),
    );
    const sent = JSON.parse(spy.mock.calls[0]![1]!.body as string);
    expect(sent.tools[0]).toMatchObject({ name: "web_search", input_schema: { type: "object" } });
    const calls = aggregateToolCalls(chunks);
    expect(calls).toEqual([{ index: 0, id: "tu1", name: "web_search", arguments: '{"query":"x"}' }]);
    expect(chunks.find((c) => c.type === "usage")?.usage).toEqual({ inputTokens: 11, outputTokens: 9 });
  });
});

describe("Gemini mapping", () => {
  it("uses functionCall / functionResponse parts", () => {
    const c = toGeminiContents(history);
    expect(c.map((x) => x.role)).toEqual(["user", "model", "user"]);
    expect(c[1]!.parts[0]).toMatchObject({ functionCall: { name: "todo" } });
    expect(c[2]!.parts[0]).toMatchObject({ functionResponse: { name: "todo" } });
  });
});
