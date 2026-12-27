import type { CustomHttpConfig } from "@orbitmind/shared";
import { hostOfTarget, resolveSecret } from "../vault";
import { recordUsage, usageDate } from "../usage";
import { fetchWithRedirectPolicy } from "../ssrf";

/**
 * Shared plumbing for owner-configured service providers (search, embedding,
 * rerank, image). These endpoints come from Settings, not from the model, so
 * private hosts (a local SearXNG / TEI) are allowed here — unlike
 * the model-facing web tools, which go through the SSRF guard.
 */

/**
 * Resolve the vault secret named by `keyRef` for one concrete target (a URL
 * or bare host). The secret is only decrypted when the target host is on its
 * allowedDomains; otherwise this behaves as "no key" ("") rather than
 * throwing, so a mis-bound secret never leaks to a different host and never
 * appears in an error message.
 */
export async function keyFor(keyRef: string | undefined, target: string): Promise<string> {
  if (!keyRef) return "";
  const host = hostOfTarget(target);
  if (!host) return "";
  return (await resolveSecret(keyRef, host)) ?? "";
}

/** Rough input-token estimate (chars/4) for providers that report no usage.
 *  Only used when the provider returns no token counts of its own. */
export function estimateInputTokens(texts: string[]): number {
  const chars = texts.reduce((n, t) => n + t.length, 0);
  return chars === 0 ? 0 : Math.max(1, Math.ceil(chars / 4));
}

/** Record one usage row for a non-LLM provider call (embedding/rerank/image).
 *  Cost is 0 (these configs carry no pricing); tokens are provider-reported
 *  when available, else the chars/4 estimate above. Never throws. */
export async function recordProviderUsage(
  kind: "embedding" | "rerank" | "image",
  provider: string,
  model: string,
  inputTokens: number,
  outputTokens = 0,
): Promise<void> {
  await recordUsage({
    date: usageDate(), kind, provider, model,
    inputTokens, outputTokens, cost: 0,
  }).catch((e) => console.error("[usage] record failed:", (e as Error).message));
}

export async function providerFetch(
  name: string,
  url: string,
  init: RequestInit & { timeoutMs?: number } = {},
): Promise<unknown> {
  // Manual redirect policy: a 30x to another host must not carry the
  // configured key headers (or bounce into the internal network).
  const res = await fetchWithRedirectPolicy(url, { ...init, timeoutMs: init.timeoutMs ?? 60_000 });
  const text = await res.text();
  if (!res.ok) throw new Error(`${name} ${res.status}: ${text.slice(0, 400)}`);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${name}: response is not JSON`);
  }
}

/** Read a value by path: `a.b[0].c`, `data[*].embedding`. */
export function getPath(obj: unknown, path: string): unknown {
  if (!path) return obj;
  const tokens = path.match(/[^.[\]]+|\[\*\]|\[\d+\]/g) ?? [];
  let cur: unknown = obj;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (cur === null || cur === undefined) return undefined;
    if (t === "[*]") {
      if (!Array.isArray(cur)) return undefined;
      const rest = tokens.slice(i + 1).join(".").replace(/\.\[/g, "[");
      return cur.map((item) => getPath(item, rest));
    }
    const idx = t.match(/^\[(\d+)\]$/);
    cur = idx ? (cur as unknown[])[Number(idx[1])] : (cur as Record<string, unknown>)[t];
  }
  return cur;
}

/** Substitute `{{var}}` in a string. `json` mode JSON-encodes values (for
 *  bodies); otherwise values are inserted raw (URL params are encoded). */
export function fillTemplate(tpl: string, vars: Record<string, unknown>, mode: "url" | "header" | "json"): string {
  return tpl.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k: string) => {
    const v = vars[k];
    if (mode === "json") return JSON.stringify(v ?? null);
    const s = typeof v === "string" ? v : v === undefined ? "" : JSON.stringify(v);
    return mode === "url" ? encodeURIComponent(s) : s;
  });
}

export async function callCustom(
  name: string,
  cfg: CustomHttpConfig,
  vars: Record<string, unknown>,
  keyRef?: string,
  explicitKey?: string,
  signal?: AbortSignal,
): Promise<unknown> {
  if (!cfg?.url) throw new Error(`${name}: custom provider needs a URL`);
  // The `{{key}}` template variable is resolved here, bound to cfg.url's
  // host only — never trust a caller-supplied key value, which might have
  // been resolved for a different target. The one exception is an explicit
  // caller-owned credential (not a vault secret), passed as explicitKey.
  vars = { ...vars, key: explicitKey ?? (keyRef ? await keyFor(keyRef, cfg.url) : "") };
  const url = fillTemplate(cfg.url, vars, "url");
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(cfg.headers ?? {})) headers[k] = fillTemplate(v, vars, "header");
  const method = cfg.method ?? (cfg.body ? "POST" : "GET");
  let body: string | undefined;
  if (method === "POST" && cfg.body) {
    // Placeholders in the body template are replaced with JSON values, so
    // write them unquoted: {"input": {{texts}}, "model": {{model}}}
    body = fillTemplate(cfg.body, vars, "json");
    JSON.parse(body); // fail early with a clear error on a broken template
    if (!Object.keys(headers).some((h) => h.toLowerCase() === "content-type")) headers["content-type"] = "application/json";
  }
  const json = await providerFetch(name, url, { method, headers, body, signal });
  return getPath(json, cfg.resultPath);
}

export function trimSlash(u: string): string {
  return u.replace(/\/+$/, "");
}

/** Join a base URL and an API path without doubling the version segment:
 *  "https://x.com/v1" + "/v1/rerank" → "https://x.com/v1/rerank". */
export function apiUrl(base: string, path: string): string {
  const b = trimSlash(base);
  const ver = path.match(/^\/v\d+(?=\/)/)?.[0];
  return ver && /\/v\d+$/.test(b) ? b.replace(/\/v\d+$/, "") + path : b + path;
}
