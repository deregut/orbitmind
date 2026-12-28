import { describe, it, expect } from "vitest";
import {
  policyFromMode, evaluatePolicy, isUnattended, PERMISSION_SETTINGS, TOOL_RISKS, t, AGENT_DEFAULTS,
} from "@orbitmind/shared";
import {
  policyFor, compactMessages, contextSize, isRetryableLLMError, isContextOverflow,
  aggregateToolCalls, agentLimits, clampSteps,
} from "../src/agent";
import { ProviderError, type ChatMessage, type LLMChunk } from "../src/llm/adapters";
import { toGeminiContents } from "../src/llm/gemini";

describe("permission modes", () => {
  const risks = ["safe", "read", "write", "dangerous"] as const;

  it("root allows every tool, known or not, and is unattended", () => {
    const p = policyFromMode("root");
    expect(isUnattended(p)).toBe(true);
    for (const name of [...Object.keys(TOOL_RISKS), "some_mcp_tool"]) {
      expect(evaluatePolicy(p, name, TOOL_RISKS[name] ?? "dangerous")).toBe("allow");
    }
  });

  it("each mode does what its description says", () => {
    const d = (m: Parameters<typeof policyFromMode>[0]) => risks.map((r) => evaluatePolicy(policyFromMode(m), "x", r));
    expect(d("ask")).toEqual(["allow", "allow", "ask", "ask"]);
    expect(d("auto")).toEqual(["allow", "allow", "allow", "ask"]);
    expect(d("deny")).toEqual(["allow", "allow", "deny", "deny"]);
    expect(d("root")).toEqual(["allow", "allow", "allow", "allow"]);
  });

  it("an unattended policy never asks but keeps explicit denies", () => {
    const p = { default: "ask" as const, unattended: true, rules: [{ tool: "file_delete", decision: "deny" as const }, { risk: "write" as const, decision: "ask" as const }] };
    expect(evaluatePolicy(p, "file_delete", "dangerous")).toBe("deny");
    expect(evaluatePolicy(p, "file_write", "write")).toBe("allow");
    expect(evaluatePolicy(p, "http_request", "dangerous")).toBe("allow");
  });

  it("every picker option has a label and a description", () => {
    for (const m of PERMISSION_SETTINGS) {
      expect(t(`perm.mode.${m}`)).not.toBe(`perm.mode.${m}`);
      expect(t(`perm.mode.${m}.desc`)).not.toBe(`perm.mode.${m}.desc`);
    }
  });

  it("inherit passes to the next level (conversation → agent → project → settings)", () => {
    const fromSettings = policyFor({ mode: "inherit" }, { mode: "inherit" }, { permission: {}, mode: "inherit" }, { mode: "root" });
    expect(isUnattended(fromSettings)).toBe(true);
    const fromAgent = policyFor({ mode: "inherit" }, { mode: "deny" }, { mode: "auto" }, { mode: "root" });
    expect(evaluatePolicy(fromAgent, "file_write", "write")).toBe("deny");
    const fromProject = policyFor({ mode: "inherit" }, null, { permission: {}, mode: "auto" }, { mode: "ask" });
    expect(evaluatePolicy(fromProject, "file_write", "write")).toBe("allow");
  });
});

describe("agent limits", () => {
  it("defaults are generous and settings override them", () => {
    expect(agentLimits(null).maxSteps).toBe(AGENT_DEFAULTS.maxSteps);
    expect(AGENT_DEFAULTS.maxSteps).toBeGreaterThan(12);
    expect(agentLimits({ agent: { maxSteps: 300 } } as never).maxSteps).toBe(300);
    expect(clampSteps(5000, 10)).toBe(1000);
    expect(clampSteps(undefined, 42)).toBe(42);
    expect(clampSteps(0, 42)).toBe(42);
  });
});

describe("context budget", () => {
  const big = (n: number) => "x".repeat(n);
  it("trims old tool output first and keeps the task and pairing intact", () => {
    const msgs: ChatMessage[] = [{ role: "user", content: "THE TASK " + big(100) }];
    for (let i = 0; i < 20; i++) {
      msgs.push({ role: "assistant", content: "", tool_calls: [{ id: `c${i}`, type: "function", function: { name: "web_search", arguments: "{}" } }] });
      msgs.push({ role: "tool", tool_call_id: `c${i}`, name: "web_search", content: big(20_000) });
    }
    const before = msgs.length;
    expect(compactMessages(msgs, 100_000)).toBe(true);
    expect(contextSize(msgs)).toBeLessThanOrEqual(100_000);
    expect(msgs.length).toBe(before);
    expect(msgs[0]!.content.startsWith("THE TASK")).toBe(true);
    expect(msgs[msgs.length - 1]!.content.length).toBe(20_000); // recent output untouched
    expect(msgs[2]!.content).toContain("trimmed to fit the context window");
  });
  it("does nothing under budget", () => {
    const msgs: ChatMessage[] = [{ role: "user", content: "hi" }];
    expect(compactMessages(msgs, 1000)).toBe(false);
  });
});

describe("model call errors", () => {
  it("retries rate limits, 5xx and dropped connections, not bad requests", () => {
    expect(isRetryableLLMError(new ProviderError("OpenAI 429: slow down", 429))).toBe(true);
    expect(isRetryableLLMError(new ProviderError("Anthropic 529: overloaded", 529))).toBe(true);
    expect(isRetryableLLMError(new Error("fetch failed"))).toBe(true);
    expect(isRetryableLLMError(new ProviderError("OpenAI 400: bad", 400))).toBe(false);
    expect(isRetryableLLMError(Object.assign(new Error("x"), { name: "AbortError" }))).toBe(false);
  });
  it("recognizes context overflow", () => {
    expect(isContextOverflow(new Error("OpenAI 400: This model's maximum context length is 128000 tokens"))).toBe(true);
    expect(isContextOverflow(new Error("Anthropic 400: prompt is too long"))).toBe(true);
    expect(isContextOverflow(new Error("OpenAI 401: bad key"))).toBe(false);
  });
});

describe("provider round-trips", () => {
  it("keeps Gemini thought signatures on function calls", () => {
    const chunks: LLMChunk[] = [{ type: "tool_call", toolCall: { index: 0, id: "g1", function: { name: "todo", arguments: "{}" }, thought_signature: "SIG" } }];
    const [tc] = aggregateToolCalls(chunks);
    expect(tc!.thought_signature).toBe("SIG");
    const contents = toGeminiContents([
      { role: "user", content: "go" },
      { role: "assistant", content: "", tool_calls: [{ id: "g1", type: "function", function: { name: "todo", arguments: "{}" }, thought_signature: "SIG" }] },
      { role: "tool", tool_call_id: "g1", name: "todo", content: "ok" },
    ]);
    const fc = contents[1]!.parts.find((p) => p.functionCall);
    expect(fc!.thoughtSignature).toBe("SIG");
  });
});
