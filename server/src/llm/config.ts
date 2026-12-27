import type { ModelProviderConfig, Settings } from "@orbitmind/shared";
import { getDb } from "../db/client";
import { settingsTable } from "../db/schema";
import { hostOfTarget, resolveSecret } from "../vault";

/**
 * Unified model-provider configuration loader.
 *
 * Providers live in settings (`settings.data.models`). Each may reference a
 * vault secret by name via `keyRef`; the loader decrypts it server-side.
 */

export interface ResolvedProvider {
  provider: ModelProviderConfig;
  /** Decrypted API key, or "" for keyless providers. */
  apiKey: string;
}

export async function loadSettings(): Promise<Settings | null> {
  const rows = await getDb().select().from(settingsTable).limit(1);
  if (rows.length === 0) return null;
  return rows[0]!.data as Settings;
}

export async function loadProviders(settings?: Settings | null): Promise<ModelProviderConfig[]> {
  const s = settings ?? (await loadSettings());
  if (!s || !Array.isArray(s.models)) return [];
  return s.models.filter((p) => p.enabled);
}

/** A provider references a vault secret that could not be resolved for its
 *  endpoint host (secret missing, or the host is not on the secret's
 *  allowedDomains). Thrown instead of silently sending an empty key, which
 *  used to surface as an opaque provider 401 — or a long stall. */
export class MissingProviderKeyError extends Error {
  constructor(keyRef: string, host: string) {
    super(
      `API key "${keyRef}" could not be resolved for host "${host || "(unknown)"}": ` +
      `the secret is missing or this host is not on its allowed domains. ` +
      `Re-save the key for this provider in Settings (the key is bound to the provider's endpoint host), ` +
      `or clear the key reference if this provider needs no key.`,
    );
    this.name = "MissingProviderKeyError";
  }
}

export async function resolveProvider(providerId: string, settings?: Settings | null): Promise<ResolvedProvider | null> {
  if (!providerId) return null;
  const provider = (await loadProviders(settings)).find((p) => p.id === providerId);
  if (!provider) return null;
  // Domain-bound: the key is only decrypted for the provider's effective
  // endpoint host (its baseUrl, or the provider-type default below).
  const host = hostOfTarget(providerTargetUrl(provider));
  if (!provider.keyRef) return { provider, apiKey: "" };
  const apiKey = host ? await resolveSecret(provider.keyRef, host) : null;
  if (!apiKey) throw new MissingProviderKeyError(provider.keyRef, host ?? "");
  return { provider, apiKey };
}

/** API format of a provider: explicit type, else guessed from its base URL / id. */
export function providerApiType(p: Pick<ModelProviderConfig, "type" | "baseUrl" | "id">): "openai" | "anthropic" | "gemini" {
  if (p.type) return p.type;
  const hint = `${p.baseUrl ?? ""} ${p.id}`.toLowerCase();
  if (hint.includes("anthropic") || hint.includes("claude")) return "anthropic";
  if (hint.includes("generativelanguage") || hint.includes("gemini")) return "gemini";
  return "openai";
}

/** Default endpoint per API type, matching the adapters' own fallbacks. */
export const PROVIDER_DEFAULT_BASE: Record<"openai" | "anthropic" | "gemini", string> = {
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com",
  gemini: "https://generativelanguage.googleapis.com/v1beta",
};

/** The URL requests for this provider actually go to: its configured
 *  baseUrl, else the default for its API type. Vault keys bind to this. */
export function providerTargetUrl(p: Pick<ModelProviderConfig, "type" | "baseUrl" | "id">): string {
  return p.baseUrl?.trim() || PROVIDER_DEFAULT_BASE[providerApiType(p)];
}

/** The provider's default model: first of its list, else the legacy field. */
export function providerDefaultModel(p: ModelProviderConfig): string {
  return p.models?.find((m) => m.trim()) ?? p.defaultModel ?? "";
}

/** Parse "provider:model" (model may itself contain ':'), or a bare model. */
export function parseModelRef(ref: string | null | undefined): { providerId: string; model: string } | null {
  const r = (ref ?? "").trim();
  if (!r) return null;
  const i = r.indexOf(":");
  if (i <= 0) return { providerId: "", model: r };
  return { providerId: r.slice(0, i), model: r.slice(i + 1) };
}

/**
 * Resolve the provider + model for a run. Precedence: explicit override →
 * agent → conversation → project → global default. A bare model name is
 * matched to the provider whose defaultModel equals it, else the first
 * enabled provider.
 */
export async function resolveModel(
  candidates: Array<string | null | undefined>,
  settings: Settings | null,
  overrideProviderId?: string,
): Promise<{ providerId: string; model: string; resolved: ResolvedProvider | null }> {
  const refs = [...candidates, settings?.defaultModel].map(parseModelRef).filter(Boolean) as Array<{ providerId: string; model: string }>;
  const providers = await loadProviders(settings);
  for (const ref of refs) {
    let providerId = overrideProviderId || ref.providerId;
    if (!providerId) {
      providerId = providers.find((p) => p.models?.includes(ref.model) || p.defaultModel === ref.model)?.id ?? providers[0]?.id ?? "";
    }
    const model = ref.model || (() => { const p = providers.find((x) => x.id === providerId); return p ? providerDefaultModel(p) : ""; })();
    if (!model) continue;
    return { providerId, model, resolved: await resolveProvider(providerId, settings) };
  }
  if (overrideProviderId) {
    const resolved = await resolveProvider(overrideProviderId, settings);
    return { providerId: overrideProviderId, model: resolved ? providerDefaultModel(resolved.provider) : "", resolved };
  }
  throw new Error("No model configured. Set a default model in Settings.");
}

/** Back-compat helper used by older call sites. */
export async function resolveDefaultModel(
  settings?: Settings | null,
): Promise<{ provider: ModelProviderConfig; model: string; apiKey: string } | null> {
  const s = settings ?? (await loadSettings());
  try {
    const r = await resolveModel([], s);
    if (!r.resolved) return null;
    return { provider: r.resolved.provider, model: r.model, apiKey: r.resolved.apiKey };
  } catch {
    return null;
  }
}

/** The enabled provider configured for embeddings, if any. */
export async function resolveEmbedProvider(settings?: Settings | null): Promise<ResolvedProvider | null> {
  const s = settings ?? (await loadSettings());
  const p = (await loadProviders(s)).find((m) => m.embeddingModel);
  return p ? resolveProvider(p.id, s) : null;
}
