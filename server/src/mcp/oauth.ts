import crypto from "node:crypto";
import { assertSafeUrl, getPinnedFetch } from "./client";

/**
 * OAuth 2.1 for remote MCP servers (MCP authorization spec, 2025-06-18):
 *
 *  1. Discovery. An unauthenticated request answers 401 with
 *     `WWW-Authenticate: Bearer resource_metadata="…"`; that Protected
 *     Resource Metadata (RFC 9728) names the authorization server, whose
 *     metadata (RFC 8414 / OIDC discovery) gives the endpoints. Servers that
 *     predate RFC 9728 are covered by the well-known fallbacks, and finally
 *     by the 2025-03-26 default endpoints on the MCP server's own origin.
 *  2. Dynamic client registration (RFC 7591) as a public client, unless the
 *     owner supplied a client id.
 *  3. Authorization code + PKCE (S256), with the `resource` parameter
 *     (RFC 8707) set to the MCP server's canonical URL.
 *  4. Refresh-token rotation before expiry and after a 401.
 *
 * Everything here is pure HTTP; storage lives in registry.ts / app.ts.
 */

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export interface AuthServerMetadata {
  issuer?: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  scopes_supported?: string[];
  code_challenge_methods_supported?: string[];
}

export interface Discovery {
  /** Canonical MCP server URL, sent as the RFC 8707 `resource`. */
  resource: string;
  authServer: AuthServerMetadata;
  /** Scope to request (space separated), when the server advertises one. */
  scope?: string;
}

export interface TokenSet {
  accessToken: string;
  refreshToken?: string;
  /** Epoch ms, when the server gave expires_in. */
  expiresAt?: number;
  scope?: string;
}

const TIMEOUT_MS = 15_000;

/** Network failures worth one more try: the request most likely never reached the server. */
const RETRYABLE = new Set([
  "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH",
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET", "UND_ERR_CLOSED",
]);
const RETRY_DELAYS_MS = [400, 1500];

function causeOf(e: unknown): { code?: string; message?: string } {
  let c = (e as { cause?: unknown })?.cause as { code?: string; message?: string; cause?: unknown } | undefined;
  // undici nests the socket error one level deeper on some versions.
  if (c && !c.code && (c.cause as { code?: string } | undefined)?.code) c = c.cause as typeof c;
  return c ? { code: c.code, message: c.message } : {};
}

/**
 * Node's fetch reports every network failure as a bare "fetch failed"; name
 * the host and the socket error so the owner can tell DNS, TLS, a timeout
 * and a refused connection apart.
 */
export function describeFetchError(url: string, e: unknown): Error {
  const err = e as Error;
  if (err?.name === "TimeoutError" || err?.name === "AbortError") {
    return new Error(`${new URL(url).host} did not answer within ${TIMEOUT_MS / 1000}s (${new URL(url).pathname}).`);
  }
  const c = causeOf(e);
  const detail = [c.code, c.message && c.message !== c.code ? c.message : undefined].filter(Boolean).join(": ");
  return new Error(`Could not reach ${new URL(url).host}${new URL(url).pathname}: ${err?.message ?? String(e)}${detail ? ` (${detail})` : ""}`);
}

export function withNetworkRetry(f: FetchFn, delays = RETRY_DELAYS_MS): FetchFn {
  return async (url, init) => {
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await f(url, init);
        if (res.status >= 300 && res.status < 400) {
          await res.body?.cancel().catch(() => {});
          throw Object.assign(new Error(`${new URL(url).host} redirected (HTTP ${res.status}) to ${res.headers.get("location") ?? "?"}; OAuth endpoints must answer directly.`), { final: true });
        }
        return res;
      } catch (e) {
        if ((e as { final?: boolean }).final) throw e;
        const code = causeOf(e).code;
        const timedOut = (e as Error)?.name === "TimeoutError";
        if (attempt < delays.length && (timedOut || (code && RETRYABLE.has(code)))) {
          await new Promise((r) => setTimeout(r, delays[attempt]));
          continue;
        }
        throw describeFetchError(url, e);
      }
    }
  };
}

async function defaultFetch(): Promise<FetchFn> {
  const f = await getPinnedFetch();
  return withNetworkRetry(async (url, init) => {
    await assertSafeUrl(url);
    // Fresh timeout per attempt; "manual" so a redirect is reported, not hidden in "fetch failed".
    return f(url, { redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS), ...init }) as Promise<Response>;
  });
}

/** Canonical resource URI: lowercase scheme/host, no fragment, no trailing slash. */
export function canonicalResource(raw: string): string {
  // WHATWG URL already lowercases the scheme and host.
  const u = new URL(raw);
  const path = u.search ? u.pathname : u.pathname.replace(/\/+$/, "");
  return `${u.protocol}//${u.host}${path}${u.search}`;
}

/** Parse `key="value"` pairs out of a WWW-Authenticate Bearer challenge. */
export function parseBearerChallenge(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  const re = /([a-zA-Z_]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,]+))/g;
  for (let m = re.exec(header); m; m = re.exec(header)) out[m[1]!.toLowerCase()] = (m[2] ?? m[3] ?? "").replace(/\\(.)/g, "$1");
  return out;
}

async function getJson(f: FetchFn, url: string): Promise<Record<string, unknown> | null> {
  try {
    const res = await f(url, { headers: { accept: "application/json", "mcp-protocol-version": "2025-06-18" } });
    if (!res.ok) { await res.body?.cancel(); return null; }
    const j = await res.json();
    return j && typeof j === "object" ? (j as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** RFC 8414 / OIDC metadata URLs for an issuer, in the order the spec asks. */
export function authServerMetadataUrls(issuer: string): string[] {
  const u = new URL(issuer);
  const path = u.pathname.replace(/\/+$/, "");
  if (!path) {
    return [`${u.origin}/.well-known/oauth-authorization-server`, `${u.origin}/.well-known/openid-configuration`];
  }
  return [
    `${u.origin}/.well-known/oauth-authorization-server${path}`,
    `${u.origin}/.well-known/openid-configuration${path}`,
    `${u.origin}${path}/.well-known/openid-configuration`,
  ];
}

export async function discover(mcpUrl: string, fetchFn?: FetchFn): Promise<Discovery> {
  const f = fetchFn ?? (await defaultFetch());
  const resource = canonicalResource(mcpUrl);
  const u = new URL(mcpUrl);

  // 1. Probe the endpoint itself for the 401 challenge.
  let challenge: Record<string, string> = {};
  try {
    const res = await f(mcpUrl, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "orbitmind", version: "0.1.0" } },
      }),
    });
    if (res.status === 401) challenge = parseBearerChallenge(res.headers.get("www-authenticate"));
    await res.body?.cancel().catch(() => {});
  } catch { /* fall back to the well-known URLs */ }

  // 2. Protected Resource Metadata.
  const prmUrls = [
    challenge.resource_metadata,
    `${u.origin}/.well-known/oauth-protected-resource${u.pathname.replace(/\/+$/, "")}`,
    `${u.origin}/.well-known/oauth-protected-resource`,
  ].filter((x): x is string => !!x);
  let prm: Record<string, unknown> | null = null;
  for (const url of [...new Set(prmUrls)]) {
    prm = await getJson(f, url);
    if (prm) break;
  }
  const servers = Array.isArray(prm?.authorization_servers) ? (prm!.authorization_servers as string[]) : [];
  const issuer = servers[0] ?? u.origin;

  // 3. Authorization server metadata.
  let meta: Record<string, unknown> | null = null;
  for (const url of authServerMetadataUrls(issuer)) {
    meta = await getJson(f, url);
    if (meta?.authorization_endpoint && meta?.token_endpoint) break;
    meta = null;
  }
  const authServer: AuthServerMetadata = meta
    ? (meta as unknown as AuthServerMetadata)
    : {
        // 2025-03-26 fallback: default endpoints on the server's origin.
        authorization_endpoint: `${new URL(issuer).origin}/authorize`,
        token_endpoint: `${new URL(issuer).origin}/token`,
        registration_endpoint: `${new URL(issuer).origin}/register`,
      };
  const methods = authServer.code_challenge_methods_supported;
  if (methods && methods.length && !methods.includes("S256")) {
    throw new Error("The MCP server's authorization server does not support PKCE S256.");
  }

  const prmScopes = Array.isArray(prm?.scopes_supported) ? (prm!.scopes_supported as string[]) : [];
  const scope = challenge.scope || (prmScopes.length ? prmScopes.join(" ") : undefined);
  const prmResource = typeof prm?.resource === "string" ? canonicalResource(prm.resource as string) : null;
  return { resource: prmResource ?? resource, authServer, scope };
}

export async function registerClient(
  authServer: AuthServerMetadata, redirectUri: string, fetchFn?: FetchFn,
): Promise<{ clientId: string; clientSecret?: string }> {
  if (!authServer.registration_endpoint) {
    throw new Error("This server does not support dynamic client registration; enter a client ID registered with it.");
  }
  const f = fetchFn ?? (await defaultFetch());
  const res = await f(authServer.registration_endpoint, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      client_name: "OrbitMind",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Client registration failed (HTTP ${res.status}): ${text.slice(0, 300)}`);
  const j = JSON.parse(text) as { client_id?: string; client_secret?: string };
  if (!j.client_id) throw new Error("Client registration returned no client_id.");
  return { clientId: j.client_id, clientSecret: j.client_secret || undefined };
}

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export function randomState(): string {
  return crypto.randomBytes(32).toString("base64url");
}

export function hashState(state: string): string {
  return crypto.createHash("sha256").update(state).digest("hex");
}

export function buildAuthorizeUrl(p: {
  authorizationEndpoint: string; clientId: string; redirectUri: string;
  challenge: string; state: string; resource: string; scope?: string;
}): string {
  const u = new URL(p.authorizationEndpoint);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", p.clientId);
  u.searchParams.set("redirect_uri", p.redirectUri);
  u.searchParams.set("code_challenge", p.challenge);
  u.searchParams.set("code_challenge_method", "S256");
  u.searchParams.set("state", p.state);
  u.searchParams.set("resource", p.resource);
  if (p.scope) u.searchParams.set("scope", p.scope);
  return u.href;
}

async function tokenRequest(tokenEndpoint: string, params: Record<string, string | undefined>, fetchFn?: FetchFn): Promise<TokenSet> {
  const f = fetchFn ?? (await defaultFetch());
  const form = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v) form.set(k, v);
  const res = await f(tokenEndpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: form.toString(),
  });
  const text = await res.text();
  if (!res.ok) {
    let detail = text.slice(0, 300);
    try {
      const j = JSON.parse(text) as { error?: string; error_description?: string };
      if (j.error) detail = `${j.error}${j.error_description ? `: ${j.error_description}` : ""}`;
    } catch {}
    throw new OAuthTokenError(`Token request failed (HTTP ${res.status}): ${detail}`, res.status);
  }
  const j = JSON.parse(text) as { access_token?: string; refresh_token?: string; expires_in?: number; scope?: string };
  if (!j.access_token) throw new Error("Token response had no access_token.");
  return {
    accessToken: j.access_token,
    refreshToken: j.refresh_token || undefined,
    expiresAt: typeof j.expires_in === "number" && j.expires_in > 0 ? Date.now() + j.expires_in * 1000 : undefined,
    scope: j.scope,
  };
}

export class OAuthTokenError extends Error {
  constructor(message: string, public status: number) { super(message); this.name = "OAuthTokenError"; }
}

export function exchangeCode(p: {
  tokenEndpoint: string; code: string; redirectUri: string; clientId: string;
  clientSecret?: string; verifier: string; resource: string;
}, fetchFn?: FetchFn): Promise<TokenSet> {
  return tokenRequest(p.tokenEndpoint, {
    grant_type: "authorization_code",
    code: p.code,
    redirect_uri: p.redirectUri,
    client_id: p.clientId,
    client_secret: p.clientSecret,
    code_verifier: p.verifier,
    resource: p.resource,
  }, fetchFn);
}

export function refreshTokens(p: {
  tokenEndpoint: string; refreshToken: string; clientId: string; clientSecret?: string; resource: string;
}, fetchFn?: FetchFn): Promise<TokenSet> {
  return tokenRequest(p.tokenEndpoint, {
    grant_type: "refresh_token",
    refresh_token: p.refreshToken,
    client_id: p.clientId,
    client_secret: p.clientSecret,
    resource: p.resource,
  }, fetchFn);
}
