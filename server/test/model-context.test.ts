import { describe, expect, it } from "vitest";
import { contextWindowFor, guessContextWindow } from "@orbitmind/shared";
import { reportedContext } from "../src/llm/context";

describe("context windows", () => {
  it("prefers the per-model value, then the provider default, then the guess", () => {
    expect(contextWindowFor("deepseek-chat", 64_000, { "deepseek-chat": 32_000 })).toBe(32_000);
    expect(contextWindowFor("deepseek-chat", 64_000, { other: 1_000_000 })).toBe(64_000);
    expect(contextWindowFor("google/gemini-3-pro-preview")).toBe(1_048_576);
  });
  it("guesses current models beyond 128K", () => {
    expect(guessContextWindow("gpt-5.1")).toBe(400_000);
    expect(guessContextWindow("x-ai/grok-4-fast")).toBe(2_000_000);
    expect(guessContextWindow("glm-4.6")).toBe(200_000);
    expect(guessContextWindow("qwen3-max")).toBe(262_144);
    expect(guessContextWindow("minimax-m2")).toBe(204_800);
    expect(guessContextWindow("claude-sonnet-4-5")).toBe(200_000);
    expect(guessContextWindow("some-new-model")).toBe(128_000);
  });
  it("reads the window a /models entry reports", () => {
    expect(reportedContext({ id: "a", context_length: 262144 })).toBe(262_144); // OpenRouter, Together
    expect(reportedContext({ id: "a", context_window: 131072 })).toBe(131_072); // Groq
    expect(reportedContext({ id: "a", max_model_len: "32768" })).toBe(32_768); // vLLM
    expect(reportedContext({ id: "a", top_provider: { context_length: 200000 } })).toBe(200_000);
    expect(reportedContext({ id: "a" })).toBe(0);
    expect(reportedContext({ id: "a", context_length: 12 })).toBe(0);
  });
});
