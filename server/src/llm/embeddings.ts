import type { ModelProviderConfig } from "@orbitmind/shared";
import { providerTargetUrl } from "./config";
import { fetchWithRedirectPolicy } from "../ssrf";

/**
 * Multi-provider embedding support.
 *
 * OpenAI-compatible providers expose `POST /embeddings`. Gemini uses its own
 * `content.embedContent` endpoint. Other providers expose OpenAI-compatible
 * `/v1/embeddings`. We route per provider, and fall back to a deterministic
 * hash-based vector when no embed provider/credentials are configured so the
 * pipeline still works end-to-end (keyword-side) without a model.
 */

export type EmbeddingResult = {
  embedding: number[];
  provider: string;
  model: string;
  usedHashFallback: boolean;
};

/** Dimension of the hash fallback (has a dedicated HNSW index). */
export const HASH_EMBED_DIM = 384;
const BATCH = 96;

export async function embedTexts(
  provider: ModelProviderConfig | null,
  apiKey: string,
  texts: string[],
  signal?: AbortSignal,
): Promise<EmbeddingResult[]> {
  if (texts.length > BATCH) {
    const out: EmbeddingResult[] = [];
    for (let i = 0; i < texts.length; i += BATCH) {
      out.push(...(await embedTexts(provider, apiKey, texts.slice(i, i + BATCH), signal)));
    }
    return out;
  }
  if (texts.length === 0) return [];
  if (!provider || !provider.embeddingModel) {
    return texts.map((t) => ({
      embedding: hashEmbedding(t, HASH_EMBED_DIM),
      provider: "hash",
      model: "hash",
      usedHashFallback: true,
    }));
  }
  const model = provider.embeddingModel;
  // Same effective endpoint the vault key was bound to in resolveProvider.
  const base = providerTargetUrl(provider).replace(/\/+$/, "");

  if (provider.id === "gemini") {
    const out: EmbeddingResult[] = [];
    for (const text of texts) {
      const res = await fetchWithRedirectPolicy(`${base}/models/${model}:embedContent`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify({ content: { parts: [{ text }] } }),
        signal,
        timeoutMs: 60_000,
      });
      if (!res.ok) throw new Error(`Gemini embed ${res.status}: ${await res.text()}`);
      const json = (await res.json()) as { embedding?: { values?: number[] } };
      const values = json.embedding?.values;
      if (!values?.length) throw new Error("Gemini returned an empty embedding");
      out.push({ embedding: values, provider: provider.id, model, usedHashFallback: false });
    }
    return out;
  }

  // OpenAI-compatible (incl. custom providers).
  const res = await fetchWithRedirectPolicy(`${base}/embeddings`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model, input: texts }),
    signal,
    timeoutMs: 60_000,
  });
  if (!res.ok) throw new Error(`Embedding ${res.status}: ${await res.text()}`);
  const json = (await res.json()) as { data: Array<{ embedding: number[]; index?: number }>; model?: string };
  const usedModel = json.model ?? model;
  if (!Array.isArray(json.data) || json.data.length !== texts.length) {
    throw new Error(`Embedding provider returned ${json.data?.length ?? 0} vectors for ${texts.length} inputs`);
  }
  const ordered = [...json.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  return ordered.map((d) => ({
    embedding: d.embedding,
    provider: provider.id,
    model: usedModel,
    usedHashFallback: false,
  }));
}

/** Deterministic hashing-embedding (fallback when no model is configured). */
export function hashEmbedding(text: string, dim = 384): number[] {
  const vec = new Array(dim).fill(0);
  const words = text.toLowerCase().match(/[\w]+|[\u4e00-\u9fff]/g) ?? [];
  for (let i = 0; i < words.length; i++) {
    let h = 0;
    for (let j = 0; j < words[i]!.length; j++) {
      h = (h * 31 + words[i]!.charCodeAt(j)) >>> 0;
    }
    const idx = h % dim;
    const sign = h & 1 ? 1 : -1;
    vec[idx] = (vec[idx] ?? 0) + sign;
  }
  // L2-normalize
  const norm = Math.sqrt(vec.reduce((a, b) => a + b * b, 0)) || 1;
  return vec.map((v) => v / norm);
}

/** Format a vector as a pgvector literal, rejecting non-finite values. */
export function toPgVector(v: number[]): string {
  if (!v.every((x) => Number.isFinite(x))) throw new Error("Embedding contains non-finite values");
  return `[${v.join(",")}]`;
}
