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

/**
 * Idle timeout for LLM calls: how long a provider may stay silent — before
 * the response headers, between streamed chunks, or while an error body is
 * read — before the call is aborted. Without it a provider that accepts the
 * request and then stalls hangs the run forever (the run signal only fires
 * on an explicit stop). Override with LLM_IDLE_TIMEOUT_MS; 0 disables.
 */
export function llmIdleTimeoutMs(): number {
  const v = Number(process.env.LLM_IDLE_TIMEOUT_MS);
  return Number.isFinite(v) && v >= 0 && process.env.LLM_IDLE_TIMEOUT_MS !== undefined ? v : 120_000;
}

export class LLMIdleTimeoutError extends Error {
  constructor(provider: string, idleMs: number) {
    super(`${provider} sent no data for ${idleMs / 1000}s (idle timeout) — the provider connection appears stalled. Raise LLM_IDLE_TIMEOUT_MS if this provider is legitimately slow to first token.`);
    this.name = "LLMIdleTimeoutError";
  }
}

/**
 * Signal for one LLM request: fires when the run is stopped OR when the
 * connect phase (until `headersReceived()`) exceeds the idle timeout.
 * A plain AbortSignal.timeout() cannot be used for the fetch itself — it
 * would also kill a healthy stream that simply runs longer than the
 * timeout. After the headers arrive, per-chunk idle is enforced by
 * sseData / providerError instead.
 */
export interface LLMRequestSignal {
  signal: AbortSignal;
  headersReceived(): void;
  /** Translate a rejection caused by the idle timeout into a clear error. */
  translate(err: unknown): unknown;
  dispose(): void;
}

export function llmRequestSignal(provider: string, runSignal?: AbortSignal): LLMRequestSignal {
  const idleMs = llmIdleTimeoutMs();
  const controller = new AbortController();
  let idleFired = false;
  const onRunAbort = () => controller.abort(runSignal?.reason);
  if (runSignal?.aborted) controller.abort(runSignal.reason);
  else runSignal?.addEventListener("abort", onRunAbort, { once: true });
  const timer = idleMs > 0
    ? setTimeout(() => { idleFired = true; controller.abort(new LLMIdleTimeoutError(provider, idleMs)); }, idleMs)
    : null;
  return {
    signal: controller.signal,
    headersReceived() { if (timer) clearTimeout(timer); },
    translate(err) {
      if (idleFired && !runSignal?.aborted) return new LLMIdleTimeoutError(provider, idleMs);
      return err;
    },
    dispose() {
      if (timer) clearTimeout(timer);
      runSignal?.removeEventListener("abort", onRunAbort);
    },
  };
}

export interface SseDataOptions {
  /** Aborting cancels the read (run stop). */
  signal?: AbortSignal;
  /** Max silence between chunks; defaults to llmIdleTimeoutMs(). 0 = off. */
  idleTimeoutMs?: number;
  /** Provider name for the idle-timeout error message. */
  provider?: string;
}

/** Read an SSE response body and yield each `data:` payload. Handles CRLF
 *  and multi-line data fields. Each chunk read is bounded by an idle
 *  timeout so a stalled stream cannot hang the caller forever. */
export async function* sseData(body: ReadableStream<Uint8Array>, opts: SseDataOptions = {}): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const idleMs = opts.idleTimeoutMs ?? llmIdleTimeoutMs();
  let buffer = "";
  let data: string[] = [];
  const readChunk = async (): Promise<ReadableStreamReadResult<Uint8Array>> => {
    if (opts.signal?.aborted) throw Object.assign(new Error("Aborted"), { name: "AbortError" });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const guards: Array<Promise<never>> = [];
    if (idleMs > 0) {
      guards.push(new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new LLMIdleTimeoutError(opts.provider ?? "Provider", idleMs));
          reader.cancel().catch(() => {});
        }, idleMs);
      }));
    }
    if (opts.signal) {
      guards.push(new Promise<never>((_, reject) => {
        onAbort = () => {
          reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
          reader.cancel().catch(() => {});
        };
        opts.signal!.addEventListener("abort", onAbort, { once: true });
      }));
    }
    try {
      return await Promise.race([reader.read(), ...guards]);
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort) opts.signal?.removeEventListener("abort", onAbort);
    }
  };
  try {
    while (true) {
      const { done, value } = await readChunk();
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

export async function providerError(
  name: string,
  res: Response,
  opts: { idleTimeoutMs?: number } = {},
): Promise<Error> {
  // The error body gets the same idle bound as the stream: a provider that
  // sends error headers and then stalls must not hang the run either.
  const idleMs = opts.idleTimeoutMs ?? llmIdleTimeoutMs();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const text = (await Promise.race([
    res.text().catch(() => ""),
    new Promise<string>((resolve) => {
      if (idleMs <= 0) return;
      timer = setTimeout(() => { res.body?.cancel().catch(() => {}); resolve(""); }, idleMs);
    }),
  ]).finally(() => { if (timer) clearTimeout(timer); })).slice(0, 500);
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
