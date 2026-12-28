import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { streamSSE } from "hono/streaming";
import { randomBytes } from "node:crypto";
import { logger } from "hono/logger";
import { secureHeaders } from "hono/secure-headers";
import { readFile, writeFile, mkdir, rm } from "node:fs/promises";
import { dirname } from "node:path";
import path from "node:path";
import { z } from "zod";
import { and, desc, eq, gte, inArray, isNull, notLike } from "drizzle-orm";
import { authMiddleware, authRoutes } from "./auth";
import { getEnvConfig } from "./config";
import { getDb, withTransaction } from "./db/client";
import * as schema from "./db/schema";
import { createBackup, restoreBackup, listBackups } from "./backup";
import { createA2AServer } from "./a2a-server";
import { versionInfo } from "./version";
import { getUsageSummary, checkSpendCaps } from "./usage";
import { listSecrets, createSecret, deleteSecret } from "./vault";
import { beginMultipartUpload, completeMultipartUpload, abortMultipartUpload, deleteObject, presignPut, presignGet, assertObjectKey } from "./storage";
import { schedulerTick, computeNextRun, abortTask } from "./scheduler";
import { runTool, recordFileVersion, type ToolContext } from "./tools";
import { restoreSnapshot } from "./tools/files";
import { ingestDocument, deleteDocument, reembedAll } from "./kb";
import { answerApproval, requestApproval, respondInteraction } from "./approvals";
import { hashToken } from "./auth";
import { postGroupMessage, deleteGroupChat } from "./groupchat";
import { fetchAgentCard } from "./a2a";
import { searchWeb } from "./providers/search";
import { embed } from "./providers/embedding";
import { keyFor, providerFetch } from "./providers/http";
import { rerankDocuments, rerankConfigFrom } from "./llm/rerank";
import { getObject, hasObjectStorage, objectStorageStatus } from "./storage";
import { resolveInWorkspace, withFileScope, projectRoot, projectFolderFor, readBytes, writeBytes, objectKeyFor, toRel } from "./tools/files";
import { trashFile, restoreFile, purgeFile, emptyTrash, reconcile, trashDays, purgeProjectFiles } from "./file-trash";
import { getToolDefinitions } from "./tools";
import { saveMemory, SCOPES } from "./memory";
import { createMCPServer } from "./mcp/server";
import { reportedContext } from "./llm/context";
import { clientForId, clearMCPToolCache, completeOAuth, connectionForState, deleteOAuthSecrets, publicRow, startOAuth } from "./mcp/registry";
import { policyFor } from "./agent";
import { startRun, getRun, stopRun, snapshot, activeRuns, remoteRunning, followRemote, type LiveRun } from "./runs";
import { MAX_STEPS_CAP } from "@orbitmind/shared";
import { loadSettings, providerApiType, invalidateSettingsCache } from "./llm/config";
import { invalidateSkillsCache, isValidSkillName, nameFromUrl, parseSkillMarkdown, rawSkillUrl, saveSkill, slugifySkillName } from "./skills";
import { safeFetch } from "./ssrf";
import { compress } from "hono/compress";

// ---------- validation helpers ----------
const uuid = z.string().uuid();
const mode = z.enum(["root", "auto", "ask", "deny"]);
/** A stored per-level mode: a real mode, or "inherit" (use the next level). */
const modeOrInherit = z.enum(["inherit", "root", "auto", "ask", "deny"]);
const policySchema = z.object({
  default: z.enum(["allow", "ask", "deny"]),
  rules: z.array(z.object({
    tool: z.string().optional(),
    risk: z.enum(["safe", "read", "write", "dangerous"]).optional(),
    decision: z.enum(["allow", "ask", "deny"]),
  })).max(100),
  unattended: z.boolean().optional(),
});

class HttpError extends Error {
  constructor(public status: 400 | 403 | 404 | 409 | 422, message: string) { super(message); }
}

async function body<T extends z.ZodTypeAny>(c: Context, s: T): Promise<z.infer<T>> {
  const raw = await c.req.json().catch(() => { throw new HttpError(400, "Body must be JSON"); });
  const r = s.safeParse(raw);
  if (!r.success) {
    throw new HttpError(422, r.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
  }
  return r.data;
}
function idParam(c: Context, name = "id"): string {
  const v = c.req.param(name);
  if (!uuid.safeParse(v).success) throw new HttpError(400, `Invalid ${name}`);
  return v!;
}

const ProviderSchema = z.object({
  id: z.string().min(1).max(64).regex(/^[\w.-]+$/),
  label: z.string().max(120),
  kind: z.enum(["chat", "embedding"]).optional(),
  type: z.enum(["openai", "anthropic", "gemini"]).optional(),
  baseUrl: z.string().url().or(z.literal("")).optional(),
  models: z.array(z.string().min(1).max(200)).max(200).optional(),
  defaultModel: z.string().max(200).optional(),
  embeddingModel: z.string().max(200).optional(),
  keyRef: z.string().max(120).optional(),
  apiKey: z.string().optional(),
  hasKey: z.boolean().optional(),
  enabled: z.boolean(),
  pricing: z.object({ input: z.number().finite().min(0), output: z.number().finite().min(0) }).optional(),
  contextWindow: z.number().int().min(1024).max(20_000_000).optional(),
  modelContext: z.record(z.string().min(1).max(200), z.number().int().min(1024).max(20_000_000)).optional(),
});

/** GenerationParams: every field optional; null clears a field. */
const generationSchema = z.object({
  temperature: z.number().finite().min(0).max(2).optional(),
  topP: z.number().finite().min(0).max(1).optional(),
  reasoningEffort: z.enum(["minimal", "low", "medium", "high"]).optional(),
  thinkingBudget: z.number().int().min(0).max(200_000).optional(),
}).strict();
/**
 * Providers are edited as name / base URL / key / models. A key typed in the
 * form arrives once as `apiKey`; it is encrypted into the vault (bound to the
 * base URL's host) and only its reference is kept in settings.
 */
const DEFAULT_HOSTS: Record<string, string> = { openai: "api.openai.com", anthropic: "api.anthropic.com", gemini: "generativelanguage.googleapis.com" };
async function storeProviderKeys(models: Array<z.infer<typeof ProviderSchema>>) {
  const out = [];
  for (const { apiKey, hasKey: _h, ...p } of models) {
    const next = { ...p, defaultModel: p.models?.[0] ?? p.defaultModel };
    // Keep per-model context windows only for models still enabled.
    if (next.modelContext) {
      const on = new Set(p.models ?? []);
      const kept = Object.fromEntries(Object.entries(next.modelContext).filter(([m]) => on.has(m)));
      next.modelContext = Object.keys(kept).length ? kept : undefined;
    }
    const key = apiKey?.trim();
    if (key) {
      let host = "";
      try { host = p.baseUrl ? new URL(p.baseUrl).hostname : ""; } catch { /* validated above */ }
      host ||= DEFAULT_HOSTS[providerApiType(p)] ?? "";
      if (!host) throw new HttpError(422, `Provider "${p.label || p.id}": set a Base URL so the key can be bound to it.`);
      next.keyRef = `provider-${p.id}`;
      await createSecret(next.keyRef, key, [host]);
    }
    out.push(next);
  }
  return out;
}

/**
 * Default API hosts for service providers, used to bind a pasted key when
 * no Base URL is set. Keyed by service kind first: the same provider can
 * live on different hosts per kind (Jina search is s.jina.ai, while its
 * embedding/rerank APIs are api.jina.ai — binding a search key to
 * api.jina.ai made it unresolvable for search).
 */
const SERVICE_HOSTS: Record<string, Record<string, string>> = {
  search: {
    tavily: "api.tavily.com", serper: "google.serper.dev",
    google: "www.googleapis.com", exa: "api.exa.ai", jina: "s.jina.ai",
  },
  embedding: {
    openai: "api.openai.com", gemini: "generativelanguage.googleapis.com",
    cohere: "api.cohere.com", voyage: "api.voyageai.com", jina: "api.jina.ai",
  },
  rerank: { jina: "api.jina.ai", cohere: "api.cohere.com", voyage: "api.voyageai.com" },
  image: { openai: "api.openai.com" },
};

/** Default host a pasted key for `kind`/`provider` binds to ("" = none known). */
export function serviceHostFor(kind: string, provider: string): string {
  return SERVICE_HOSTS[kind]?.[provider] ?? "";
}

/** Store a pasted token in the vault, bound to the URL's host; returns its reference name. */
async function storeTokenFor(prefix: string, name: string, url: string, token: string): Promise<string> {
  const host = new URL(url).hostname;
  const ref = `${prefix}-${name.toLowerCase().replace(/[^a-z0-9.-]+/g, "-").replace(/^-+|-+$/g, "") || "token"}`;
  await createSecret(ref, token, [host]);
  return ref;
}

/**
 * Every vault reference a settings object holds: provider keys, the four
 * service keys, and the legacy KB reranker key. Used to find secrets that
 * a settings save orphaned (provider/service removed).
 */
export function collectSettingsKeyRefs(settings: unknown): Set<string> {
  const refs = new Set<string>();
  if (!settings || typeof settings !== "object") return refs;
  const s = settings as Record<string, unknown>;
  const add = (v: unknown) => { if (typeof v === "string" && v.trim()) refs.add(v.trim()); };
  if (Array.isArray(s.models)) {
    for (const p of s.models) if (p && typeof p === "object") add((p as Record<string, unknown>).keyRef);
  }
  for (const kind of ["search", "embedding", "rerank", "image"]) {
    const svc = s[kind];
    if (svc && typeof svc === "object") add((svc as Record<string, unknown>).keyRef);
  }
  const kb = s.kb;
  if (kb && typeof kb === "object") add((kb as Record<string, unknown>).rerankerKeyRef);
  return refs;
}

/**
 * Settings-owned secrets (the `provider-*` / `svc-*` refs this module
 * creates) that the old settings referenced and the new ones no longer do.
 * Conservative on purpose: a hand-named vault secret referenced from
 * settings is never auto-deleted, and nothing outside the old settings is
 * considered.
 */
export function orphanedSettingsKeyRefs(oldSettings: unknown, newSettings: unknown): string[] {
  const next = collectSettingsKeyRefs(newSettings);
  return [...collectSettingsKeyRefs(oldSettings)]
    .filter((ref) => /^(provider|svc)-/.test(ref) && !next.has(ref))
    .sort();
}

/**
 * An agent's tool whitelist (agents.tools): empty/absent means every tool.
 * Mirrors agent.ts — builtins must be listed by name; MCP tools (the
 * exposed `mcp_<server>_<tool>` names and the builtin `mcp_call` gateway)
 * are allowed when listed by name or when "mcp" is listed.
 */
export function toolAllowedForAgent(tools: unknown, tool: string): boolean {
  const allowed = Array.isArray(tools) ? tools.filter((t): t is string => typeof t === "string" && !!t) : [];
  if (!allowed.length) return true;
  if (allowed.includes(tool)) return true;
  return (tool === "mcp_call" || tool.startsWith("mcp_")) && allowed.includes("mcp");
}

/** ?limit=&offset= for list endpoints: default 200, limit capped at 500. */
export function parsePageParams(limitRaw?: string, offsetRaw?: string): { limit: number; offset: number } {
  const limit = Number(limitRaw);
  const offset = Number(offsetRaw);
  return {
    limit: Number.isFinite(limit) && limit > 0 ? Math.min(500, Math.floor(limit)) : 200,
    offset: Number.isFinite(offset) && offset > 0 ? Math.floor(offset) : 0,
  };
}

const CustomHttp = z.object({
  method: z.enum(["GET", "POST"]).optional(),
  url: z.string().min(1).max(2000),
  headers: z.record(z.string()).optional(),
  body: z.string().max(20_000).optional(),
  resultPath: z.string().max(300).default(""),
  fields: z.record(z.string().max(100)).optional(),
});
const optUrl = z.string().url().or(z.literal("")).optional();
const keyRef = z.string().max(120).optional();
/** A key pasted in Settings; stored encrypted in the vault, never returned. */
const apiKey = z.string().optional();
const hasKey = z.boolean().optional();
const SearchSettings = z.object({
  provider: z.enum(["duckduckgo", "searxng", "tavily", "serper", "google", "exa", "jina", "custom"]),
  baseUrl: optUrl, keyRef, apiKey, hasKey, engineId: z.string().max(200).optional(), custom: CustomHttp.optional(),
});
const EmbeddingSettings = z.object({
  provider: z.enum(["auto", "hash", "openai", "gemini", "cohere", "voyage", "jina", "custom"]),
  baseUrl: optUrl, model: z.string().max(200).optional(), keyRef, apiKey, hasKey,
  dimensions: z.number().int().min(0).max(8192).optional(), custom: CustomHttp.optional(),
});
const RerankSettings = z.object({
  provider: z.enum(["none", "jina", "cohere", "voyage", "cross-encoder", "custom"]),
  baseUrl: optUrl, model: z.string().max(200).optional(), keyRef, apiKey, hasKey, custom: CustomHttp.optional(),
});
const ImageSettings = z.object({
  provider: z.enum(["none", "openai", "custom"]),
  baseUrl: optUrl, model: z.string().max(200).optional(), keyRef, apiKey, hasKey,
  size: z.string().max(20).optional(), custom: CustomHttp.optional(),
});

export const SettingsPatch = z.object({
  models: z.array(ProviderSchema).max(50).optional(),
  defaultModel: z.string().max(260).optional(),
  permissionMode: mode.optional(),
  permission: policySchema.optional(),
  kb: z.object({
    enabled: z.boolean(), global: z.boolean(), topK: z.number().int().min(1).max(50),
    useReranker: z.boolean().optional(),
    rerankerProvider: z.enum(["jina", "cohere", "voyage"]).optional(),
    rerankerModel: z.string().max(200).optional(),
    rerankerKeyRef: z.string().max(120).optional(),
    chunkSize: z.number().int().min(100).max(8000).optional(),
    chunkOverlap: z.number().int().min(0).max(2000).optional(),
  }).optional(),
  memory: z.object({
    enabled: z.boolean(), topK: z.number().int().min(1).max(50),
    autoExtract: z.boolean(), autoSummarize: z.boolean(),
    extractScope: z.enum(["auto", "global", "project"]).optional(),
  }).optional(),
  files: z.object({ trashDays: z.number().int().min(0).max(365).optional() }).optional(),
  spendCap: z.object({ daily: z.number().finite().min(0), monthly: z.number().finite().min(0), warningPct: z.number().finite().min(1).max(100).optional() }).optional(),
  agent: z.object({
    maxSteps: z.number().int().min(1).max(1000).optional(),
    taskMaxSteps: z.number().int().min(1).max(1000).optional(),
    subagentMaxSteps: z.number().int().min(1).max(200).optional(),
    maxOutputTokens: z.number().int().min(256).max(200_000).optional(),
    contextChars: z.number().int().min(0).max(8_000_000).optional(),
    historyMessages: z.number().int().min(10).max(2000).optional(),
    llmRetries: z.number().int().min(0).max(10).optional(),
    continueOnDisconnect: z.boolean().optional(),
    compactAt: z.number().finite().min(0.5).max(0.98).optional(),
    generation: generationSchema.optional(),
    rules: z.string().max(20_000).optional(),
  }).optional(),
  locale: z.string().max(16).optional(),
  search: SearchSettings.optional(),
  embedding: EmbeddingSettings.optional(),
  rerank: RerankSettings.optional(),
  image: ImageSettings.optional(),
}).strict();

export const ProjectCreate = z.object({
  name: z.string().min(1).max(200),
  instructions: z.string().max(50_000).default(""),
  defaultModel: z.string().max(260).default(""),
  // "inherit" (default) = conversations in this project follow Settings.
  defaultPermissionMode: modeOrInherit.default("inherit"),
  permission: policySchema.optional(),
  kbConfig: z.object({
    enabled: z.boolean().optional(),
    global: z.boolean().optional(),
    topK: z.number().int().min(1).max(50).optional(),
    useReranker: z.boolean().optional(),
    rerankerProvider: z.enum(["jina", "cohere", "voyage"]).optional(),
    rerankerModel: z.string().max(200).optional(),
    rerankerKeyRef: z.string().max(120).optional(),
    chunkSize: z.number().int().min(100).max(8000).optional(),
    chunkOverlap: z.number().int().min(0).max(2000).optional(),
  }).nullable().optional(),
  generation: generationSchema.optional(),
  /** MCP connection ids unticked for this project (default: none, all on). */
  mcpDisabled: z.array(z.string().uuid()).max(500).optional(),
});
const ProjectUpdate = ProjectCreate.partial();

const ScheduleCreate = z.object({
  name: z.string().min(1).max(200),
  type: z.enum(["once", "interval", "daily", "weekly", "cron"]),
  spec: z.string().min(1).max(200),
  timezone: z.string().min(1).max(64).default("UTC"),
  enabled: z.boolean().default(true),
  task: z.object({ agentId: uuid, prompt: z.string().min(1).max(20_000) }).nullable().optional(),
});

const AgentCreate = z.object({
  name: z.string().min(1).max(120),
  description: z.string().max(2000).default(""),
  projectId: uuid.nullable().optional().or(z.literal("").transform(() => null)),
  model: z.string().max(260).default(""),
  systemPrompt: z.string().max(50_000).optional(),
  tools: z.array(z.string().max(80)).max(200).default([]),
  enabled: z.boolean().default(true),
  /** Permission for this agent's runs (tasks, schedules, A2A, group chat). */
  permissionMode: modeOrInherit.default("inherit"),
  /** Step budget for one run of this agent; null = Settings default. */
  maxSteps: z.number().int().min(1).max(1000).nullable().optional(),
  generation: generationSchema.optional(),
});

/** A project name made safe as a file name: no path separators, reserved
 *  or control characters, at most 100 characters. Empty when nothing is left. */
export function zipBaseName(name: string): string {
  return name
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+|\.+$/g, "")
    .trim()
    .slice(0, 100)
    .trim();
}

/** attachment; filename="ascii fallback"; filename*=UTF-8''… (RFC 6266), so
 *  a Chinese or accented project name survives the download. */
export function zipContentDisposition(base: string): string {
  const ascii = base.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  const fallback = /[A-Za-z0-9]/.test(ascii) ? ascii : "project";
  return `attachment; filename="${fallback}.zip"; filename*=UTF-8''${encodeURIComponent(`${base}.zip`).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)}`;
}

function json(c: Context, v: unknown) { return c.json(v as object); }

/**
 * Origin the owner's browser uses, for the OAuth redirect_uri: PUBLIC_URL
 * when set, else the Origin of the (same-origin-checked) request that
 * starts the flow, else the forwarded/Host origin.
 */
function oauthBase(c: Context): string {
  const env = process.env.PUBLIC_URL?.trim().replace(/\/+$/, "");
  if (env) return env;
  const origin = c.req.header("origin");
  if (origin && /^https?:\/\/[^/]+$/.test(origin)) return origin;
  const url = new URL(c.req.url);
  const proto = c.req.header("x-forwarded-proto")?.split(",")[0]?.trim() || url.protocol.replace(":", "");
  const host = c.req.header("x-forwarded-host")?.split(",")[0]?.trim() || c.req.header("host") || url.host;
  return `${proto}://${host}`;
}

async function refreshMcpTools(id: string): Promise<{ tools: string[]; url: string }> {
  clearMCPToolCache();
  const found = await clientForId(id);
  if (!found) throw new HttpError(404, "Not found");
  try {
    const tools = (await found.client.listTools()).map((t) => t.name);
    // Persist the URL that actually worked (the http client may have
    // appended /mcp after a 404), so the stored connection is correct.
    const url = found.client.effectiveUrl() || found.row.url;
    await getDb().update(schema.mcpConnections).set({ tools, url }).where(eq(schema.mcpConnections.id, id));
    return { tools, url };
  } finally {
    await found.client.close().catch(() => {});
  }
}

/** Run file operations inside a project's file space (or the shared one). */
async function localFileScope<T>(projectId: string | null, fn: () => Promise<T>): Promise<T> {
  if (!projectId) return withFileScope({}, fn);
  const [p] = await getDb().select({ filesRoot: schema.projects.filesRoot }).from(schema.projects).where(eq(schema.projects.id, projectId));
  return withFileScope({ filesRoot: p?.filesRoot ?? null, projectId }, fn);
}

export function createApp() {
  const env = getEnvConfig();
  const app = new Hono();
  app.use("*", logger());
  app.use("*", secureHeaders({
    contentSecurityPolicy: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'wasm-unsafe-eval'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", "data:", "blob:", "https:"],
      fontSrc: ["'self'", "data:"],
      connectSrc: ["'self'", "https:"],
      workerSrc: ["'self'", "blob:"],
      objectSrc: ["'none'"],
      frameAncestors: ["'none'"],
      baseUri: ["'self'"],
    },
    // Let a handler set a narrower/wider policy for its own response
    // (the Pyodide worker needs eval + the CDN).
    overwrite: false,
  }));
  // Same-origin by default. CORS only for explicitly listed WEB_ORIGINs.
  if (env.webOrigins.length) {
    app.use("/api/*", cors({ credentials: true, origin: (o) => (env.webOrigins.includes(o) ? o : null) }));
  }
  // Gzip/deflate for JSON + static assets (the bundle and long message
  // lists were sent raw). Hono's compressible-type filter excludes
  // text/event-stream, so SSE streaming is never buffered by compression;
  // responses under the 1 KB threshold are left alone.
  app.use("*", compress());
  app.use("/api/*", authMiddleware());

  app.get("/api/version", async (c) => c.json(await versionInfo(c.req.query("refresh") === "1")));
  app.get("/api/health", async (c) => {
    try {
      await getDb().$client("SELECT 1");
      return c.json({ ok: true, ts: Date.now() });
    } catch {
      return c.json({ ok: false, db: "down" }, 503);
    }
  });

  app.route("/api/auth", authRoutes());

  // ---------- settings (ownerAuth never leaves the server) ----------
  app.get("/api/settings", async (c) => {
    const rows = await getDb().select().from(schema.settingsTable).limit(1);
    const { ownerAuth: _omit, ...rest } = (rows[0]?.data ?? {}) as Record<string, unknown>;
    if (Array.isArray(rest.models)) {
      rest.models = (rest.models as Array<Record<string, unknown>>).map((p) => ({ ...p, hasKey: !!p.keyRef }));
    }
    for (const kind of ["search", "embedding", "rerank", "image"]) {
      const svc = rest[kind] as Record<string, unknown> | undefined;
      if (!svc) continue;
      // Providers that were removed fall back to the default.
      if (kind === "search" && ["brave", "bing"].includes(String(svc.provider))) svc.provider = "duckduckgo";
      if (kind === "embedding" && svc.provider === "ollama") svc.provider = "auto";
      svc.hasKey = !!svc.keyRef;
    }
    return c.json(rows[0] ? rest : null);
  });
  app.put("/api/settings", async (c) => {
    const patch = await body(c, SettingsPatch);
    const db = getDb();
    const rows = await db.select().from(schema.settingsTable).limit(1);
    if (!rows[0]) throw new HttpError(409, "Not set up");
    const current = rows[0].data as Record<string, unknown>;
    if (patch.models) patch.models = await storeProviderKeys(patch.models);
    for (const kind of ["search", "embedding", "rerank", "image"] as const) {
      const svc = patch[kind] as (Record<string, unknown> & { apiKey?: string; hasKey?: boolean; baseUrl?: string; provider: string; custom?: { url?: string } }) | undefined;
      if (!svc) continue;
      const { apiKey: k, hasKey: _h, ...restSvc } = svc;
      if (k?.trim()) {
        let host = "";
        try { host = new URL(restSvc.baseUrl || restSvc.custom?.url?.replace(/\{\{[^}]*\}\}/g, "x") || "").hostname; } catch { /* fall back */ }
        host ||= serviceHostFor(kind, restSvc.provider);
        if (!host) throw new HttpError(422, `${kind}: set a Base URL so the key can be bound to it.`);
        restSvc.keyRef = `svc-${kind}`;
        await createSecret(restSvc.keyRef as string, k.trim(), [host]);
      }
      (patch as Record<string, unknown>)[kind] = restSvc;
    }
    // Merge; ownerAuth is preserved and cannot be set here.
    const next: Record<string, unknown> = { ...current, ...patch, ownerAuth: current.ownerAuth };
    // The picker saves a mode; a stored rule policy would otherwise keep
    // overriding it silently, so a new mode without a policy drops the old one.
    if (patch.permissionMode && !patch.permission) delete next.permission;
    if (patch.agent) next.agent = { ...((current.agent as object) ?? {}), ...patch.agent };
    await db.update(schema.settingsTable).set({ data: next, updatedAt: new Date() }).where(eq(schema.settingsTable.id, "singleton"));
    invalidateSettingsCache();
    // A provider/service removed in this save leaves its vault secret
    // behind; delete the settings-owned refs nothing references any more.
    // Best-effort: the save already succeeded, so a cleanup failure only
    // warns (the secret stays unreferenced, never usable from settings).
    const orphaned = orphanedSettingsKeyRefs(current, next);
    if (orphaned.length) {
      try {
        const byName = new Map((await listSecrets()).map((s) => [s.name, s.id]));
        for (const ref of orphaned) {
          const secretId = byName.get(ref);
          if (secretId) await deleteSecret(secretId);
        }
      } catch (e) {
        console.warn("[settings] orphaned secret cleanup failed:", (e as Error).message);
      }
    }
    await db.insert(schema.auditLogs).values({ action: "settings.update", detail: { keys: Object.keys(patch), ...(orphaned.length ? { removedKeyRefs: orphaned } : {}) } });
    return c.json({ ok: true });
  });

  // ---------- projects ----------
  app.get("/api/projects", async (c) => json(c, await getDb().select().from(schema.projects)));
  app.get("/api/projects/:id", async (c) => {
    const [row] = await getDb().select().from(schema.projects).where(eq(schema.projects.id, idParam(c)));
    if (!row) throw new HttpError(404, "Not found");
    return json(c, row);
  });
  app.post("/api/projects", async (c) => {
    const b = await body(c, ProjectCreate);
    // Every project gets its own folder in the workspace; the agent's file
    // tools are scoped to it.
    const id = crypto.randomUUID();
    const filesRoot = projectFolderFor(b.name, id);
    await mkdir(projectRoot(filesRoot), { recursive: true }).catch(() => {});
    const [row] = await getDb().insert(schema.projects).values({ ...b, id, filesRoot, permission: b.permission ?? {} }).returning();
    return json(c, row);
  });
  app.put("/api/projects/:id", async (c) => {
    const id = idParam(c);
    const b = await body(c, ProjectUpdate);
    if (!Object.keys(b).length) throw new HttpError(422, "Nothing to update");
    // Choosing a mode replaces any stored rule policy (else the mode is ignored).
    const set = b.defaultPermissionMode && !b.permission ? { ...b, permission: {} } : b;
    const [row] = await getDb().update(schema.projects).set(set).where(eq(schema.projects.id, id)).returning();
    if (!row) throw new HttpError(404, "Not found");
    return json(c, row);
  });
  app.delete("/api/projects/:id", async (c) => {
    const id = idParam(c);
    // Its files and folder go with it (locally and in object storage).
    await purgeProjectFiles(id);
    // And everything scoped to it: conversations (messages cascade via
    // FK), knowledge-base documents/chunks (chunks also cascade from
    // their document, but delete by project too so no chunk outlives the
    // project), and project memories. None of these have an FK to
    // projects, so without this they would linger as orphans.
    await withTransaction(async (db) => {
      // todos has no FK to conversations (restore safety), so clear the
      // project's todo rows explicitly or they linger as orphans.
      const convIds = (await db.select({ id: schema.conversations.id })
        .from(schema.conversations).where(eq(schema.conversations.projectId, id))).map((r) => r.id);
      if (convIds.length) {
        await db.delete(schema.todos).where(inArray(schema.todos.conversationId, convIds));
        // Conversation-scoped rows have no FK to conversations either.
        await db.delete(schema.memories)
          .where(and(eq(schema.memories.scope, "conversation"), inArray(schema.memories.conversationId, convIds)));
        await db.delete(schema.approvals).where(inArray(schema.approvals.conversationId, convIds));
        await db.delete(schema.agentRuns).where(inArray(schema.agentRuns.conversationId, convIds));
        // Tasks keep their history (and schedules keep firing); only the
        // pointer to the deleted conversation is cleared.
        await db.update(schema.tasks).set({ conversationId: null })
          .where(inArray(schema.tasks.conversationId, convIds));
      }
      await db.delete(schema.conversations).where(eq(schema.conversations.projectId, id));
      // Agents survive the project, unscoped (projectId null) rather than
      // pointing at a project that no longer exists.
      await db.update(schema.agents).set({ projectId: null }).where(eq(schema.agents.projectId, id));
      await db.delete(schema.kbChunks).where(eq(schema.kbChunks.projectId, id));
      await db.delete(schema.kbDocuments).where(eq(schema.kbDocuments.projectId, id));
      await db.delete(schema.memories).where(and(eq(schema.memories.scope, "project"), eq(schema.memories.projectId, id)));
      await db.delete(schema.projects).where(eq(schema.projects.id, id));
    });
    return c.json({ ok: true });
  });

  // ---------- conversations / messages ----------
  app.get("/api/conversations", async (c) => {
    // The list only needs a few columns; the rolling summary and policies
    // can be large and are loaded with the conversation itself.
    const t = schema.conversations;
    // ?limit= (default 200, max 500) and ?offset= page through the list.
    const { limit, offset } = parsePageParams(c.req.query("limit"), c.req.query("offset"));
    const rows = await getDb().select({
      id: t.id, title: t.title, model: t.model, projectId: t.projectId, agentId: t.agentId,
      permissionMode: t.permissionMode, activeLeafId: t.activeLeafId, archived: t.archived, updatedAt: t.updatedAt, createdAt: t.createdAt,
    }).from(t)
      // Group-chat backing and subagent conversations are internal;
      // filtered in SQL so they don't eat into the page.
      .where(and(notLike(t.title, "group:%"), notLike(t.title, "Subagent: %")))
      .orderBy(desc(t.updatedAt))
      .limit(limit)
      .offset(offset);
    return json(c, rows);
  });
  app.get("/api/conversations/:id", async (c) => {
    const [row] = await getDb().select().from(schema.conversations).where(eq(schema.conversations.id, idParam(c)));
    if (!row) throw new HttpError(404, "Not found");
    return json(c, row);
  });
  app.put("/api/conversations/:id", async (c) => {
    const id = idParam(c);
    const b = await body(c, z.object({
      title: z.string().min(1).max(200).optional(),
      model: z.string().max(260).optional(),
      projectId: uuid.nullable().optional(),
      permissionMode: modeOrInherit.optional(),
      permission: policySchema.or(z.object({}).strict()).optional(),
      generation: generationSchema.optional(),
    }));
    const set = b.permissionMode && !b.permission ? { ...b, permission: {} } : b;
    const [row] = await getDb().update(schema.conversations).set({ ...set, updatedAt: new Date() }).where(eq(schema.conversations.id, id)).returning();
    if (!row) throw new HttpError(404, "Not found");
    return json(c, row);
  });
  app.delete("/api/conversations/:id", async (c) => {
    // todos has no FK (restore safety); remove its row with the conversation.
    await getDb().delete(schema.todos).where(eq(schema.todos.conversationId, idParam(c)));
    await getDb().delete(schema.conversations).where(eq(schema.conversations.id, idParam(c)));
    return c.json({ ok: true });
  });
  /** Switch the shown branch: the leaf becomes the newest descendant of `messageId`. */
  app.put("/api/conversations/:id/active-leaf", async (c) => {
    const id = idParam(c);
    const b = await body(c, z.object({ messageId: uuid }));
    const rows = await getDb().select({ id: schema.messages.id, parentId: schema.messages.parentId, createdAt: schema.messages.createdAt })
      .from(schema.messages).where(eq(schema.messages.conversationId, id));
    if (!rows.some((r) => r.id === b.messageId)) throw new HttpError(404, "Message not in this conversation");
    const children = new Map<string, typeof rows>();
    for (const r of rows) if (r.parentId) children.set(r.parentId, [...(children.get(r.parentId) ?? []), r]);
    let leaf = b.messageId;
    for (let guard = 0; guard < 100_000; guard++) {
      const kids = children.get(leaf);
      if (!kids?.length) break;
      leaf = kids.reduce((a, k) => (new Date(k.createdAt) > new Date(a.createdAt) ? k : a)).id;
    }
    await getDb().update(schema.conversations).set({ activeLeafId: leaf }).where(eq(schema.conversations.id, id));
    return c.json({ ok: true, activeLeafId: leaf });
  });
  app.post("/api/conversations", async (c) => {
    const b = await body(c, z.object({
      title: z.string().max(200).default("New conversation"),
      projectId: uuid.nullable().optional(),
      model: z.string().max(260).default(""),
      permissionMode: modeOrInherit.optional(),
      permission: policySchema.optional(),
    }));
    const [row] = await getDb().insert(schema.conversations).values({
      title: b.title || "New conversation",
      projectId: b.projectId ?? null,
      model: b.model,
      // "inherit" = use the project's / global policy.
      permissionMode: b.permissionMode ?? "inherit",
      permission: b.permission ?? {},
    }).returning();
    return json(c, row);
  });
  /** ?since=<ISO time> returns only messages created at or after it, so the
   *  chat can fetch what a turn added instead of the whole conversation. */
  app.get("/api/conversations/:id/messages", async (c) => {
    const since = c.req.query("since");
    const sinceDate = since ? new Date(since) : null;
    if (sinceDate && Number.isNaN(+sinceDate)) throw new HttpError(400, "Invalid since");
    const m = schema.messages;
    const rows = await getDb().select().from(m)
      .where(sinceDate ? and(eq(m.conversationId, idParam(c)), gte(m.createdAt, sinceDate)) : eq(m.conversationId, idParam(c)))
      .orderBy(m.createdAt);
    return json(c, rows);
  });
  app.post("/api/conversations/:id/messages", async (c) => {
    const id = idParam(c);
    const b = await body(c, z.object({
      parentId: uuid.nullable().optional(),
      role: z.enum(["user", "assistant"]).default("user"),
      content: z.string().max(200_000).default(""),
    }));
    const [row] = await getDb().insert(schema.messages).values({
      conversationId: id,
      parentId: b.parentId ?? null,
      branchRootId: b.parentId ?? id,
      role: b.role,
      content: b.content,
    }).returning();
    return json(c, row);
  });

  // ---------- files (object storage uploads + local workspace versions) ----------
  const fileKey = z.string().min(1).max(512).refine((k) => { try { assertObjectKey(k); return k.startsWith("files/"); } catch { return false; } }, "key must be a valid path under files/");
  /** Keys a browser upload may use: files/ (stand-alone objects) or the
   *  workspace/ key that presign/multipart handed out for a workspace path. */
  const uploadKey = z.string().min(1).max(512).refine((k) => { try { assertObjectKey(k); return k.startsWith("files/") || k.startsWith("workspace/"); } catch { return false; } }, "invalid key");
  /** ?projectId=<id> lists one project's files; without it, every file. */
  const projectFilter = (c: Context) => {
    const pid = c.req.query("projectId");
    if (!pid) return undefined;
    if (!uuid.safeParse(pid).success) throw new HttpError(400, "Invalid projectId");
    return eq(schema.files.projectId, pid);
  };
  /** ?trash=1 lists the trash instead. Listing also brings the index in
   *  step with the workspace (files added or removed outside OrbitMind). */
  app.get("/api/files", async (c) => {
    const f = projectFilter(c);
    const pid = c.req.query("projectId");
    if (pid) await reconcile(pid).catch((e) => console.warn("[files] reconcile failed:", (e as Error).message));
    const trash = c.req.query("trash") === "1";
    const rows = await getDb().select().from(schema.files)
      .where(f ? and(eq(schema.files.deleted, trash), f) : eq(schema.files.deleted, trash))
      .orderBy(trash ? desc(schema.files.deletedAt) : schema.files.name);
    if (!trash) return json(c, rows);
    const days = trashDays(await loadSettings().catch(() => null));
    return json(c, rows.map((r) => ({ ...r, purgeAt: r.deletedAt ? new Date(r.deletedAt.getTime() + days * 86_400_000) : null })));
  });
  app.post("/api/files/:id/restore", async (c) => {
    const [row] = await getDb().select().from(schema.files).where(eq(schema.files.id, idParam(c)));
    if (!row) throw new HttpError(404, "Not found");
    try { await restoreFile(row); } catch (e) { throw new HttpError(409, (e as Error).message); }
    return c.json({ ok: true });
  });
  app.delete("/api/files/trash", async (c) => {
    const pid = c.req.query("projectId");
    if (pid && !uuid.safeParse(pid).success) throw new HttpError(400, "Invalid projectId");
    return c.json({ ok: true, purged: await emptyTrash(pid ?? undefined) });
  });
  app.post("/api/files/meta", async (c) => {
    const b = await body(c, z.object({
      name: z.string().min(1).max(500),
      mime: z.string().max(200).default("application/octet-stream"),
      size: z.number().int().min(0).max(5 * 1024 ** 4).default(0),
      storageKey: uploadKey,
      projectId: uuid.nullable().optional(),
      /** Set when the upload went to a workspace path from presign/multipart. */
      path: z.string().min(1).max(500).optional(),
    }));
    if (!b.path && !b.storageKey.startsWith("files/")) throw new HttpError(422, "key must be under files/");
    if (b.path) {
      const projectId = b.projectId ?? null;
      const row = await localFileScope(projectId, async () => {
        const abs = await resolveInWorkspace(b.path!);
        if (objectKeyFor(abs) !== b.storageKey) throw new HttpError(422, "storageKey does not match path");
        const rel = toRel(abs);
        const db = getDb();
        const scopeWhere = and(eq(schema.files.name, rel), eq(schema.files.source, "local"), projectId ? eq(schema.files.projectId, projectId) : isNull(schema.files.projectId));
        const [existing] = await db.select().from(schema.files).where(scopeWhere);
        if (existing) {
          const [r] = await db.update(schema.files).set({ size: b.size, mime: b.mime, deleted: false, deletedAt: null, updatedAt: new Date() }).where(eq(schema.files.id, existing.id)).returning();
          return r;
        }
        const [r] = await db.insert(schema.files).values({ name: rel, storageKey: rel, source: "local", size: b.size, mime: b.mime, projectId }).returning();
        return r;
      });
      return json(c, row);
    }
    const [row] = await getDb().insert(schema.files).values({ name: b.name, mime: b.mime, size: b.size, storageKey: b.storageKey, projectId: b.projectId ?? null, source: "object", version: 1 }).returning();
    return json(c, row);
  });
  app.get("/api/files/storage", async (c) => c.json({
    objectStorage: hasObjectStorage(),
    ...objectStorageStatus(),
    trashDays: trashDays(await loadSettings().catch(() => null)),
  }));
  // Direct upload into the workspace volume, used when no object storage is configured.
  app.post("/api/files/upload", async (c) => {
    const name = (c.req.query("name") ?? "").split(/[\\/]/).pop()!.replace(/[^\w.\- ]+/g, "_").slice(-150);
    if (!name || name.startsWith(".")) throw new HttpError(422, "Invalid file name");
    const projectId = c.req.query("projectId") || null;
    if (projectId && !uuid.safeParse(projectId).success) throw new HttpError(400, "Invalid projectId");
    const mime = (c.req.header("content-type") ?? "application/octet-stream").split(";")[0]!.slice(0, 200);
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    if (bytes.length > 512 * 1024 * 1024) throw new HttpError(422, "File too large for workspace upload (512 MB max)");
    const rel = `uploads/${name}`;
    const row = await localFileScope(projectId, async () => {
      await recordFileVersion(rel);
      await writeBytes(rel, bytes);
      const [r] = await getDb().update(schema.files)
        .set({ size: bytes.length, mime, deleted: false, deletedAt: null, updatedAt: new Date() })
        .where(and(eq(schema.files.name, rel), eq(schema.files.source, "local"), projectId ? eq(schema.files.projectId, projectId) : isNull(schema.files.projectId)))
        .returning();
      return r;
    });
    return json(c, row);
  });
  /** Upload target for a file going into the workspace (object storage):
   *  `uploads/<name>` in the project's folder. The current copy, if any, is
   *  saved as a version first. */
  const uploadTarget = async (name: string, projectId: string | null) => {
    const clean = name.split(/[\\/]/).pop()!.replace(/[^\w.\- ]+/g, "_").slice(-150);
    if (!clean || clean.startsWith(".")) throw new HttpError(422, "Invalid file name");
    const path = `uploads/${clean}`;
    const key = await localFileScope(projectId, async () => {
      await recordFileVersion(path);
      const abs = await resolveInWorkspace(path);
      await rm(abs, { force: true }); // drop the cached old copy
      return objectKeyFor(abs);
    });
    return { path, key };
  };
  const UploadTo = z.object({
    key: fileKey.optional(),
    name: z.string().min(1).max(500).optional(),
    projectId: uuid.nullable().optional(),
    mime: z.string().max(200).default("application/octet-stream"),
  });
  app.post("/api/files/presign", async (c) => {
    const b = await body(c, UploadTo);
    const t = b.name ? await uploadTarget(b.name, b.projectId ?? null) : b.key ? { key: b.key, path: undefined } : null;
    if (!t) throw new HttpError(422, "name or key required");
    return c.json({ url: await presignPut(t.key, b.mime, 900), key: t.key, path: t.path });
  });
  app.post("/api/files/multipart", async (c) => {
    const b = await body(c, UploadTo.extend({ partCount: z.number().int().min(1).max(10_000) }));
    const t = b.name ? await uploadTarget(b.name, b.projectId ?? null) : b.key ? { key: b.key, path: undefined } : null;
    if (!t) throw new HttpError(422, "name or key required");
    return json(c, { ...(await beginMultipartUpload(t.key, b.partCount, b.mime)), key: t.key, path: t.path });
  });
  app.post("/api/files/multipart/complete", async (c) => {
    const b = await body(c, z.object({
      key: uploadKey,
      uploadId: z.string().min(1).max(1024),
      parts: z.array(z.object({ partNumber: z.number().int().min(1).max(10_000), etag: z.string().min(1).max(200) })).min(1).max(10_000),
    }));
    await completeMultipartUpload(b.key, b.uploadId, b.parts);
    return c.json({ ok: true });
  });
  app.post("/api/files/multipart/abort", async (c) => {
    const b = await body(c, z.object({ key: uploadKey, uploadId: z.string().min(1).max(1024) }));
    await abortMultipartUpload(b.key, b.uploadId);
    return c.json({ ok: true });
  });
  app.delete("/api/files/:id", async (c) => {
    const id = idParam(c);
    const [row] = await getDb().select().from(schema.files).where(eq(schema.files.id, id));
    if (!row) throw new HttpError(404, "Not found");
    // Default: to the trash. ?permanent=1 (or a file already in the trash): gone for good.
    if (c.req.query("permanent") === "1" || row.deleted) await purgeFile(row);
    else await trashFile(row);
    return c.json({ ok: true });
  });
  app.get("/api/files/:id/download", async (c) => {
    const [row] = await getDb().select().from(schema.files).where(eq(schema.files.id, idParam(c)));
    if (!row || row.source !== "object") throw new HttpError(404, "Not found");
    return c.json({ url: await presignGet(row.storageKey, 300) });
  });
  /** Bytes of a file row, wherever it is stored. */
  const fileBytes = async (row: typeof schema.files.$inferSelect): Promise<Uint8Array> => {
    if (row.source === "local") {
      return localFileScope(row.projectId, async () =>
        readBytes(row.storageKey).catch(() => { throw new HttpError(404, "File missing"); }));
    }
    return new Uint8Array(await getObject(row.storageKey));
  };
  const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|jsonl|ya?ml|toml|ini|cfg|conf|log|xml|html?|css|scss|less|js|mjs|cjs|jsx|ts|tsx|py|rb|go|rs|java|kt|kts|swift|c|h|cc|cpp|hpp|cs|php|sh|bash|zsh|ps1|sql|r|lua|pl|dart|vue|svelte)$/i;
  const isTextFile = (name: string, mime: string) =>
    /^text\//.test(mime) || /json|xml|yaml|javascript|typescript|x-sh|sql|toml/.test(mime) || TEXT_EXT.test(name) || /(^|\/)(Dockerfile|Makefile)$/.test(name);

  /** Same-origin file content (images in chat, previews, local workspace files).
   *  `?preview=1` serves text-like files as plain text so the page can show them. */
  app.get("/api/files/:id/raw", async (c) => {
    const [row] = await getDb().select().from(schema.files).where(eq(schema.files.id, idParam(c)));
    if (!row || row.deleted) throw new HttpError(404, "Not found");
    const data = await fileBytes(row);
    const preview = c.req.query("preview") === "1";
    const text = preview && isTextFile(row.name, row.mime);
    // Only inline-safe types render in the page; everything else downloads.
    const inline = text || /^image\/(png|jpeg|gif|webp)$|^text\/plain$|^application\/pdf$/.test(row.mime);
    const name = encodeURIComponent(row.name.split("/").pop() || "file");
    return new Response(data as Uint8Array<ArrayBuffer>, {
      headers: {
        "content-type": text ? "text/plain; charset=utf-8" : inline ? row.mime : "application/octet-stream",
        "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${name}`,
        "x-content-type-options": "nosniff",
        "cache-control": "private, max-age=300",
        // Nothing in a file may run scripts; the app itself may frame it (PDF preview).
        "content-security-policy": "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; object-src 'self'; frame-ancestors 'self'",
        "x-frame-options": "SAMEORIGIN",
      },
    });
  });
  /** Download several files (default: all) as one zip. */
  app.get("/api/files/zip", async (c) => {
    const ids = (c.req.query("ids") ?? "").split(",").map((x) => x.trim()).filter(Boolean);
    const pf = projectFilter(c);
    let rows = await getDb().select().from(schema.files).where(pf ? and(eq(schema.files.deleted, false), pf) : eq(schema.files.deleted, false));
    if (ids.length) rows = rows.filter((r) => ids.includes(r.id));
    if (!rows.length) throw new HttpError(404, "No files");
    const entries: Record<string, Uint8Array> = {};
    for (const row of rows) {
      let name = row.name.replace(/^\/+/, "").replace(/\.\.(\/|$)/g, "") || "file";
      for (let i = 2; name in entries; i++) name = name.replace(/( \(\d+\))?(\.[^./]*)?$/, (_m, _n, ext = "") => ` (${i})${ext}`);
      try { entries[name] = await fileBytes(row); } catch { /* skip a missing file */ }
    }
    const { zipSync } = await import("fflate");
    const zipped = zipSync(entries, { level: 6 });
    // Named after the project the files belong to; outside a project, the old name.
    const pid = c.req.query("projectId");
    const [project] = pid
      ? await getDb().select({ name: schema.projects.name }).from(schema.projects).where(eq(schema.projects.id, pid))
      : [];
    const base = project ? zipBaseName(project.name) : "";
    return new Response(zipped as Uint8Array<ArrayBuffer>, {
      headers: {
        "content-type": "application/zip",
        "content-disposition": zipContentDisposition(base || `orbitmind-files-${new Date().toISOString().slice(0, 10)}`),
        "cache-control": "no-store",
      },
    });
  });
  app.get("/api/files/:id/versions", async (c) => {
    const rows = await getDb().select().from(schema.fileVersions)
      .where(eq(schema.fileVersions.fileId, idParam(c))).orderBy(desc(schema.fileVersions.version));
    return json(c, rows);
  });
  app.post("/api/files/:id/versions/:version/restore", async (c) => {
    const id = idParam(c);
    const version = Number(c.req.param("version"));
    const db = getDb();
    const [file] = await db.select().from(schema.files).where(eq(schema.files.id, id));
    const [ver] = await db.select().from(schema.fileVersions)
      .where(and(eq(schema.fileVersions.fileId, id), eq(schema.fileVersions.version, version)));
    if (!file || !ver || file.source !== "local") throw new HttpError(404, "Version not found");
    // Restoring is itself a write: snapshot the current state first.
    const { handlers } = await import("./tools");
    await localFileScope(file.projectId, async () => {
      const current = await import("./tools/files").then((f) => f.readText(file.name).catch(() => null));
      if (current !== null) await handlers.file_write!({ path: file.name, content: current }, {});
      await restoreSnapshot(file.name, ver.storageKey);
    });
    await db.update(schema.files).set({ deleted: false, updatedAt: new Date() }).where(eq(schema.files.id, id));
    return c.json({ ok: true });
  });

  // ---------- knowledge base ----------
  app.get("/api/kb", async (c) => json(c, await getDb().select().from(schema.kbDocuments)));
  app.post("/api/kb/documents", async (c) => {
    const b = await body(c, z.object({
      filename: z.string().min(1).max(500),
      text: z.string().min(1).max(10_000_000),
      mime: z.string().max(200).optional(),
      projectId: uuid.nullable().optional(),
    }));
    const result = await ingestDocument(b);
    return c.json({ ok: true, ...result });
  });
  app.post("/api/kb/reembed", async (c) => {
    const r = await reembedAll();
    await getDb().insert(schema.auditLogs).values({ action: "kb.reembed", detail: r });
    return c.json({ ok: true, ...r });
  });
  app.delete("/api/kb/documents/:id", async (c) => {
    await deleteDocument(idParam(c));
    return c.json({ ok: true });
  });

  // ---------- memory ----------
  app.get("/api/memory", async (c) => json(c, await getDb().select({
    id: schema.memories.id, scope: schema.memories.scope, projectId: schema.memories.projectId,
    conversationId: schema.memories.conversationId, content: schema.memories.content,
    createdAt: schema.memories.createdAt, updatedAt: schema.memories.updatedAt,
  }).from(schema.memories)));
  app.post("/api/memory", async (c) => {
    const b = await body(c, z.object({
      scope: z.enum(SCOPES as [string, ...string[]]).default("global"),
      projectId: uuid.nullable().optional(),
      conversationId: uuid.nullable().optional(),
      content: z.string().min(1).max(8000),
    }));
    const id = await saveMemory(b as Parameters<typeof saveMemory>[0]);
    return c.json({ id });
  });
  app.delete("/api/memory/:id", async (c) => {
    await getDb().delete(schema.memories).where(eq(schema.memories.id, idParam(c)));
    return c.json({ ok: true });
  });

  // ---------- skills ----------
  app.get("/api/skills", async (c) => json(c, (await getDb().select().from(schema.skillsTable)).map((r) => r.data)));
  app.put("/api/skills/:name", async (c) => {
    const name = c.req.param("name");
    if (!isValidSkillName(name)) throw new HttpError(400, "Invalid skill name (1-64 letters, digits, _ . -)");
    const b = await body(c, z.object({
      description: z.string().max(2000).default(""),
      content: z.string().max(200_000).default(""),
      files: z.array(z.string().max(500)).max(200).default([]),
    }).passthrough());
    await saveSkill(name, b.description, b.content, b.files);
    return c.json({ ok: true });
  });
  /** Add a skill from a pasted SKILL.md, or from a URL that serves one.
   *  Name and description come from its frontmatter (or first heading). */
  app.post("/api/skills/import", async (c) => {
    const b = await body(c, z.object({
      markdown: z.string().max(200_000).optional(),
      url: z.string().url().max(2000).optional(),
      name: z.string().max(200).optional(),
    }).refine((x) => !!(x.markdown?.trim() || x.url?.trim()), "Paste the SKILL.md or give a URL"));
    let markdown = b.markdown ?? "";
    let fallback = "";
    if (!markdown.trim() && b.url) {
      const url = rawSkillUrl(b.url);
      let res;
      try {
        res = await safeFetch(url, { headers: { accept: "text/markdown, text/plain, */*" }, maxBytes: 200_000, timeoutMs: 20_000 });
      } catch (e) {
        throw new HttpError(422, `Could not fetch ${url}: ${(e as Error).message}`);
      }
      if (res.status < 200 || res.status >= 300) throw new HttpError(422, `Could not fetch ${url}: HTTP ${res.status}`);
      if (res.truncated) throw new HttpError(422, "The file is larger than 200 KB.");
      if (/<html[\s>]/i.test(res.text.slice(0, 2000))) throw new HttpError(422, `${url} returned a web page, not a Markdown file. Use the file's raw URL.`);
      markdown = res.text;
      fallback = nameFromUrl(url);
    }
    const parsed = parseSkillMarkdown(markdown, fallback);
    const name = b.name?.trim() ? slugifySkillName(b.name) : parsed.name;
    if (!isValidSkillName(name)) throw new HttpError(422, "Could not tell the skill's name: add `name:` frontmatter or a # heading.");
    const [existing] = await getDb().select().from(schema.skillsTable).where(eq(schema.skillsTable.name, name));
    await saveSkill(name, parsed.description, parsed.content, ((existing?.data as { files?: string[] })?.files) ?? []);
    return c.json({ ok: true, name, description: parsed.description, replaced: !!existing });
  });
  app.delete("/api/skills/:name", async (c) => {
    await getDb().delete(schema.skillsTable).where(eq(schema.skillsTable.name, c.req.param("name")));
    invalidateSkillsCache();
    return c.json({ ok: true });
  });

  // ---------- MCP connections ----------
  app.get("/api/mcp", async (c) => json(c, (await getDb().select().from(schema.mcpConnections)).map(publicRow)));
  app.post("/api/mcp", async (c) => {
    const b = await body(c, z.object({
      name: z.string().min(1).max(64).regex(/^[\w .-]+$/),
      transport: z.enum(["http", "sse"]).default("http"),
      url: z.string().url().refine((u) => /^https?:/.test(u), "http(s) only"),
      headers: z.record(z.string()).default({}),
      oauth: z.object({ enabled: z.boolean(), accessTokenRef: z.string().max(120).optional() }).default({ enabled: false }),
      /** A bearer token pasted in the form; stored encrypted, never returned. */
      token: z.string().optional(),
    }));
    const { token, ...rest } = b;
    if (token?.trim()) rest.oauth = { enabled: true, accessTokenRef: await storeTokenFor("mcp", b.name, b.url, token.trim()) };
    const [row] = await getDb().insert(schema.mcpConnections).values({ ...rest, tools: [] }).returning();
    // Try to list its tools right away; a failure is shown on the card.
    const refreshed = await refreshMcpTools(row!.id).catch((e) => ({ error: (e as Error).message }));
    // A 401 from a server we hold no token for means it wants OAuth: the UI
    // then starts the sign-in flow.
    const needsAuth = "error" in refreshed && /\b401\b/.test(refreshed.error) && !token?.trim();
    return json(c, { ...publicRow(row!), ...(("error" in refreshed) ? { error: refreshed.error, needsAuth } : { tools: refreshed.tools, url: refreshed.url }) });
  });
  // ---------- MCP OAuth (authorization code + PKCE, see mcp/oauth.ts) ----------
  app.post("/api/mcp/:id/oauth/start", async (c) => {
    const b = await body(c, z.object({
      clientId: z.string().max(500).optional(),
      clientSecret: z.string().max(2000).optional(),
    }).default({}));
    const [row] = await getDb().select().from(schema.mcpConnections).where(eq(schema.mcpConnections.id, idParam(c)));
    if (!row) throw new HttpError(404, "Not found");
    const redirectUri = `${oauthBase(c)}/api/mcp/oauth/callback`;
    try {
      return c.json({ authorizeUrl: await startOAuth(row, redirectUri, b), redirectUri });
    } catch (e) {
      throw new HttpError(422, (e as Error).message);
    }
  });
  // Public (see auth.ts): the browser arrives here from the authorization
  // server; the single-use state is what ties it to a connection.
  app.get("/api/mcp/oauth/callback", async (c) => {
    const state = c.req.query("state") ?? "";
    const back = (q: Record<string, string>) => c.redirect(`/mcp?${new URLSearchParams(q)}`, 302);
    const err = c.req.query("error");
    if (!state) return back({ oauth: "error", message: "Missing state." });
    if (err) {
      const row = await connectionForState(state);
      if (row) await getDb().update(schema.mcpConnections)
        .set({ oauth: { ...(row.oauth as object), pending: undefined } }).where(eq(schema.mcpConnections.id, row.id));
      return back({ oauth: "error", message: `${err}${c.req.query("error_description") ? `: ${c.req.query("error_description")}` : ""}`.slice(0, 300) });
    }
    const code = c.req.query("code");
    if (!code) return back({ oauth: "error", message: "Missing authorization code." });
    try {
      const row = await completeOAuth(state, code);
      const refreshed = await refreshMcpTools(row.id).catch((e) => ({ error: (e as Error).message }));
      return back({ oauth: "ok", name: row.name, ...("error" in refreshed ? { message: refreshed.error.slice(0, 300) } : {}) });
    } catch (e) {
      return back({ oauth: "error", message: (e as Error).message.slice(0, 300) });
    }
  });
  app.post("/api/mcp/:id/oauth/disconnect", async (c) => {
    const id = idParam(c);
    await deleteOAuthSecrets(id);
    const [row] = await getDb().update(schema.mcpConnections).set({ oauth: { enabled: false } }).where(eq(schema.mcpConnections.id, id)).returning();
    if (!row) throw new HttpError(404, "Not found");
    clearMCPToolCache();
    return json(c, publicRow(row));
  });
  app.post("/api/mcp/:id/refresh", async (c) => {
    try {
      return json(c, await refreshMcpTools(idParam(c)));
    } catch (e) {
      throw new HttpError(422, (e as Error).message);
    }
  });
  app.put("/api/mcp/:id", async (c) => {
    const b = await body(c, z.object({ enabled: z.boolean().optional(), headers: z.record(z.string()).optional() }));
    const [row] = await getDb().update(schema.mcpConnections).set(b).where(eq(schema.mcpConnections.id, idParam(c))).returning();
    if (!row) throw new HttpError(404, "Not found");
    clearMCPToolCache();
    return json(c, publicRow(row));
  });
  app.delete("/api/mcp/:id", async (c) => {
    await deleteOAuthSecrets(idParam(c));
    await getDb().delete(schema.mcpConnections).where(eq(schema.mcpConnections.id, idParam(c)));
    clearMCPToolCache();
    return c.json({ ok: true });
  });

  // ---------- MCP server toolboxes (subsets of tools for external clients) ----------
  app.get("/api/mcp-toolboxes", async (c) => {
    const rows = await getDb().select().from(schema.mcpServerToolboxes);
    return json(c, rows.map(({ tokenHash, ...r }) => ({ ...r, hasToken: !!tokenHash, path: `/api/mcp-server/toolbox/${r.id}` })));
  });
  const toolNames = new Set(getToolDefinitions().map((t) => t.name));
  const ToolboxBody = z.object({
    name: z.string().min(1).max(120),
    enabled: z.boolean().default(true),
    toolNames: z.array(z.string().refine((n) => toolNames.has(n), "unknown tool")).max(100),
  });
  app.post("/api/mcp-toolboxes", async (c) => {
    const b = await body(c, ToolboxBody);
    const token = randomBytes(32).toString("base64url");
    const [row] = await getDb().insert(schema.mcpServerToolboxes).values({ ...b, tokenHash: hashToken(token) }).returning();
    // The token is shown once.
    return c.json({ id: row!.id, name: row!.name, toolNames: row!.toolNames, token, path: `/api/mcp-server/toolbox/${row!.id}` });
  });
  app.put("/api/mcp-toolboxes/:id", async (c) => {
    const b = await body(c, ToolboxBody.partial());
    const [row] = await getDb().update(schema.mcpServerToolboxes).set(b).where(eq(schema.mcpServerToolboxes.id, idParam(c))).returning();
    if (!row) throw new HttpError(404, "Not found");
    return c.json({ ok: true });
  });
  app.post("/api/mcp-toolboxes/:id/token", async (c) => {
    const token = randomBytes(32).toString("base64url");
    const rows = await getDb().update(schema.mcpServerToolboxes).set({ tokenHash: hashToken(token) }).where(eq(schema.mcpServerToolboxes.id, idParam(c))).returning();
    if (!rows.length) throw new HttpError(404, "Not found");
    return c.json({ token });
  });
  app.delete("/api/mcp-toolboxes/:id", async (c) => {
    await getDb().delete(schema.mcpServerToolboxes).where(eq(schema.mcpServerToolboxes.id, idParam(c)));
    return c.json({ ok: true });
  });
  const mcpContext = async (): Promise<ToolContext> => {
    const settings = await loadSettings();
    return {
      policy: policyFor(settings ? { permission: settings.permission, mode: settings.permissionMode } : null),
      emitApproval: async (toolName, input) => (await requestApproval({ toolName, input })) === "approved",
    };
  };
  app.route("/api/mcp-server/toolbox/:toolbox", createMCPServer({
    makeContext: mcpContext,
    resolveTools: async (c) => {
      const id = c.req.param("toolbox");
      if (!id || !uuid.safeParse(id).success) return [];
      const [row] = await getDb().select().from(schema.mcpServerToolboxes).where(eq(schema.mcpServerToolboxes.id, id));
      return row?.enabled ? (row.toolNames as string[]) : [];
    },
  }));

  // OrbitMind's own tools as an MCP server (owner-authenticated). Gated
  // calls land in the approvals inbox like agent calls do.
  app.route("/api/mcp-server", createMCPServer({
    makeContext: async (): Promise<ToolContext> => {
      const settings = await loadSettings();
      return {
        policy: policyFor(settings ? { permission: settings.permission, mode: settings.permissionMode } : null),
        emitApproval: async (toolName, input) => (await requestApproval({ toolName, input })) === "approved",
      };
    },
  }));

  // ---------- agents / console ----------
  app.get("/api/agents", async (c) => {
    const rows = await getDb().select().from(schema.agents);
    return json(c, rows.map(({ a2aTokenHash, ...r }) => ({ ...r, a2aEnabled: !!a2aTokenHash })));
  });
  /** Expose an agent to other agents over A2A (new token each time; shown once). */
  app.post("/api/agents/:id/a2a", async (c) => {
    const token = randomBytes(32).toString("base64url");
    const rows = await getDb().update(schema.agents).set({ a2aTokenHash: hashToken(token) }).where(eq(schema.agents.id, idParam(c))).returning();
    if (!rows.length) throw new HttpError(404, "Not found");
    return c.json({ token, path: `/api/a2a/${rows[0]!.id}` });
  });
  app.delete("/api/agents/:id/a2a", async (c) => {
    await getDb().update(schema.agents).set({ a2aTokenHash: null }).where(eq(schema.agents.id, idParam(c)));
    return c.json({ ok: true });
  });
  app.route("/api/a2a", createA2AServer());
  app.post("/api/agents", async (c) => {
    const b = await body(c, AgentCreate);
    const [row] = await getDb().insert(schema.agents).values({ ...b, projectId: b.projectId ?? null }).returning();
    { const { a2aTokenHash, ...r } = row!; return json(c, { ...r, a2aEnabled: !!a2aTokenHash }); }
  });
  app.put("/api/agents/:id", async (c) => {
    const b = await body(c, AgentCreate.partial());
    const [row] = await getDb().update(schema.agents).set(b as never).where(eq(schema.agents.id, idParam(c))).returning();
    if (!row) throw new HttpError(404, "Not found");
    { const { a2aTokenHash, ...r } = row; return json(c, { ...r, a2aEnabled: !!a2aTokenHash }); }
  });
  app.get("/api/tasks", async (c) => json(c, await getDb().select().from(schema.tasks).orderBy(desc(schema.tasks.createdAt))));
  app.post("/api/tasks", async (c) => {
    const b = await body(c, z.object({
      agentId: uuid,
      title: z.string().min(1).max(200),
      prompt: z.string().min(1).max(50_000),
      priority: z.enum(["low", "normal", "high"]).default("normal"),
      dependsOn: z.array(uuid).max(50).default([]),
      maxConcurrency: z.number().int().min(1).max(20).optional(),
    }));
    const [agent] = await getDb().select().from(schema.agents).where(eq(schema.agents.id, b.agentId));
    if (!agent) throw new HttpError(422, "Unknown agent");
    const [row] = await getDb().insert(schema.tasks).values(b).returning();
    return json(c, row);
  });
  app.post("/api/tasks/:id/cancel", async (c) => {
    const id = idParam(c);
    const rows = await getDb().update(schema.tasks).set({ status: "cancelled", finishedAt: new Date() })
      .where(and(eq(schema.tasks.id, id), eq(schema.tasks.status, "queued"))).returning();
    if (rows.length) return c.json({ ok: true });
    // A running task is aborted here; its runner records it as cancelled.
    if (abortTask(id)) return c.json({ ok: true, aborted: true });
    throw new HttpError(409, "Only queued tasks, or tasks running on this server, can be cancelled");
  });
  app.get("/api/approvals", async (c) => {
    const kind = c.req.query("kind");
    const conversationId = c.req.query("conversationId");
    const conds = [eq(schema.approvals.status, "pending")];
    if (kind) conds.push(eq(schema.approvals.kind, kind));
    if (conversationId && uuid.safeParse(conversationId).success) conds.push(eq(schema.approvals.conversationId, conversationId));
    return json(c, await getDb().select().from(schema.approvals).where(and(...conds)).orderBy(schema.approvals.createdAt));
  });
  app.post("/api/approvals/:id/respond", async (c) => {
    const b = await body(c, z.object({ response: z.unknown() }));
    const raw = JSON.stringify(b.response ?? null);
    if (raw.length > 1_000_000) throw new HttpError(422, "Response too large");
    if (!(await respondInteraction(idParam(c), b.response ?? null))) throw new HttpError(409, "No longer pending");
    return c.json({ ok: true });
  });
  app.post("/api/approvals/:id/answer", async (c) => {
    const b = await body(c, z.object({ decision: z.enum(["approved", "denied"]) }));
    if (!(await answerApproval(idParam(c), b.decision))) throw new HttpError(409, "Approval is no longer pending");
    return c.json({ ok: true });
  });
  app.get("/api/group-chats", async (c) => json(c, await getDb().select().from(schema.groupChats)));
  app.post("/api/group-chats", async (c) => {
    const b = await body(c, z.object({
      name: z.string().min(1).max(200),
      agentIds: z.array(uuid).max(20).default([]),
      mode: z.enum(["round-robin", "moderator", "debate"]).default("round-robin"),
    }));
    const [row] = await getDb().insert(schema.groupChats).values(b).returning();
    return json(c, row);
  });
  app.put("/api/group-chats/:id", async (c) => {
    const b = await body(c, z.object({
      name: z.string().min(1).max(200).optional(),
      agentIds: z.array(uuid).max(20).optional(),
      mode: z.enum(["round-robin", "moderator", "debate"]).optional(),
    }));
    const [row] = await getDb().update(schema.groupChats).set(b).where(eq(schema.groupChats.id, idParam(c))).returning();
    if (!row) throw new HttpError(404, "Not found");
    return json(c, row);
  });
  app.delete("/api/group-chats/:id", async (c) => {
    // Also removes the agents' hidden backing conversations (groupchat.ts).
    await deleteGroupChat(idParam(c));
    return c.json({ ok: true });
  });
  app.get("/api/group-chats/:id/messages", async (c) =>
    json(c, await getDb().select().from(schema.groupChatMessages)
      .where(eq(schema.groupChatMessages.chatId, idParam(c))).orderBy(schema.groupChatMessages.createdAt)));
  app.post("/api/group-chats/:id/messages", async (c) => {
    const id = idParam(c);
    const b = await body(c, z.object({
      content: z.string().min(1).max(100_000),
      maxTurns: z.number().int().min(1).max(12).optional(),
      rounds: z.number().int().min(1).max(5).optional(),
    }));
    return streamSSE(c, async (stream) => {
      const ac = new AbortController();
      stream.onAbort(() => ac.abort());
      const send = (data: unknown) => stream.writeSSE({ data: JSON.stringify(data) }).catch(() => {});
      // Proxies in front (Cloudflare on Pxxl's built-in domains) drop a
      // connection idle for ~100 s; a comment line keeps it open.
      const keepAlive = setInterval(() => { void stream.write(": ping\n\n").catch(() => {}); }, 15_000);
      try {
        await postGroupMessage(id, b.content, { ...b, signal: ac.signal, onEvent: (e) => { void send(e); } });
      } catch (e) {
        await send({ type: "error", message: (e as Error).message });
      } finally {
        clearInterval(keepAlive);
      }
    });
  });

  // ---------- remote A2A agents ----------
  app.get("/api/remote-agents", async (c) => json(c, await getDb().select().from(schema.remoteAgents)));
  app.post("/api/remote-agents", async (c) => {
    const b = await body(c, z.object({
      name: z.string().min(1).max(120).regex(/^[\w .-]+$/),
      url: z.string().url().max(2000),
      keyRef: z.string().max(120).optional(),
      /** An API key / bearer token pasted in the form; stored encrypted, never returned. */
      token: z.string().optional(),
    }));
    const dup = await getDb().select({ id: schema.remoteAgents.id }).from(schema.remoteAgents).where(eq(schema.remoteAgents.name, b.name));
    if (dup.length) throw new HttpError(409, "A remote agent with that name exists");
    const { token, ...bRest } = b;
    if (token?.trim()) bRest.keyRef = await storeTokenFor("a2a", b.name, b.url, token.trim());
    let card: unknown = null;
    try {
      card = await fetchAgentCard(bRest.url, bRest.keyRef);
    } catch (e) {
      throw new HttpError(422, `Could not read the agent card: ${(e as Error).message}`);
    }
    const [row] = await getDb().insert(schema.remoteAgents).values({ ...bRest, keyRef: bRest.keyRef || null, card }).returning();
    return json(c, row);
  });
  app.post("/api/remote-agents/:id/refresh", async (c) => {
    const id = idParam(c);
    const [row] = await getDb().select().from(schema.remoteAgents).where(eq(schema.remoteAgents.id, id));
    if (!row) throw new HttpError(404, "Not found");
    const card = await fetchAgentCard(row.url, row.keyRef);
    const [updated] = await getDb().update(schema.remoteAgents).set({ card }).where(eq(schema.remoteAgents.id, id)).returning();
    return json(c, updated);
  });
  app.put("/api/remote-agents/:id", async (c) => {
    const b = await body(c, z.object({ enabled: z.boolean().optional(), keyRef: z.string().max(120).nullable().optional() }));
    const [row] = await getDb().update(schema.remoteAgents).set(b).where(eq(schema.remoteAgents.id, idParam(c))).returning();
    if (!row) throw new HttpError(404, "Not found");
    return json(c, row);
  });
  app.delete("/api/remote-agents/:id", async (c) => {
    await getDb().delete(schema.remoteAgents).where(eq(schema.remoteAgents.id, idParam(c)));
    return c.json({ ok: true });
  });

  // ---------- audit log ----------
  app.get("/api/audit", async (c) =>
    json(c, await getDb().select().from(schema.auditLogs).orderBy(desc(schema.auditLogs.createdAt)).limit(200)));

  // ---------- provider tests (Settings → Test) ----------
  // List the models a chat provider offers, so the owner can tick which to enable.
  app.post("/api/providers/models", async (c) => {
    const b = await body(c, z.object({
      id: z.string().max(64).optional(),
      baseUrl: z.string().url().or(z.literal("")).optional(),
      apiKey: z.string().optional(),
    }));
    const settings = await loadSettings();
    const saved = settings?.models.find((p) => p.id && p.id === b.id);
    const type = providerApiType({ id: b.id ?? "", baseUrl: b.baseUrl });
    const defaults = { openai: "https://api.openai.com/v1", anthropic: "https://api.anthropic.com/v1", gemini: "https://generativelanguage.googleapis.com/v1beta" };
    const base = (b.baseUrl || defaults[type]).replace(/\/+$/, "");
    // A key typed for this request may go to the base URL typed with it.
    // The saved key is only released when the requested base URL's host is
    // on the secret's domain allowlist (keyFor returns "" on mismatch), so
    // pointing a saved provider at another host never leaks its key there.
    const key = b.apiKey?.trim() || (saved?.keyRef ? await keyFor(saved.keyRef, base) : "");
    try {
      let ids: string[];
      // Context windows the provider reports for its models, by id.
      const contexts: Record<string, number> = {};
      if (type === "anthropic") {
        const r = await providerFetch("Anthropic", `${base}/models?limit=1000`, { headers: { "x-api-key": key, "anthropic-version": "2023-06-01" }, timeoutMs: 20_000 }) as { data?: Array<Record<string, unknown> & { id: string }> };
        ids = (r.data ?? []).map((m) => m.id);
        for (const m of r.data ?? []) { const n = reportedContext(m); if (n) contexts[m.id] = n; }
      } else if (type === "gemini") {
        const r = await providerFetch("Gemini", `${base}/models?pageSize=1000&key=${encodeURIComponent(key)}`, { timeoutMs: 20_000 }) as { models?: Array<{ name: string; supportedGenerationMethods?: string[]; inputTokenLimit?: number }> };
        const list = (r.models ?? []).filter((m) => m.supportedGenerationMethods?.includes("generateContent") ?? true);
        ids = list.map((m) => m.name.replace(/^models\//, ""));
        for (const m of list) if (typeof m.inputTokenLimit === "number" && m.inputTokenLimit >= 1024) contexts[m.name.replace(/^models\//, "")] = Math.floor(m.inputTokenLimit);
      } else {
        const r = await providerFetch("Provider", `${base}/models`, { headers: key ? { authorization: `Bearer ${key}` } : {}, timeoutMs: 20_000 }) as { data?: Array<Record<string, unknown>>; models?: Array<Record<string, unknown>> };
        const list = r.data ?? r.models ?? [];
        ids = [];
        for (const m of list) {
          const id = (typeof m.id === "string" && m.id) || (typeof m.name === "string" && m.name) || "";
          if (!id) continue;
          ids.push(id);
          const n = reportedContext(m);
          if (n) contexts[id] = n;
        }
      }
      return c.json({ ok: true, models: [...new Set(ids)].sort(), contexts });
    } catch (e) {
      return c.json({ ok: false, error: (e as Error).message.replace(key || "\u0000", "***") }, 200);
    }
  });

  app.post("/api/providers/test", async (c) => {
    const b = await body(c, z.object({ kind: z.enum(["search", "embedding", "rerank"]) }));
    const settings = await loadSettings();
    const started = Date.now();
    try {
      if (b.kind === "search") {
        const r = await searchWeb(settings?.search, "OpenAI", 3);
        if (!r.length) return c.json({ ok: false, ms: Date.now() - started, error: "The search provider returned no results." });
        return c.json({ ok: true, ms: Date.now() - started, sample: r.slice(0, 3) });
      }
      if (b.kind === "embedding") {
        const r = await embed(["hello world"], "query", settings);
        return c.json({ ok: true, ms: Date.now() - started, provider: r.provider, model: r.model, dimensions: r.vectors[0]?.length ?? 0 });
      }
      const cfg = rerankConfigFrom(settings?.rerank);
      if (!cfg) return c.json({ ok: false, error: "No rerank provider configured" });
      const r = await rerankDocuments({ query: "capital of France", documents: ["Berlin is in Germany.", "Paris is the capital of France."], config: cfg });
      return c.json({ ok: true, ms: Date.now() - started, sample: r });
    } catch (e) {
      return c.json({ ok: false, ms: Date.now() - started, error: (e as Error).message });
    }
  });

  // ---------- schedules ----------
  app.get("/api/schedules", async (c) => json(c, await getDb().select().from(schema.schedules)));
  app.post("/api/schedules", async (c) => {
    const b = await body(c, ScheduleCreate);
    let nextRun: Date | null;
    try {
      nextRun = computeNextRun({ type: b.type, spec: b.spec, timezone: b.timezone });
    } catch (e) {
      throw new HttpError(422, (e as Error).message);
    }
    if (b.type === "once" && nextRun && nextRun.getTime() < Date.now() - 60_000) {
      throw new HttpError(422, "That time is in the past");
    }
    const [row] = await getDb().insert(schema.schedules).values({ ...b, task: b.task ?? null, nextRun }).returning();
    return json(c, row);
  });
  app.put("/api/schedules/:id", async (c) => {
    const id = idParam(c);
    const b = await body(c, z.object({ enabled: z.boolean() }));
    const [cur] = await getDb().select().from(schema.schedules).where(eq(schema.schedules.id, id));
    if (!cur) throw new HttpError(404, "Not found");
    // Re-enabling recomputes the next run from now.
    const nextRun = b.enabled ? computeNextRun({ type: cur.type as never, spec: cur.spec, timezone: cur.timezone }) : cur.nextRun;
    const [row] = await getDb().update(schema.schedules).set({ enabled: b.enabled, nextRun }).where(eq(schema.schedules.id, id)).returning();
    return json(c, row);
  });
  app.delete("/api/schedules/:id", async (c) => {
    await getDb().delete(schema.schedules).where(eq(schema.schedules.id, idParam(c)));
    return c.json({ ok: true });
  });
  app.post("/api/scheduler/tick", async (c) => {
    // Serverless pings wait for the tasks they start; Node mode doesn't.
    const ran = await schedulerTick({ awaitTasks: c.req.query("wait") === "1" });
    return c.json({ ok: true, ran });
  });

  // ---------- usage ----------
  app.get("/api/usage", async (c) => {
    const [summary, caps] = await Promise.all([
      getUsageSummary(c.req.query("month")),
      checkSpendCaps(),
    ]);
    return c.json({ summary, caps });
  });

  // ---------- vault ----------
  app.get("/api/vault", async (c) => json(c, await listSecrets()));
  app.post("/api/vault", async (c) => {
    const b = await body(c, z.object({
      name: z.string().min(1).max(120).regex(/^[\w.-]+$/),
      value: z.string().min(1),
      allowedDomains: z.array(z.string().min(1).max(253)).min(1, "Bind the secret to at least one domain").max(50),
    }));
    await createSecret(b.name, b.value, b.allowedDomains);
    await getDb().insert(schema.auditLogs).values({ action: "vault.create", detail: { name: b.name, allowedDomains: b.allowedDomains } });
    return c.json({ ok: true });
  });
  app.delete("/api/vault/:id", async (c) => {
    const id = idParam(c);
    await deleteSecret(id);
    await getDb().insert(schema.auditLogs).values({ action: "vault.delete", detail: { id } });
    return c.json({ ok: true });
  });

  // ---------- backup ----------
  app.get("/api/backups", async (c) => json(c, await listBackups()));
  app.post("/api/backups", async (c) => json(c, await createBackup()));
  app.post("/api/backups/restore", async (c) => {
    const b = await body(c, z.object({ storageKey: z.string().min(1).max(512) }));
    const restored = await restoreBackup(b.storageKey);
    // The restore replaced settings/skills/MCP rows wholesale.
    invalidateSettingsCache();
    invalidateSkillsCache();
    clearMCPToolCache();
    return json(c, { ok: true, ...restored });
  });

  // ---------- chat (streaming) ----------
  const ChatStream = z.object({
    conversationId: uuid,
    prompt: z.string().max(200_000).optional(),
    /** Attach point in the message tree (edit = sibling of the old message). */
    parentId: uuid.nullable().optional(),
    /** Answer the user message `parentId` again (no new user message). */
    regenerate: z.boolean().optional(),
    agentId: uuid.optional(),
    model: z.string().max(260).optional(),
    providerId: z.string().max(64).optional(),
    /** Omitted: agent setting, then Settings → agent.maxSteps. */
    maxSteps: z.number().int().min(1).max(MAX_STEPS_CAP).optional(),
  }).refine((v) => !v.regenerate || !!v.parentId, { message: "regenerate needs parentId" });

  /** Pipe a live run to an SSE response until it ends or the client leaves. */
  const followRun = (c: Context, run: LiveRun, prefix: unknown[], abortOnLeave: boolean) =>
    streamSSE(c, async (stream) => {
      let queue = Promise.resolve();
      const send = (data: unknown) => {
        queue = queue.then(() => stream.writeSSE({ data: JSON.stringify(data) })).catch(() => {});
        return queue;
      };
      let finish!: () => void;
      const ended = new Promise<void>((r) => { finish = r; });
      const listener = (e: unknown) => { if ((e as { type?: string }).type === "end") finish(); else void send(e); };
      // Snapshot and subscribe in the same tick so no event falls in between.
      for (const e of [...prefix, ...snapshot(run)]) void send(e);
      run.listeners.add(listener);
      stream.onAbort(() => {
        run.listeners.delete(listener);
        // Closing the tab only detaches, unless the owner turned that off.
        if (abortOnLeave) run.controller.abort();
        finish();
      });
      const keepAlive = setInterval(() => { void stream.write(": ping\n\n").catch(() => {}); }, 15_000);
      try {
        await Promise.race([ended, run.done]);
      } finally {
        clearInterval(keepAlive);
        run.listeners.delete(listener);
        await queue;
      }
    });

  /** Server-Sent Events: start, step, text/reasoning deltas, tool_call,
   *  tool_result, interaction (approval / question / python job), usage,
   *  message, done | error. The run belongs to the server: disconnecting
   *  detaches (re-attach with GET /api/chat/stream/:id) unless Settings →
   *  agent.continueOnDisconnect is off; POST /api/chat/stop/:id aborts it. */
  app.post("/api/chat/stream", async (c) => {
    const b = await body(c, ChatStream);
    // Independent checks in parallel (settings usually from cache): they
    // used to stack three sequential round trips before the run started.
    const [[conv], remote, settings] = await Promise.all([
      getDb().select({ id: schema.conversations.id }).from(schema.conversations).where(eq(schema.conversations.id, b.conversationId)),
      getRun(b.conversationId) ? Promise.resolve(true) : remoteRunning(b.conversationId),
      loadSettings(),
    ]);
    if (!conv) throw new HttpError(404, "Conversation not found");
    if (remote) throw new HttpError(409, "This conversation is already running. Stop it or wait for it to finish.");
    const { runAgentTurn, agentLimits } = await import("./agent");
    const keepGoing = agentLimits(settings).continueOnDisconnect;
    const run = await startRun(b.conversationId, async (signal, emit) => {
      await runAgentTurn({
        conversationId: b.conversationId,
        userInput: b.regenerate ? undefined : b.prompt,
        parentId: b.parentId,
        regenerate: b.regenerate,
        agentId: b.agentId,
        model: b.model,
        providerId: b.providerId,
        maxSteps: b.maxSteps,
        kind: "chat",
        signal,
        onEvent: emit,
      });
    });
    if (!run) throw new HttpError(409, "This conversation is already running.");
    return followRun(c, run, [], !keepGoing);
  });

  /** Runs in progress (the chat list shows them; a reopened chat re-attaches). */
  app.get("/api/chat/active", async (c) => c.json(await activeRuns()));

  /** Re-attach to a run in progress: replays the step being worked on, then
   *  follows live. Ends at once with {type:"idle"} when nothing is running. */
  app.get("/api/chat/stream/:id", async (c) => {
    const id = idParam(c);
    const run = getRun(id);
    if (!run) {
      // Owned by another instance: follow it through the database.
      if (await remoteRunning(id)) {
        return streamSSE(c, async (stream) => {
          const ac = new AbortController();
          stream.onAbort(() => ac.abort());
          const send = (e: unknown) => stream.writeSSE({ data: JSON.stringify(e) }).catch(() => {});
          await send({ type: "attached", remote: true });
          const keepAlive = setInterval(() => { void stream.write(": ping\n\n").catch(() => {}); }, 15_000);
          try {
            await followRemote(id, send, ac.signal);
          } finally {
            clearInterval(keepAlive);
          }
          await send({ type: "remote_end" });
        });
      }
      return streamSSE(c, async (stream) => { await stream.writeSSE({ data: JSON.stringify({ type: "idle" }) }); });
    }
    return followRun(c, run, [{ type: "attached", startedAt: run.startedAt }], false);
  });

  app.post("/api/chat/stop/:id", async (c) => c.json({ ok: await stopRun(idParam(c)) }));

  // ---------- chat run (non-streaming agent loop entry) ----------
  app.post("/api/chat/run", async (c) => {
    const b = await body(c, z.object({
      conversationId: uuid,
      prompt: z.string().max(200_000).optional(),
      parentId: uuid.nullable().optional(),
      regenerate: z.boolean().optional(),
      agentId: uuid.optional(),
      model: z.string().max(260).optional(),
      providerId: z.string().max(64).optional(),
      maxSteps: z.number().int().min(1).max(MAX_STEPS_CAP).optional(),
      // Direct tool invocation (no LLM). Permission comes from the
      // conversation/project/global policy, never from the request.
      tool: z.string().max(80).optional(),
      input: z.record(z.unknown()).optional(),
    }));
    const db = getDb();
    const [conv] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, b.conversationId));
    if (!conv) throw new HttpError(404, "Conversation not found");
    // One run per conversation, on any instance. Both paths below claim
    // the conversation through startRun (an atomic insert/takeover on
    // agent_runs) rather than check-then-act: a bare "is it running?"
    // check races a run starting on another instance between the check
    // and the tool call.

    if (b.tool) {
      // The agent layer counts here exactly as in an agent turn: the
      // agent named in the request, else the conversation's agent, adds
      // its permission mode and its tool whitelist.
      const agentId = b.agentId ?? conv.agentId ?? undefined;
      const [agent] = agentId ? await db.select().from(schema.agents).where(eq(schema.agents.id, agentId)) : [];
      if (agentId && !agent) throw new HttpError(404, "Agent not found");
      if (agent && !agent.enabled) throw new HttpError(403, "Agent is disabled");
      if (agent && !toolAllowedForAgent(agent.tools, b.tool)) {
        throw new HttpError(403, `Tool "${b.tool}" is not in agent "${agent.name}"'s allowed tools.`);
      }
      const [project] = conv.projectId ? await db.select().from(schema.projects).where(eq(schema.projects.id, conv.projectId)) : [];
      const settings = await loadSettings();
      let toolResult: Awaited<ReturnType<typeof runTool>> | undefined;
      let toolFailure: Error | undefined;
      const toolRun = await startRun(b.conversationId, async (signal) => {
        const ctx: ToolContext = {
          policy: policyFor(
            { permission: conv.permission, mode: Object.keys((conv.permission as object) ?? {}).length ? null : conv.permissionMode },
            agent ? { mode: agent.permissionMode } : null,
            project ? { permission: project.permission, mode: project.defaultPermissionMode } : null,
            settings ? { permission: settings.permission, mode: settings.permissionMode } : null,
          ),
          projectId: conv.projectId,
          conversationId: conv.id,
          agentId: agent?.id ?? null,
          signal: AbortSignal.any([signal, c.req.raw.signal]),
          emitApproval: async (toolName, input) =>
            (await requestApproval({ toolName, input, conversationId: conv.id, agentId: agent?.id ?? null, timeoutMs: 5 * 60_000, signal: AbortSignal.any([signal, c.req.raw.signal]) })) === "approved",
        };
        try {
          toolResult = await runTool(b.tool!, b.input ?? {}, ctx);
        } catch (e) {
          toolFailure = e as Error;
          throw e;
        }
      });
      if (!toolRun) {
        throw new HttpError(409, "This conversation is already running. Stop it or wait for it to finish.");
      }
      await toolRun.done;
      if (toolFailure) throw toolFailure;
      return json(c, toolResult);
    }

    const { runAgentTurn } = await import("./agent");
    // Claim the conversation through startRun (the streaming endpoint's
    // mechanism) so this run is visible, stoppable and exclusive across
    // instances, then wait for it here and answer with its result.
    let result: Awaited<ReturnType<typeof runAgentTurn>> | undefined;
    let failure: Error | undefined;
    const run = await startRun(b.conversationId, async (signal, emit) => {
      try {
        result = await runAgentTurn({
          conversationId: b.conversationId,
          userInput: b.regenerate ? undefined : b.prompt,
          parentId: b.parentId,
          regenerate: b.regenerate,
          agentId: b.agentId,
          model: b.model,
          providerId: b.providerId,
          maxSteps: b.maxSteps,
          kind: "chat",
          // Stop endpoint or client disconnect, whichever comes first
          // (disconnect aborted this endpoint before startRun too).
          signal: AbortSignal.any([signal, c.req.raw.signal]),
          onEvent: emit,
        });
      } catch (e) {
        failure = e as Error;
        throw e;
      }
    });
    if (!run) throw new HttpError(409, "This conversation is already running.");
    await run.done;
    if (failure) {
      // Model/provider/config errors are actionable for the owner.
      return c.json({ error: failure.message }, 502);
    }
    return json(c, result);
  });

  // ---------- static frontend (single-container mode) ----------
  const webDist = process.env.WEB_DIST_PATH ? path.resolve(process.env.WEB_DIST_PATH) : null;
  if (webDist) {
    const types: Record<string, string> = {
      ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css",
      ".svg": "image/svg+xml", ".png": "image/png", ".json": "application/json",
      ".webmanifest": "application/manifest+json", ".mjs": "text/javascript", ".ico": "image/x-icon",
      ".woff2": "font/woff2", ".woff": "font/woff", ".wasm": "application/wasm", ".ttf": "font/ttf",
    };
    app.get("*", async (c) => {
      const url = new URL(c.req.url);
      if (url.pathname.startsWith("/api")) return c.json({ error: "Not found" }, 404);
      let rel: string;
      try { rel = decodeURIComponent(url.pathname); } catch { return c.notFound(); }
      const file = path.resolve(webDist, "." + (rel === "/" ? "/index.html" : rel));
      const inside = path.relative(webDist, file);
      if (inside.startsWith("..") || path.isAbsolute(inside)) return c.notFound();
      try {
        const data = await readFile(file);
        const immutable = rel.startsWith("/assets/");
        const headers: Record<string, string> = {
          "content-type": types[path.extname(file)] ?? "application/octet-stream",
          "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
        };
        if (/^\/assets\/python\.worker-[\w-]+\.js$/.test(rel)) {
          // Pyodide (in its own worker, no DOM) is loaded from the CDN and
          // compiles its runtime with eval.
          headers["content-security-policy"] = [
            "default-src 'self'",
            "script-src 'self' https://cdn.jsdelivr.net 'unsafe-eval' 'wasm-unsafe-eval'",
            "connect-src 'self' https://cdn.jsdelivr.net https://pypi.org https://files.pythonhosted.org",
          ].join("; ");
        }
        return c.body(data, 200, headers);
      } catch {
        if (path.extname(rel)) return c.notFound(); // missing asset: real 404
        const index = await readFile(path.join(webDist, "index.html")).catch(() => null);
        return index ? c.body(index, 200, { "content-type": types[".html"]!, "cache-control": "no-cache" }) : c.notFound();
      }
    });
  }

  app.notFound((c) => c.json({ error: "Not found" }, 404));
  app.onError((err, c) => {
    if (err instanceof HttpError) return c.json({ error: err.message }, err.status);
    const status = (err as { status?: unknown }).status;
    if (typeof status === "number" && status >= 400 && status < 500) {
      return c.json({ error: err.message }, status as 400);
    }
    console.error("[orbitmind] error:", err);
    // Don't leak internals (SQL, stack details) to the client.
    return c.json({ error: "Internal error" }, 500);
  });

  return app;
}

// Re-exports so serverless wrappers can import everything from dist/app.js.
export { runMigrations } from "./db/migrate";
export { schedulerTick } from "./scheduler";
