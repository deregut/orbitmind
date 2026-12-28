import type { EmbeddingConfig, Settings } from "@orbitmind/shared";
import { callCustom, keyFor, providerFetch, trimSlash, apiUrl, estimateInputTokens, recordProviderUsage } from "./http";
import { assertWithinSpendCap } from "../usage";
import { embedTexts, hashEmbedding, HASH_EMBED_DIM } from "../llm/embeddings";
import { loadSettings, resolveEmbedProvider, MissingProviderKeyError } from "../llm/config";
import { hostOfTarget } from "../vault";

export type EmbedPurpose = "document" | "query";

export interface EmbedOutput {
  vectors: number[][];
  provider: string;
  model: string;
}

const BATCH = 64;

function checkVectors(name: string, vectors: unknown, expected: number): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== expected || !vectors.every((v) => Array.isArray(v) && v.length > 0)) {
    throw new Error(`${name}: expected ${expected} embedding vectors`);
  }
  const dim = (vectors[0] as number[]).length;
  if (!vectors.every((v) => (v as number[]).length === dim)) throw new Error(`${name}: vectors have mixed dimensions`);
  return vectors as number[][];
}

/** Default endpoint per provider, used when no baseUrl is configured. The
 *  vault key is bound to this effective target, never resolved unscoped. */
const DEFAULT_BASE: Record<string, string> = {
  openai: "https://api.openai.com/v1",
  gemini: "https://generativelanguage.googleapis.com/v1beta",
  cohere: "https://api.cohere.com",
  voyage: "https://api.voyageai.com",
  jina: "https://api.jina.ai",
};

interface BatchResult { vectors: number[][]; reportedTokens?: number }

async function embedBatch(cfg: EmbeddingConfig, texts: string[], purpose: EmbedPurpose, signal?: AbortSignal): Promise<BatchResult> {
  const model = cfg.model ?? "";
  const base = cfg.baseUrl ? trimSlash(cfg.baseUrl) : "";
  const target = cfg.provider === "custom" ? cfg.custom?.url ?? "" : base || DEFAULT_BASE[cfg.provider] || "";
  const key = cfg.provider === "hash" ? "" : await keyFor(cfg.keyRef, target);
  if (cfg.provider !== "hash" && cfg.keyRef && !key) throw new MissingProviderKeyError(cfg.keyRef, hostOfTarget(target));
  const dims = cfg.dimensions && cfg.dimensions > 0 ? cfg.dimensions : undefined;
  const json = (body: unknown, headers: Record<string, string> = {}) => ({
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal,
  });

  switch (cfg.provider) {
    case "hash":
      return { vectors: texts.map((t) => hashEmbedding(t, dims ?? HASH_EMBED_DIM)) };
    case "openai": {
      const j = (await providerFetch("Embeddings", `${target}/embeddings`,
        json({ model, input: texts, ...(dims ? { dimensions: dims } : {}) }, key ? { authorization: `Bearer ${key}` } : {}))) as { data?: Array<{ embedding: number[]; index?: number }>; usage?: { prompt_tokens?: number; total_tokens?: number } };
      const data = [...(j.data ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
      return { vectors: checkVectors("Embeddings", data.map((d) => d.embedding), texts.length), reportedTokens: j.usage?.prompt_tokens ?? j.usage?.total_tokens };
    }
    case "gemini": {
      const m = model.startsWith("models/") ? model : `models/${model}`;
      const j = (await providerFetch("Gemini embed", `${target}/${m}:batchEmbedContents`,
        json({
          requests: texts.map((text) => ({
            model: m,
            content: { parts: [{ text }] },
            taskType: purpose === "query" ? "RETRIEVAL_QUERY" : "RETRIEVAL_DOCUMENT",
            ...(dims ? { outputDimensionality: dims } : {}),
          })),
        }, { "x-goog-api-key": key }))) as { embeddings?: Array<{ values: number[] }> };
      return { vectors: checkVectors("Gemini embed", (j.embeddings ?? []).map((e) => e.values), texts.length) };
    }
    case "cohere": {
      const j = (await providerFetch("Cohere embed", apiUrl(target, "/v2/embed"),
        json({
          model, texts, embedding_types: ["float"],
          input_type: purpose === "query" ? "search_query" : "search_document",
          ...(dims ? { output_dimension: dims } : {}),
        }, { authorization: `Bearer ${key}` }))) as { embeddings?: { float?: number[][] }; meta?: { billed_units?: { input_tokens?: number } } };
      return { vectors: checkVectors("Cohere embed", j.embeddings?.float, texts.length), reportedTokens: j.meta?.billed_units?.input_tokens };
    }
    case "voyage": {
      const j = (await providerFetch("Voyage embed", apiUrl(target, "/v1/embeddings"),
        json({ model, input: texts, input_type: purpose, ...(dims ? { output_dimension: dims } : {}) }, { authorization: `Bearer ${key}` }))) as { data?: Array<{ embedding: number[]; index?: number }>; usage?: { total_tokens?: number } };
      const data = [...(j.data ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
      return { vectors: checkVectors("Voyage embed", data.map((d) => d.embedding), texts.length), reportedTokens: j.usage?.total_tokens };
    }
    case "jina": {
      const j = (await providerFetch("Jina embed", apiUrl(target, "/v1/embeddings"),
        json({
          model, input: texts,
          task: purpose === "query" ? "retrieval.query" : "retrieval.passage",
          ...(dims ? { dimensions: dims } : {}),
        }, { authorization: `Bearer ${key}` }))) as { data?: Array<{ embedding: number[]; index?: number }>; usage?: { total_tokens?: number } };
      const data = [...(j.data ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
      return { vectors: checkVectors("Jina embed", data.map((d) => d.embedding), texts.length), reportedTokens: j.usage?.total_tokens };
    }
    case "custom": {
      if (!cfg.custom) throw new Error("Custom embedding provider is not configured");
      const out = await callCustom("Custom embed", cfg.custom, { texts, model, purpose, dimensions: dims ?? null }, cfg.keyRef, undefined, signal);
      return { vectors: checkVectors("Custom embed", out, texts.length) };
    }
    default:
      throw new Error(`Unknown embedding provider: ${cfg.provider}`);
  }
}

/**
 * Embed texts with the configured provider.
 *  - Settings → Embedding (any provider, incl. custom HTTP) when set
 *  - otherwise ("auto") the first chat provider with an embeddingModel
 *  - otherwise the deterministic hash fallback
 */
/**
 * Query embeddings are cached for a few minutes, and concurrent requests for
 * the same text share one call: memory recall and knowledge-base search embed
 * the same user message on every turn.
 */
const QUERY_CACHE_MS = 5 * 60_000;
const QUERY_CACHE_MAX = 500;
const queryCache = new Map<string, { at: number; out: Promise<EmbedOutput> }>();

export function clearQueryEmbeddingCache(): void {
  queryCache.clear();
}

export async function embed(texts: string[], purpose: EmbedPurpose = "document", settings?: Settings | null, signal?: AbortSignal): Promise<EmbedOutput> {
  if (texts.length === 0) return { vectors: [], provider: "none", model: "" };
  const s = settings === undefined ? await loadSettings().catch(() => null) : settings;
  if (purpose === "query" && texts.length === 1) {
    const key = JSON.stringify([s?.embedding ?? null, s?.models?.map((m) => [m.id, m.embeddingModel, m.baseUrl]) ?? null, texts[0]]);
    const hit = queryCache.get(key);
    if (hit && Date.now() - hit.at < QUERY_CACHE_MS) return raceAbort(hit.out, signal);
    // The cached computation is shared, so it is not tied to one caller's
    // signal (one run stopping must not poison the cache for others); it is
    // still bounded by the per-request timeouts, and this caller can stop
    // waiting via raceAbort.
    const out = embedUncached(texts, purpose, s);
    queryCache.set(key, { at: Date.now(), out });
    out.catch(() => queryCache.delete(key));
    if (queryCache.size > QUERY_CACHE_MAX) queryCache.delete(queryCache.keys().next().value!);
    return raceAbort(out, signal);
  }
  return embedUncached(texts, purpose, s, signal);
}

/** Reject as soon as `signal` aborts, without cancelling the shared work. */
function raceAbort<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return p;
  if (signal.aborted) return Promise.reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
  return Promise.race([
    p,
    new Promise<never>((_, reject) =>
      signal.addEventListener("abort", () => reject(Object.assign(new Error("Aborted"), { name: "AbortError" })), { once: true })),
  ]);
}

async function embedUncached(texts: string[], purpose: EmbedPurpose, s: Settings | null, signal?: AbortSignal): Promise<EmbedOutput> {
  const cfg = s?.embedding;
  if (cfg && cfg.provider !== "auto") {
    if (cfg.provider !== "hash") await assertWithinSpendCap(s);
    const vectors: number[][] = [];
    let reported = 0;
    let allReported = true;
    for (let i = 0; i < texts.length; i += BATCH) {
      const batch = await embedBatch(cfg, texts.slice(i, i + BATCH), purpose, signal);
      vectors.push(...batch.vectors);
      if (batch.reportedTokens === undefined) allReported = false;
      else reported += batch.reportedTokens;
    }
    if (cfg.provider !== "hash") {
      // Provider-reported tokens when every batch reported them; otherwise a
      // chars/4 estimate so the call still shows up in usage.
      // Fire-and-forget: retrieval blocks the first token, bookkeeping
      // must not add a round trip to it.
      void recordProviderUsage("embedding", cfg.provider, cfg.model ?? "",
        allReported && reported > 0 ? reported : estimateInputTokens(texts));
    }
    return { vectors, provider: cfg.provider, model: cfg.model ?? "" };
  }
  const legacy = await resolveEmbedProvider(s).catch((e) => {
    if (e instanceof MissingProviderKeyError) throw e;
    return null;
  });
  if (legacy?.provider?.embeddingModel) await assertWithinSpendCap(s);
  const res = await embedTexts(legacy?.provider ?? null, legacy?.apiKey ?? "", texts, signal);
  const provider = res[0]?.provider ?? "hash";
  const model = res[0]?.model ?? "hash";
  if (provider !== "hash") {
    void recordProviderUsage("embedding", provider, model, estimateInputTokens(texts));
  }
  return { vectors: res.map((r) => r.embedding), provider, model };
}
