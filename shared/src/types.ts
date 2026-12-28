// OrbitMind shared domain types (used by both server and web).

import type { PermissionMode, PermissionPolicy } from "./permissions";

// ---------- Core entity ids ----------
export type ID = string;

export type ModelKind = "chat" | "embedding";

/**
 * Provider identifier for a model backend. This is intentionally an open
 * string (not a closed union): the server's adapter registry is extensible,
 * so any provider can be added without changing the shared type.
 */
export type ProviderId = string;

export interface ModelProviderConfig {
  id: ProviderId;
  label: string;
  kind?: ModelKind;
  /** API format: "openai" (incl. any OpenAI-compatible server), "anthropic" or
   *  "gemini". Defaults to the provider id when it names one, else openai. */
  type?: "openai" | "anthropic" | "gemini";
  baseUrl?: string;
  /** Models offered by this provider; the first is its default. */
  models?: string[];
  defaultModel?: string;
  embeddingModel?: string;
  /** Write-only: a new API key, stored encrypted in the vault on save. */
  apiKey?: string;
  /** Read-only: whether a key is stored for this provider. */
  hasKey?: boolean;
  // For keyless providers this is not needed; for others it references a secret.
  keyRef?: string;
  enabled: boolean;
  /** Optional pricing in USD per 1M tokens, used for usage cost + spend caps. */
  pricing?: { input: number; output: number };
  /** Default context window in tokens for this provider's models (empty = a
   *  built-in guess from the model name, see contextWindowFor). */
  contextWindow?: number;
  /** Per-model context windows in tokens, by model id. Filled from the
   *  provider's model list when it reports one, or typed by the owner; wins
   *  over contextWindow. */
  modelContext?: Record<string, number>;
}

/** Sampling / reasoning parameters. Any level (Settings, project, agent,
 *  conversation) may set some of them; the most specific one wins per field.
 *  A parameter a provider or model does not take is simply not sent. */
export interface GenerationParams {
  temperature?: number;
  topP?: number;
  /** o-series / GPT-5 / OpenAI-compatible reasoning models; Gemini thinking level. */
  reasoningEffort?: "minimal" | "low" | "medium" | "high";
  /** Extended thinking budget in tokens (Anthropic, Gemini 2.5). 0 = off. */
  thinkingBudget?: number;
}

/** Context window for a model id, in tokens: the per-model value, else the
 *  provider's default, else a best-effort guess from the model name. */
export function contextWindowFor(model: string, configured?: number, perModel?: Record<string, number>): number {
  const own = perModel?.[model];
  if (own && own > 0) return own;
  if (configured && configured > 0) return configured;
  return guessContextWindow(model);
}

/** Best-effort context window from a model id alone, in tokens. */
export function guessContextWindow(model: string): number {
  const m = model.toLowerCase().replace(/^.*\//, "");
  const table: Array<[RegExp, number]> = [
    [/grok-4-(fast|1-fast)|grok-4\.1-fast/, 2_000_000],
    [/llama-?4-scout/, 10_000_000],
    [/llama-?4-maverick/, 1_048_576],
    [/gemini-(1\.5|2|3)/, 1_048_576],
    [/gpt-4\.1/, 1_047_576],
    [/qwen.*(long|turbo-latest|plus-latest|flash)|qwen3-coder-plus|qwen-plus-2025/, 1_000_000],
    [/minimax-(m1|text-01)/, 1_000_000],
    [/gpt-5/, 400_000],
    [/qwen3-max|qwen3-coder|qwen3-(next|vl|235b-a22b-(instruct|thinking)-2507)/, 262_144],
    [/grok-4|grok-code/, 256_000],
    [/kimi-k2|moonshot.*256k/, 256_000],
    [/minimax-m2/, 204_800],
    [/glm-4\.[5-9]v?|glm-5/, 200_000],
    [/claude/, 200_000],
    [/^o\d/, 200_000],
    [/gpt-4o|gpt-4-turbo/, 128_000],
    [/qwen/, 131_072],
    [/deepseek/, 128_000],
    [/glm-4-plus/, 128_000],
    [/llama-?3\.[1-3]|llama-?4/, 128_000],
    [/mistral-large|mixtral|codestral/, 128_000],
    [/gpt-3\.5/, 16_385],
  ];
  for (const [re, n] of table) if (re.test(m)) return n;
  return 128_000;
}

// ---------- Auth ----------
export interface OwnerAuth {
  // never contains the password; only PBKDF2-derived params (hex)
  iterations: number;
  salt: string;
  hash: string;
}

// ---------- Types ----------
export interface MessageContentPart {
  type: "text" | "image" | "file";
  text?: string;
  mime?: string;
  url?: string;
}

export interface ToolCallCard {
  name: string;
  input: Record<string, unknown>;
  output?: string;
  status: "running" | "done" | "error";
  startMs?: number;
  endMs?: number;
}

export type MessageRole = "user" | "assistant" | "system" | "tool";

export interface Message {
  id: ID;
  conversationId: ID;
  parentId: ID | null;
  branchRootId: ID; // id of the branch's root message
  role: MessageRole;
  content: string;
  parts?: MessageContentPart[];
  // reasoning / hidden chain-of-thought
  reasoning?: string;
  hidden?: boolean; // when collapsed
  toolCalls?: ToolCallCard[];
  model?: string;
  provider?: string;
  usage?: { inputTokens: number; outputTokens: number; cost: number };
  createdAt: number;
  authorAgentId?: ID | null;
}

export interface Conversation {
  id: ID;
  title: string;
  projectId: ID | null;
  agentId?: ID | null;
  createdAt: number;
  updatedAt: number;
  archived: boolean;
  model: string;
  permissionMode?: PermissionMode; // legacy
  permission?: PermissionPolicy; // active policy
  // ordered message ids (branch tree stored via parentId)
  rootMessageIds: ID[];
}

export interface Project {
  id: ID;
  name: string;
  instructions: string; // system prompt
  defaultModel: string;
  defaultPermissionMode?: PermissionMode; // legacy
  permission?: PermissionPolicy;
  filesRoot?: string;
  /** Per-project knowledge-base override: when set, its enabled/global/topK
   *  win over the global Settings kb values for chats in this project. */
  kbConfig?: KBConfig;
  createdAt: number;
}

// ---------- Files ----------
export interface FileMeta {
  id: ID;
  projectId: ID | null;
  name: string;
  mime: string;
  size: number;
  version: number;
  storageKey: string;
  originalStorageKey: string;
  createdAt: number;
  updatedAt: number;
  versions: FileVersionInfo[];
}

export interface FileVersionInfo {
  version: number;
  storageKey: string;
  size: number;
  createdAt: number;
}

// ---------- Knowledge base ----------
export interface KBConfig {
  enabled: boolean;
  /** Include global (project-less) documents in search. false = inside a
   *  project, only that project's own documents are searched. */
  global: boolean;
  topK: number;
  useReranker?: boolean;
  rerankerProvider?: "jina" | "cohere" | "voyage";
  rerankerModel?: string;
  /** Vault secret name holding the reranker API key. */
  rerankerKeyRef?: string;
  chunkSize?: number;
  chunkOverlap?: number;
}

export interface KBDocument {
  id: ID;
  projectId: ID | null;
  filename: string;
  mime: string;
  size: number;
  chunkCount: number;
  createdAt: number;
}

export interface KBChunk {
  id: ID;
  documentId: ID;
  projectId: ID | null;
  content: string;
  embedding: number[]; // vector
  bigrams: string[];
  createdAt: number;
}

export interface KBSearchResult {
  chunkId: ID;
  documentId: ID;
  content: string;
  score: number; // RRF-combined
  vectorScore?: number;
  textScore?: number;
  rerankScore?: number;
}

// ---------- Memory ----------
export type MemoryScope = "global" | "project" | "conversation";

export interface MemoryEntry {
  id: ID;
  scope: MemoryScope;
  projectId: ID | null;
  conversationId: ID | null;
  content: string;
  embedding: number[];
  createdAt: number;
  updatedAt: number;
}

export interface MemoryRecall {
  entryId: ID;
  content: string;
  scope: MemoryScope;
  score: number;
}

// ---------- Skills ----------
export interface SkillMeta {
  name: string;
  description: string;
  files: string[]; // relative paths
  content?: string; // SKILL.md
}

// ---------- MCP ----------
// stdio is intentionally not included: OrbitMind runs on cloud platforms
// where a subprocess transport is not viable. SSE and Streamable HTTP are
// the two mainstream transports for cloud-hosted MCP.
export type MCPTransport = "http" | "sse";

export interface MCPConnection {
  id: ID;
  name: string;
  transport: MCPTransport;
  url?: string;
  command?: string; // for stdio
  args?: string[];
  env?: Record<string, string>;
  headers?: Record<string, string>;
  oauth?: { enabled: boolean; accessTokenRef?: string };
  enabled: boolean;
  tools: string[]; // remote tool names
}

/** A registered MCP server toolbox owned by OrbitMind (exposed to clients). */
export interface MCPServerToolbox {
  id: ID;
  name: string;
  enabled: boolean;
  toolNames: string[];
}

// ---------- Agents / console ----------
export interface Agent {
  id: ID;
  name: string;
  description: string;
  projectId: ID | null;
  model: string;
  systemPrompt?: string;
  tools: string[];
  enabled: boolean;
}

export type TaskStatus = "queued" | "running" | "done" | "failed" | "cancelled";
export type TaskPriority = "low" | "normal" | "high";

export interface Task {
  id: ID;
  agentId: ID;
  title: string;
  prompt: string;
  status: TaskStatus;
  priority: TaskPriority;
  dependsOn: ID[];
  maxConcurrency?: number;
  result?: string;
  createdAt: number;
}

export interface GroupChat {
  id: ID;
  name: string;
  agentIds: ID[];
  mode: "round-robin" | "moderator" | "debate";
  createdAt: number;
}

export interface ApprovalRequest {
  id: ID;
  agentId: ID | null;
  conversationId?: ID | null;
  toolName: string;
  input: Record<string, unknown>;
  status: "pending" | "approved" | "denied";
}

// ---------- Scheduling ----------
export type ScheduleType = "once" | "interval" | "daily" | "weekly" | "cron";
export interface Schedule {
  id: ID;
  name: string;
  type: ScheduleType;
  // raw spec
  spec: string;
  timezone: string; // IANA
  task?: { agentId: ID; prompt: string };
  enabled: boolean;
  lastRun?: number;
  nextRun?: number;
}

// ---------- Usage ----------
export interface UsageRecord {
  id: ID;
  date: string; // YYYY-MM-DD
  conversationId?: ID;
  projectId?: ID;
  kind: "llm" | "embedding";
  provider?: string;
  model?: string;
  inputTokens: number;
  outputTokens: number;
  cost: number;
}

export interface SpendCap {
  daily: number;
  monthly: number;
  warningPct?: number;
}

// ---------- Vault ----------
export interface SecretEntry {
  id: ID;
  name: string;
  allowedDomains: string[];
  createdAt: number;
  // ciphertext lives only in DB; never returned to client
}

// ---------- Backup ----------
export interface BackupManifest {
  version: number;
  createdAt: number;
  tables: string[];
}

// ---------- Pluggable service providers ----------
/**
 * A fully custom HTTP integration. `{{var}}` placeholders are substituted in
 * url, header values and body (body values are JSON-encoded). Response paths
 * use dots, `[n]` and `[*]`, e.g. `data[*].embedding` or `results`.
 */
export interface CustomHttpConfig {
  method?: "GET" | "POST";
  url: string;
  headers?: Record<string, string>;
  /** JSON body template (string). Omit for GET. */
  body?: string;
  /** Path to the result array / value in the JSON response. */
  resultPath: string;
  /** Field names inside each result item (search / rerank). */
  fields?: Record<string, string>;
}

export type SearchProviderId =
  | "duckduckgo" | "searxng" | "tavily" | "serper" | "google" | "exa" | "jina" | "custom";
export interface SearchConfig {
  provider: SearchProviderId;
  baseUrl?: string;
  keyRef?: string;
  /** Google Programmable Search engine id (cx). */
  engineId?: string;
  custom?: CustomHttpConfig;
}

export type EmbeddingProviderId =
  | "auto" | "hash" | "openai" | "gemini" | "cohere" | "voyage" | "jina" | "custom";
export interface EmbeddingConfig {
  provider: EmbeddingProviderId;
  baseUrl?: string;
  model?: string;
  keyRef?: string;
  /** Requested output dimension, for models that support it. */
  dimensions?: number;
  custom?: CustomHttpConfig;
}

export type RerankProviderId = "none" | "jina" | "cohere" | "voyage" | "cross-encoder" | "custom";
export interface RerankConfig {
  provider: RerankProviderId;
  baseUrl?: string;
  model?: string;
  keyRef?: string;
  custom?: CustomHttpConfig;
}

export type ImageProviderId = "none" | "openai" | "custom";
export interface ImageConfig {
  provider: ImageProviderId;
  baseUrl?: string;
  model?: string;
  keyRef?: string;
  size?: string;
  custom?: CustomHttpConfig;
}

// ---------- Agent loop limits ----------
export interface AgentLimits {
  /** Steps (model calls) per chat turn. */
  maxSteps?: number;
  /** Steps per console/scheduled/A2A task run. */
  taskMaxSteps?: number;
  /** Default steps for a subagent. */
  subagentMaxSteps?: number;
  /** Output token limit per model call. */
  maxOutputTokens?: number;
  /** Rough context budget in characters; older tool output is trimmed past it. */
  contextChars?: number;
  /** Messages of earlier history loaded per turn (the rest is summarized). */
  historyMessages?: number;
  /** Retries for rate limits / 5xx / network errors per model call. */
  llmRetries?: number;
  /** Keep a chat run going when the browser tab disconnects. */
  continueOnDisconnect?: boolean;
  /** Compact (summarize) the transcript once it reaches this share of the
   *  model's context window. 0.5–0.98. */
  compactAt?: number;
  /** Default sampling / reasoning parameters. */
  generation?: GenerationParams;
  /** Standing rules added to every agent's system prompt. */
  rules?: string;
}

export const AGENT_DEFAULTS: Required<AgentLimits> = {
  maxSteps: 50,
  taskMaxSteps: 100,
  subagentMaxSteps: 20,
  maxOutputTokens: 8192,
  /** 0 = derived from the model's context window. */
  contextChars: 0,
  historyMessages: 200,
  llmRetries: 3,
  continueOnDisconnect: true,
  compactAt: 0.9,
  generation: {},
  rules: "",
};

/** Upper bound for any step budget. */
export const MAX_STEPS_CAP = 1000;

// ---------- Settings ----------
export interface Settings {
  /** Server-only: never returned by the API. */
  ownerAuth?: OwnerAuth;
  models: ModelProviderConfig[];
  defaultModel: string;
  permissionMode?: PermissionMode; // legacy
  permission?: PermissionPolicy;
  kb: KBConfig;
  memory: {
    enabled: boolean; topK: number; autoExtract: boolean; autoSummarize: boolean;
    /** Where auto-extracted facts go: "auto" = the project when the chat is
     *  in one, else global. */
    extractScope?: "auto" | "global" | "project";
  };
  spendCap: SpendCap;
  /** Agent loop limits; every field optional, see AGENT_DEFAULTS. */
  agent?: AgentLimits;
  /** Deleted files wait in the trash this many days (0 = delete at once). */
  files?: { trashDays?: number };
  /** UI language code (e.g. "en"). Resolved against the i18n registry at
   *  startup; unknown codes fall back to English. Only "en" ships today. */
  locale: string;
  search?: SearchConfig;
  embedding?: EmbeddingConfig;
  rerank?: RerankConfig;
  image?: ImageConfig;
}
