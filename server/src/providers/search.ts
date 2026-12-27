import type { SearchConfig } from "@orbitmind/shared";
import { callCustom, keyFor, providerFetch, trimSlash } from "./http";
import { webSearchDuckDuckGo } from "../tools/web";

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

const s = (v: unknown) => (typeof v === "string" ? v : v === undefined || v === null ? "" : String(v));

/** Search the web with the configured provider (DuckDuckGo by default). */
export async function searchWeb(cfg: SearchConfig | undefined, query: string, count = 5): Promise<SearchResult[]> {
  const provider = cfg?.provider ?? "duckduckgo";
  const n = Math.max(1, Math.min(count, 20));
  const base = cfg?.baseUrl ? trimSlash(cfg.baseUrl) : "";
  // Effective target per provider (custom: its templated URL); the vault key
  // is bound to that host only.
  const DEFAULT_BASE: Record<string, string> = {
    tavily: "https://api.tavily.com",
    serper: "https://google.serper.dev",
    google: "https://www.googleapis.com",
    exa: "https://api.exa.ai",
    jina: "https://s.jina.ai",
  };
  const target = provider === "custom" ? cfg?.custom?.url ?? "" : base || DEFAULT_BASE[provider] || "";
  const key = provider === "duckduckgo" || provider === "custom" ? "" : await keyFor(cfg?.keyRef, target);
  const need = (what: string) => { if (!key) throw new Error(`${provider} search needs an API key (${what})`); };

  switch (provider) {
    case "duckduckgo":
      return webSearchDuckDuckGo(query, n);
    case "searxng": {
      if (!base) throw new Error("SearXNG needs a base URL");
      const u = new URL(`${base}/search`);
      u.searchParams.set("q", query);
      u.searchParams.set("format", "json");
      const j = (await providerFetch("SearXNG", u.href, { headers: key ? { authorization: `Bearer ${key}` } : {} })) as { results?: Array<Record<string, unknown>> };
      return (j.results ?? []).slice(0, n).map((r) => ({ title: s(r.title), url: s(r.url), snippet: s(r.content) }));
    }
    case "tavily": {
      need("Bearer");
      const j = (await providerFetch("Tavily", `${target}/search`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify({ query, max_results: n }),
      })) as { results?: Array<Record<string, unknown>> };
      return (j.results ?? []).slice(0, n).map((r) => ({ title: s(r.title), url: s(r.url), snippet: s(r.content) }));
    }
    case "serper": {
      need("X-API-KEY");
      const j = (await providerFetch("Serper", `${target}/search`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": key },
        body: JSON.stringify({ q: query, num: n }),
      })) as { organic?: Array<Record<string, unknown>> };
      return (j.organic ?? []).slice(0, n).map((r) => ({ title: s(r.title), url: s(r.link), snippet: s(r.snippet) }));
    }
    case "google": {
      need("API key");
      if (!cfg?.engineId) throw new Error("Google Programmable Search needs an engine id (cx)");
      const u = new URL(`${target}/customsearch/v1`);
      u.searchParams.set("key", key);
      u.searchParams.set("cx", cfg.engineId);
      u.searchParams.set("q", query);
      u.searchParams.set("num", String(Math.min(n, 10)));
      const j = (await providerFetch("Google", u.href)) as { items?: Array<Record<string, unknown>> };
      return (j.items ?? []).map((r) => ({ title: s(r.title), url: s(r.link), snippet: s(r.snippet) }));
    }
    case "exa": {
      need("x-api-key");
      const j = (await providerFetch("Exa", `${target}/search`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": key },
        body: JSON.stringify({ query, numResults: n, contents: { text: { maxCharacters: 400 } } }),
      })) as { results?: Array<Record<string, unknown>> };
      return (j.results ?? []).slice(0, n).map((r) => ({ title: s(r.title), url: s(r.url), snippet: s(r.text) }));
    }
    case "jina": {
      need("Bearer");
      const u = new URL(`${target}/`);
      u.searchParams.set("q", query);
      const j = (await providerFetch("Jina", u.href, { headers: { authorization: `Bearer ${key}`, accept: "application/json", "x-respond-with": "no-content" } })) as { data?: Array<Record<string, unknown>> };
      return (j.data ?? []).slice(0, n).map((r) => ({ title: s(r.title), url: s(r.url), snippet: s(r.description ?? r.content) }));
    }
    case "custom": {
      if (!cfg?.custom) throw new Error("Custom search provider is not configured");
      const f = { title: "title", url: "url", snippet: "snippet", ...(cfg.custom.fields ?? {}) };
      const items = await callCustom("Custom search", cfg.custom, { query, count: n }, cfg.keyRef);
      if (!Array.isArray(items)) throw new Error("Custom search: resultPath did not point to an array");
      return items.slice(0, n).map((r) => ({
        title: s((r as Record<string, unknown>)[f.title]),
        url: s((r as Record<string, unknown>)[f.url]),
        snippet: s((r as Record<string, unknown>)[f.snippet]),
      }));
    }
    default:
      throw new Error(`Unknown search provider: ${provider}`);
  }
}

export function formatResults(results: SearchResult[]): string {
  if (!results.length) return "No results found.";
  return results.map((r, i) => `${i + 1}. ${r.title} — ${r.url}\n   ${r.snippet}`).join("\n");
}
