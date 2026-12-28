import { randomUUID } from "node:crypto";
import { getDb, runRaw } from "./db/client";
import { conversations, messages, projects, agents, todos } from "./db/schema";
import { and, desc, eq } from "drizzle-orm";
import { createAdapter, type LLMChunk, type ChatMessage, type ToolCallParam } from "./llm";
import { loadSettings, resolveModel, providerApiType } from "./llm/config";
import { runTool, getToolDefinitions, gateTool, type ToolContext } from "./tools";
import { loadExposedMCPTools, mcpSession, type ExposedMCPTool } from "./mcp/registry";
import {
  policyFromMode, DEFAULT_POLICY, isPermissionMode, isUnattended, AGENT_DEFAULTS, MAX_STEPS_CAP,
  contextWindowFor,
  type PermissionPolicy, type Settings, type AgentLimits, type GenerationParams, type KBConfig,
  type ModelProviderConfig,
} from "@orbitmind/shared";
import { ProviderError } from "./llm/adapters";
import { requestApproval, requestInteraction, type InteractionRow } from "./approvals";
import { recordUsage, computeCost, usageDate, assertWithinSpendCap } from "./usage";
import { searchMemories, saveMemory } from "./memory";
import { searchKnowledge, effectiveKbConfig } from "./kb";
import { skillsPreamble } from "./skills";

export { formatSkillsList } from "./skills";

/** Drop the tools of MCP servers a project switched off. */
export function filterProjectMcp<T extends { connectionId: string }>(tools: T[], disabled: unknown): T[] {
  if (!Array.isArray(disabled) || disabled.length === 0) return tools;
  const off = new Set(disabled.filter((x): x is string => typeof x === "string"));
  return tools.filter((t) => !off.has(t.connectionId));
}

/**
 * Agent execution loop: drives an LLM through a conversation, lets it call
 * tools (built-in, MCP, subagents) under the permission policy, records
 * usage, and persists every message.
 */

export const MAX_SUBAGENT_DEPTH = 2;
const HISTORY_LIMIT = AGENT_DEFAULTS.historyMessages;
/** Consecutive "cut off by the output limit" continuations before giving up. */
const MAX_TRUNCATION_CONTINUES = 3;

/** Insert a message and move the conversation's active leaf to it, in one
 *  statement (one round trip). Params: id, conversationId, parentId, role,
 *  content, parts(json), reasoning, toolCalls(json), model, provider,
 *  usage(json|null). branch_root_id is the conversation id, as before. */
export const PERSIST_MESSAGE_SQL = `
WITH ins AS (
  INSERT INTO messages (id, conversation_id, parent_id, branch_root_id, role, content, parts, reasoning, tool_calls, model, provider, usage)
  VALUES ($1, $2, $3, $2, $4, $5, $6::jsonb, $7, $8::jsonb, $9, $10, $11::jsonb)
  RETURNING id
), upd AS (
  UPDATE conversations SET active_leaf_id = (SELECT id FROM ins), updated_at = now()
  WHERE id = $2
  RETURNING id
)
SELECT id FROM ins`;

/** Effective agent limits: Settings → agent, falling back to AGENT_DEFAULTS. */
export function agentLimits(settings: Settings | null | undefined): Required<AgentLimits> {
  const a = (settings?.agent ?? {}) as AgentLimits;
  const pick = <K extends keyof AgentLimits>(k: K) => (a[k] ?? AGENT_DEFAULTS[k]) as Required<AgentLimits>[K];
  return {
    maxSteps: pick("maxSteps"),
    taskMaxSteps: pick("taskMaxSteps"),
    subagentMaxSteps: pick("subagentMaxSteps"),
    maxOutputTokens: pick("maxOutputTokens"),
    contextChars: pick("contextChars"),
    historyMessages: pick("historyMessages"),
    llmRetries: pick("llmRetries"),
    continueOnDisconnect: pick("continueOnDisconnect"),
    compactAt: Math.min(0.98, Math.max(0.5, pick("compactAt"))),
    generation: pick("generation") ?? {},
    rules: pick("rules") ?? "",
  };
}

/** Merge generation parameters field by field; later (more specific) wins. */
export function mergeGeneration(...levels: Array<unknown>): GenerationParams {
  const out: Record<string, unknown> = {};
  for (const lvl of levels) {
    if (!lvl || typeof lvl !== "object") continue;
    for (const [k, v] of Object.entries(lvl as Record<string, unknown>)) {
      if (v !== undefined && v !== null && v !== "") out[k] = v;
    }
  }
  return out as GenerationParams;
}

/** Rough token count: CJK characters ≈ 1 token each, other text ≈ 4 chars a token. */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  const cjk = text.match(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff]/g)?.length ?? 0;
  return Math.ceil(cjk + (text.length - cjk) / 4);
}

export function estimateMessagesTokens(msgs: ChatMessage[]): number {
  let n = 0;
  for (const m of msgs) {
    n += 4 + estimateTokens(m.content ?? "") + estimateTokens(m.reasoning ?? "");
    for (const tc of m.tool_calls ?? []) n += 8 + estimateTokens(tc.function.arguments ?? "") + estimateTokens(tc.function.name);
  }
  return n;
}

/** Where the transcript can be cut so the kept tail never starts with a
 *  tool result whose call was summarized away. */
export function safeCut(msgs: ChatMessage[], keepFrom: number): number {
  let i = Math.max(0, Math.min(keepFrom, msgs.length));
  while (i > 0 && msgs[i]?.role === "tool") i--;
  return i;
}

/** Plain-text rendering of transcript messages for the summarizer. */
export function transcriptForSummary(msgs: ChatMessage[], maxChars: number): string {
  const lines = msgs.map((m) => {
    if (m.role === "tool") return `TOOL RESULT (${m.name ?? "tool"}): ${m.content.slice(0, 1500)}`;
    const calls = (m.tool_calls ?? []).map((tc) => `${tc.function.name}(${tc.function.arguments.slice(0, 400)})`).join(", ");
    return `${m.role.toUpperCase()}: ${m.content.slice(0, 3000)}${calls ? `\n[called: ${calls}]` : ""}`;
  });
  let text = lines.join("\n\n");
  if (text.length > maxChars) text = `…(earliest part omitted)\n${text.slice(-maxChars)}`;
  return text;
}

/**
 * The conversation's persisted todo list, formatted for the system
 * prompt. The todo tool writes the list, but without this read-back the
 * model cannot see it on the next turn (write-only state). Capped so a
 * runaway list cannot eat the context: at most 50 items, each clipped.
 */
export function formatTodoPreamble(items: unknown): string {
  if (!Array.isArray(items)) return "";
  const lines: string[] = [];
  for (const raw of items.slice(0, 50)) {
    const i = raw as { content?: unknown; status?: unknown } | null;
    const content = typeof i?.content === "string" ? i.content.trim().slice(0, 200) : "";
    if (!content) continue;
    const mark = i?.status === "done" ? "x" : i?.status === "in_progress" ? "~" : " ";
    lines.push(`- [${mark}] ${content}`);
  }
  if (!lines.length) return "";
  const more = items.length > 50 ? `\n- …and ${items.length - 50} more` : "";
  return `\n\nYour current todo list for this conversation (update it with the todo tool as you work):\n${lines.join("\n")}${more}`;
}

const COMPACT_SYSTEM = "You compress the working transcript of an autonomous agent so it can continue the task with a much smaller context. Write a dense summary in the user's language with these sections: Goal (the user's request and constraints, verbatim where it matters), Done so far (actions and their results), Facts and findings (names, numbers, file paths, URLs, commands, errors), Decisions and assumptions, Remaining work and the next step. Keep every detail the agent will need; drop chatter. Do not invent anything. At most 900 words.";

export function clampSteps(n: number | null | undefined, fallback: number): number {
  const v = Number.isFinite(n as number) && (n as number) > 0 ? Math.floor(n as number) : fallback;
  return Math.max(1, Math.min(v, MAX_STEPS_CAP));
}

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
  /** Which default step budget applies when maxSteps is not given. Also
   *  gates memory auto-extraction: only "chat" runs extract. */
  kind?: "chat" | "task";
  /**
   * Set false to keep this run out of memory auto-extraction even when
   * kind is "chat" (group chat feeds a synthesized transcript as the
   * user input; extracting "facts about the user" from it pollutes
   * memory with other agents' words).
   */
  extractMemories?: boolean;
  /**
   * Inherited tool whitelist (subagents): when set, only these tools are
   * available, intersected with the agent's own whitelist. "mcp" in the
   * list allows every MCP tool. Undefined = no inherited restriction.
   */
  allowedTools?: string[];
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
  /** The transcript was summarized to free context (see compactNow). */
  | { type: "compaction"; beforeTokens: number; afterTokens: number; contextWindow: number; reason: "threshold" | "overflow" }
  | { type: "done"; result: AgentTurnResult }
  | { type: "error"; message: string };

export interface AgentTurnResult {
  text: string;
  turns: number;
  toolCalls: number;
  model: string;
  provider: string;
  usage: { inputTokens: number; outputTokens: number; cost: number };
  stoppedReason: "completed" | "max_steps" | "spend_cap" | "error";
}

/**
 * Effective tool restriction from an agent's own whitelist and an inherited
 * (parent) one. Either may be null/empty meaning "unrestricted"; the result
 * is null when unrestricted, else the intersection. "mcp" is a wildcard for
 * MCP tools, so intersecting ["mcp"] with ["mcp_x_y"] keeps "mcp_x_y".
 */
export function intersectAllowedTools(
  own: string[] | null | undefined,
  inherited: string[] | null | undefined,
): string[] | null {
  const a = own?.filter(Boolean) ?? [];
  const b = inherited?.filter(Boolean) ?? [];
  if (!a.length && inherited === undefined) return null;
  if (!a.length) return [...b];
  if (inherited === undefined) return [...a];
  const out = a.filter((t) => b.includes(t));
  if (a.includes("mcp")) for (const t of b) if (t.startsWith("mcp_") && !out.includes(t)) out.push(t);
  if (b.includes("mcp")) for (const t of a) if (t.startsWith("mcp_") && !out.includes(t)) out.push(t);
  return out;
}

/** Is `name` available under a restriction (null = unrestricted)? */
export function toolAllowedBy(name: string, restriction: string[] | null): boolean {
  if (restriction === null) return true;
  return restriction.includes(name) || (name.startsWith("mcp_") && restriction.includes("mcp"));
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
  thought_signature?: string;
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
    if (tc.thought_signature && !cur.thought_signature) cur.thought_signature = tc.thought_signature;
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

/** First level that sets something wins: conversation → agent → project →
 *  global settings → safe default. A level whose mode is "inherit" (or
 *  missing) and that has no rule policy passes to the next one. */
export function policyFor(...sources: Array<{ permission?: unknown; mode?: string | null } | null | undefined>): PermissionPolicy {
  for (const s of sources) {
    if (!s) continue;
    if (isPolicy(s.permission)) return s.permission;
    if (isPermissionMode(s.mode)) return policyFromMode(s.mode);
  }
  return DEFAULT_POLICY;
}

// ---------- context budget ----------
const sizeOf = (m: ChatMessage) =>
  (m.content?.length ?? 0) + (m.reasoning?.length ?? 0) + (m.tool_calls ?? []).reduce((n, tc) => n + (tc.function.arguments?.length ?? 0), 0);

export function contextSize(msgs: ChatMessage[]): number {
  return msgs.reduce((n, m) => n + sizeOf(m), 0);
}

const cut = (text: string, keep: number) =>
  text.length <= keep ? text : `${text.slice(0, keep)}\n…[${text.length - keep} characters trimmed to fit the context window; re-run the tool if you need them]`;

/**
 * Keep a growing agent transcript under `budget` characters, in place.
 * Oldest material goes first: tool output, then reasoning, then long
 * assistant text; the first user message (the task) and the most recent
 * `keepRecent` messages are trimmed last. Tool-call pairing is never broken.
 */
export function compactMessages(msgs: ChatMessage[], budget: number, keepRecent = 8): boolean {
  if (contextSize(msgs) <= budget) return false;
  const firstUser = msgs.findIndex((m) => m.role === "user");
  const old = (i: number) => i < msgs.length - keepRecent && i !== firstUser;
  const passes: Array<(m: ChatMessage, i: number) => void> = [
    (m, i) => { if (old(i) && m.role === "tool") m.content = cut(m.content, 1500); },
    (m, i) => { if (old(i) && m.reasoning) m.reasoning = undefined; },
    (m, i) => { if (old(i) && m.role === "assistant") m.content = cut(m.content, 2000); },
    (m, i) => { if (old(i) && m.role === "tool") m.content = cut(m.content, 300); },
    (m, i) => { if (i !== firstUser && m.role === "tool") m.content = cut(m.content, 4000); },
    (m, i) => { if (i !== firstUser) m.content = cut(m.content, 1500); },
  ];
  for (const pass of passes) {
    msgs.forEach(pass);
    if (contextSize(msgs) <= budget) return true;
  }
  return true;
}

// ---------- retrying model calls ----------
const RETRYABLE = /\b(408|409|425|429|500|502|503|504|520|522|524|529)\b|overloaded|rate.?limit|temporar|try again|ECONNRESET|ETIMEDOUT|EAI_AGAIN|fetch failed|socket|network|terminated|stream (?:closed|ended)|premature/i;
const CONTEXT_OVERFLOW = /context.{0,20}(length|window|limit)|maximum context|too many tokens|prompt is too long|input.{0,20}too long|reduce the length|token limit/i;

export function isRetryableLLMError(e: unknown): boolean {
  const err = e as Error & { status?: number };
  if (err?.name === "AbortError") return false;
  // A stalled provider will very likely stall again; retrying would just
  // multiply the idle timeout. Surface it immediately instead.
  if (err?.name === "LLMIdleTimeoutError") return false;
  if (err instanceof ProviderError) return err.status === 429 || err.status >= 500 || err.status === 408;
  return RETRYABLE.test(err?.message ?? "");
}
export function isContextOverflow(e: unknown): boolean {
  return CONTEXT_OVERFLOW.test((e as Error)?.message ?? "");
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(t); reject(Object.assign(new Error("Aborted"), { name: "AbortError" })); }, { once: true });
  });
}

const isTruncated = (finish: string) => /^(length|max_tokens|MAX_TOKENS)$/i.test(finish);

type MsgRow = typeof messages.$inferSelect;

/** Upper bound on branch length loaded for one turn (cycle/runaway guard). */
export const MAX_BRANCH_MESSAGES = 2000;

const MSG_COLUMNS = `id, conversation_id AS "conversationId", parent_id AS "parentId",
  branch_root_id AS "branchRootId", role, content, parts, reasoning, hidden,
  tool_calls AS "toolCalls", model, provider, usage,
  created_at AS "createdAt", author_agent_id AS "authorAgentId"`;

/**
 * The same columns as MSG_COLUMNS but referenced by their aliased (camelCase)
 * names — for selecting out of the branch CTE, whose output columns carry the
 * aliases, not the raw table column names.
 */
export const MSG_ALIASED_COLUMNS = `id, "conversationId", "parentId",
  "branchRootId", role, content, parts, reasoning, hidden,
  "toolCalls", model, provider, usage,
  "createdAt", "authorAgentId"`;

/** SQL for loadBranch (exported for regression tests). */
export function loadBranchSql(): string {
  return `WITH RECURSIVE branch AS (
       SELECT ${MSG_COLUMNS}, 0 AS depth, ARRAY[id] AS seen
       FROM messages WHERE id = $1 AND conversation_id = $2
       UNION ALL
       SELECT m.id, m.conversation_id, m.parent_id, m.branch_root_id, m.role,
              m.content, m.parts, m.reasoning, m.hidden, m.tool_calls, m.model,
              m.provider, m.usage, m.created_at, m.author_agent_id,
              b.depth + 1, b.seen || m.id
       FROM messages m
       JOIN branch b ON m.id = b."parentId"
       WHERE m.conversation_id = $2
         AND NOT (m.id = ANY(b.seen))
         AND b.depth < ${MAX_BRANCH_MESSAGES - 1}
     )
     SELECT ${MSG_ALIASED_COLUMNS} FROM branch ORDER BY depth DESC LIMIT ${MAX_BRANCH_MESSAGES}`;
}

/**
 * Messages on the branch ending at `leafId`, root first. Walks the parent
 * chain with a recursive CTE instead of loading the whole conversation
 * (which grows without bound across branches); capped at
 * MAX_BRANCH_MESSAGES and cycle-safe via the seen-path check.
 */
export async function loadBranch(conversationId: string, leafId: string | null): Promise<MsgRow[]> {
  if (!leafId) return [];
  const rows = (await runRaw(loadBranchSql(), [leafId, conversationId])) as MsgRow[];
  return rows;
}
type StoredToolCall = { id?: string; name?: string; arguments?: string; status?: string; thought_signature?: string };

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

type MsgMeta = { reasoningSignature?: string; keepFrom?: string; beforeTokens?: number; afterTokens?: number };
/** Extra per-message data kept in the `parts` column. */
function partsOf(m: MsgRow): MsgMeta {
  const p = m.parts as unknown;
  if (Array.isArray(p)) return (p.find((x) => x && typeof x === "object" && (x as { type?: string }).type === "meta") ?? {}) as MsgMeta;
  return {};
}

/**
 * The part of a branch the model should see: everything after the latest
 * compaction summary (which stands in for what came before it), starting at
 * the message the summary said to keep from.
 */
export function effectiveBranch(branch: MsgRow[]): MsgRow[] {
  let idx = -1;
  for (let i = branch.length - 1; i >= 0; i--) if (branch[i]!.role === "summary") { idx = i; break; }
  if (idx < 0) return branch;
  const summary = branch[idx]!;
  const keepFrom = partsOf(summary).keepFrom;
  const from = keepFrom ? branch.findIndex((m) => m.id === keepFrom) : -1;
  const tail = (from >= 0 && from < idx ? branch.slice(from) : branch.slice(idx + 1)).filter((m) => m.id !== summary.id);
  return [summary, ...tail];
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
        ...(calls.length ? {
          tool_calls: calls.map((c) => ({
            id: c.id, type: "function",
            function: { name: c.name ?? "", arguments: c.arguments ?? "{}" },
            ...(c.thought_signature ? { thought_signature: c.thought_signature } : {}),
          })),
          ...(m.reasoning ? { reasoning: m.reasoning } : {}),
          ...(partsOf(m).reasoningSignature ? { reasoningSignature: partsOf(m).reasoningSignature } : {}),
        } : {}),
      });
    } else if (m.role === "tool") {
      out.push({ role: "tool", content: m.content, tool_call_id: calls[0]?.id, name: calls[0]?.name });
    } else if (m.role === "user" || m.role === "system") {
      out.push({ role: m.role, content: m.content });
    } else if (m.role === "summary") {
      out.push({ role: "user", content: `[Summary of the earlier part of this conversation; the details were compacted to save context]\n${m.content}` });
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

async function memoryPreamble(settings: Settings | null, query: string, ctx: { projectId: string | null; conversationId: string }, signal?: AbortSignal): Promise<string> {
  if (!settings?.memory?.enabled || !query.trim()) return "";
  try {
    const hits = await searchMemories(query, ctx, settings.memory.topK ?? 6, signal);
    if (!hits.length) return "";
    return `\n\nRelevant memories (may be outdated; verify before relying on them):\n${hits.map((h) => `- ${h.content}`).join("\n")}`;
  } catch {
    return "";
  }
}

/** Knowledge-base excerpts relevant to the latest message, when the KB is on. */
async function kbPreamble(
  settings: Settings | null,
  query: string,
  projectId: string | null,
  projectKbConfig?: Partial<KBConfig> | null,
  signal?: AbortSignal,
): Promise<string> {
  if (!effectiveKbConfig(settings?.kb, projectKbConfig, settings?.kb?.topK ?? 6).enabled || !query.trim()) return "";
  try {
    const hits = await searchKnowledge(query, projectId, settings?.kb?.topK ?? 6, settings, { projectKbConfig, signal });
    if (!hits.length) return "";
    return `\n\nKnowledge base excerpts that may help (cite the file name when you use one; ignore them if irrelevant):\n${hits
      .map((h) => `[${h.filename}]\n${h.content.slice(0, 1200)}`).join("\n---\n")}`;
  } catch (e) {
    console.warn("[kb] automatic retrieval failed:", (e as Error).message);
    return "";
  }
}

export interface AuxUsageContext {
  providerId: string;
  provider?: ModelProviderConfig | null;
  model: string;
  conversationId: string | null;
  projectId: string | null;
}

/**
 * Record usage for an auxiliary LLM call (rolling summary, memory
 * extraction, compaction) under its own kind. Provider-reported tokens win;
 * when the adapter reports none, estimate from the prompt/output text so
 * the call is still visible. Never throws.
 */
export async function recordAuxUsage(
  kind: "summary" | "memory_extract" | "compaction" | "moderator",
  ctx: AuxUsageContext,
  chunks: LLMChunk[],
  inputText: string,
  outputText: string,
): Promise<{ inputTokens: number; outputTokens: number; cost: number }> {
  let inputTokens = 0;
  let outputTokens = 0;
  for (const c of chunks) {
    if (c.type === "usage" && c.usage) {
      inputTokens += c.usage.inputTokens ?? 0;
      outputTokens += c.usage.outputTokens ?? 0;
    }
  }
  if (!inputTokens) inputTokens = estimateTokens(inputText);
  if (!outputTokens) outputTokens = estimateTokens(outputText);
  const cost = computeCost(ctx.provider, inputTokens, outputTokens);
  // Fire-and-forget: usage bookkeeping must not delay the reply. A lost
  // row only undercounts spend slightly; failures are logged.
  void recordUsage({
    date: usageDate(),
    conversationId: ctx.conversationId,
    projectId: ctx.projectId,
    kind,
    provider: ctx.providerId,
    model: ctx.model,
    inputTokens,
    outputTokens,
    cost,
  }).catch((e) => console.error("[usage] record failed:", (e as Error).message));
  return { inputTokens, outputTokens, cost };
}

/** Summarize messages that fell out of the history window (cached on the
 *  conversation, extended incrementally). */
async function rollingSummary(
  conversation: typeof conversations.$inferSelect,
  overflow: MsgRow[],
  adapter: ReturnType<typeof createAdapter>,
  model: string,
  signal?: AbortSignal,
  usageCtx?: AuxUsageContext,
  settings?: Settings | null,
): Promise<string> {
  const upto = conversation.summaryUpto ? new Date(conversation.summaryUpto).getTime() : 0;
  const fresh = overflow.filter((m) => new Date(m.createdAt).getTime() > upto && (m.role !== "system") && !m.hidden
    && (m.content || ((m.toolCalls as StoredToolCall[]) ?? []).length));
  if (!fresh.length) return conversation.summary ?? "";
  // Tool activity is part of what happened in a long task: keep a short
  // trace of calls and results, not just the chat text.
  const line = (m: MsgRow) => {
    const calls = ((m.toolCalls as StoredToolCall[]) ?? []).filter((c) => c?.name);
    if (m.role === "tool") return `TOOL RESULT (${calls[0]?.name ?? "tool"}): ${m.content.slice(0, 400)}`;
    const callText = m.role === "assistant" && calls.length ? `\n[called: ${calls.map((c) => `${c.name}(${(c.arguments ?? "").slice(0, 200)})`).join(", ")}]` : "";
    return `${m.role.toUpperCase()}: ${m.content.slice(0, 2000)}${callText}`;
  };
  const transcript = fresh.map(line).join("\n\n").slice(-40_000);
  const prompt = `Previous summary:\n${conversation.summary || "(none)"}\n\nNew messages:\n${transcript}`;
  let text = "";
  const chunks: LLMChunk[] = [];
  try {
    // Aux call: respect the spend cap, but fail soft (keep the old summary).
    await assertWithinSpendCap(settings);
    await adapter.chat({
      model,
      system: "You maintain a running summary of a conversation between a user and an autonomous agent. Merge the previous summary with the new messages into a concise summary (max 400 words) that keeps the user's goal, decisions, facts, files created or changed, what the tools found, what is done and what remains, open questions and user preferences. Output only the summary.",
      messages: [{ role: "user", content: prompt }],
      maxTokens: 800,
      signal,
    }, (c) => { chunks.push(c); if (c.type === "text") text += c.text ?? ""; });
    if (usageCtx) await recordAuxUsage("summary", usageCtx, chunks, prompt, text);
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
  ctx: { projectId: string | null; conversationId: string; scope?: "global" | "project" },
  usageCtx?: AuxUsageContext,
  settings?: Settings | null,
): Promise<void> {
  if (!userText.trim()) return;
  // Aux call: respect the spend cap, but fail soft (skip extraction).
  try {
    await assertWithinSpendCap(settings);
  } catch {
    return;
  }
  const prompt = `USER: ${userText.slice(0, 4000)}\n\nASSISTANT: ${answer.slice(0, 4000)}`;
  let out = "";
  const chunks: LLMChunk[] = [];
  await adapter.chat({
    model,
    system: "Extract durable facts worth remembering about the user (preferences, identity, ongoing projects, standing instructions) from this exchange. Ignore one-off requests and anything sensitive (passwords, card numbers). Reply with a JSON array of short strings, or [] if nothing qualifies.",
    messages: [{ role: "user", content: prompt }],
    maxTokens: 400,
  }, (c) => { chunks.push(c); if (c.type === "text") out += c.text ?? ""; });
  if (usageCtx) await recordAuxUsage("memory_extract", usageCtx, chunks, prompt, out);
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
    await saveMemory(ctx.scope === "project" && ctx.projectId
      ? { content: f.trim(), scope: "project", projectId: ctx.projectId }
      : { content: f.trim(), scope: "global" });
  }
}

// ---------- the main loop ----------
export async function runAgentTurn(opts: AgentTurnOptions): Promise<AgentTurnResult> {
  const db = getDb();
  const depth = opts.depth ?? 0;
  // Independent reads in parallel: each sequential query is a full round
  // trip on the Neon HTTP driver, and they used to stack up before the
  // first token. Settings come from the short cache (usually no query).
  const [[conversation], settings, earlyAgent] = await Promise.all([
    db.select().from(conversations).where(eq(conversations.id, opts.conversationId)),
    loadSettings(),
    opts.agentId ? db.select().from(agents).where(eq(agents.id, opts.agentId)) : Promise.resolve([]),
  ]);
  if (!conversation) throw new Error("Conversation not found");

  const agentId = opts.agentId ?? conversation.agentId ?? undefined;
  const [[project], agentRows] = await Promise.all([
    conversation.projectId
      ? db.select().from(projects).where(eq(projects.id, conversation.projectId))
      : Promise.resolve([]),
    agentId && !opts.agentId
      ? db.select().from(agents).where(eq(agents.id, agentId))
      : Promise.resolve(earlyAgent),
  ]);
  const [agent] = agentRows;
  if (agentId && !agent) throw new Error("Agent not found");
  if (agent && !agent.enabled) throw new Error("Agent is disabled");
  const limits = agentLimits(settings);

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

  // Retrieval for the new message starts now and runs alongside the tool
  // listing, history load and summary below (it used to run one after the
  // other, each with its own embedding call, before the first token).
  const retrievalCtx = { projectId: conversation.projectId, conversationId: conversation.id };
  const earlyQuery = !opts.regenerate && opts.userInput?.trim() ? opts.userInput : null;
  const memoryP = earlyQuery ? memoryPreamble(settings, earlyQuery, retrievalCtx, opts.signal) : null;
  const kbP = earlyQuery ? kbPreamble(settings, earlyQuery, conversation.projectId, project?.kbConfig as Partial<KBConfig> | null, opts.signal) : null;

  // ---- tools ----
  // The agent's own whitelist intersected with any inherited (parent)
  // restriction: a subagent can never use a tool its parent could not.
  const restriction = intersectAllowedTools(
    ((agent?.tools as string[]) ?? []).filter(Boolean),
    opts.allowedTools,
  );
  let builtins: ToolSpec[] = getToolDefinitions().map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.parameters as Record<string, unknown>,
  }));
  if (depth >= MAX_SUBAGENT_DEPTH) builtins = builtins.filter((t) => t.name !== "subagent");
  let mcpTools: ExposedMCPTool[] = filterProjectMcp(
    await loadExposedMCPTools(new Set(builtins.map((t) => t.name))),
    (project as { mcpDisabled?: unknown } | undefined)?.mcpDisabled,
  );
  if (restriction !== null) {
    builtins = builtins.filter((t) => toolAllowedBy(t.name, restriction));
    mcpTools = mcpTools.filter((t) => toolAllowedBy(t.name, restriction));
  }
  const toolDefs: ToolSpec[] = [...builtins, ...mcpTools];
  const mcpByName = new Map(mcpTools.map((t) => [t.name, t]));
  const mcp = mcpSession();

  // ---- permissions: conversation → agent → project → settings ----
  const convHasPolicy = Object.keys((conversation.permission as object) ?? {}).length > 0;
  const policy = policyFor(
    { permission: conversation.permission, mode: convHasPolicy ? null : conversation.permissionMode },
    agent ? { mode: (agent as { permissionMode?: string }).permissionMode } : null,
    project ? { permission: project.permission, mode: project.defaultPermissionMode } : null,
    settings ? { permission: settings.permission, mode: settings.permissionMode } : null,
  );
  const unattended = isUnattended(policy);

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
      // Root / unattended: nobody will answer, so don't stall the run.
      if (unattended) return "Running unattended: nobody can answer right now. Decide with your best judgment, state the assumption you made, and keep going.";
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
        // A browser has to pick it up; don't block the run for long (and
        // even less when nobody is watching).
        timeoutMs: (unattended ? 30_000 : Math.min(opts.approvalTimeoutMs ?? 120_000, 120_000)) + timeoutSec * 1000,
        signal: opts.signal,
        onCreated: onInteraction,
      });
      if (r.status !== "answered") return "Python runs in the browser (Pyodide), and no OrbitMind tab picked up the job. Use language \"javascript\" (runs on the server) or open OrbitMind in a browser.";
      const resp = (r.response ?? {}) as { stdout?: string; result?: string; error?: string };
      return [resp.stdout, resp.result ? `=> ${resp.result}` : "", resp.error ? `Error: ${resp.error}` : ""].filter(Boolean).join("\n") || "(no output)";
    },
    runSubagent: async (task, maxSteps) =>
      runSubagentTask(task, maxSteps ?? limits.subagentMaxSteps, {
        projectId: conversation.projectId,
        policy,
        depth: depth + 1,
        // Inherit this run's effective whitelist (undefined = unrestricted).
        allowedTools: restriction ?? undefined,
        model: `${providerId}:${model}`,
        signal: opts.signal,
        approvalTimeoutMs: opts.approvalTimeoutMs,
        // Approvals / questions raised inside the subagent show up in the
        // parent's live view, so the owner can answer them there.
        onInteraction,
      }),
  };

  // ---- persist the user message (attached to the chosen branch) ----
  let lastId: string | null = null;
  const persist = async (values: Omit<typeof messages.$inferInsert, "conversationId" | "branchRootId">) => {
    // One statement for insert + active-leaf update: two sequential round
    // trips per persisted message (user, each assistant/tool step) used to
    // sit on the reply path. Plain parameterized SQL runs identically on
    // the Neon HTTP and node-postgres drivers; the id is generated here
    // so the leaf update can reference it inside the same statement.
    const id = randomUUID();
    await runRaw(PERSIST_MESSAGE_SQL, [
      id,
      conversation.id,
      lastId,
      values.role,
      values.content ?? "",
      JSON.stringify(values.parts ?? []),
      values.reasoning ?? null,
      JSON.stringify(values.toolCalls ?? []),
      model,
      providerId,
      values.usage === undefined || values.usage === null ? null : JSON.stringify(values.usage),
    ]);
    lastId = id;
    emit({ type: "message", id: lastId, role: values.role });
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

  const historyLimit = limits.historyMessages;
  // Everything before the latest compaction summary is replaced by it.
  const fullBranch = await loadBranch(conversation.id, lastId);
  const branch = effectiveBranch(fullBranch);
  const history = toChatHistory(branch.slice(-historyLimit));
  if (!history.length) throw new Error("Nothing to respond to: send a message first.");
  const lastUserText = [...fullBranch].reverse().find((m) => m.role === "user")?.content ?? "";
  const auxUsage: AuxUsageContext = {
    providerId,
    provider: resolved?.provider ?? null,
    model,
    conversationId: conversation.id,
    projectId: conversation.projectId,
  };
  const summaryP: Promise<string> = branch.length > historyLimit
    ? (settings?.memory?.autoSummarize
      ? rollingSummary(conversation, branch.slice(0, -historyLimit), adapter, model, opts.signal, auxUsage, settings)
      : Promise.resolve(conversation.summary ?? ""))
    : Promise.resolve("");
  const [memoryText, kbText, summary, skillsText, todoText] = await Promise.all([
    (memoryP ?? memoryPreamble(settings, lastUserText, retrievalCtx, opts.signal)).catch(() => ""),
    (kbP ?? kbPreamble(settings, lastUserText, conversation.projectId, project?.kbConfig as Partial<KBConfig> | null, opts.signal)).catch(() => ""),
    summaryP,
    // Skill discovery only matters when the model can actually load one.
    toolDefs.some((t) => t.name === "skill_load") ? skillsPreamble() : Promise.resolve(""),
    // Read back the persisted todo list (only when the model can update
    // it), alongside retrieval instead of after it.
    toolDefs.some((t) => t.name === "todo")
      ? db.select({ items: todos.items }).from(todos)
          .where(eq(todos.conversationId, conversation.id))
          .then((rows) => formatTodoPreamble(rows[0]?.items))
          .catch(() => "")
      : Promise.resolve(""),
  ]);
  // Behaviour: the agent's own prompt (or the default identity), then the
  // standing rules from Settings, then the project's instructions. Each
  // level adds to the one above instead of replacing it.
  const identity = agent?.systemPrompt?.trim() || "You are OrbitMind, a helpful autonomous AI agent.";
  const sections = [identity];
  if (limits.rules.trim()) sections.push(`Rules that always apply:\n${limits.rules.trim()}`);
  if (project?.instructions?.trim() && project.instructions.trim() !== identity) sections.push(`Project instructions:\n${project.instructions.trim()}`);
  const sysPrompt = sections.join("\n\n")
    + (unattended ? "\n\nYou are running unattended (no human is watching). Do not wait for confirmation: make reasonable decisions, note your assumptions, and carry the task through to the end." : "")
    + (summary ? `\n\nSummary of earlier conversation:\n${summary}` : "")
    + skillsText
    + memoryText
    + kbText
    + todoText;

  const generation = mergeGeneration(
    limits.generation,
    (project as { generation?: unknown } | undefined)?.generation,
    (agent as { generation?: unknown } | undefined)?.generation,
    (conversation as { generation?: unknown }).generation,
  );

  const defaultSteps = opts.kind === "task" ? limits.taskMaxSteps : limits.maxSteps;
  const maxSteps = clampSteps(opts.maxSteps ?? (agent as { maxSteps?: number | null } | undefined)?.maxSteps, defaultSteps);
  const contextWindow = contextWindowFor(model, resolved?.provider.contextWindow, resolved?.provider.modelContext);
  // Optional hard character budget (Settings); 0 = token-based only.
  const budget = limits.contextChars ? Math.max(20_000, limits.contextChars - sysPrompt.length) : 0;
  let steps = 0;
  let toolCallCount = 0;
  const total = { inputTokens: 0, outputTokens: 0, cost: 0 };
  let finalText = "";
  let stoppedReason: AgentTurnResult["stoppedReason"] = "max_steps";
  let truncatedInARow = 0;
  let emptyNudged = false;
  const lm: ChatMessage[] = [...history];
  const tools = toolDefs.map((t) => ({ name: t.name, description: t.description, parameters: t.inputSchema }));
  const fixedTokens = estimateTokens(sysPrompt) + estimateTokens(JSON.stringify(tools));
  // Ratio of real prompt tokens (as the provider reported them) to our
  // estimate, so the estimate tracks the model's actual tokenizer.
  let tokenRatio = 1;
  let lastPromptTokens = 0;
  const promptTokens = () => Math.round((fixedTokens + estimateMessagesTokens(lm)) * tokenRatio);
  let compactions = 0;

  /** One model call with retries (rate limits, 5xx, dropped streams) and a
   *  compaction retry when the provider says the context is too long. */
  const callModel = async (withTools: boolean): Promise<{ chunks: LLMChunk[]; finish: string }> => {
    let attempt = 0;
    let compactedForOverflow = false;
    for (;;) {
      if (budget) compactMessages(lm, budget);
      // Backstop when summarizing was not possible: the prompt alone must
      // still fit, so trim old tool output down to ~85% of the window.
      const est = promptTokens();
      if (est > contextWindow * 0.97) {
        compactMessages(lm, Math.floor(contextSize(lm) * ((contextWindow * 0.85 - fixedTokens * tokenRatio) / Math.max(1, est - fixedTokens * tokenRatio))));
      }
      const chunks: LLMChunk[] = [];
      let finish = "stop";
      const estimate = fixedTokens + estimateMessagesTokens(lm);
      try {
        await adapter.chat(
          {
            model, system: sysPrompt, messages: lm, tools: withTools ? tools : undefined,
            maxTokens: limits.maxOutputTokens, signal: opts.signal,
            temperature: generation.temperature, topP: generation.topP,
            reasoningEffort: generation.reasoningEffort, thinkingBudget: generation.thinkingBudget,
          },
          (c) => {
            chunks.push(c);
            if (c.type === "text" && c.text) emit({ type: "text", delta: c.text });
            else if (c.type === "reasoning" && c.reasoning) emit({ type: "reasoning", delta: c.reasoning });
            else if (c.type === "done" && c.finishReason) finish = c.finishReason;
          },
        );
        const reported = chunks.reduce((n, c) => n + (c.type === "usage" ? c.usage?.inputTokens ?? 0 : 0), 0);
        if (reported > 0 && estimate > 0) {
          lastPromptTokens = reported;
          tokenRatio = Math.min(4, Math.max(0.25, reported / estimate));
        }
        return { chunks, finish };
      } catch (e) {
        if ((e as Error).name === "AbortError" || opts.signal?.aborted) throw new Error("Agent run aborted");
        if (isContextOverflow(e) && !compactedForOverflow) {
          compactedForOverflow = true;
          // The provider says it's too long: summarize now, and trim hard if
          // that is not possible.
          const ok = await compactNow(lm.length - 2, "overflow").catch(() => false);
          if (!ok) compactMessages(lm, Math.floor(contextSize(lm) / 2), 4);
          emit({ type: "step", step: steps });
          continue;
        }
        if (isRetryableLLMError(e) && attempt < limits.llmRetries) {
          attempt++;
          const ra = (e as ProviderError).retryAfterMs;
          const wait = Math.min(ra ?? 2000 * 2 ** (attempt - 1), 60_000) + Math.floor(Math.random() * 500);
          console.warn(`[agent] model call failed (${(e as Error).message.slice(0, 120)}), retry ${attempt}/${limits.llmRetries} in ${wait} ms`);
          await sleep(wait, opts.signal).catch(() => { throw new Error("Agent run aborted"); });
          // A partial stream may already have been shown; start a fresh block.
          if (chunks.length) emit({ type: "step", step: steps });
          continue;
        }
        throw new Error(`LLM call failed: ${(e as Error).message}`);
      }
    }
  };

  const account = async (chunks: LLMChunk[], kind: string = "llm") => {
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
    // Fire-and-forget: the insert used to sit between the last token and
    // the persisted reply / done event. The next step's spend-cap check
    // may therefore miss this row by a few ms — a negligible undercount
    // against a cap, traded for one less round trip per step.
    void recordUsage({
      date: usageDate(),
      conversationId: conversation.id,
      projectId: conversation.projectId,
      kind,
      provider: providerId,
      model,
      ...stepUsage,
      cost,
    }).catch((e) => console.error("[usage] record failed:", (e as Error).message));
    // What the chat shows under each turn: tokens, cost and how full the
    // context was for this call.
    return { ...stepUsage, cost, contextTokens: stepUsage.inputTokens || promptTokens(), contextWindow };
  };

  /**
   * Summarize lm[0 .. keepIdx) into one message and keep the rest. The
   * summary is saved in the conversation (role "summary"), so later turns
   * start from it too; `keepFromId` is the first saved message it keeps.
   */
  async function compactNow(keepIdx: number, reason: "threshold" | "overflow", keepFromId?: string | null): Promise<boolean> {
    const cut = safeCut(lm, keepIdx);
    if (cut < 2) return false;
    // Aux call: respect the spend cap, but fail soft (caller trims instead).
    try {
      await assertWithinSpendCap(settings);
    } catch {
      return false;
    }
    const before = promptTokens();
    const old = lm.slice(0, cut);
    let text = "";
    const chunks: LLMChunk[] = [];
    await adapter.chat({
      model,
      system: COMPACT_SYSTEM,
      messages: [{ role: "user", content: `Transcript to summarize:\n\n${transcriptForSummary(old, Math.max(20_000, Math.floor(contextWindow * 1.5)))}` }],
      maxTokens: Math.min(4096, limits.maxOutputTokens),
      signal: opts.signal,
    }, (c) => { chunks.push(c); if (c.type === "text") text += c.text ?? ""; });
    text = text.trim();
    if (!text) return false;
    const usage = await account(chunks, "compaction");
    const request = lastUserText.trim() ? `Current user request (verbatim):\n${lastUserText.slice(0, 4000)}\n\n` : "";
    const content = `${request}${text}`;
    lm.splice(0, cut, { role: "user", content: `[Summary of the earlier part of this conversation; the details were compacted to save context]\n${content}` });
    const after = promptTokens();
    compactions++;
    await persist({
      role: "summary",
      content,
      usage,
      parts: [{ type: "meta", keepFrom: keepFromId ?? null, beforeTokens: before, afterTokens: after, reason }],
    });
    emit({ type: "compaction", beforeTokens: before, afterTokens: after, contextWindow, reason });
    return true;
  }

  /** Compact when the next call would pass compactAt × the context window. */
  const maybeCompact = async (keepIdx: number, keepFromId: string | null | undefined) => {
    const projected = promptTokens() + Math.min(limits.maxOutputTokens, Math.floor(contextWindow * 0.1));
    if (projected < contextWindow * limits.compactAt || compactions >= 20) return;
    try {
      await compactNow(keepIdx, "threshold", keepFromId);
    } catch (e) {
      if ((e as Error).name === "AbortError" || opts.signal?.aborted) throw new Error("Agent run aborted");
      console.warn("[agent] compaction failed, trimming instead:", (e as Error).message);
      compactMessages(lm, Math.floor(contextWindow * limits.compactAt * 3), 6);
    }
  };

  // A long conversation may already be near the limit before this turn's
  // first call: keep from the newest user message.
  {
    const lastUser = lm.map((m) => m.role).lastIndexOf("user");
    if (lastUser > 0) await maybeCompact(lastUser, userMessageId);
  }
  void lastPromptTokens;

  try {
    while (steps < maxSteps) {
      try {
        await assertWithinSpendCap(settings);
      } catch (e) {
        stoppedReason = "spend_cap";
        finalText = (e as Error).message;
        await persist({ role: "assistant", content: finalText });
        break;
      }
      steps++;
      emit({ type: "step", step: steps });

      const { chunks, finish } = await callModel(true);
      const usage = await account(chunks);

      const text = chunks.filter((c) => c.type === "text").map((c) => c.text ?? "").join("");
      const reasoning = chunks.filter((c) => c.type === "reasoning").map((c) => c.reasoning ?? "").join("");
      let toolCalls = aggregateToolCalls(chunks);
      const truncated = isTruncated(finish);
      // A call cut off by the output limit has half-written JSON arguments:
      // don't run it, tell the model instead.
      const broken = truncated ? toolCalls.filter((tc) => !parseToolArgs(tc.arguments).ok) : [];
      if (broken.length) toolCalls = toolCalls.filter((tc) => !broken.includes(tc));

      const tcParams: ToolCallParam[] = toolCalls.map((tc) => ({
        id: tc.id, type: "function", function: { name: tc.name, arguments: tc.arguments || "{}" },
        ...(tc.thought_signature ? { thought_signature: tc.thought_signature } : {}),
      }));
      const reasoningSignature = chunks.filter((c) => c.type === "reasoning_signature").map((c) => c.signature ?? "").join("") || undefined;
      const stepIdx = lm.length;
      lm.push({
        role: "assistant", content: text,
        ...(tcParams.length ? { tool_calls: tcParams } : {}),
        ...(reasoning ? { reasoning } : {}),
        ...(reasoningSignature ? { reasoningSignature } : {}),
      });
      await persist({
        role: "assistant",
        content: text || (toolCalls.length ? "" : "(no text)"),
        reasoning: reasoning || null,
        usage,
        toolCalls: toolCalls.map((tc) => ({ id: tc.id, name: tc.name, arguments: tc.arguments, ...(tc.thought_signature ? { thought_signature: tc.thought_signature } : {}) })),
        ...(reasoningSignature ? { parts: [{ type: "meta", reasoningSignature }] } : {}),
      });
      const stepRowId = lastId;
      if (text) finalText = text;

      if (toolCalls.length === 0) {
        if (truncated && truncatedInARow < MAX_TRUNCATION_CONTINUES) {
          truncatedInARow++;
          lm.push({
            role: "user",
            content: broken.length
              ? `[system] Your last tool call (${broken.map((b) => b.name).join(", ")}) was cut off by the output token limit before its arguments were complete, so it did not run. Retry it with smaller arguments (for example write a large file in several parts).`
              : "[system] Your last reply was cut off by the output token limit. Continue exactly where you stopped, without repeating.",
          });
          continue;
        }
        if (!text.trim() && !emptyNudged && steps < maxSteps) {
          // Some models end a tool-heavy run with an empty message; ask once
          // for the actual answer instead of finishing with nothing.
          emptyNudged = true;
          lm.push({ role: "user", content: "[system] Your last reply was empty. Continue the task, or give the final answer if it is done." });
          continue;
        }
        stoppedReason = "completed";
        break;
      }
      truncatedInARow = 0;

      for (const tc of toolCalls) {
        if (opts.signal?.aborted) throw new Error("Agent run aborted");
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
            const found = await mcp.get(t.connectionId).catch(() => null);
            if (!found) output = "MCP server no longer exists or can't be reached.";
            else {
              try {
                output = await found.client.callTool(t.remoteName, parsed.value);
                ok = true;
              } catch (e) {
                output = `MCP tool error: ${(e as Error).message}`;
                await mcp.reset(t.connectionId);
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
      if (broken.length) {
        lm.push({ role: "user", content: `[system] Your tool call ${broken.map((b) => b.name).join(", ")} was cut off by the output token limit and did not run. Retry it with smaller arguments.` });
      }
      // Before the next call: summarize what came before this step once the
      // context reaches compactAt (90% by default) of the model's window.
      await maybeCompact(stepIdx, stepRowId);
    }

    if (stoppedReason === "max_steps") {
      // Out of steps: say so in the conversation (not just in the API
      // result), with what was done and what is left, so the owner can
      // simply reply "continue".
      finalText = await wrapUp(maxSteps);
    }
  } catch (e) {
    const msg = (e as Error).message;
    // Leave a visible trace instead of a conversation that just stops.
    await persist({
      role: "assistant",
      content: msg === "Agent run aborted" ? "⏹ Stopped." : `⚠️ The run stopped after ${steps} step(s): ${msg}\n\nReply "continue" to pick up from here.`,
    }).catch(() => {});
    throw e;
  } finally {
    await mcp.close();
  }

  async function wrapUp(limit: number): Promise<string> {
    const note = `[system] The step limit (${limit}) for this turn has been reached, so no more tools can run now. In the user's language, briefly report what has been done, what is left, and that the user can reply "continue" (or raise the step limit in Settings) to go on.`;
    lm.push({ role: "user", content: note });
    let text = "";
    try {
      const { chunks } = await callModel(false);
      await account(chunks);
      text = chunks.filter((c) => c.type === "text").map((c) => c.text ?? "").join("").trim();
    } catch (e) {
      console.warn("[agent] wrap-up failed:", (e as Error).message);
    }
    text ||= `Stopped after ${limit} steps without a final answer. Reply "continue" to keep going, or raise the step limit in Settings.`;
    await persist({ role: "assistant", content: text });
    return text;
  }

  // No final conversation update: every persist above already moved the
  // active leaf and bumped updated_at in the same statement.

  // Only real chats feed auto-extraction: task/scheduler/A2A/subagent runs
  // (kind "task" or unset) must not write memories from their prompts, and
  // neither may a chat-kind run whose "user input" is synthesized (group
  // chat transcripts) — those pass extractMemories: false.
  if (stoppedReason === "completed" && depth === 0 && opts.kind === "chat" && opts.extractMemories !== false && settings?.memory?.enabled && settings.memory.autoExtract) {
    const scopeSetting = settings.memory.extractScope ?? "auto";
    const scope = scopeSetting === "global" || !conversation.projectId ? "global" : "project";
    if (!(scopeSetting === "project" && !conversation.projectId)) extractMemories(adapter, model, lastUserText, finalText, { projectId: conversation.projectId, conversationId: conversation.id, scope }, auxUsage, settings)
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
  parent: {
    projectId: string | null;
    policy: PermissionPolicy;
    depth: number;
    /** Parent run's effective tool whitelist; the subagent inherits it. */
    allowedTools?: string[];
    model?: string;
    signal?: AbortSignal;
    approvalTimeoutMs?: number;
    onInteraction?: (row: InteractionRow) => void;
  },
): Promise<string> {
  if (maxSteps <= 0 || !task.trim()) return "";
  if (parent.depth > MAX_SUBAGENT_DEPTH) return "Subagent depth limit reached.";
  const [conv] = await getDb().insert(conversations).values({
    title: `Subagent: ${task.slice(0, 40)}`,
    projectId: parent.projectId,
    model: parent.model ?? "",
    permissionMode: "inherit",
    permission: parent.policy,
  }).returning({ id: conversations.id });
  try {
    const run = await runAgentTurn({
      conversationId: conv!.id,
      userInput: task,
      maxSteps: clampSteps(maxSteps, AGENT_DEFAULTS.subagentMaxSteps),
      depth: parent.depth,
      kind: "task",
      allowedTools: parent.allowedTools,
      signal: parent.signal,
      approvalTimeoutMs: parent.approvalTimeoutMs,
      onEvent: (e) => { if (e.type === "interaction") parent.onInteraction?.(e.interaction); },
    });
    return run.stoppedReason === "max_steps"
      ? `${run.text}\n\n(Subagent hit its step limit of ${run.turns}; the task may be incomplete.)`
      : run.text;
  } catch (e) {
    return `Subagent error: ${(e as Error).message}`;
  }
}
