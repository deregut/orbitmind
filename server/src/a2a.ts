import { randomUUID } from "node:crypto";
import { eq, or } from "drizzle-orm";
import { getDb } from "./db/client";
import { remoteAgents } from "./db/schema";
import { keyFor, providerFetch, trimSlash } from "./providers/http";
import { safeFetch } from "./ssrf";

/**
 * Minimal A2A (Agent2Agent) client.
 *  - discovery: GET {base}/.well-known/agent-card.json (falls back to
 *    /.well-known/agent.json for older agents)
 *  - messaging: JSON-RPC 2.0 `message/send`; when the agent answers with a
 *    Task that is still running, poll `tasks/get` until it ends.
 * The registered agent URL is owner-configured, so it may be a private host
 * and receives the vault key (subject to the secret's domain binding). The
 * endpoint named by the agent card is remote-controlled data: the key is
 * only sent when it is same-origin with the registered URL. A cross-origin
 * endpoint gets no key and is fetched through the SSRF guard, so a card
 * cannot redirect calls (or the key) to internal addresses.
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
  const key = await keyFor(keyRef ?? undefined, url);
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

/** Whether the vault key may be sent to `endpoint`: only when it is
 *  same-origin with the owner-registered agent URL. Relative endpoints
 *  resolve against the registered URL (hence same-origin). */
export function a2aEndpointDecision(
  registeredUrl: string,
  endpoint: string,
): { endpoint: string; sameOrigin: boolean; sendKey: boolean } {
  const registered = new URL(registeredUrl);
  const resolved = new URL(endpoint, registered);
  if (resolved.protocol !== "https:" && resolved.protocol !== "http:") {
    throw new Error("A2A endpoint must be http(s)");
  }
  const sameOrigin = resolved.origin === registered.origin;
  return { endpoint: resolved.href, sameOrigin, sendKey: sameOrigin };
}

async function rpc(
  endpoint: string,
  key: string,
  method: string,
  params: unknown,
  crossOrigin = false,
): Promise<unknown> {
  const body = JSON.stringify({ jsonrpc: "2.0", id: randomUUID(), method, params });
  const headers = {
    "content-type": "application/json",
    accept: "application/json",
    // Cross-origin endpoints never carry the key (enforced by the caller
    // passing ""), and go through the SSRF guard instead of a plain fetch.
    ...(!crossOrigin && key ? { authorization: `Bearer ${key}` } : {}),
  };
  let res: { result?: unknown; error?: { code?: number; message?: string } };
  if (crossOrigin) {
    const r = await safeFetch(endpoint, { method: "POST", headers, body, timeoutMs: 120_000 });
    if (r.status < 200 || r.status >= 300) throw new Error(`A2A ${r.status}: ${r.text.slice(0, 400)}`);
    try {
      res = JSON.parse(r.text) as typeof res;
    } catch {
      throw new Error("A2A: response is not JSON");
    }
  } else {
    res = (await providerFetch("A2A", endpoint, {
      method: "POST", headers, body, timeoutMs: 120_000,
    })) as typeof res;
  }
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
  const decision = a2aEndpointDecision(agent.url, card.url || agent.url);
  const endpoint = decision.endpoint;
  const key = decision.sendKey ? await keyFor(agent.keyRef ?? undefined, agent.url) : "";
  const crossOrigin = !decision.sameOrigin;

  const result = (await rpc(endpoint, key, "message/send", {
    message: {
      kind: "message",
      role: "user",
      messageId: randomUUID(),
      parts: [{ kind: "text", text }],
      ...(opts.contextId ? { contextId: opts.contextId } : {}),
    },
    configuration: { acceptedOutputModes: ["text/plain", "application/json"], blocking: true },
  }, crossOrigin)) as A2AMessage | A2ATask;

  if (!result || typeof result !== "object") throw new Error("A2A: empty result");
  if ((result as A2ATask).kind === "task" || (result as A2ATask).status) {
    let task = result as A2ATask;
    const deadline = Date.now() + (opts.maxWaitMs ?? 5 * 60_000);
    while (!TERMINAL.has(task.status?.state ?? "unknown") && Date.now() < deadline && !opts.signal?.aborted) {
      await new Promise((r) => setTimeout(r, 1500));
      task = (await rpc(endpoint, key, "tasks/get", { id: task.id }, crossOrigin)) as A2ATask;
    }
    return { text: taskText(task), contextId: task.contextId, taskId: task.id, state: task.status?.state };
  }
  const msg = result as A2AMessage;
  return { text: partsText(msg.parts) || "(no content)", contextId: msg.contextId };
}
