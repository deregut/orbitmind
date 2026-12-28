import { assertSafeUrl as assertPublicUrl, getPinnedFetch as getPublicFetch } from "../ssrf";

/**
 * MCP servers are configured by the owner, and self-hosted ones usually run
 * on localhost / the LAN (a docker sidecar), so private hosts are allowed by
 * default. Set MCP_BLOCK_PRIVATE=true to apply the SSRF guard anyway.
 */
const blockPrivate = () => process.env.MCP_BLOCK_PRIVATE === "true";
export async function assertSafeUrl(raw: string): Promise<URL> {
  if (blockPrivate()) return assertPublicUrl(raw);
  const u = new URL(raw);
  if (!/^https?:$/.test(u.protocol)) throw new Error("Only http(s) MCP servers are supported");
  return u;
}
export async function getPinnedFetch(): ReturnType<typeof getPublicFetch> {
  return blockPrivate() ? getPublicFetch() : (fetch as unknown as Awaited<ReturnType<typeof getPublicFetch>>);
}
import { sseData } from "../llm/adapters";
import type { MCPConnection } from "@orbitmind/shared";

/**
 * MCP (Model Context Protocol) client.
 *
 * Transports:
 *  - "http": Streamable HTTP. Single POST endpoint; replies are JSON or an
 *            SSE stream; the server may assign an Mcp-Session-Id.
 *  - "sse":  HTTP+SSE (2024-11-05). GET <url>/sse opens the event stream, the
 *            first `endpoint` event names the POST URL (must be same-origin),
 *            and replies arrive on the stream matched by JSON-RPC id.
 *
 * Every session starts with the `initialize` / `notifications/initialized`
 * handshake the spec requires. All network access goes through the SSRF
 * guard. stdio is not supported (no subprocesses on cloud platforms).
 */

export interface MCPTool {
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
}

export interface MCPClient {
  listTools(): Promise<MCPTool[]>;
  callTool(name: string, input: Record<string, unknown>): Promise<string>;
  close(): Promise<void>;
  /** URL actually in use. For http this may gain a "/mcp" suffix after a
   *  404 retry (see httpClient); callers that persist connections should
   *  store this back. */
  effectiveUrl(): string;
}

/** HTTP-level MCP failure, carrying the status for 404 handling. */
export class McpHttpError extends Error {
  constructor(message: string, public status: number) { super(message); this.name = "McpHttpError"; }
}

const MCP_404_HINT =
  "Hint: most MCP servers serve the endpoint under a path such as /mcp — check that the URL includes the full endpoint path, and that the transport (http vs sse) matches the server.";

export interface MCPClientOptions {
  /** Bearer token (resolved from the vault by the caller). */
  accessToken?: string;
  timeoutMs?: number;
}

const PROTOCOL_VERSION = "2024-11-05";
let _id = 0;
const nextId = () => ++_id;

type RpcResponse = { id?: number | string; result?: Record<string, unknown>; error?: { message?: string } };

function unwrapResult(res: unknown): Record<string, unknown> {
  const r = (res ?? {}) as RpcResponse;
  if (r.error) throw new Error(r.error.message ?? "MCP RPC error");
  return r.result ?? {};
}

function toolResultText(res: unknown): string {
  const result = unwrapResult(res);
  const content = (result.content ?? []) as Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
  const text = content
    .map((p) => (p.type === "text" ? p.text ?? "" : p.type === "image" ? `[image ${p.mimeType ?? ""}]` : p.text ?? ""))
    .join("\n");
  return result.isError ? `Error: ${text}` : text;
}

function baseHeaders(conn: MCPConnection, opts: MCPClientOptions): Record<string, string> {
  const headers: Record<string, string> = { ...(conn.headers ?? {}) };
  if (opts.accessToken) headers.authorization = `Bearer ${opts.accessToken}`;
  return headers;
}

/** Pick the JSON-RPC response with `id` out of an SSE body. */
async function readRpcFromSSE(body: ReadableStream<Uint8Array>, id: number, timeoutMs: number): Promise<unknown> {
  for await (const data of sseData(body, { idleTimeoutMs: timeoutMs, provider: "MCP server" })) {
    try {
      const msg = JSON.parse(data) as RpcResponse;
      if (msg.id === id) return msg;
    } catch {}
  }
  return null;
}

// ---------- Streamable HTTP ----------
function httpClient(conn: MCPConnection, opts: MCPClientOptions): MCPClient {
  let url = (conn.url ?? "").trim();
  let sessionId: string | null = null;
  let initialized: Promise<void> | null = null;

  const post = async (msg: Record<string, unknown>, target: string = url): Promise<unknown> => {
    await assertSafeUrl(target);
    const doFetch = await getPinnedFetch();
    const res = await doFetch(target, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...baseHeaders(conn, opts),
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      },
      body: JSON.stringify(msg),
      redirect: "error",
      signal: AbortSignal.timeout(opts.timeoutMs ?? 60_000),
    });
    if (!res.ok) throw new McpHttpError(`MCP HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`, res.status);
    sessionId = res.headers.get("mcp-session-id") ?? sessionId;
    if (!("id" in msg) || res.status === 202) { await res.body?.cancel(); return null; }
    const ct = res.headers.get("content-type") ?? "";
    if (ct.includes("text/event-stream") && res.body) return readRpcFromSSE(res.body, msg.id as number, opts.timeoutMs ?? 60_000);
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  };

  const initializeAt = async (target: string): Promise<void> => {
    unwrapResult(await post({
      jsonrpc: "2.0", id: nextId(), method: "initialize",
      params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "orbitmind", version: "0.1.0" } },
    }, target));
    await post({ jsonrpc: "2.0", method: "notifications/initialized" }, target);
  };

  const ensureInit = () => {
    if (!initialized) {
      initialized = (async () => {
        try {
          await initializeAt(url);
        } catch (e) {
          if (!(e instanceof McpHttpError) || e.status !== 404) throw e;
          // The common misconfiguration: the server's base URL was pasted
          // without its endpoint path. Retry once with /mcp appended.
          let candidate: string | null = null;
          try {
            const u = new URL(url);
            if (!/\/mcp\/?$/.test(u.pathname)) {
              u.pathname = `${u.pathname.replace(/\/+$/, "")}/mcp`;
              candidate = u.href;
            }
          } catch { /* invalid URL: fall through to the hint */ }
          sessionId = null;
          if (!candidate) throw new Error(`${e.message} (at ${url}). ${MCP_404_HINT}`);
          try {
            await initializeAt(candidate);
          } catch (e2) {
            sessionId = null;
            throw new Error(
              `${(e2 as Error).message} (tried ${url} and ${candidate}). ${MCP_404_HINT}`,
            );
          }
          url = candidate;
        }
      })();
      initialized.catch(() => { initialized = null; });
    }
    return initialized;
  };

  const request = async (method: string, params: Record<string, unknown> = {}) => {
    await ensureInit();
    return post({ jsonrpc: "2.0", id: nextId(), method, params });
  };

  return {
    async listTools() {
      return (unwrapResult(await request("tools/list")).tools as MCPTool[] | undefined) ?? [];
    },
    async callTool(name, input) {
      return toolResultText(await request("tools/call", { name, arguments: input }));
    },
    effectiveUrl() {
      return url;
    },
    async close() {
      if (sessionId) {
        const doFetch = await getPinnedFetch();
        await doFetch(url, {
          method: "DELETE",
          headers: { ...baseHeaders(conn, opts), "mcp-session-id": sessionId },
          // Session termination is best-effort; never let it stall the caller.
          signal: AbortSignal.timeout(Math.min(opts.timeoutMs ?? 5_000, 5_000)),
        }).catch(() => {});
      }
    },
  };
}

// ---------- HTTP + SSE ----------
function sseClient(conn: MCPConnection, opts: MCPClientOptions): MCPClient {
  const base = (conn.url ?? "").replace(/\/$/, "");
  const sseUrl = /\/sse$/.test(base) ? base : `${base}/sse`;
  const controller = new AbortController();
  const pending = new Map<number, (msg: unknown) => void>();
  let endpoint: Promise<string> | null = null;
  let initialized: Promise<void> | null = null;

  const open = () => {
    if (endpoint) return endpoint;
    endpoint = (async () => {
      const safe = await assertSafeUrl(sseUrl);
      const doFetch = await getPinnedFetch();
      const res = await doFetch(safe.href, {
        headers: { accept: "text/event-stream", ...baseHeaders(conn, opts) },
        signal: controller.signal,
        redirect: "error",
      });
      if (!res.ok || !res.body) {
        throw new McpHttpError(`MCP SSE ${res.status} (at ${safe.href}).${res.status === 404 ? ` ${MCP_404_HINT} For sse transport the event stream is opened at <url>/sse unless the URL already ends in /sse.` : ""}`, res.status);
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let event = "message";
      let data: string[] = [];
      let resolveEndpoint!: (u: string) => void;
      let rejectEndpoint!: (e: Error) => void;
      const got = new Promise<string>((a, b) => { resolveEndpoint = a; rejectEndpoint = b; });
      (async () => {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let nl: number;
            while ((nl = buffer.indexOf("\n")) >= 0) {
              const line = buffer.slice(0, nl).replace(/\r$/, "");
              buffer = buffer.slice(nl + 1);
              if (line.startsWith("event:")) event = line.slice(6).trim();
              else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
              else if (line === "" && data.length) {
                const payload = data.join("\n");
                data = [];
                if (event === "endpoint") {
                  const ep = new URL(payload, safe);
                  if (ep.origin !== safe.origin) rejectEndpoint(new Error("MCP endpoint must be same-origin"));
                  else resolveEndpoint(ep.href);
                } else {
                  try {
                    const msg = JSON.parse(payload) as RpcResponse;
                    if (typeof msg.id === "number") pending.get(msg.id)?.(msg);
                  } catch {}
                }
                event = "message";
              }
            }
          }
          rejectEndpoint(new Error("MCP SSE stream ended"));
        } catch (e) {
          rejectEndpoint(e as Error);
        }
      })();
      // The endpoint event must arrive promptly; otherwise this hangs
      // forever on a server that accepts the GET and never speaks.
      const timeoutMs = opts.timeoutMs ?? 60_000;
      return Promise.race([
        got,
        new Promise<never>((_, reject) => {
          const t = setTimeout(
            () => reject(new Error(`MCP SSE: no endpoint event from ${safe.href} within ${Math.round(timeoutMs / 1000)}s. ${MCP_404_HINT}`)),
            timeoutMs,
          );
        }),
      ]);
    })();
    endpoint.catch(() => { endpoint = null; });
    return endpoint;
  };

  const send = async (msg: Record<string, unknown>): Promise<unknown> => {
    const ep = await open();
    await assertSafeUrl(ep);
    const id = msg.id as number | undefined;
    const reply = id !== undefined
      ? new Promise<unknown>((resolve, reject) => {
          const t = setTimeout(() => { pending.delete(id); reject(new Error("MCP request timed out")); }, opts.timeoutMs ?? 60_000);
          pending.set(id, (m) => { clearTimeout(t); pending.delete(id); resolve(m); });
        })
      : null;
    const doFetch = await getPinnedFetch();
    const res = await doFetch(ep, {
      method: "POST",
      headers: { "content-type": "application/json", ...baseHeaders(conn, opts) },
      body: JSON.stringify(msg),
      redirect: "error",
      signal: AbortSignal.timeout(opts.timeoutMs ?? 60_000),
    });
    if (!res.ok) {
      if (id !== undefined) pending.delete(id);
      throw new Error(`MCP POST ${res.status}: ${(await res.text()).slice(0, 300)}${res.status === 404 ? `. ${MCP_404_HINT}` : ""}`);
    }
    // Some servers answer inline instead of on the stream.
    const text = await res.text();
    if (id !== undefined && text.trim().startsWith("{")) {
      try {
        const inline = JSON.parse(text) as RpcResponse;
        if (inline.id === id) { pending.get(id)?.(inline); }
      } catch {}
    }
    return reply;
  };

  const ensureInit = () => {
    if (!initialized) {
      initialized = (async () => {
        unwrapResult(await send({
          jsonrpc: "2.0", id: nextId(), method: "initialize",
          params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "orbitmind", version: "0.1.0" } },
        }));
        await send({ jsonrpc: "2.0", method: "notifications/initialized" });
      })();
      initialized.catch(() => { initialized = null; });
    }
    return initialized;
  };

  const request = async (method: string, params: Record<string, unknown> = {}) => {
    await ensureInit();
    return send({ jsonrpc: "2.0", id: nextId(), method, params });
  };

  return {
    async listTools() {
      return (unwrapResult(await request("tools/list")).tools as MCPTool[] | undefined) ?? [];
    },
    async callTool(name, input) {
      return toolResultText(await request("tools/call", { name, arguments: input }));
    },
    effectiveUrl() {
      return conn.url ?? "";
    },
    async close() {
      controller.abort();
      pending.clear();
    },
  };
}

export function createMCPClient(conn: MCPConnection, opts: MCPClientOptions = {}): MCPClient {
  switch (conn.transport) {
    case "http": return httpClient(conn, opts);
    case "sse": return sseClient(conn, opts);
    default: throw new Error(`Unsupported MCP transport: ${conn.transport}`);
  }
}

export async function fetchMCPTools(conn: MCPConnection, opts: MCPClientOptions = {}): Promise<MCPTool[]> {
  const client = createMCPClient(conn, opts);
  try {
    return await client.listTools();
  } finally {
    await client.close();
  }
}
