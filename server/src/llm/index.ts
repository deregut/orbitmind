import type { LLMAdapter, AdapterContext } from "./adapters";
import { openaiAdapter } from "./openai";
import { fetchWithRedirectPolicy } from "../ssrf";
import { anthropicAdapter } from "./anthropic";
import { geminiAdapter } from "./gemini";
import {
  registerAdapter,
  getAdapterFactory,
  listAdapterIds,
} from "./adapters";

export type { LLMAdapter, LLMChunk, LLMRunOptions, LLMTool, ToolCallParam, ChatMessage, AdapterContext } from "./adapters";
export {
  getAdapterContext,
  registerAdapter,
  getAdapterFactory,
  listAdapterIds,
} from "./adapters";

// Register the built-in providers. Any additional provider is simply a
// registerAdapter(id, factory) call — the system is open-ended.
registerAdapter("openai", openaiAdapter);
registerAdapter("anthropic", anthropicAdapter);
registerAdapter("gemini", geminiAdapter);

export function createAdapter(providerId: string, cfg: AdapterContext): LLMAdapter {
  const factory = getAdapterFactory(providerId);
  if (factory) return factory(cfg);
  // Unknown provider id: if a base URL was supplied, treat it as an
  // OpenAI-compatible endpoint so any self-hosted or 3rd-party provider
  // "just works" without registering an adapter.
  if (cfg.baseUrl) return openaiAdapter(cfg);
  throw new Error(`Unknown provider: ${providerId} (register it via registerAdapter)`);
}

export async function embedWithProvider(
  providerId: string,
  cfg: AdapterContext,
  model: string,
  texts: string[],
  signal?: AbortSignal,
): Promise<number[][]> {
  // OpenAI-compatible /embeddings endpoint; providers that expose a different
  // embedding API should implement LLMAdapter.embed and callers should route
  // through that instead.
  const res = await fetchWithRedirectPolicy(`${cfg.baseUrl}/embeddings`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${cfg.apiKey}`,
    },
    body: JSON.stringify({ model, input: texts }),
    signal,
    timeoutMs: 60_000,
  });
  if (!res.ok) throw new Error(`Embedding ${res.status}: ${await res.text()}`);
  const json = (await res.json()) as { data: Array<{ embedding: number[] }> };
  return json.data.map((d) => d.embedding);
}
