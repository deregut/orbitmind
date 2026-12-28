import { eq } from "drizzle-orm";
import { getDb } from "../db/client";
import { mcpConnections } from "../db/schema";
import { createSecret, deleteSecretByName, hostOfTarget, resolveSecret } from "../vault";
import { encryptSecret, decryptSecret } from "../crypto";
import { createMCPClient, McpHttpError, type MCPClient } from "./client";
import {
  buildAuthorizeUrl, discover, exchangeCode, hashState, OAuthTokenError, pkcePair, randomState,
  refreshTokens, registerClient, type FetchFn, type TokenSet,
} from "./oauth";
import type { MCPConnection } from "@orbitmind/shared";

type Row = typeof mcpConnections.$inferSelect;

export function rowToConnection(row: Row): MCPConnection {
  return {
    id: row.id,
    name: row.name,
    transport: row.transport as "http" | "sse",
    url: row.url,
    headers: (row.headers as Record<string, string>) ?? {},
    oauth: { enabled: !!oauthOf(row).enabled, accessTokenRef: oauthOf(row).accessTokenRef },
    enabled: row.enabled,
    tools: (row.tools as string[]) ?? [],
  };
}

/**
 * The `oauth` column. A pasted bearer token only sets enabled +
 * accessTokenRef. The authorization-code flow (`flow: "oauth"`) also keeps
 * the client registration, the endpoints, the refresh token's vault name and
 * the expiry. Token values themselves only ever live in the vault.
 */
export interface McpOAuthState {
  enabled: boolean;
  accessTokenRef?: string;
  flow?: "oauth";
  refreshTokenRef?: string;
  clientId?: string;
  clientSecretRef?: string;
  /** redirect_uri the client was registered with (a new one re-registers). */
  redirectUri?: string;
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  resource?: string;
  scope?: string;
  /** Access token expiry, epoch ms. */
  expiresAt?: number;
  authorizedAt?: number;
  /** An authorization in progress: state hash + encrypted PKCE verifier. */
  pending?: { stateHash: string; verifier: { ciphertext: string; iv: string }; expiresAt: number };
}

export function oauthOf(row: Row): McpOAuthState {
  const o = row.oauth as McpOAuthState | null;
  return o && typeof o === "object" ? o : { enabled: false };
}

/** What the UI may see of the oauth column (no pending verifier, no refs). */
export function publicOAuth(row: Row) {
  const o = oauthOf(row);
  return {
    enabled: !!o.enabled,
    flow: o.flow ?? (o.accessTokenRef ? "token" : undefined),
    authorized: !!(o.enabled && o.accessTokenRef),
    expiresAt: o.expiresAt,
    scope: o.scope,
  };
}

/** Strip OAuth internals from a row before it is returned to the browser. */
export function publicRow<T extends Row>(row: T): Omit<T, "oauth"> & { oauth: ReturnType<typeof publicOAuth> } {
  return { ...row, oauth: publicOAuth(row) };
}

const refName = (id: string, kind: "access" | "refresh" | "client") => `mcp-oauth-${id}-${kind}`;
const hostOf = (url: string) => new URL(url).hostname;

/** Refresh a little before expiry so a long tool call does not race it. */
const REFRESH_SKEW_MS = 60_000;
const PENDING_TTL_MS = 10 * 60_000;

async function saveOAuth(id: string, o: McpOAuthState): Promise<void> {
  await getDb().update(mcpConnections).set({ oauth: o }).where(eq(mcpConnections.id, id));
  rowsCache = null;
}

async function storeTokens(row: Row, o: McpOAuthState, t: TokenSet): Promise<McpOAuthState> {
  const accessTokenRef = refName(row.id, "access");
  await createSecret(accessTokenRef, t.accessToken, [hostOf(row.url)]);
  let refreshTokenRef = o.refreshTokenRef;
  if (t.refreshToken) {
    refreshTokenRef = refName(row.id, "refresh");
    await createSecret(refreshTokenRef, t.refreshToken, [hostOf(o.tokenEndpoint!)]);
  }
  const next: McpOAuthState = {
    ...o, enabled: true, flow: "oauth", accessTokenRef, refreshTokenRef,
    expiresAt: t.expiresAt, scope: t.scope ?? o.scope, authorizedAt: Date.now(), pending: undefined,
  };
  await saveOAuth(row.id, next);
  return next;
}

async function clientSecretOf(o: McpOAuthState): Promise<string | undefined> {
  return o.clientSecretRef && o.tokenEndpoint
    ? (await resolveSecret(o.clientSecretRef, hostOf(o.tokenEndpoint))) ?? undefined
    : undefined;
}

/** One refresh per connection at a time within this process. */
const inflightRefresh = new Map<string, Promise<Row>>();

/**
 * Refresh the access token when it is about to expire (or `force`, after a
 * 401). Re-reads the row first: another call may already have rotated the
 * refresh token, and using the old one would revoke the grant.
 */
export async function ensureFreshToken(row: Row, force = false, fetchFn?: FetchFn): Promise<Row> {
  const o = oauthOf(row);
  if (o.flow !== "oauth" || !o.refreshTokenRef || !o.tokenEndpoint || !o.clientId) return row;
  // Refresh within a minute of expiry, or in the last half of a short-lived token's life.
  const due = (x: McpOAuthState) => {
    if (force) return true;
    if (x.expiresAt === undefined) return false;
    const life = x.authorizedAt ? x.expiresAt - x.authorizedAt : Infinity;
    return x.expiresAt - Date.now() < Math.min(REFRESH_SKEW_MS, life / 2);
  };
  if (!due(o)) return row;
  const running = inflightRefresh.get(row.id);
  if (running) return running;
  const p = (async () => {
    const [cur] = await getDb().select().from(mcpConnections).where(eq(mcpConnections.id, row.id));
    if (!cur) return row;
    const co = oauthOf(cur);
    // Someone else refreshed since `row` was read.
    if (!force && !due(co)) return cur;
    if (force && (co.authorizedAt ?? 0) > (o.authorizedAt ?? 0)) return cur;
    const refreshToken = await resolveSecret(co.refreshTokenRef!, hostOf(co.tokenEndpoint!));
    if (!refreshToken) return cur;
    try {
      const t = await refreshTokens({
        tokenEndpoint: co.tokenEndpoint!, refreshToken, clientId: co.clientId!,
        clientSecret: await clientSecretOf(co), resource: co.resource ?? cur.url,
      }, fetchFn);
      const next = await storeTokens(cur, co, t);
      return { ...cur, oauth: next };
    } catch (e) {
      // invalid_grant & co: the grant is gone; the owner must sign in again.
      if (e instanceof OAuthTokenError && e.status >= 400 && e.status < 500) {
        await saveOAuth(cur.id, { ...co, enabled: false });
        throw new Error(`OAuth sign-in for '${cur.name}' expired; sign in again on the MCP page. (${e.message})`);
      }
      throw e;
    }
  })().finally(() => inflightRefresh.delete(row.id));
  inflightRefresh.set(row.id, p);
  return p;
}

async function rawClient(row: Row): Promise<MCPClient> {
  const conn = rowToConnection(row);
  const ref = conn.oauth?.accessTokenRef;
  // Domain-bound: the token is only decrypted for this server's own host.
  const host = hostOfTarget(conn.url);
  const accessToken = conn.oauth?.enabled && ref && host
    ? (await resolveSecret(ref, host)) ?? undefined
    : undefined;
  return createMCPClient(conn, { accessToken: accessToken || undefined });
}

/** Build a client for a stored connection. The OAuth/bearer token is read
 *  from the vault by name (`oauth.accessTokenRef`), never from env, and only
 *  when the connection URL's host is on the secret's allowedDomains. OAuth
 *  connections refresh their token before expiry, and once more on a 401. */
export async function clientForRow(row: Row): Promise<MCPClient> {
  let current = await ensureFreshToken(row);
  let inner = await rawClient(current);
  const canRetry = () => {
    const o = oauthOf(current);
    return o.flow === "oauth" && !!o.refreshTokenRef;
  };
  let retried = false;
  const withRetry = async <T>(fn: (c: MCPClient) => Promise<T>): Promise<T> => {
    try {
      return await fn(inner);
    } catch (e) {
      if (retried || !(e instanceof McpHttpError) || e.status !== 401 || !canRetry()) throw e;
      retried = true;
      await inner.close().catch(() => {});
      current = await ensureFreshToken(current, true);
      inner = await rawClient(current);
      return fn(inner);
    }
  };
  return {
    listTools: () => withRetry((c) => c.listTools()),
    callTool: (name, input) => withRetry((c) => c.callTool(name, input)),
    effectiveUrl: () => inner.effectiveUrl(),
    close: () => inner.close(),
  };
}

/**
 * Begin the authorization-code flow for a connection: discover the
 * authorization server, register a client when needed, and return the URL
 * to send the owner's browser to.
 */
export async function startOAuth(
  row: Row, redirectUri: string,
  opts: { clientId?: string; clientSecret?: string; fetchFn?: FetchFn } = {},
): Promise<string> {
  const o = oauthOf(row);
  const d = await discover(row.url, opts.fetchFn);
  let clientId = o.clientId;
  let clientSecretRef = o.clientSecretRef;
  const sameServer = o.tokenEndpoint === d.authServer.token_endpoint && o.redirectUri === redirectUri;
  if (opts.clientId?.trim()) {
    clientId = opts.clientId.trim();
    clientSecretRef = undefined;
    if (opts.clientSecret?.trim()) {
      clientSecretRef = refName(row.id, "client");
      await createSecret(clientSecretRef, opts.clientSecret.trim(), [hostOf(d.authServer.token_endpoint)]);
    }
  } else if (!clientId || !sameServer) {
    const reg = await registerClient(d.authServer, redirectUri, opts.fetchFn);
    clientId = reg.clientId;
    clientSecretRef = undefined;
    if (reg.clientSecret) {
      clientSecretRef = refName(row.id, "client");
      await createSecret(clientSecretRef, reg.clientSecret, [hostOf(d.authServer.token_endpoint)]);
    }
  }
  const { verifier, challenge } = pkcePair();
  const state = randomState();
  const next: McpOAuthState = {
    ...o,
    clientId, clientSecretRef, redirectUri,
    authorizationEndpoint: d.authServer.authorization_endpoint,
    tokenEndpoint: d.authServer.token_endpoint,
    resource: d.resource,
    scope: d.scope ?? o.scope,
    pending: { stateHash: hashState(state), verifier: encryptSecret(verifier), expiresAt: Date.now() + PENDING_TTL_MS },
  };
  await saveOAuth(row.id, next);
  return buildAuthorizeUrl({
    authorizationEndpoint: d.authServer.authorization_endpoint, clientId: clientId!, redirectUri,
    challenge, state, resource: d.resource, scope: d.scope,
  });
}

/** Finish the flow: match the state to its connection and redeem the code. */
export async function completeOAuth(state: string, code: string, fetchFn?: FetchFn): Promise<Row> {
  const h = hashState(state);
  const rows = await getDb().select().from(mcpConnections);
  const row = rows.find((r) => oauthOf(r).pending?.stateHash === h);
  if (!row) throw new Error("Unknown or already used authorization state.");
  const o = oauthOf(row);
  const pending = o.pending!;
  // Single use: clear it before redeeming.
  await saveOAuth(row.id, { ...o, pending: undefined });
  if (pending.expiresAt < Date.now()) throw new Error("The sign-in took too long; start it again.");
  const verifier = decryptSecret(pending.verifier.ciphertext, pending.verifier.iv);
  const t = await exchangeCode({
    tokenEndpoint: o.tokenEndpoint!, code, redirectUri: o.redirectUri!, clientId: o.clientId!,
    clientSecret: await clientSecretOf(o), verifier, resource: o.resource ?? row.url,
  }, fetchFn);
  const next = await storeTokens(row, { ...o, pending: undefined }, t);
  clearMCPToolCache();
  return { ...row, oauth: next };
}

/** Look up the connection an authorization state belongs to (for error pages). */
export async function connectionForState(state: string): Promise<Row | null> {
  const h = hashState(state);
  const rows = await getDb().select().from(mcpConnections);
  return rows.find((r) => oauthOf(r).pending?.stateHash === h) ?? null;
}

/** Delete the vault secrets an OAuth connection created. */
export async function deleteOAuthSecrets(id: string): Promise<void> {
  for (const k of ["access", "refresh", "client"] as const) await deleteSecretByName(refName(id, k)).catch(() => {});
}

export async function clientForId(id: string): Promise<{ client: MCPClient; row: Row } | null> {
  const [row] = await getDb().select().from(mcpConnections).where(eq(mcpConnections.id, id));
  if (!row) return null;
  return { client: await clientForRow(row), row };
}

export interface ExposedMCPTool {
  /** Name shown to the model: unique, [A-Za-z0-9_-], ≤ 64 chars. */
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  connectionId: string;
  /** The tool's real name on the remote server. */
  remoteName: string;
}

function sanitize(s: string): string {
  return s.replace(/[^A-Za-z0-9_-]/g, "_");
}

/** Remote tool lists, per connection config, for TOOL_CACHE_MS: listing
 *  every server's tools used to cost a connect + handshake on every turn. */
const TOOL_CACHE_MS = 60_000;
const toolCache = new Map<string, { at: number; tools: Awaited<ReturnType<MCPClient["listTools"]>> }>();
const cacheKey = (row: Row) => JSON.stringify([row.id, row.url, row.transport, row.headers, oauthOf(row).enabled, oauthOf(row).accessTokenRef, oauthOf(row).authorizedAt]);

export function clearMCPToolCache(): void {
  toolCache.clear();
  rowsCache = null;
  rowsGeneration++;
}

/**
 * Enabled connection rows, cached for the same window as the tool lists:
 * re-reading them cost a database round trip on every chat turn even when
 * every tool list was already cached. MCP connection writes in this
 * process clear the cache (clearMCPToolCache call sites in app.ts);
 * another instance may serve the previous rows for up to TOOL_CACHE_MS.
 * clientForId stays uncached, so an actual tool call always uses the
 * stored row.
 */
let rowsCache: { at: number; rows: Row[] } | null = null;
let rowsGeneration = 0;

async function enabledConnectionRows(): Promise<Row[]> {
  if (rowsCache && Date.now() - rowsCache.at < TOOL_CACHE_MS) return rowsCache.rows;
  const gen = rowsGeneration;
  const rows = await getDb().select().from(mcpConnections).where(eq(mcpConnections.enabled, true));
  if (gen === rowsGeneration) rowsCache = { at: Date.now(), rows };
  return rows;
}

/** List tools from every enabled connection with collision-free names. */
export async function loadExposedMCPTools(reserved: Set<string> = new Set()): Promise<ExposedMCPTool[]> {
  const rows = await enabledConnectionRows();
  const used = new Set(reserved);
  const out: ExposedMCPTool[] = [];
  await Promise.all(rows.map(async (row) => {
    let client: MCPClient | null = null;
    try {
      const key = cacheKey(row);
      const hit = toolCache.get(key);
      let tools = hit && Date.now() - hit.at < TOOL_CACHE_MS ? hit.tools : null;
      if (!tools) {
        client = await clientForRow(row);
        tools = await client.listTools();
        toolCache.set(key, { at: Date.now(), tools });
      }
      for (const t of tools) {
        let name = `mcp_${sanitize(row.name)}_${sanitize(t.name)}`.slice(0, 60);
        for (let n = 2; used.has(name); n++) name = `${name.slice(0, 57)}_${n}`;
        used.add(name);
        out.push({
          name,
          description: `[MCP: ${row.name}] ${t.description ?? ""}`.slice(0, 1024),
          inputSchema: (t.inputSchema as Record<string, unknown>) ?? { type: "object", properties: {} },
          connectionId: row.id,
          remoteName: t.name,
        });
      }
    } catch (e) {
      console.error(`[mcp] connection '${row.name}' failed:`, (e as Error).message);
    } finally {
      await client?.close().catch(() => {});
    }
  }));
  return out;
}

/**
 * MCP clients for one agent turn: each server is connected once, on first
 * use, and reused for every later call in the turn (instead of a connect +
 * initialize per call). close() ends them all.
 */
export function mcpSession() {
  const open = new Map<string, Promise<{ client: MCPClient; row: Row } | null>>();
  return {
    async get(connectionId: string) {
      let p = open.get(connectionId);
      if (!p) {
        p = clientForId(connectionId).catch((e) => { open.delete(connectionId); throw e; });
        open.set(connectionId, p);
      }
      return p;
    },
    /** Drop a client after an error, so the next call reconnects. */
    async reset(connectionId: string) {
      const p = open.get(connectionId);
      open.delete(connectionId);
      const c = await p?.catch(() => null);
      await c?.client.close().catch(() => {});
    },
    async close() {
      const all = [...open.values()];
      open.clear();
      await Promise.all(all.map(async (p) => { const c = await p.catch(() => null); await c?.client.close().catch(() => {}); }));
    },
  };
}
