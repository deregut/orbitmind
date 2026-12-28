import { type LLMAdapter, type AdapterContext, type ChatMessage, type LLMRunOptions, sseData, providerError, llmRequestSignal } from "./adapters";
import { fetchWithRedirectPolicy } from "../ssrf";

interface GeminiPart {
  text?: string;
  thought?: boolean;
  functionCall?: { name: string; args?: Record<string, unknown> };
  thoughtSignature?: string;
  functionResponse?: { name: string; response: Record<string, unknown> };
}
interface GeminiChunk {
  candidates?: Array<{ content?: { parts?: GeminiPart[] }; finishReason?: string }>;
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
}

// Gemini accepts an OpenAPI subset; drop JSON-Schema keywords it rejects.
const UNSUPPORTED = new Set(["additionalProperties", "$schema", "$id", "$ref", "default", "examples", "const"]);
export function toGeminiSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(toGeminiSchema);
  if (!schema || typeof schema !== "object") return schema;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema)) if (!UNSUPPORTED.has(k)) out[k] = toGeminiSchema(v);
  return out;
}

export function toGeminiContents(messages: ChatMessage[]): Array<{ role: "user" | "model"; parts: GeminiPart[] }> {
  const out: Array<{ role: "user" | "model"; parts: GeminiPart[] }> = [];
  const push = (role: "user" | "model", parts: GeminiPart[]) => {
    if (!parts.length) return;
    const last = out[out.length - 1];
    if (last && last.role === role) last.parts.push(...parts);
    else out.push({ role, parts });
  };
  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role === "tool") {
      push("user", [{ functionResponse: { name: m.name ?? "tool", response: { content: m.content } } }]);
      continue;
    }
    const parts: GeminiPart[] = [];
    if (m.content) parts.push({ text: m.content });
    if (m.role === "assistant") {
      for (const tc of m.tool_calls ?? []) {
        let args: Record<string, unknown> = {};
        try { args = JSON.parse(tc.function.arguments || "{}"); } catch {}
        parts.push({ functionCall: { name: tc.function.name, args }, ...(tc.thought_signature ? { thoughtSignature: tc.thought_signature } : {}) });
      }
    }
    push(m.role === "assistant" ? "model" : "user", parts.length ? parts : [{ text: "(empty)" }]);
  }
  return out;
}

/** Gemini 3 takes a thinking level, Gemini 2.5 a thinking budget. */
export function geminiGenerationConfig(opts: LLMRunOptions): Record<string, unknown> {
  const cfg: Record<string, unknown> = { temperature: opts.temperature ?? 0.7, maxOutputTokens: opts.maxTokens };
  if (opts.topP !== undefined) cfg.topP = opts.topP;
  const gen3 = /gemini-3/i.test(opts.model);
  if (gen3 && opts.reasoningEffort) {
    cfg.thinkingConfig = { thinkingLevel: opts.reasoningEffort === "high" || opts.reasoningEffort === "medium" ? "high" : "low" };
  } else if (!gen3 && opts.thinkingBudget !== undefined) {
    cfg.thinkingConfig = { thinkingBudget: Math.floor(opts.thinkingBudget) };
  }
  return cfg;
}

export function geminiAdapter(cfg: AdapterContext): LLMAdapter {
  return {
    id: "gemini",
    async chat(opts, emit) {
      const base = (cfg.baseUrl || "https://generativelanguage.googleapis.com/v1beta").replace(/\/$/, "");
      const url = `${base}/models/${encodeURIComponent(opts.model)}:streamGenerateContent?alt=sse`;
      const req = llmRequestSignal("Gemini", opts.signal);
      try {
      const res = await fetchWithRedirectPolicy(url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": cfg.apiKey },
        body: JSON.stringify({
          systemInstruction: opts.system ? { parts: [{ text: opts.system }] } : undefined,
          contents: toGeminiContents(opts.messages),
          tools: opts.tools?.length
            ? [{ functionDeclarations: opts.tools.map((t) => ({ name: t.name, description: t.description, parameters: toGeminiSchema(t.parameters) })) }]
            : undefined,
          generationConfig: geminiGenerationConfig(opts),
        }),
        signal: req.signal,
      });
      req.headersReceived();
      if (!res.ok) throw await providerError("Gemini", res);
      if (!res.body) throw new Error("No response body");

      let finishReason = "stop";
      let usage = { inputTokens: 0, outputTokens: 0 };
      let callIndex = 0;
      for await (const payload of sseData(res.body, { signal: opts.signal, provider: "Gemini" })) {
        let json: GeminiChunk;
        try { json = JSON.parse(payload); } catch { continue; }
        const cand = json.candidates?.[0];
        for (const part of cand?.content?.parts ?? []) {
          if (part.functionCall) {
            const i = callIndex++;
            emit({
              type: "tool_call",
              toolCall: {
                index: i,
                id: `gemini_call_${Date.now()}_${i}`,
                function: { name: part.functionCall.name, arguments: JSON.stringify(part.functionCall.args ?? {}) },
                ...(part.thoughtSignature ? { thought_signature: part.thoughtSignature } : {}),
              },
            });
          } else if (part.text) {
            emit(part.thought ? { type: "reasoning", reasoning: part.text } : { type: "text", text: part.text });
          }
        }
        if (cand?.finishReason) finishReason = cand.finishReason;
        if (json.usageMetadata) {
          usage = { inputTokens: json.usageMetadata.promptTokenCount ?? 0, outputTokens: json.usageMetadata.candidatesTokenCount ?? 0 };
        }
      }
      emit({ type: "usage", usage });
      emit({ type: "done", finishReason });
      } catch (e) {
        throw req.translate(e);
      } finally {
        req.dispose();
      }
    },
  };
}
