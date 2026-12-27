import { type LLMAdapter, type AdapterContext, type ToolCallParam, sseData, providerError, llmRequestSignal } from "./adapters";
import { fetchWithRedirectPolicy } from "../ssrf";

interface OpenAIResponseChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      reasoning_content?: string;
      reasoning?: string;
      tool_calls?: ToolCallParam[];
    };
    finish_reason?: string | null;
  }>;
  usage?: { prompt_tokens: number; completion_tokens: number } | null;
}

function hostOf(url: string): string {
  try { return new URL(url).hostname; } catch { return ""; }
}

/** OpenAI Chat Completions (and any OpenAI-compatible endpoint). */
export function openaiAdapter(cfg: AdapterContext): LLMAdapter {
  return {
    id: "openai",
    async chat(opts, emit) {
      const base = (cfg.baseUrl || "https://api.openai.com/v1").replace(/\/$/, "");
      const official = /(^|\.)openai\.com$/i.test(hostOf(base)) || /\.openai\.azure\.com$/i.test(hostOf(base));
      // o-series / GPT-5 reasoning models take max_completion_tokens and only
      // the default temperature.
      const reasoningModel = /^(o\d|gpt-5)/i.test(opts.model.replace(/^.*\//, ""));
      const messages: unknown[] = [
        ...(opts.system ? [{ role: "system", content: opts.system }] : []),
        ...opts.messages.map((m) => {
          if (m.role === "assistant" && m.tool_calls?.length) {
            return {
              role: "assistant",
              content: m.content || null,
              // Thinking models on OpenAI-compatible APIs (DeepSeek, Kimi,
              // Qwen…) reject a tool-call turn whose reasoning was dropped.
              // OpenAI itself does not accept the field.
              ...(m.reasoning && !official ? { reasoning_content: m.reasoning } : {}),
              tool_calls: m.tool_calls.map((tc) => ({
                id: tc.id,
                type: "function",
                function: { name: tc.function.name, arguments: tc.function.arguments || "{}" },
              })),
            };
          }
          if (m.role === "tool") {
            return { role: "tool", tool_call_id: m.tool_call_id, content: m.content };
          }
          return { role: m.role, content: m.content };
        }),
      ];
      const tools = opts.tools?.length
        ? opts.tools.map((t) => ({
            type: "function",
            function: { name: t.name, description: t.description, parameters: t.parameters },
          }))
        : undefined;

      const req = llmRequestSignal("OpenAI", opts.signal);
      try {
      const res = await fetchWithRedirectPolicy(`${base}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${cfg.apiKey}` },
        body: JSON.stringify({
          model: opts.model,
          messages,
          tools,
          ...(reasoningModel
            ? { max_completion_tokens: opts.maxTokens }
            : { temperature: opts.temperature ?? 0.7, max_tokens: opts.maxTokens, ...(opts.topP !== undefined ? { top_p: opts.topP } : {}) }),
          ...(opts.reasoningEffort ? { reasoning_effort: opts.reasoningEffort } : {}),
          stream: true,
          stream_options: { include_usage: true },
        }),
        signal: req.signal,
      });
      req.headersReceived();
      if (!res.ok) throw await providerError("OpenAI", res);
      if (!res.body) throw new Error("No response body");

      let finishReason = "stop";
      // Usage arrives in a final chunk with empty `choices` after
      // finish_reason, so read until [DONE] instead of returning early.
      for await (const payload of sseData(res.body, { signal: opts.signal, provider: "OpenAI" })) {
        if (payload === "[DONE]") break;
        let json: OpenAIResponseChunk;
        try { json = JSON.parse(payload); } catch { continue; }
        const choice = json.choices?.[0];
        const delta = choice?.delta;
        if (delta?.content) emit({ type: "text", text: delta.content });
        const reasoning = delta?.reasoning_content ?? delta?.reasoning;
        if (reasoning) emit({ type: "reasoning", reasoning });
        if (delta?.tool_calls) for (const tc of delta.tool_calls) emit({ type: "tool_call", toolCall: tc });
        if (choice?.finish_reason) finishReason = choice.finish_reason;
        if (json.usage) {
          emit({ type: "usage", usage: { inputTokens: json.usage.prompt_tokens ?? 0, outputTokens: json.usage.completion_tokens ?? 0 } });
        }
      }
      emit({ type: "done", finishReason });
      } catch (e) {
        throw req.translate(e);
      } finally {
        req.dispose();
      }
    },
  };
}
