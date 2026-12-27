import type { ModelProviderConfig } from "@orbitmind/shared";

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_call_id?: string;
  name?: string;
  tool_calls?: ToolCallParam[];
  /** Assistant reasoning text. Thinking models that call tools (DeepSeek,
   *  Kimi, Qwen…) require it to be sent back within the same turn. */
  reasoning?: string;
  /** Anthropic extended thinking: the block's signature, required to send
   *  the thinking back in a tool-use turn. */
  reasoningSignature?: string;
}

export interface ToolCallParam {
  id?: string;
  index?: number;
  type?: string;
  function: { name: string; arguments: string };
  /** Gemini thought signature; must be echoed back with the call or the next
   *  request is rejected (Gemini 2.5/3 thinking models). */
  thought_signature?: string;
}

export interface LLMTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface LLMRunOptions {
  model: string;
  system?: string;
  /** Provider-neutral history: assistant turns carry `tool_calls`, tool
   *  results carry `tool_call_id` + `name`. Each adapter converts it. */
  messages: ChatMessage[];
  tools?: LLMTool[];
  temperature?: number;
  topP?: number;
  reasoningEffort?: "minimal" | "low" | "medium" | "high";
  /** Extended thinking budget in tokens; 0/undefined = off. */
  thinkingBudget?: number;
  maxTokens?: number;
  signal?: AbortSignal;
}

export interface LLMChunk {
  type: "text" | "reasoning" | "reasoning_signature" | "tool_call" | "usage" | "done";
  text?: string;
  reasoning?: string;
  /** For "reasoning_signature": the signature of the thinking just streamed. */
  signature?: string;
  toolCall?: ToolCallParam;
  usage?: { inputTokens: number; outputTokens: number };
  finishReason?: string;
}

export interface LLMAdapter {
  id: string;
  chat(opts: LLMRunOptions, emit: (chunk: LLMChunk) => void): Promise<void>;
  embed?(texts: string[]): Promise<number[][]>;
}

export interface AdapterContext {
  baseUrl: string;
  apiKey: string;
}

export type AdapterFactory = (cfg: AdapterContext) => LLMAdapter;

export function getAdapterContext(cfg: ModelProviderConfig, apiKey: string): AdapterContext {
  return { baseUrl: cfg.baseUrl ?? "", apiKey };
}

/** Read an SSE response body and yield each `data:` payload. Handles CRLF
 *  and multi-line data fields. */
export async function* sseData(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let data: string[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl).replace(/\r$/, "");
        buffer = buffer.slice(nl + 1);
        if (line === "") {
          if (data.length) { yield data.join("\n"); data = []; }
        } else if (line.startsWith("data:")) {
          data.push(line.slice(5).replace(/^ /, ""));
        }
      }
    }
    const tail = buffer.replace(/\r$/, "");
    if (tail.startsWith("data:")) data.push(tail.slice(5).replace(/^ /, ""));
    if (data.length) yield data.join("\n");
  } finally {
    reader.releaseLock();
  }
}

/** Error from a provider HTTP response; carries the status and Retry-After
 *  so the agent loop can decide whether to retry. */
export class ProviderError extends Error {
  constructor(message: string, public status: number, public retryAfterMs?: number) { super(message); this.name = "ProviderError"; }
}

export async function providerError(name: string, res: Response): Promise<Error> {
  const text = (await res.text().catch(() => "")).slice(0, 500);
  const ra = res.headers.get("retry-after");
  let retryAfterMs: number | undefined;
  if (ra) {
    const secs = Number(ra);
    retryAfterMs = Number.isFinite(secs) ? secs * 1000 : Math.max(0, Date.parse(ra) - Date.now()) || undefined;
  }
  return new ProviderError(`${name} ${res.status}: ${text}`, res.status, retryAfterMs);
}

// ---------- Open provider registry ----------
// Any provider can be registered by id; adding a new provider is just a
// `registerAdapter(id, factory)` call — no switch cases, no closed unions.

const registry = new Map<string, AdapterFactory>();

export function registerAdapter(providerId: string, factory: AdapterFactory): void {
  registry.set(providerId, factory);
}

export function getAdapterFactory(providerId: string): AdapterFactory | undefined {
  return registry.get(providerId);
}

export function listAdapterIds(): string[] {
  return [...registry.keys()];
}
