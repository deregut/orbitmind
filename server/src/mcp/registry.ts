import { eq } from "drizzle-orm";
import { getDb } from "../db/client";
import { mcpConnections } from "../db/schema";
import { hostOfTarget, resolveSecret } from "../vault";
import { createMCPClient, type MCPClient } from "./client";
import type { MCPConnection } from "@orbitmind/shared";

type Row = typeof mcpConnections.$inferSelect;

export function rowToConnection(row: Row): MCPConnection {
  return {
    id: row.id,
    name: row.name,
    transport: row.transport as "http" | "sse",
    url: row.url,
    headers: (row.headers as Record<string, string>) ?? {},
    oauth: (row.oauth as { enabled: boolean; accessTokenRef?: string }) ?? { enabled: false },
    enabled: row.enabled,
    tools: (row.tools as string[]) ?? [],
  };
}

/** Build a client for a stored connection. The OAuth/bearer token is read
 *  from the vault by name (`oauth.accessTokenRef`), never from env, and only
 *  when the connection URL's host is on the secret's allowedDomains. */
export async function clientForRow(row: Row): Promise<MCPClient> {
  const conn = rowToConnection(row);
  const ref = conn.oauth?.accessTokenRef;
  // Domain-bound: the token is only decrypted for this server's own host.
  const host = hostOfTarget(conn.url);
  const accessToken = conn.oauth?.enabled && ref && host
    ? (await resolveSecret(ref, host)) ?? undefined
    : undefined;
  return createMCPClient(conn, { accessToken: accessToken || undefined });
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
const cacheKey = (row: Row) => JSON.stringify([row.id, row.url, row.transport, row.headers, row.oauth]);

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
