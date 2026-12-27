import type { EmbeddingConfig, Settings } from "@orbitmind/shared";
import { callCustom, keyFor, providerFetch, trimSlash, apiUrl } from "./http";
import { embedTexts, hashEmbedding, HASH_EMBED_DIM } from "../llm/embeddings";
import { loadSettings, resolveEmbedProvider } from "../llm/config";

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

async function embedBatch(cfg: EmbeddingConfig, texts: string[], purpose: EmbedPurpose): Promise<number[][]> {
  const key = await keyFor(cfg.keyRef);
  const model = cfg.model ?? "";
  const base = cfg.baseUrl ? trimSlash(cfg.baseUrl) : "";
  const dims = cfg.dimensions && cfg.dimensions > 0 ? cfg.dimensions : undefined;
  const json = (body: unknown, headers: Record<string, string> = {}) => ({
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

  switch (cfg.provider) {
    case "hash":
      return texts.map((t) => hashEmbedding(t, dims ?? HASH_EMBED_DIM));
    case "openai": {
      const j = (await providerFetch("Embeddings", `${base || "https://api.openai.com/v1"}/embeddings`,
        json({ model, input: texts, ...(dims ? { dimensions: dims } : {}) }, key ? { authorization: `Bearer ${key}` } : {}))) as { data?: Array<{ embedding: number[]; index?: number }> };
      const data = [...(j.data ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
      return checkVectors("Embeddings", data.map((d) => d.embedding), texts.length);
    }
    case "gemini": {
      const m = model.startsWith("models/") ? model : `models/${model}`;
      const j = (await providerFetch("Gemini embed", `${base || "https://generativelanguage.googleapis.com/v1beta"}/${m}:batchEmbedContents`,
        json({
          requests: texts.map((text) => ({
            model: m,
            content: { parts: [{ text }] },
            taskType: purpose === "query" ? "RETRIEVAL_QUERY" : "RETRIEVAL_DOCUMENT",
            ...(dims ? { outputDimensionality: dims } : {}),
          })),
        }, { "x-goog-api-key": key }))) as { embeddings?: Array<{ values: number[] }> };
      return checkVectors("Gemini embed", (j.embeddings ?? []).map((e) => e.values), texts.length);
    }
    case "cohere": {
      const j = (await providerFetch("Cohere embed", apiUrl(base || "https://api.cohere.com", "/v2/embed"),
        json({
          model, texts, embedding_types: ["float"],
          input_type: purpose === "query" ? "search_query" : "search_document",
          ...(dims ? { output_dimension: dims } : {}),
        }, { authorization: `Bearer ${key}` }))) as { embeddings?: { float?: number[][] } };
      return checkVectors("Cohere embed", j.embeddings?.float, texts.length);
    }
    case "voyage": {
      const j = (await providerFetch("Voyage embed", apiUrl(base || "https://api.voyageai.com", "/v1/embeddings"),
        json({ model, input: texts, input_type: purpose, ...(dims ? { output_dimension: dims } : {}) }, { authorization: `Bearer ${key}` }))) as { data?: Array<{ embedding: number[]; index?: number }> };
      const data = [...(j.data ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
      return checkVectors("Voyage embed", data.map((d) => d.embedding), texts.length);
    }
    case "jina": {
      const j = (await providerFetch("Jina embed", apiUrl(base || "https://api.jina.ai", "/v1/embeddings"),
        json({
          model, input: texts,
          task: purpose === "query" ? "retrieval.query" : "retrieval.passage",
          ...(dims ? { dimensions: dims } : {}),
        }, { authorization: `Bearer ${key}` }))) as { data?: Array<{ embedding: number[]; index?: number }> };
      const data = [...(j.data ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
      return checkVectors("Jina embed", data.map((d) => d.embedding), texts.length);
    }
    case "custom": {
      if (!cfg.custom) throw new Error("Custom embedding provider is not configured");
      const out = await callCustom("Custom embed", cfg.custom, { texts, model, key, purpose, dimensions: dims ?? null });
      return checkVectors("Custom embed", out, texts.length);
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
export async function embed(texts: string[], purpose: EmbedPurpose = "document", settings?: Settings | null): Promise<EmbedOutput> {
  if (texts.length === 0) return { vectors: [], provider: "none", model: "" };
  const s = settings === undefined ? await loadSettings().catch(() => null) : settings;
  const cfg = s?.embedding;
  if (cfg && cfg.provider !== "auto") {
    const vectors: number[][] = [];
    for (let i = 0; i < texts.length; i += BATCH) vectors.push(...(await embedBatch(cfg, texts.slice(i, i + BATCH), purpose)));
    return { vectors, provider: cfg.provider, model: cfg.model ?? "" };
  }
  const legacy = await resolveEmbedProvider(s).catch(() => null);
  const res = await embedTexts(legacy?.provider ?? null, legacy?.apiKey ?? "", texts);
  return { vectors: res.map((r) => r.embedding), provider: res[0]?.provider ?? "hash", model: res[0]?.model ?? "hash" };
}
