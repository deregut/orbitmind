import type { RerankConfig, Settings } from "@orbitmind/shared";
import { callCustom, keyFor, providerFetch, trimSlash, apiUrl, estimateInputTokens, recordProviderUsage } from "../providers/http";
import { assertWithinSpendCap } from "../usage";

/**
 * Rerank providers:
 *  - none, jina, cohere, voyage (hosted; base URL overridable for proxies)
 *  - cross-encoder: any TEI-style `POST {baseUrl}/rerank {query, texts}`
 *  - custom: fully templated HTTP integration
 */

export interface RerankProviderConfig {
  strategy: "jina" | "cohere" | "voyage" | "cross-encoder" | "custom" | "none";
  model?: string;
  keyRef?: string;
  baseUrl?: string;
  custom?: RerankConfig["custom"];
}

export interface RerankInput {
  query: string;
  documents: string[];
  config?: RerankProviderConfig;
  apiKey?: string;
}

export interface RerankResult {
  index: number;
  score: number;
}

const DEFAULT_BASE: Record<string, string> = {
  jina: "https://api.jina.ai",
  cohere: "https://api.cohere.com",
  voyage: "https://api.voyageai.com",
};
const PATH: Record<string, string> = { jina: "/v1/rerank", cohere: "/v2/rerank", voyage: "/v1/rerank" };

export function rerankConfigFrom(cfg: RerankConfig | undefined): RerankProviderConfig | undefined {
  if (!cfg || cfg.provider === "none") return undefined;
  return { strategy: cfg.provider, model: cfg.model, keyRef: cfg.keyRef, baseUrl: cfg.baseUrl, custom: cfg.custom };
}

/** Settings → Rerank, falling back to the legacy kb.useReranker fields. */
export function effectiveRerank(settings: Settings | null | undefined): RerankProviderConfig | undefined {
  const fromNew = rerankConfigFrom(settings?.rerank);
  if (fromNew) return fromNew;
  const kb = settings?.kb;
  if (kb?.useReranker && kb.rerankerProvider) {
    return { strategy: kb.rerankerProvider, model: kb.rerankerModel, keyRef: kb.rerankerKeyRef };
  }
  return undefined;
}

export async function rerankDocuments(p: RerankInput): Promise<RerankResult[]> {
  const cfg = p.config;
  const docs = p.documents;
  if (!cfg || cfg.strategy === "none" || docs.length === 0) return docs.map((_, i) => ({ index: i, score: 0 }));
  await assertWithinSpendCap();
  // Effective target host the key may be sent to (custom: its templated URL,
  // resolved inside callCustom). An explicitly passed apiKey is the caller's
  // own credential, not a vault secret, so it is used as-is.
  const crossBase = cfg.baseUrl ?? (cfg.model && /^https?:/.test(cfg.model) ? cfg.model : "");
  const target = cfg.strategy === "custom" ? cfg.custom?.url ?? ""
    : cfg.strategy === "cross-encoder" ? crossBase
    : cfg.baseUrl ? trimSlash(cfg.baseUrl) : DEFAULT_BASE[cfg.strategy] ?? "";
  const key = p.apiKey ?? (cfg.strategy === "custom" ? "" : await keyFor(cfg.keyRef, target));

  let results: RerankResult[];
  let reportedTokens: number | undefined;
  switch (cfg.strategy) {
    case "jina":
    case "cohere":
    case "voyage": {
      const base = cfg.baseUrl ? trimSlash(cfg.baseUrl) : DEFAULT_BASE[cfg.strategy]!;
      const body = cfg.strategy === "voyage"
        ? { model: cfg.model, query: p.query, documents: docs, top_k: docs.length }
        : { model: cfg.model, query: p.query, documents: docs, top_n: docs.length };
      const json = (await providerFetch(`Rerank (${cfg.strategy})`, apiUrl(base, PATH[cfg.strategy]!), {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify(body),
      })) as { results?: Array<{ index: number; relevance_score: number }>; data?: Array<{ index: number; relevance_score: number }>; usage?: { total_tokens?: number } };
      reportedTokens = json.usage?.total_tokens;
      results = (json.results ?? json.data ?? []).map((r) => ({ index: r.index, score: r.relevance_score }));
      break;
    }
    case "cross-encoder": {
      // Back-compat: older configs put the URL in `model`.
      const base = cfg.baseUrl ?? (cfg.model && /^https?:/.test(cfg.model) ? cfg.model : "");
      if (!base) throw new Error("Cross-encoder rerank needs a base URL");
      const url = /\/rerank$/.test(base) ? base : `${trimSlash(base)}/rerank`;
      const json = (await providerFetch("Cross-encoder", url, {
        method: "POST",
        headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
        body: JSON.stringify({ query: p.query, texts: docs, documents: docs }),
      })) as Array<{ index: number; score: number }> | { results?: Array<{ index: number; score: number }> };
      results = (Array.isArray(json) ? json : json.results ?? []).map((r) => ({ index: r.index, score: r.score }));
      break;
    }
    case "custom": {
      if (!cfg.custom) throw new Error("Custom rerank provider is not configured");
      const f = { index: "index", score: "score", ...(cfg.custom.fields ?? {}) };
      const items = await callCustom("Custom rerank", cfg.custom, { query: p.query, documents: docs, model: cfg.model ?? "", top_k: docs.length }, cfg.keyRef, p.apiKey);
      if (!Array.isArray(items)) throw new Error("Custom rerank: resultPath did not point to an array");
      results = items.map((r) => ({ index: Number((r as Record<string, unknown>)[f.index]), score: Number((r as Record<string, unknown>)[f.score]) }));
      break;
    }
    default:
      return docs.map((_, i) => ({ index: i, score: 0 }));
  }
  // Provider-reported tokens when present; else a chars/4 estimate over the
  // query + documents so the call still shows up in usage.
  await recordProviderUsage("rerank", cfg.strategy, cfg.model ?? "",
    reportedTokens && reportedTokens > 0 ? reportedTokens : estimateInputTokens([p.query, ...docs]));
  return results
    .filter((r) => Number.isInteger(r.index) && r.index >= 0 && r.index < docs.length && Number.isFinite(r.score))
    .sort((a, b) => b.score - a.score);
}
