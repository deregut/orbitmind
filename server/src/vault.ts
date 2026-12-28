import { getDb } from "./db/client";
import { secretsTable } from "./db/schema";
import { encryptSecret, decryptSecret } from "./crypto";
import { eq } from "drizzle-orm";

/**
 * Secrets vault: values encrypted with AES-256-GCM (Node crypto, master key
 * from ENCRYPTION_KEY). Each secret is bound to an allowlist of domains and is
 * only ever injected server-side into requests to those hosts. A secret with
 * no allowed domains can never be injected.
 */

export interface StoredSecret {
  id: string;
  name: string;
  allowedDomains: string[];
}

/** Normalize "https://api.example.com:443/x" → "api.example.com". */
export function normalizeDomain(d: string): string {
  return d.trim().toLowerCase().replace(/^[a-z]+:\/\//, "").replace(/\/.*$/, "").replace(/:\d+$/, "").replace(/^\*\./, "").replace(/\.$/, "");
}

/** Hostname of a target given as a full URL or a bare host[:port]. Returns ""
 *  when no host can be determined (e.g. a templated URL whose host still
 *  contains a `{{placeholder}}`), so callers fail closed with no secret. */
export function hostOfTarget(target: string | null | undefined): string {
  const t = (target ?? "").trim();
  if (!t) return "";
  // No scheme: a bare host[:port][/path]. (URL would misread the host as a
  // scheme, e.g. "api.example.com:8080/path".)
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) {
    return t.includes("{{") ? "" : normalizeDomain(t);
  }
  try {
    const host = new URL(t).hostname.toLowerCase();
    return host.includes("{{") || host.includes("}}") ? "" : host;
  } catch {
    // Bare host or host/path without a scheme.
    if (t.includes("{{")) return "";
    return normalizeDomain(t);
  }
}

export function hostMatches(host: string, domains: string[]): boolean {
  const h = normalizeDomain(host);
  return domains.some((d) => {
    const d0 = normalizeDomain(d);
    return d0.length > 0 && (h === d0 || h.endsWith("." + d0));
  });
}

export async function listSecrets(): Promise<StoredSecret[]> {
  const rows = await getDb().select().from(secretsTable);
  return rows.map((r) => ({ id: r.id, name: r.name, allowedDomains: (r.allowedDomains as string[]) ?? [] }));
}

export async function createSecret(name: string, plaintext: string, allowedDomains: string[]): Promise<string> {
  const domains = [...new Set(allowedDomains.map(normalizeDomain).filter(Boolean))];
  if (domains.length === 0) throw new Error("A secret must be bound to at least one domain.");
  const { ciphertext, iv } = encryptSecret(plaintext);
  const row = await getDb()
    .insert(secretsTable)
    .values({ name, allowedDomains: domains, ciphertext, iv })
    .onConflictDoUpdate({ target: secretsTable.name, set: { allowedDomains: domains, ciphertext, iv } })
    .returning({ id: secretsTable.id });
  return row[0]!.id;
}

export async function deleteSecret(id: string): Promise<void> {
  await getDb().delete(secretsTable).where(eq(secretsTable.id, id));
}

export async function deleteSecretByName(name: string): Promise<void> {
  await getDb().delete(secretsTable).where(eq(secretsTable.name, name));
}

/** Decrypt a secret only if `targetHost` is on its allowlist. */
export async function resolveSecret(name: string, targetHost: string): Promise<string | null> {
  if (!name || !hostOfTarget(targetHost)) return null;
  const rows = await getDb().select().from(secretsTable).where(eq(secretsTable.name, name));
  if (rows.length === 0) return null;
  const r = rows[0]!;
  const domains = (r.allowedDomains as string[]) ?? [];
  if (!hostMatches(targetHost, domains)) return null;
  return decryptSecret(r.ciphertext, r.iv);
}

/** Remove every occurrence of the given secret values from text that is
 *  about to be shown to the model or stored in history. */
export function redactSecrets(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets) {
    if (s && s.length >= 4) out = out.split(s).join("[REDACTED]");
  }
  return out;
}

export function maskSecret(value: string): string {
  if (value.length <= 2) return "••";
  return value.slice(0, 2) + "•••" + value.slice(-2);
}
