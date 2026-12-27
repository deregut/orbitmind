import { Hono, type Context } from "hono";
import { and, eq } from "drizzle-orm";
import { getDb } from "./db/client";
import * as schema from "./db/schema";
import { dispatchTasks } from "./scheduler";

/**
 * A2A server side: other agents call an OrbitMind agent the owner exposed.
 *
 *  - GET  /api/a2a/:agentId/.well-known/agent-card.json   public agent card
 *  - POST /api/a2a/:agentId                               JSON-RPC 2.0 (bearer token)
 *      message/send  → runs the agent as a console task, waits up to ~25 s,
 *                      returns the Task (completed, or still working)
 *      tasks/get     → current state of a task this agent ran
 *      tasks/cancel  → cancels a task that has not started yet
 *
 * Gated tools still wait in the approvals inbox, exactly like console tasks.
 * The bearer token is checked in authMiddleware before this router runs.
 */

const WAIT_MS = 25_000;

/** The origin other agents reach this server on (honours a reverse proxy). */
function publicOrigin(c: Context): string {
  const url = new URL(c.req.url);
  const proto = c.req.header("x-forwarded-proto")?.split(",")[0]?.trim() || url.protocol.replace(":", "");
  const host = c.req.header("x-forwarded-host")?.split(",")[0]?.trim() || c.req.header("host") || url.host;
  return `${proto}://${host}`;
}

async function exposedAgent(id: string) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const [row] = await getDb().select().from(schema.agents).where(eq(schema.agents.id, id));
  return row && row.enabled && row.a2aTokenHash ? row : null;
}

type TaskRow = typeof schema.tasks.$inferSelect;
const STATE: Record<string, string> = {
  queued: "submitted", running: "working", done: "completed", failed: "failed", cancelled: "canceled",
};

function toA2ATask(t: TaskRow) {
  const state = STATE[t.status] ?? "unknown";
  const text = t.result ?? "";
  return {
    kind: "task" as const,
    id: t.id,
    contextId: t.conversationId ?? t.id,
    status: {
      state,
      timestamp: (t.finishedAt ?? t.startedAt ?? t.createdAt).toISOString(),
      ...(text ? { message: { kind: "message", role: "agent", messageId: `${t.id}-status`, parts: [{ kind: "text", text }] } } : {}),
    },
    ...(state === "completed" && text ? { artifacts: [{ artifactId: `${t.id}-result`, name: "result", parts: [{ kind: "text", text }] }] } : {}),
  };
}

function rpcError(id: unknown, code: number, message: string) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

export function createA2AServer() {
  const app = new Hono();

  const card = async (c: Context) => {
    const agent = await exposedAgent(c.req.param("agent") ?? "");
    if (!agent) return c.json({ error: "Not found" }, 404);
    const url = `${publicOrigin(c)}/api/a2a/${agent.id}`;
    return c.json({
      protocolVersion: "0.3.0",
      name: agent.name,
      description: agent.description || `OrbitMind agent ${agent.name}`,
      url,
      preferredTransport: "JSONRPC",
      version: "1.0.0",
      provider: { organization: "OrbitMind", url: publicOrigin(c) },
      capabilities: { streaming: false, pushNotifications: false },
      defaultInputModes: ["text/plain"],
      defaultOutputModes: ["text/plain"],
      skills: [{ id: "chat", name: agent.name, description: agent.description || "Answers requests using this agent's tools.", tags: ["orbitmind"] }],
      securitySchemes: { bearer: { type: "http", scheme: "bearer" } },
      security: [{ bearer: [] }],
    });
  };
  app.get("/:agent/.well-known/agent-card.json", card);
  app.get("/:agent/.well-known/agent.json", card);

  app.post("/:agent", async (c) => {
    const agent = await exposedAgent(c.req.param("agent"));
    if (!agent) return c.json(rpcError(null, -32004, "Agent not found or not exposed"), 404);
    let req: { id?: unknown; method?: string; params?: Record<string, unknown> };
    try { req = await c.req.json(); } catch { return c.json(rpcError(null, -32700, "Parse error")); }
    const { id, method, params = {} } = req ?? {};
    const db = getDb();

    const ownTask = async (taskId: unknown) => {
      if (typeof taskId !== "string" || !/^[0-9a-f-]{36}$/i.test(taskId)) return null;
      const [t] = await db.select().from(schema.tasks).where(and(eq(schema.tasks.id, taskId), eq(schema.tasks.agentId, agent.id)));
      return t ?? null;
    };

    switch (method) {
      case "message/send": {
        const msg = (params.message ?? {}) as { parts?: Array<{ kind?: string; type?: string; text?: string; data?: unknown }> };
        const text = (msg.parts ?? []).map((p) => (typeof p.text === "string" ? p.text : p.data !== undefined ? JSON.stringify(p.data) : "")).filter(Boolean).join("\n");
        if (!text.trim()) return c.json(rpcError(id, -32602, "message has no text parts"));
        const [task] = await db.insert(schema.tasks).values({
          agentId: agent.id,
          title: `A2A: ${text.replace(/\s+/g, " ").slice(0, 80)}`,
          prompt: text,
        }).returning();
        await dispatchTasks();
        const blocking = (params.configuration as { blocking?: boolean } | undefined)?.blocking !== false;
        let current = task!;
        const deadline = Date.now() + (blocking ? WAIT_MS : 0);
        while (Date.now() < deadline && (current.status === "queued" || current.status === "running")) {
          await new Promise((r) => setTimeout(r, 500));
          current = (await ownTask(task!.id)) ?? current;
          if (current.status === "queued") await dispatchTasks();
        }
        return c.json({ jsonrpc: "2.0", id, result: toA2ATask(current) });
      }
      case "tasks/get": {
        const t = await ownTask(params.id);
        return c.json(t ? { jsonrpc: "2.0", id, result: toA2ATask(t) } : rpcError(id, -32001, "Task not found"));
      }
      case "tasks/cancel": {
        const t = await ownTask(params.id);
        if (!t) return c.json(rpcError(id, -32001, "Task not found"));
        if (t.status !== "queued") return c.json(rpcError(id, -32002, "Task can no longer be canceled"));
        const [row] = await db.update(schema.tasks).set({ status: "cancelled", finishedAt: new Date() })
          .where(and(eq(schema.tasks.id, t.id), eq(schema.tasks.status, "queued"))).returning();
        return c.json({ jsonrpc: "2.0", id, result: toA2ATask(row ?? t) });
      }
      default:
        return c.json(rpcError(id, -32601, `Method not supported: ${method ?? ""}`));
    }
  });

  return app;
}
