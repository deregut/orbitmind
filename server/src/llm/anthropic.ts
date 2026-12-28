import { type LLMAdapter, type AdapterContext, type ChatMessage, type LLMRunOptions, sseData, providerError, llmRequestSignal } from "./adapters";
import { fetchWithRedirectPolicy } from "../ssrf";

interface ClaudeEvent {
  type: string;
  index?: number;
  message?: { usage?: { input_tokens?: number; output_tokens?: number } };
  content_block?: { type?: string; id?: string; name?: string; signature?: string };
  delta?: { type?: string; text?: string; thinking?: string; partial_json?: string; stop_reason?: string; signature?: string };
  usage?: { output_tokens?: number; input_tokens?: number };
  error?: { message?: string };
}

type Block =
  | { type: "thinking"; thinking: string; signature: string }
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; tool_use_id: string; content: string };

/** Convert neutral history to Anthropic Messages: tool calls become
 *  tool_use blocks, tool results become user tool_result blocks, and
 *  consecutive same-role turns are merged (the API requires alternation). */
export function toAnthropicMessages(messages: ChatMessage[]): Array<{ role: "user" | "assistant"; content: Block[] }> {
  const out: Array<{ role: "user" | "assistant"; content: Block[] }> = [];
  const push = (role: "user" | "assistant", blocks: Block[]) => {
    if (!blocks.length) return;
    const last = out[out.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else out.push({ role, content: blocks });
  };
  for (const m of messages) {
    if (m.role === "system") continue; // passed via top-level `system`
    if (m.role === "tool") {
      push("user", [{ type: "tool_result", tool_use_id: m.tool_call_id ?? "", content: m.content || "(empty)" }]);
      continue;
    }
    const blocks: Block[] = [];
    // With extended thinking, a tool-use turn must start with its signed
    // thinking block or the API rejects the follow-up request.
    if (m.role === "assistant" && m.reasoning && m.reasoningSignature && m.tool_calls?.length) {
      blocks.push({ type: "thinking", thinking: m.reasoning, signature: m.reasoningSignature });
    }
    if (m.content) blocks.push({ type: "text", text: m.content });
    if (m.role === "assistant") {
      for (const tc of m.tool_calls ?? []) {
        let input: unknown = {};
        try { input = JSON.parse(tc.function.arguments || "{}"); } catch {}
        blocks.push({ type: "tool_use", id: tc.id ?? "", name: tc.function.name, input });
      }
    }
    push(m.role === "assistant" ? "assistant" : "user", blocks.length ? blocks : [{ type: "text", text: "(empty)" }]);
  }
  if (out[0]?.role === "assistant") out.unshift({ role: "user", content: [{ type: "text", text: "(continue)" }] });
  return out;
}

/** Claude: thinking needs max_tokens > budget and no temperature/top_p;
 *  newer models reject temperature and top_p together. */
export function samplingParams(opts: LLMRunOptions): Record<string, unknown> {
  const max = opts.maxTokens ?? 4096;
  const budget = opts.thinkingBudget && opts.thinkingBudget >= 1024 ? Math.floor(opts.thinkingBudget) : 0;
  if (budget) return { max_tokens: Math.max(max, budget + 1024), thinking: { type: "enabled", budget_tokens: budget } };
  if (opts.temperature !== undefined) return { max_tokens: max, temperature: opts.temperature };
  if (opts.topP !== undefined) return { max_tokens: max, top_p: opts.topP };
  return { max_tokens: max, temperature: 0.7 };
}

export function anthropicAdapter(cfg: AdapterContext): LLMAdapter {
  return {
    id: "anthropic",
    async chat(opts, emit) {
      const base = (cfg.baseUrl || "https://api.anthropic.com").replace(/\/$/, "").replace(/\/v1$/, "");
      const req = llmRequestSignal("Anthropic", opts.signal);
      try {
      const res = await fetchWithRedirectPolicy(`${base}/v1/messages`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": cfg.apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: opts.model,
          system: opts.system || undefined,
          messages: toAnthropicMessages(opts.messages),
          tools: opts.tools?.length
            ? opts.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }))
            : undefined,
          ...samplingParams(opts),
          stream: true,
        }),
        signal: req.signal,
      });
      req.headersReceived();
      if (!res.ok) throw await providerError("Anthropic", res);
      if (!res.body) throw new Error("No response body");

      let inputTokens = 0;
      let outputTokens = 0;
      let stopReason = "stop";
      for await (const payload of sseData(res.body, { signal: opts.signal, provider: "Anthropic" })) {
        let ev: ClaudeEvent;
        try { ev = JSON.parse(payload); } catch { continue; }
        switch (ev.type) {
          case "message_start":
            inputTokens = ev.message?.usage?.input_tokens ?? 0;
            outputTokens = ev.message?.usage?.output_tokens ?? 0;
            break;
          case "content_block_start":
            if (ev.content_block?.type === "tool_use") {
              emit({
                type: "tool_call",
                toolCall: { index: ev.index ?? 0, id: ev.content_block.id, function: { name: ev.content_block.name ?? "", arguments: "" } },
              });
            }
            break;
          case "content_block_delta": {
            const d = ev.delta;
            if (d?.type === "text_delta" && d.text) emit({ type: "text", text: d.text });
            else if (d?.type === "thinking_delta" && d.thinking) emit({ type: "reasoning", reasoning: d.thinking });
            else if (d?.type === "signature_delta" && d.signature) emit({ type: "reasoning_signature", signature: d.signature });
            else if (d?.type === "input_json_delta" && d.partial_json) {
              emit({ type: "tool_call", toolCall: { index: ev.index ?? 0, function: { name: "", arguments: d.partial_json } } });
            }
            break;
          }
          case "message_delta":
            if (ev.delta?.stop_reason) stopReason = ev.delta.stop_reason;
            if (ev.usage?.output_tokens !== undefined) outputTokens = ev.usage.output_tokens;
            break;
          case "error":
            throw new Error(`Anthropic stream error: ${ev.error?.message ?? "unknown"}`);
        }
      }
      emit({ type: "usage", usage: { inputTokens, outputTokens } });
      emit({ type: "done", finishReason: stopReason });
      } catch (e) {
        throw req.translate(e);
      } finally {
        req.dispose();
      }
    },
  };
}
