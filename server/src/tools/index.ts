import {
  BUILTIN_TOOLS,
  TOOL_BY_NAME,
  TOOL_RISKS,
  evaluatePolicy,
  policyFromMode,
  type PermissionMode,
  type PermissionPolicy,
  type ToolRisk,
} from "@orbitmind/shared";
import { webSearch, webFetch } from "./web";
import * as files from "./files";
import { runQuickJS } from "./code";
import { safeFetch, assertSafeUrl } from "../ssrf";
import { resolveSecret, redactSecrets } from "../vault";
import { getDb } from "../db/client";
import { memories, skillsTable, files as filesTable, fileVersions, projects as projectsTable, todos } from "../db/schema";
import { and, eq, isNull } from "drizzle-orm";
import { clientForId } from "../mcp/registry";
import { searchKnowledge, effectiveKbConfig } from "../kb";
import type { KBConfig } from "@orbitmind/shared";
import { saveMemory, searchMemories, reembedMemory, memoryVisibleTo, SCOPES, type Scope } from "../memory";
import { loadSettings } from "../llm/config";
import { invalidateSkillsCache, isValidSkillName } from "../skills";
import { effectiveRerank, rerankDocuments } from "../llm/rerank";
import { embed } from "../providers/embedding";
import { generateImage } from "../providers/image";
import { runPythonOnServer, serverPythonAvailable, type PythonResult } from "./python";

export interface ToolContext {
  /** Permission policy for tool gating. */
  policy?: PermissionPolicy;
  /** Legacy single-mode shorthand; converted to a policy if policy is unset. */
  permissionMode?: PermissionMode;
  projectId?: string | null;
  conversationId?: string | null;
  agentId?: string | null;
  /** Subagent nesting depth (0 = top level). */
  depth?: number;
  signal?: AbortSignal;
  askUser?: (q: string, choices?: string[]) => Promise<string>;
  /** Run code that only the browser can execute (Python via Pyodide). */
  runClientCode?: (language: string, code: string, timeoutSec: number) => Promise<string>;
  /** Resolve an "ask" decision. Without it, gated tools are refused. */
  emitApproval?: (toolName: string, input: Record<string, unknown>) => Promise<boolean>;
  runSubagent?: (task: string, maxSteps?: number) => Promise<string>;
}

export type ToolHandler = (input: Record<string, unknown>, ctx: ToolContext) => Promise<string>;

const str = (v: unknown, d = "") => (typeof v === "string" ? v : v === undefined || v === null ? d : String(v));
const num = (v: unknown, d: number, min: number, max: number) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d;
};

// ---------- file versioning ----------
function sameProject() {
  const pid = files.currentProjectId();
  return pid ? eq(filesTable.projectId, pid) : isNull(filesTable.projectId);
}
/** Snapshot the current contents of a local workspace file before it is
 *  overwritten / edited / deleted, and record the version in the DB. */
export async function recordFileVersion(relPath: string, opts: { deleted?: boolean } = {}): Promise<void> {
  const db = getDb();
  const rel = files.toRel(await files.resolveInWorkspace(relPath));
  const [existing] = await db.select().from(filesTable)
    .where(and(eq(filesTable.name, rel), eq(filesTable.source, "local"), sameProject()));
  const version = existing?.version ?? 1;
  const snap = await files.snapshotVersion(rel, version);
  if (!existing) {
    await db.insert(filesTable).values({
      name: rel, source: "local", storageKey: rel, version: snap ? 2 : 1, size: 0, deleted: !!opts.deleted,
      deletedAt: opts.deleted ? new Date() : null,
      projectId: files.currentProjectId(),
    }).onConflictDoNothing();
    if (!snap) return;
    const [created] = await db.select().from(filesTable).where(and(eq(filesTable.name, rel), eq(filesTable.source, "local"), sameProject()));
    if (created) await db.insert(fileVersions).values({ fileId: created.id, version, storageKey: snap.key, size: snap.size });
    return;
  }
  if (snap) await db.insert(fileVersions).values({ fileId: existing.id, version, storageKey: snap.key, size: snap.size });
  await db.update(filesTable)
    .set({ version: snap ? version + 1 : version, updatedAt: new Date(), deleted: !!opts.deleted, deletedAt: opts.deleted ? new Date() : null })
    .where(eq(filesTable.id, existing.id));
}

/** Files in the current scope: the local cache plus, with object storage,
 *  every file the index knows (they are fetched on first read). */
export async function listWorkspace(recursive = true): Promise<Array<{ path: string; size: number }>> {
  const inProject = !!files.currentProjectId();
  const local = (await files.listFiles(files.workspaceRoot(), recursive))
    .filter((f) => inProject || !f.path.startsWith("projects/"));
  if (!files.mirrorEnabled()) return local;
  const rows = await getDb().select({ name: filesTable.name, size: filesTable.size }).from(filesTable)
    .where(and(eq(filesTable.source, "local"), eq(filesTable.deleted, false), sameProject()));
  const seen = new Set(local.map((f) => f.path));
  const all = [...local];
  for (const r of rows) {
    if (seen.has(r.name)) continue;
    if (!recursive && r.name.includes("/")) continue;
    // In the shared workspace, project folders belong to their projects.
    if (!files.currentProjectId() && r.name.startsWith("projects/")) continue;
    all.push({ path: r.name, size: r.size });
  }
  return all.sort((a, b) => a.path.localeCompare(b.path));
}

files.setWorkspaceLister(() => listWorkspace(true));

async function updateLocalFileSize(relPath: string, content: string): Promise<void> {
  const rel = files.toRel(await files.resolveInWorkspace(relPath));
  await getDb().update(filesTable)
    .set({ size: Buffer.byteLength(content, "utf8"), deleted: false, deletedAt: null, updatedAt: new Date() })
    .where(and(eq(filesTable.name, rel), eq(filesTable.source, "local"), sameProject()));
}

const HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]);

const handlers: Record<string, ToolHandler> = {
  web_search: async (input) => webSearch(str(input.query), num(input.max_results, 5, 1, 10)),
  web_fetch: async (input) => webFetch(str(input.url), num(input.max_chars, 8000, 500, 50_000)),

  file_list: async (input) => {
    const list = await listWorkspace(input.recursive !== false);
    return list.map((f) => `${f.path}\t${f.size}`).join("\n") || "(empty)";
  },
  file_read: async (input) => files.readText(str(input.path)),
  file_search: async (input) => {
    const out = await files.searchFiles(str(input.query), input.glob ? str(input.glob) : undefined);
    return out.map((r) => `${r.path}:${r.line}\t${r.text}`).join("\n") || "No matches.";
  },
  file_write: async (input) => {
    const path = str(input.path);
    const content = str(input.content);
    const mode = input.mode === "append" ? "append" : "overwrite";
    await recordFileVersion(path);
    await files.writeText(path, content, mode);
    await updateLocalFileSize(path, mode === "append" ? await files.readText(path) : content);
    return `Wrote ${path}`;
  },
  file_edit: async (input) => {
    const path = str(input.path);
    const oldStr = str(input.old_string);
    const newStr = str(input.new_string);
    if (!oldStr) return "old_string must not be empty.";
    const text = await files.readText(path);
    const count = text.split(oldStr).length - 1;
    if (count === 0) return `String not found in ${path}`;
    if (count > 1 && !input.replace_all) return `old_string occurs ${count} times in ${path}; make it unique or set replace_all.`;
    const replaced = input.replace_all ? text.split(oldStr).join(newStr) : text.replace(oldStr, () => newStr);
    await recordFileVersion(path);
    await files.writeText(path, replaced);
    await updateLocalFileSize(path, replaced);
    return `Edited ${path} (${input.replace_all ? count : 1} occurrence${count > 1 && input.replace_all ? "s" : ""})`;
  },
  file_delete: async (input) => {
    const path = str(input.path);
    await recordFileVersion(path, { deleted: true });
    await files.deleteFile(path);
    return `Deleted ${path} (moved to the trash; it can be restored from the Files page)`;
  },

  kb_search: async (input, ctx) => {
    const query = str(input.query).trim();
    if (!query) return "Empty query.";
    const settings = await loadSettings();
    const projectKbConfig = await projectKbConfigFor(ctx.projectId);
    if (!effectiveKbConfig(settings?.kb, projectKbConfig, 6).enabled) {
      return "The knowledge base is disabled for this project or in Settings.";
    }
    const hits = await searchKnowledge(query, ctx.projectId ?? null, num(input.top_k, 6, 1, 20), settings, { projectKbConfig });
    if (hits.length === 0) return "No knowledge base matches.";
    return hits.map((r, i) => `${i + 1}. [${r.filename}] ${r.content.slice(0, 600)}`).join("\n");
  },

  memory_search: async (input, ctx) => {
    const hits = await searchMemories(str(input.query), ctx, num(input.limit, 6, 1, 20));
    return hits.map((r) => `[${r.scope}] (${r.id}) ${r.content}`).join("\n") || "No memories found.";
  },
  memory_save: async (input, ctx) => {
    const scope = str(input.scope, "global") as Scope;
    if (!SCOPES.includes(scope)) return `Invalid scope. Use one of: ${SCOPES.join(", ")}.`;
    const id = await saveMemory({ content: str(input.content), scope, projectId: ctx.projectId, conversationId: ctx.conversationId });
    return `Memory saved (${id}).`;
  },
  memory_update: async (input, ctx) => {
    const id = str(input.id);
    const content = str(input.content).trim();
    if (!id || !content) return "memory_update requires id and content.";
    // Same visibility rule as recall: a memory outside this project /
    // conversation is reported as not found, never edited by id alone.
    const [existing] = await getDb().select().from(memories).where(eq(memories.id, id));
    if (!existing || !memoryVisibleTo(existing, ctx)) return `Memory not found: ${id}`;
    const rows = await getDb().update(memories).set({ content, updatedAt: new Date() }).where(eq(memories.id, id)).returning({ id: memories.id });
    if (!rows.length) return `Memory not found: ${id}`;
    await reembedMemory(id, content).catch(() => {});
    return "Memory updated.";
  },
  memory_delete: async (input, ctx) => {
    const id = str(input.id);
    const [existing] = await getDb().select().from(memories).where(eq(memories.id, id));
    if (!existing || !memoryVisibleTo(existing, ctx)) return "Memory not found.";
    const rows = await getDb().delete(memories).where(eq(memories.id, id)).returning({ id: memories.id });
    return rows.length ? "Memory deleted." : "Memory not found.";
  },

  skill_load: async (input) => {
    const name = str(input.name);
    const rows = await getDb().select().from(skillsTable).where(eq(skillsTable.name, name));
    if (rows.length === 0) return `Skill not found: ${name}`;
    const data = rows[0]!.data as { description?: string; content?: string };
    return `# ${name}\n${data.description ?? ""}\n\n${data.content ?? ""}`;
  },
  skill_write: async (input) => {
    const name = str(input.name).trim();
    if (!isValidSkillName(name)) return "Skill name must be 1-64 chars of letters, digits, _ . -";
    const content = str(input.content);
    const description = str(input.description) || content.split("\n").find((l) => l.trim())?.replace(/^#+\s*/, "").slice(0, 200) || name;
    const db = getDb();
    const [existing] = await db.select().from(skillsTable).where(eq(skillsTable.name, name));
    const prev = (existing?.data ?? {}) as { description?: string; files?: string[] };
    await db.insert(skillsTable)
      .values({ name, data: { name, description, content, files: prev.files ?? [] }, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: skillsTable.name,
        set: { data: { name, description: str(input.description) || prev.description || description, content, files: prev.files ?? [] }, updatedAt: new Date() },
      });
    invalidateSkillsCache();
    return `Skill ${name} saved.`;
  },

  code_run: async (input, ctx) => {
    const lang = str(input.language, "javascript").toLowerCase();
    const timeoutSec = num(input.timeoutSec, 10, 1, 60);
    if (lang === "javascript" || lang === "js") {
      const out = await runQuickJS(str(input.code), Math.min(timeoutSec, 30));
      return [out.stdout, out.result].filter(Boolean).join("\n") || "(no output)";
    }
    if (lang === "python" || lang === "py") {
      // Server-side Pyodide first (no browser needed); an open tab is the
      // fallback when the server has no Pyodide.
      if (serverPythonAvailable()) {
        const r = await runPythonOnServer(str(input.code), timeoutSec, ctx.signal).catch((e) => ({ error: (e as Error).message }) as PythonResult);
        return [r.stdout, r.result ? `=> ${r.result}` : "", r.error ? `Error: ${r.error}` : ""].filter(Boolean).join("\n") || "(no output)";
      }
      if (!ctx.runClientCode) return "Python is unavailable in this run.";
      return ctx.runClientCode("python", str(input.code), timeoutSec);
    }
    return "code_run supports language \"javascript\" or \"python\" (both run in a sandbox on the server).";
  },

  http_request: async (input) => {
    const url = await assertSafeUrl(str(input.url));
    const method = str(input.method, "GET").toUpperCase();
    if (!HTTP_METHODS.has(method)) return `Unsupported method: ${method}`;
    const rawHeaders = (input.headers && typeof input.headers === "object" ? input.headers : {}) as Record<string, unknown>;
    const headers: Record<string, string> = {};
    const injected: string[] = [];
    const secretHeaderKeys = new Set<string>();
    for (const [k, v0] of Object.entries(rawHeaders)) {
      let v = str(v0);
      for (const m of [...v.matchAll(/\{\{secret:([^}]+)\}\}/g)]) {
        const secret = await resolveSecret(m[1]!.trim(), url.hostname);
        if (!secret) throw new Error(`Secret "${m[1]}" is not allowed for ${url.hostname}`);
        v = v.split(m[0]).join(secret);
        injected.push(secret);
        secretHeaderKeys.add(k.toLowerCase());
      }
      headers[k] = v;
    }
    const body = input.body === undefined || method === "GET" || method === "HEAD"
      ? undefined
      : input.bodyType === "text" ? str(input.body) : JSON.stringify(input.body);
    if (body !== undefined && input.bodyType !== "text" && !Object.keys(headers).some((h) => h.toLowerCase() === "content-type")) {
      headers["content-type"] = "application/json";
    }
    const res = await safeFetch(url.href, {
      method,
      headers,
      body,
      maxBytes: 2_000_000,
      // Never carry injected secrets to another origin.
      onCrossOriginRedirect: injected.length
        ? () => null
        : (_from, _to, h) => { const n = new Headers(h); n.delete("authorization"); n.delete("cookie"); return n; },
    });
    const text = redactSecrets(res.text, injected).slice(0, 12_000);
    return `HTTP ${res.status}${res.truncated ? " (truncated)" : ""}\n${text}`;
  },

  image_generate: async (input, ctx) => {
    const prompt = str(input.prompt).trim();
    if (!prompt) return "Empty prompt.";
    const settings = await loadSettings();
    const img = await generateImage(settings?.image, prompt, { size: str(input.size) || undefined, projectId: ctx.projectId });
    return `Image generated and saved as ${img.name}. Show it to the user with this Markdown: ![${prompt.replace(/[\[\]]/g, "").slice(0, 80)}](${img.url})`;
  },

  subagent: async (input, ctx) => {
    if (!ctx.runSubagent) return "Subagent unavailable.";
    // Omitted → Settings default (agent.subagentMaxSteps).
    const steps = input.maxSteps === undefined || input.maxSteps === null ? undefined : num(input.maxSteps, 20, 1, 200);
    return ctx.runSubagent(str(input.task), steps);
  },
  todo: async (input, ctx) => {
    const raw = Array.isArray(input.items) ? (input.items as Array<Record<string, unknown>>) : [];
    // Accept common shapes models produce (content/text/title, status/done),
    // and normalize to one stored shape.
    const items = raw.map((i) => ({
      content: str(i.content ?? i.text ?? i.title ?? i.task),
      status: i.status === "done" || i.status === "completed" || i.done === true
        ? "done"
        : i.status === "in_progress" ? "in_progress" : "pending",
    })).filter((i) => i.content.trim());
    const rendered = items.map((i) =>
      `- [${i.status === "done" ? "x" : i.status === "in_progress" ? "~" : " "}] ${i.content}`,
    ).join("\n") || "(no items)";
    if (!ctx.conversationId) {
      return `${rendered}\n(not saved: no conversation in this run)`;
    }
    // Persist per conversation (upsert on the unique conversation_id) and
    // return what was actually stored.
    const [row] = await getDb().insert(todos)
      .values({ conversationId: ctx.conversationId, items, updatedAt: new Date() })
      .onConflictDoUpdate({ target: todos.conversationId, set: { items, updatedAt: new Date() } })
      .returning({ items: todos.items });
    const stored = (row?.items as Array<{ content: string; status: string }> | undefined) ?? items;
    return stored.map((i) =>
      `- [${i.status === "done" ? "x" : i.status === "in_progress" ? "~" : " "}] ${i.content}`,
    ).join("\n") || "(no items)";
  },
  ask_user: async (input, ctx) => {
    if (!ctx.askUser) return "ask_user is unavailable in this run; proceed with your best judgment and state your assumptions.";
    return ctx.askUser(str(input.question), Array.isArray(input.choices) ? (input.choices as string[]) : undefined);
  },
  a2a_call: async (input, ctx) => {
    const { sendToRemoteAgent } = await import("../a2a");
    const r = await sendToRemoteAgent(str(input.agent), str(input.message), {
      contextId: str(input.context_id) || undefined,
      signal: ctx.signal,
    });
    return `${r.text}${r.contextId ? `\n\n(context_id: ${r.contextId})` : ""}`;
  },
  mcp_call: async (input) => {
    const serverId = str(input.server_id);
    const toolName = str(input.tool);
    const args = (input.arguments && typeof input.arguments === "object" ? input.arguments : {}) as Record<string, unknown>;
    if (!serverId || !toolName) return "mcp_call requires server_id and tool.";
    const found = await clientForId(serverId);
    if (!found) return `MCP server not found: ${serverId}`;
    if (!found.row.enabled) { await found.client.close(); return `MCP server disabled: ${found.row.name}`; }
    try {
      return await found.client.callTool(toolName, args);
    } catch (e) {
      return `MCP call error: ${(e as Error).message}`;
    } finally {
      await found.client.close();
    }
  },
};

export function getToolDefinitions(enabledNames?: string[]) {
  const names = enabledNames ?? BUILTIN_TOOLS.map((t) => t.name);
  return BUILTIN_TOOLS.filter((t) => names.includes(t.name));
}

/** Decide (and, for "ask", obtain approval for) one tool invocation. */
export async function gateTool(
  name: string,
  risk: ToolRisk,
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<{ ok: true } | { ok: false; output: string; needsApproval?: boolean }> {
  const policy = ctx.policy ?? policyFromMode(ctx.permissionMode ?? "ask");
  const decision = evaluatePolicy(policy, name, risk);
  if (decision === "deny") return { ok: false, output: `Denied by policy (${name}).` };
  if (decision === "ask") {
    if (!ctx.emitApproval) return { ok: false, output: "Approval required but no approver is available.", needsApproval: true };
    const approved = await ctx.emitApproval(name, input).catch(() => false);
    if (!approved) return { ok: false, output: `The user did not approve ${name}.` };
  }
  return { ok: true };
}

export async function runTool(
  name: string,
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<{ ok: boolean; output: string; needsApproval?: boolean }> {
  const def = TOOL_BY_NAME[name];
  if (!def) return { ok: false, output: `Unknown tool: ${name}` };
  const gate = await gateTool(name, TOOL_RISKS[name] ?? "dangerous", input, ctx);
  if (!gate.ok) return gate;
  try {
    const handler = handlers[name];
    if (!handler) return { ok: false, output: `Tool not implemented: ${name}` };
    const filesRoot = ctx.projectId ? await projectFilesRoot(ctx.projectId) : null;
    return { ok: true, output: await files.withFileScope({ filesRoot, projectId: ctx.projectId ?? null }, () => handler(input, ctx)) };
  } catch (e) {
    return { ok: false, output: (e as Error).message };
  }
}

/** The project's own KB config (enabled/global/topK overrides), if any. */
async function projectKbConfigFor(projectId?: string | null): Promise<Partial<KBConfig> | null> {
  if (!projectId) return null;
  const [p] = await getDb().select({ kbConfig: projectsTable.kbConfig }).from(projectsTable)
    .where(eq(projectsTable.id, projectId));
  return (p?.kbConfig as Partial<KBConfig> | null) ?? null;
}

async function projectFilesRoot(projectId: string): Promise<string | null> {
  const [p] = await getDb().select({ filesRoot: projectsTable.filesRoot, name: projectsTable.name }).from(projectsTable).where(eq(projectsTable.id, projectId));
  if (!p) return null;
  if (p.filesRoot?.trim()) return p.filesRoot;
  // A project without a folder (created before folders were automatic, or
  // restored from an old backup) gets one now instead of writing to the root.
  const filesRoot = files.projectFolderFor(p.name, projectId);
  await getDb().update(projectsTable).set({ filesRoot }).where(eq(projectsTable.id, projectId));
  return filesRoot;
}

export { handlers };
