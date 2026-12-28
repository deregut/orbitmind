import { randomUUID } from "node:crypto";
import { eq, or } from "drizzle-orm";
import { getDb } from "./db/client";
import { remoteAgents } from "./db/schema";
import { keyFor, providerFetch, trimSlash } from "./providers/http";

/**
 * Minimal A2A (Agent2Agent) client.
 *  - discovery: GET {base}/.well-known/agent-card.json (falls back to
 *    /.well-known/agent.json for older agents)
 *  - messaging: JSON-RPC 2.0 `message/send`; when the agent answers with a
 *    Task that is still running, poll `tasks/get` until it ends.
 * Remote agents are registered by the owner, so (like other configured
 * providers) private hosts are allowed.
 */

export interface AgentCard {
  name?: string;
  description?: string;
  url?: string;
  version?: string;
  skills?: Array<{ id?: string; name?: string; description?: string }>;
  [k: string]: unknown;
}

type Part = { kind?: string; type?: string; text?: string; data?: unknown; file?: { name?: string; uri?: string } };
interface A2AMessage { kind?: "message"; role?: string; parts?: Part[]; contextId?: string; taskId?: string }
interface A2ATask {
  kind?: "task";
  id: string;
  contextId?: string;
  status?: { state?: string; message?: A2AMessage };
  artifacts?: Array<{ name?: string; parts?: Part[] }>;
}

const TERMINAL = new Set(["completed", "failed", "canceled", "cancelled", "rejected", "input-required", "auth-required", "unknown"]);

export async function fetchAgentCard(url: string, keyRef?: string | null): Promise<AgentCard> {
  const u = new URL(url);
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("A2A URL must be http(s)");
  const key = await keyFor(keyRef ?? undefined);
  const headers: Record<string, string> = key ? { authorization: `Bearer ${key}` } : {};
  if (/\.json$/.test(u.pathname)) return (await providerFetch("A2A card", u.href, { headers, timeoutMs: 15_000 })) as AgentCard;
  const base = trimSlash(u.origin + u.pathname);
  try {
    return (await providerFetch("A2A card", `${base}/.well-known/agent-card.json`, { headers, timeoutMs: 15_000 })) as AgentCard;
  } catch {
    return (await providerFetch("A2A card", `${base}/.well-known/agent.json`, { headers, timeoutMs: 15_000 })) as AgentCard;
  }
}

function partsText(parts?: Part[]): string {
  return (parts ?? []).map((p) => {
    if (typeof p.text === "string") return p.text;
    if (p.data !== undefined) return "```json\n" + JSON.stringify(p.data, null, 2) + "\n```";
    if (p.file) return `[file: ${p.file.name ?? p.file.uri ?? "attachment"}]`;
    return "";
  }).filter(Boolean).join("\n");
}

function taskText(t: A2ATask): string {
  const artifacts = (t.artifacts ?? []).map((a) => partsText(a.parts)).filter(Boolean).join("\n\n");
  const status = partsText(t.status?.message?.parts);
  const state = t.status?.state ?? "unknown";
  const body = artifacts || status || "(no content)";
  return state === "completed" ? body : `[task ${state}] ${body}`;
}

async function rpc(endpoint: string, key: string, method: string, params: unknown): Promise<unknown> {
  const res = (await providerFetch("A2A", endpoint, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: randomUUID(), method, params }),
    timeoutMs: 120_000,
  })) as { result?: unknown; error?: { code?: number; message?: string } };
  if (res.error) throw new Error(`A2A ${method} error ${res.error.code ?? ""}: ${res.error.message ?? "unknown"}`);
  return res.result;
}

export async function findRemoteAgent(nameOrId: string) {
  const db = getDb();
  const isUuid = /^[0-9a-f-]{36}$/i.test(nameOrId);
  const rows = await db.select().from(remoteAgents)
    .where(isUuid ? or(eq(remoteAgents.id, nameOrId), eq(remoteAgents.name, nameOrId)) : eq(remoteAgents.name, nameOrId));
  return rows[0] ?? null;
}

export async function sendToRemoteAgent(
  nameOrId: string,
  text: string,
  opts: { contextId?: string; signal?: AbortSignal; maxWaitMs?: number } = {},
): Promise<{ text: string; contextId?: string; taskId?: string; state?: string }> {
  const agent = await findRemoteAgent(nameOrId);
  if (!agent) throw new Error(`Unknown remote agent: ${nameOrId}`);
  if (!agent.enabled) throw new Error(`Remote agent ${agent.name} is disabled`);
  const card = (agent.card as AgentCard | null) ?? (await fetchAgentCard(agent.url, agent.keyRef));
  const endpoint = card.url || agent.url;
  const key = await keyFor(agent.keyRef ?? undefined);

  const result = (await rpc(endpoint, key, "message/send", {
    message: {
      kind: "message",
      role: "user",
      messageId: randomUUID(),
      parts: [{ kind: "text", text }],
      ...(opts.contextId ? { contextId: opts.contextId } : {}),
    },
    configuration: { acceptedOutputModes: ["text/plain", "application/json"], blocking: true },
  })) as A2AMessage | A2ATask;

  if (!result || typeof result !== "object") throw new Error("A2A: empty result");
  if ((result as A2ATask).kind === "task" || (result as A2ATask).status) {
    let task = result as A2ATask;
    const deadline = Date.now() + (opts.maxWaitMs ?? 5 * 60_000);
    while (!TERMINAL.has(task.status?.state ?? "unknown") && Date.now() < deadline && !opts.signal?.aborted) {
      await new Promise((r) => setTimeout(r, 1500));
      task = (await rpc(endpoint, key, "tasks/get", { id: task.id })) as A2ATask;
    }
    return { text: taskText(task), contextId: task.contextId, taskId: task.id, state: task.status?.state };
  }
  const msg = result as A2AMessage;
  return { text: partsText(msg.parts) || "(no content)", contextId: msg.contextId };
}
