import { randomUUID } from "node:crypto";
import { getDb } from "./db/client";
import { conversations, messages, projects, agents } from "./db/schema";
import { and, desc, eq } from "drizzle-orm";
import { createAdapter, type LLMChunk, type ChatMessage, type ToolCallParam } from "./llm";
import { loadSettings, resolveModel, providerApiType } from "./llm/config";
import { runTool, getToolDefinitions, gateTool, type ToolContext } from "./tools";
import { loadExposedMCPTools, clientForId, type ExposedMCPTool } from "./mcp/registry";
import { policyFromMode, DEFAULT_POLICY, type PermissionPolicy, type PermissionMode, type Settings } from "@orbitmind/shared";
import { requestApproval, requestInteraction, type InteractionRow } from "./approvals";
import { recordUsage, computeCost, usageDate, assertWithinSpendCap } from "./usage";
import { searchMemories, saveMemory } from "./memory";
import { searchKnowledge } from "./kb";

/**
 * Agent execution loop: drives an LLM through a conversation, lets it call
 * tools (built-in, MCP, subagents) under the permission policy, records
 * usage, and persists every message.
 */

export const MAX_SUBAGENT_DEPTH = 2;
const HISTORY_LIMIT = 60;

export interface AgentTurnOptions {
  conversationId: string;
  /** The new user prompt to answer. */
  userInput?: string;
  agentId?: string;
  /** Forced model override ("provider:model" or bare model). */
  model?: string;
  providerId?: string;
  maxSteps?: number;
  signal?: AbortSignal;
  /** Subagent nesting depth (internal). */
  depth?: number;
  /** Approval wait for gated tools (ms). */
  approvalTimeoutMs?: number;
  /**
   * Where the new message attaches in the conversation tree. Omitted: the
   * conversation's active branch leaf. With `regenerate`, the id of the user
   * message to answer again (no new user message is written).
   */
  parentId?: string | null;
  regenerate?: boolean;
  /** Live progress for streaming clients. */
  onEvent?: (e: AgentEvent) => void;
}

export type AgentEvent =
  | { type: "start"; conversationId: string; userMessageId: string | null; model: string; provider: string }
  | { type: "step"; step: number }
  | { type: "text"; delta: string }
  | { type: "reasoning"; delta: string }
  | { type: "message"; id: string; role: string }
  | { type: "tool_call"; id: string; name: string; arguments: string }
  | { type: "tool_result"; id: string; name: string; ok: boolean; output: string }
  | { type: "interaction"; interaction: InteractionRow }
  | { type: "usage"; inputTokens: number; outputTokens: number; cost: number }
  | { type: "done"; result: AgentTurnResult }
  | { type: "error"; message: string };

export interface AgentTurnResult {
  text: string;
  turns: number;
  toolCalls: number;
  model: string;
  provider: string;
  usage: { inputTokens: number; outputTokens: number; cost: number };
  stoppedReason: "completed" | "max_steps" | "spend_cap";
}

interface ToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

// ---------- tool-call delta aggregator ----------
interface AggToolCall {
  index: number;
  id?: string;
  name: string;
  arguments: string;
}

export function aggregateToolCalls(chunks: LLMChunk[]): AggToolCall[] {
  const map = new Map<number, AggToolCall>();
  for (const c of chunks) {
    if (c.type !== "tool_call" || !c.toolCall) continue;
    const tc = c.toolCall;
    const idx = tc.index ?? 0;
    const cur: AggToolCall = map.get(idx) ?? { index: idx, name: "", arguments: "" };
    if (tc.id) cur.id = tc.id;
    if (tc.function?.name) cur.name += tc.function.name;
    if (tc.function?.arguments) cur.arguments += tc.function.arguments;
    map.set(idx, cur);
  }
  return [...map.values()]
    .filter((t) => t.name)
    .sort((a, b) => a.index - b.index)
    .map((t, i) => ({ ...t, id: t.id || `call_${randomUUID().slice(0, 8)}_${i}` }));
}

export function parseToolArgs(raw?: string): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  if (!raw || !raw.trim()) return { ok: true, value: {} };
  try {
    const v = JSON.parse(raw);
    if (v && typeof v === "object" && !Array.isArray(v)) return { ok: true, value: v as Record<string, unknown> };
    return { ok: false, error: "Tool arguments must be a JSON object." };
  } catch (e) {
    return { ok: false, error: `Invalid JSON tool arguments: ${(e as Error).message}` };
  }
}

function isPolicy(p: unknown): p is PermissionPolicy {
  return !!p && typeof p === "object" && "default" in (p as object) && Array.isArray((p as PermissionPolicy).rules);
}

/** Conversation policy → project policy → global settings → safe default. */
export function policyFor(...sources: Array<{ permission?: unknown; mode?: string | null } | null | undefined>): PermissionPolicy {
  for (const s of sources) {
    if (!s) continue;
    if (isPolicy(s.permission)) return s.permission;
    if (s.mode === "auto" || s.mode === "ask" || s.mode === "deny") return policyFromMode(s.mode as PermissionMode);
  }
  return DEFAULT_POLICY;
}

type MsgRow = typeof messages.$inferSelect;

/** Messages on the branch ending at `leafId`, root first. */
export async function loadBranch(conversationId: string, leafId: string | null): Promise<MsgRow[]> {
  if (!leafId) return [];
  const rows: MsgRow[] = await getDb().select().from(messages).where(eq(messages.conversationId, conversationId));
  const byId = new Map(rows.map((r) => [r.id, r]));
  const path: MsgRow[] = [];
  const seen = new Set<string>();
  for (let cur = byId.get(leafId); cur && !seen.has(cur.id); cur = cur.parentId ? byId.get(cur.parentId) : undefined) {
    seen.add(cur.id);
    path.push(cur);
  }
  return path.reverse();
}
type StoredToolCall = { id?: string; name?: string; arguments?: string; status?: string };

/** Load the most recent messages (oldest first) as provider-neutral history,
 *  repairing tool-call pairing so providers never see an orphan. */
export async function loadHistory(conversationId: string, limit = HISTORY_LIMIT, branch?: MsgRow[]): Promise<ChatMessage[]> {
  const rows: MsgRow[] = branch
    ? branch.slice(-limit)
    : (await getDb().select().from(messages)
      .where(eq(messages.conversationId, conversationId))
      .orderBy(desc(messages.createdAt))
      .limit(limit)).reverse();
  return toChatHistory(rows);
}

export function toChatHistory(rows: MsgRow[]): ChatMessage[] {

  const out: ChatMessage[] = [];
  for (const m of rows) {
    if (m.hidden) continue;
    const calls = ((m.toolCalls as StoredToolCall[]) ?? []).filter((c) => c && c.id);
    if (m.role === "assistant") {
      out.push({
        role: "assistant",
        content: m.content === "(no text)" ? "" : m.content,
        ...(calls.length ? { tool_calls: calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name ?? "", arguments: c.arguments ?? "{}" } })) } : {}),
      });
    } else if (m.role === "tool") {
      out.push({ role: "tool", content: m.content, tool_call_id: calls[0]?.id, name: calls[0]?.name });
    } else if (m.role === "user" || m.role === "system") {
      out.push({ role: m.role, content: m.content });
    }
  }

  // Repair: drop tool results whose call is not in view, and add a stub result
  // for any call that never got one (e.g. a crashed run).
  const repaired: ChatMessage[] = [];
  const open = new Set<string>();
  for (const m of out) {
    if (m.role === "tool") {
      if (!m.tool_call_id || !open.has(m.tool_call_id)) continue;
      open.delete(m.tool_call_id);
      repaired.push(m);
      continue;
    }
    for (const id of open) repaired.push({ role: "tool", tool_call_id: id, content: "(no result recorded)" });
    open.clear();
    repaired.push(m);
    for (const tc of m.tool_calls ?? []) if (tc.id) open.add(tc.id);
  }
  for (const id of open) repaired.push({ role: "tool", tool_call_id: id, content: "(no result recorded)" });
  while (repaired.length && repaired[0]!.role !== "user") repaired.shift();
  return repaired;
}

async function memoryPreamble(settings: Settings | null, query: string, ctx: { projectId: string | null; conversationId: string }): Promise<string> {
  if (!settings?.memory?.enabled || !query.trim()) return "";
  try {
    const hits = await searchMemories(query, ctx, settings.memory.topK ?? 6);
    if (!hits.length) return "";
    return `\n\nRelevant memories (may be outdated; verify before relying on them):\n${hits.map((h) => `- ${h.content}`).join("\n")}`;
  } catch {
    return "";
  }
}

/** Knowledge-base excerpts relevant to the latest message, when the KB is on. */
async function kbPreamble(settings: Settings | null, query: string, projectId: string | null): Promise<string> {
  if (settings?.kb?.enabled === false || !query.trim()) return "";
  try {
    const hits = await searchKnowledge(query, projectId, settings?.kb?.topK ?? 6, settings);
    if (!hits.length) return "";
    return `\n\nKnowledge base excerpts that may help (cite the file name when you use one; ignore them if irrelevant):\n${hits
      .map((h) => `[${h.filename}]\n${h.content.slice(0, 1200)}`).join("\n---\n")}`;
  } catch (e) {
    console.warn("[kb] automatic retrieval failed:", (e as Error).message);
    return "";
  }
}

/** Summarize messages that fell out of the history window (cached on the
 *  conversation, extended incrementally). */
async function rollingSummary(
  conversation: typeof conversations.$inferSelect,
  overflow: MsgRow[],
  adapter: ReturnType<typeof createAdapter>,
  model: string,
  signal?: AbortSignal,
): Promise<string> {
  const upto = conversation.summaryUpto ? new Date(conversation.summaryUpto).getTime() : 0;
  const fresh = overflow.filter((m) => new Date(m.createdAt).getTime() > upto && (m.role === "user" || m.role === "assistant") && m.content);
  if (!fresh.length) return conversation.summary ?? "";
  const transcript = fresh.map((m) => `${m.role.toUpperCase()}: ${m.content.slice(0, 2000)}`).join("\n\n").slice(-40_000);
  let text = "";
  try {
    await adapter.chat({
      model,
      system: "You maintain a running summary of a conversation. Merge the previous summary with the new messages into a concise summary (max 300 words) that keeps decisions, facts, open questions and user preferences. Output only the summary.",
      messages: [{ role: "user", content: `Previous summary:\n${conversation.summary || "(none)"}\n\nNew messages:\n${transcript}` }],
      maxTokens: 800,
      signal,
    }, (c) => { if (c.type === "text") text += c.text ?? ""; });
  } catch (e) {
    console.warn("[agent] summarize failed:", (e as Error).message);
    return conversation.summary ?? "";
  }
  text = text.trim();
  if (text) {
    const last = fresh[fresh.length - 1]!;
    await getDb().update(conversations).set({ summary: text, summaryUpto: new Date(last.createdAt) }).where(eq(conversations.id, conversation.id));
  }
  return text || conversation.summary || "";
}

/** Pull durable facts about the user out of the last exchange into memory. */
async function extractMemories(
  adapter: ReturnType<typeof createAdapter>,
  model: string,
  userText: string,
  answer: string,
  ctx: { projectId: string | null; conversationId: string },
): Promise<void> {
  if (!userText.trim()) return;
  let out = "";
  await adapter.chat({
    model,
    system: "Extract durable facts worth remembering about the user (preferences, identity, ongoing projects, standing instructions) from this exchange. Ignore one-off requests and anything sensitive (passwords, card numbers). Reply with a JSON array of short strings, or [] if nothing qualifies.",
    messages: [{ role: "user", content: `USER: ${userText.slice(0, 4000)}\n\nASSISTANT: ${answer.slice(0, 4000)}` }],
    maxTokens: 400,
  }, (c) => { if (c.type === "text") out += c.text ?? ""; });
  const m = out.match(/\[[\s\S]*\]/);
  if (!m) return;
  let facts: unknown;
  try { facts = JSON.parse(m[0]); } catch { return; }
  if (!Array.isArray(facts)) return;
  for (const f of facts.slice(0, 5)) {
    if (typeof f !== "string" || f.trim().length < 4) continue;
    const existing = await searchMemories(f, ctx, 3).catch(() => []);
    const norm = f.trim().toLowerCase();
    if (existing.some((e) => e.content.trim().toLowerCase() === norm || e.score > 0.92)) continue;
    await saveMemory({ content: f.trim(), scope: "global" });
  }
}

// ---------- the main loop ----------
export async function runAgentTurn(opts: AgentTurnOptions): Promise<AgentTurnResult> {
  const db = getDb();
  const depth = opts.depth ?? 0;
  const [conversation] = await db.select().from(conversations).where(eq(conversations.id, opts.conversationId));
  if (!conversation) throw new Error("Conversation not found");

  const [project] = conversation.projectId
    ? await db.select().from(projects).where(eq(projects.id, conversation.projectId))
    : [];
  const agentId = opts.agentId ?? conversation.agentId ?? undefined;
  const [agent] = agentId ? await db.select().from(agents).where(eq(agents.id, agentId)) : [];
  if (agentId && !agent) throw new Error("Agent not found");
  if (agent && !agent.enabled) throw new Error("Agent is disabled");
  const settings = await loadSettings();

  const override = opts.model ? (opts.providerId && !opts.model.includes(":") ? `${opts.providerId}:${opts.model}` : opts.model) : null;
  const { providerId, model, resolved } = await resolveModel(
    [override, agent?.model, conversation.model, project?.defaultModel],
    settings,
    opts.providerId,
  );
  const adapter = createAdapter(resolved ? providerApiType(resolved.provider) : providerId, {
    baseUrl: resolved?.provider.baseUrl ?? "",
    apiKey: resolved?.apiKey ?? "",
  });

  // ---- tools ----
  const allowed = ((agent?.tools as string[]) ?? []).filter(Boolean);
  let builtins: ToolSpec[] = getToolDefinitions().map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.parameters as Record<string, unknown>,
  }));
  if (depth >= MAX_SUBAGENT_DEPTH) builtins = builtins.filter((t) => t.name !== "subagent");
  let mcpTools: ExposedMCPTool[] = await loadExposedMCPTools(new Set(builtins.map((t) => t.name)));
  if (allowed.length) {
    builtins = builtins.filter((t) => allowed.includes(t.name));
    mcpTools = mcpTools.filter((t) => allowed.includes(t.name) || allowed.includes("mcp"));
  }
  const toolDefs: ToolSpec[] = [...builtins, ...mcpTools];
  const mcpByName = new Map(mcpTools.map((t) => [t.name, t]));

  // ---- permissions ----
  const policy = policyFor(
    { permission: conversation.permission, mode: Object.keys((conversation.permission as object) ?? {}).length ? null : conversation.permissionMode },
    project ? { permission: project.permission, mode: project.defaultPermissionMode } : null,
    settings ? { permission: settings.permission, mode: settings.permissionMode } : null,
  );

  const emit = (e: AgentEvent) => { try { opts.onEvent?.(e); } catch { /* client gone */ } };
  const onInteraction = (row: InteractionRow) => emit({ type: "interaction", interaction: row });

  const toolCtx: ToolContext = {
    policy,
    projectId: conversation.projectId,
    conversationId: conversation.id,
    agentId: agent?.id ?? null,
    depth,
    signal: opts.signal,
    emitApproval: async (toolName, input) =>
      (await requestApproval({
        toolName,
        input,
        conversationId: conversation.id,
        agentId: agent?.id ?? null,
        timeoutMs: opts.approvalTimeoutMs,
        signal: opts.signal,
        onCreated: onInteraction,
      })) === "approved",
    askUser: async (question, choices) => {
      const r = await requestInteraction({
        kind: "question",
        toolName: "ask_user",
        input: { question, choices: choices ?? [] },
        payload: { question, choices: choices ?? [] },
        conversationId: conversation.id,
        agentId: agent?.id ?? null,
        timeoutMs: opts.approvalTimeoutMs,
        signal: opts.signal,
        onCreated: onInteraction,
      });
      if (r.status !== "answered") return "The user did not answer in time. Proceed with your best judgment and state your assumptions.";
      const ans = (r.response as { answer?: unknown } | null)?.answer;
      return typeof ans === "string" && ans.trim() ? `User answered: ${ans}` : "The user gave an empty answer.";
    },
    runClientCode: async (language, code, timeoutSec) => {
      const r = await requestInteraction({
        kind: "client_exec",
        toolName: "code_run",
        input: { language, code },
        payload: { language, code, timeoutSec },
        conversationId: conversation.id,
        agentId: agent?.id ?? null,
        // A browser has to pick it up; don't block the run for long.
        timeoutMs: Math.min(opts.approvalTimeoutMs ?? 120_000, 120_000) + timeoutSec * 1000,
        signal: opts.signal,
        onCreated: onInteraction,
      });
      if (r.status !== "answered") return "Python runs in the browser (Pyodide), and no OrbitMind tab picked up the job. Open OrbitMind in a browser and try again.";
      const resp = (r.response ?? {}) as { stdout?: string; result?: string; error?: string };
      return [resp.stdout, resp.result ? `=> ${resp.result}` : "", resp.error ? `Error: ${resp.error}` : ""].filter(Boolean).join("\n") || "(no output)";
    },
    runSubagent: async (task, maxSteps) =>
      runSubagentTask(task, maxSteps ?? 5, {
        projectId: conversation.projectId,
        policy,
        depth: depth + 1,
        model: `${providerId}:${model}`,
        signal: opts.signal,
      }),
  };

  // ---- persist the user message (attached to the chosen branch) ----
  let lastId: string | null = null;
  const persist = async (values: Omit<typeof messages.$inferInsert, "conversationId" | "branchRootId">) => {
    const [row] = await db.insert(messages).values({
      ...values,
      conversationId: conversation.id,
      parentId: lastId,
      branchRootId: conversation.id,
      model,
      provider: providerId,
    }).returning({ id: messages.id });
    lastId = row!.id;
    emit({ type: "message", id: lastId, role: values.role });
    // Keep the active leaf current even if the run is interrupted.
    await db.update(conversations).set({ activeLeafId: lastId, updatedAt: new Date() }).where(eq(conversations.id, conversation.id));
  };
  if (opts.parentId !== undefined) {
    if (opts.parentId) {
      const [p] = await db.select({ id: messages.id, role: messages.role }).from(messages)
        .where(and(eq(messages.id, opts.parentId), eq(messages.conversationId, conversation.id)));
      if (!p) throw new Error("Parent message not found in this conversation");
      if (opts.regenerate && p.role !== "user") throw new Error("Regenerate needs the user message to answer");
    }
    lastId = opts.parentId;
  } else if (conversation.activeLeafId) {
    lastId = conversation.activeLeafId;
  } else {
    const [prev] = await db.select({ id: messages.id }).from(messages)
      .where(eq(messages.conversationId, conversation.id)).orderBy(desc(messages.createdAt)).limit(1);
    lastId = prev?.id ?? null;
  }
  let userMessageId: string | null = opts.regenerate ? lastId : null;
  if (!opts.regenerate && opts.userInput?.trim()) {
    await persist({ role: "user", content: opts.userInput });
    userMessageId = lastId;
  }
  emit({ type: "start", conversationId: conversation.id, userMessageId, model, provider: providerId });

  const branch = await loadBranch(conversation.id, lastId);
  const history = toChatHistory(branch.slice(-HISTORY_LIMIT));
  if (!history.length) throw new Error("Nothing to respond to: send a message first.");
  const lastUserText = [...branch].reverse().find((m) => m.role === "user")?.content ?? "";
  let summary = "";
  if (branch.length > HISTORY_LIMIT) {
    summary = settings?.memory?.autoSummarize
      ? await rollingSummary(conversation, branch.slice(0, -HISTORY_LIMIT), adapter, model, opts.signal)
      : conversation.summary ?? "";
  }
  const basePrompt = agent?.systemPrompt || project?.instructions || "You are OrbitMind, a helpful autonomous AI agent.";
  const sysPrompt = basePrompt
    + (summary ? `\n\nSummary of earlier conversation:\n${summary}` : "")
    + (await memoryPreamble(settings, lastUserText, { projectId: conversation.projectId, conversationId: conversation.id }))
    + (await kbPreamble(settings, lastUserText, conversation.projectId));

  const maxSteps = Math.max(1, Math.min(opts.maxSteps ?? 12, 50));
  let steps = 0;
  let toolCallCount = 0;
  const total = { inputTokens: 0, outputTokens: 0, cost: 0 };
  let finalText = "";
  let stoppedReason: AgentTurnResult["stoppedReason"] = "max_steps";
  const lm: ChatMessage[] = [...history];

  while (steps < maxSteps) {
    try {
      await assertWithinSpendCap();
    } catch (e) {
      stoppedReason = "spend_cap";
      finalText = (e as Error).message;
      await persist({ role: "assistant", content: finalText });
      break;
    }
    steps++;
    emit({ type: "step", step: steps });

    const chunks: LLMChunk[] = [];
    try {
      await adapter.chat(
        {
          model,
          system: sysPrompt,
          messages: lm,
          tools: toolDefs.map((t) => ({ name: t.name, description: t.description, parameters: t.inputSchema })),
          maxTokens: 4096,
          signal: opts.signal,
        },
        (c) => {
          chunks.push(c);
          if (c.type === "text" && c.text) emit({ type: "text", delta: c.text });
          else if (c.type === "reasoning" && c.reasoning) emit({ type: "reasoning", delta: c.reasoning });
        },
      );
    } catch (e) {
      if ((e as Error).name === "AbortError") throw new Error("Agent run aborted");
      throw new Error(`LLM call failed: ${(e as Error).message}`);
    }

    const stepUsage = { inputTokens: 0, outputTokens: 0 };
    for (const c of chunks) {
      if (c.type === "usage" && c.usage) {
        stepUsage.inputTokens += c.usage.inputTokens ?? 0;
        stepUsage.outputTokens += c.usage.outputTokens ?? 0;
      }
    }
    const cost = computeCost(resolved?.provider, stepUsage.inputTokens, stepUsage.outputTokens);
    total.inputTokens += stepUsage.inputTokens;
    total.outputTokens += stepUsage.outputTokens;
    total.cost += cost;
    emit({ type: "usage", ...stepUsage, cost });
    await recordUsage({
      date: usageDate(),
      conversationId: conversation.id,
      projectId: conversation.projectId,
      kind: "llm",
      provider: providerId,
      model,
      ...stepUsage,
      cost,
    }).catch((e) => console.error("[usage] record failed:", (e as Error).message));

    const text = chunks.filter((c) => c.type === "text").map((c) => c.text ?? "").join("");
    const reasoning = chunks.filter((c) => c.type === "reasoning").map((c) => c.reasoning ?? "").join("");
    const toolCalls = aggregateToolCalls(chunks);

    const tcParams: ToolCallParam[] = toolCalls.map((tc) => ({ id: tc.id, type: "function", function: { name: tc.name, arguments: tc.arguments || "{}" } }));
    lm.push({ role: "assistant", content: text, ...(tcParams.length ? { tool_calls: tcParams } : {}) });
    await persist({
      role: "assistant",
      content: text || (toolCalls.length ? "" : "(no text)"),
      reasoning: reasoning || null,
      usage: { ...stepUsage, cost },
      toolCalls: toolCalls.map((tc) => ({ id: tc.id, name: tc.name, arguments: tc.arguments })),
    });
    finalText = text;

    if (toolCalls.length === 0) {
      stoppedReason = "completed";
      break;
    }

    for (const tc of toolCalls) {
      toolCallCount++;
      emit({ type: "tool_call", id: tc.id!, name: tc.name, arguments: tc.arguments });
      const parsed = parseToolArgs(tc.arguments);
      let output: string;
      let ok = false;
      if (!parsed.ok) {
        output = parsed.error;
      } else if (mcpByName.has(tc.name)) {
        const t = mcpByName.get(tc.name)!;
        const gate = await gateTool(tc.name, "write", parsed.value, toolCtx);
        if (!gate.ok) output = gate.output;
        else {
          const found = await clientForId(t.connectionId);
          if (!found) output = "MCP server no longer exists.";
          else {
            try {
              output = await found.client.callTool(t.remoteName, parsed.value);
              ok = true;
            } catch (e) {
              output = `MCP tool error: ${(e as Error).message}`;
            } finally {
              await found.client.close().catch(() => {});
            }
          }
        }
      } else if (!toolDefs.some((d) => d.name === tc.name)) {
        output = `Tool not available: ${tc.name}`;
      } else {
        const r = await runTool(tc.name, parsed.value, toolCtx);
        ok = r.ok;
        output = r.output;
      }

      const content = output.slice(0, 20_000);
      emit({ type: "tool_result", id: tc.id!, name: tc.name, ok, output: content.slice(0, 4000) });
      lm.push({ role: "tool", content, tool_call_id: tc.id, name: tc.name });
      await persist({ role: "tool", content, toolCalls: [{ id: tc.id, name: tc.name, status: ok ? "done" : "error" }] });
    }
  }

  if (stoppedReason === "max_steps") {
    finalText = finalText || `Stopped after ${maxSteps} steps without a final answer.`;
  }
  await db.update(conversations).set({ updatedAt: new Date(), activeLeafId: lastId }).where(eq(conversations.id, conversation.id));

  if (stoppedReason === "completed" && depth === 0 && settings?.memory?.enabled && settings.memory.autoExtract) {
    extractMemories(adapter, model, lastUserText, finalText, { projectId: conversation.projectId, conversationId: conversation.id })
      .catch((e) => console.warn("[memory] auto-extract failed:", (e as Error).message));
  }

  const result: AgentTurnResult = { text: finalText, turns: steps, toolCalls: toolCallCount, model, provider: providerId, usage: total, stoppedReason };
  emit({ type: "done", result });
  return result;
}

/** Subagent: run a one-off task in a fresh child conversation that inherits
 *  the parent's permission policy, project and model. Depth-limited. */
export async function runSubagentTask(
  task: string,
  maxSteps: number,
  parent: { projectId: string | null; policy: PermissionPolicy; depth: number; model?: string; signal?: AbortSignal },
): Promise<string> {
  if (maxSteps <= 0 || !task.trim()) return "";
  if (parent.depth > MAX_SUBAGENT_DEPTH) return "Subagent depth limit reached.";
  const [conv] = await getDb().insert(conversations).values({
    title: `Subagent: ${task.slice(0, 40)}`,
    projectId: parent.projectId,
    model: parent.model ?? "",
    permissionMode: "ask",
    permission: parent.policy,
  }).returning({ id: conversations.id });
  try {
    const run = await runAgentTurn({
      conversationId: conv!.id,
      userInput: task,
      maxSteps: Math.min(maxSteps, 8),
      depth: parent.depth,
      signal: parent.signal,
    });
    return run.text;
  } catch (e) {
    return `Subagent error: ${(e as Error).message}`;
  }
}
