import { Hono, type Context } from "hono";
import { streamSSE } from "hono/streaming";
import { randomUUID } from "node:crypto";
import { getToolDefinitions, runTool, type ToolContext } from "../tools";

/**
 * MCP server exposing OrbitMind's own tools to external MCP clients.
 *
 * Transports (2024-11-05 spec, both cloud-viable):
 *  - Streamable HTTP: POST / (JSON or SSE reply)
 *  - HTTP+SSE: GET /sse opens a session stream; POST /message?sessionId=…
 *    returns 202 and the reply is delivered on that session's stream.
 *
 * Mount it behind the app's auth middleware. Tool calls are gated by the
 * ToolContext from `makeContext` (default: "ask" with no approver, i.e.
 * anything beyond safe/read is refused).
 */

interface MCPToolSchema {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface MCPServerOptions {
  makeContext?: (session: { id: string }) => ToolContext | Promise<ToolContext>;
  /** Restrict the exposed tools for this request (e.g. a toolbox). Null = all. */
  resolveTools?: (c: Context) => Promise<string[] | null>;
}

type RpcId = number | string | null;

export function createMCPServer(opts: MCPServerOptions = {}) {
  const app = new Hono();
  const tools: MCPToolSchema[] = getToolDefinitions().map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.parameters,
  }));

  const respond = (id: RpcId, result: unknown, error?: { code: number; message: string }) => {
    const msg: Record<string, unknown> = { jsonrpc: "2.0", id };
    if (error) msg.error = error;
    else msg.result = result;
    return msg;
  };

  /** Returns null for notifications (no reply). */
  const handleMessage = async (body: Record<string, unknown>, sessionId: string, allowed: string[] | null = null): Promise<Record<string, unknown> | null> => {
    const visible = allowed ? tools.filter((t) => allowed.includes(t.name)) : tools;
    const method = body.method as string;
    const isNotification = !("id" in body);
    const id = (body.id ?? null) as RpcId;
    const params = (body.params ?? {}) as Record<string, unknown>;

    if (body.jsonrpc !== "2.0" || typeof method !== "string") {
      return respond(id, undefined, { code: -32600, message: "Invalid Request" });
    }
    if (isNotification) return null;
    switch (method) {
      case "initialize":
        return respond(id, {
          protocolVersion: "2024-11-05",
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "orbitmind", version: "0.1.0" },
        });
      case "ping":
        return respond(id, {});
      case "tools/list":
        return respond(id, { tools: visible });
      case "tools/call": {
        const name = params.name;
        if (typeof name !== "string") return respond(id, undefined, { code: -32602, message: "params.name is required" });
        if (!visible.some((t) => t.name === name)) return respond(id, undefined, { code: -32602, message: `Unknown tool: ${name}` });
        const input = (params.arguments && typeof params.arguments === "object" ? params.arguments : {}) as Record<string, unknown>;
        const ctx = opts.makeContext ? await opts.makeContext({ id: sessionId }) : { permissionMode: "ask" as const };
        const result = await runTool(name, input, ctx);
        return respond(id, { content: [{ type: "text", text: result.output }], isError: !result.ok });
      }
      default:
        return respond(id, undefined, { code: -32601, message: `Method not found: ${method}` });
    }
  };

  // --- Streamable HTTP ---
  app.post("/", async (c) => {
    const body = await c.req.json<Record<string, unknown>>().catch(() => null);
    if (!body || typeof body !== "object") {
      return c.json(respond(null, undefined, { code: -32700, message: "Parse error" }), 400);
    }
    const sessionId = c.req.header("mcp-session-id") ?? randomUUID();
    c.header("mcp-session-id", sessionId);
    const msg = await handleMessage(body, sessionId, opts.resolveTools ? await opts.resolveTools(c) : null);
    if (!msg) return c.body(null, 202);
    if ((c.req.header("accept") ?? "").includes("text/event-stream") && !(c.req.header("accept") ?? "").includes("application/json")) {
      return streamSSE(c, async (stream) => {
        await stream.writeSSE({ event: "message", data: JSON.stringify(msg) });
      });
    }
    return c.json(msg);
  });

  // --- HTTP + SSE ---
  const sessions = new Map<string, (msg: Record<string, unknown>) => Promise<void>>();

  app.get("/sse", (c) => {
    const sessionId = randomUUID();
    const messagePath = new URL(c.req.url).pathname.replace(/\/sse$/, "/message");
    return streamSSE(c, async (stream) => {
      sessions.set(sessionId, async (msg) => {
        await stream.writeSSE({ event: "message", data: JSON.stringify(msg) });
      });
      stream.onAbort(() => { sessions.delete(sessionId); });
      await stream.writeSSE({ event: "endpoint", data: `${messagePath}?sessionId=${sessionId}` });
      // Keep-alive comments until the client disconnects.
      while (!stream.aborted && sessions.has(sessionId)) {
        await stream.sleep(15_000);
        if (!stream.aborted) await stream.write(": ping\n\n");
      }
      sessions.delete(sessionId);
    });
  });

  app.post("/message", async (c) => {
    const sessionId = c.req.query("sessionId") ?? "";
    const send = sessions.get(sessionId);
    const body = await c.req.json<Record<string, unknown>>().catch(() => null);
    if (!body) return c.json(respond(null, undefined, { code: -32700, message: "Parse error" }), 400);
    const msg = await handleMessage(body, sessionId || randomUUID(), opts.resolveTools ? await opts.resolveTools(c) : null);
    if (!send) {
      // No live stream for this session: answer inline (lenient clients).
      return msg ? c.json(msg) : c.body(null, 202);
    }
    if (msg) await send(msg);
    return c.body(null, 202);
  });

  return app;
}
