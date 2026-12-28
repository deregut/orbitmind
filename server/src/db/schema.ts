import {
  pgTable,
  text,
  integer,
  boolean,
  real,
  timestamp,
  jsonb,
  primaryKey,
  uuid,
  index,
  varchar,
} from "drizzle-orm/pg-core";

export const settingsTable = pgTable("settings", {
  id: text("id").primaryKey().default("singleton"),
  data: jsonb("data").notNull(), // serialized Settings
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
});

export const conversations = pgTable("conversations", {
  id: uuid("id").primaryKey().defaultRandom(),
  title: text("title").notNull(),
  projectId: uuid("project_id"),
  agentId: uuid("agent_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  archived: boolean("archived").notNull().default(false),
  model: text("model").notNull(),
  permissionMode: text("permission_mode").notNull().default("inherit"),
  permission: jsonb("permission").notNull().default({}),
  rootMessageIds: jsonb("root_message_ids").notNull().default([]),
  /** Leaf of the branch currently shown / continued. */
  activeLeafId: uuid("active_leaf_id"),
  /** Rolling summary of messages older than the history window. */
  summary: text("summary"),
  summaryUpto: timestamp("summary_upto", { withTimezone: true }),
  /** Sampling / reasoning parameters for this conversation (GenerationParams). */
  generation: jsonb("generation").notNull().default({}),
}, (t) => [
  index("conversations_updated_idx").on(t.updatedAt),
]);

export const messages = pgTable("messages", {
  id: uuid("id").primaryKey().defaultRandom(),
  conversationId: uuid("conversation_id").notNull().references(() => conversations.id, { onDelete: "cascade" }),
  parentId: uuid("parent_id"),
  branchRootId: uuid("branch_root_id").notNull(),
  role: text("role").notNull(),
  content: text("content").notNull().default(""),
  parts: jsonb("parts").notNull().default([]),
  reasoning: text("reasoning"),
  hidden: boolean("hidden").notNull().default(false),
  toolCalls: jsonb("tool_calls").notNull().default([]),
  model: text("model"),
  provider: text("provider"),
  usage: jsonb("usage"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  authorAgentId: uuid("author_agent_id"),
}, (t) => [
  index("messages_conversation_idx").on(t.conversationId),
  index("messages_parent_idx").on(t.parentId),
]);

export const projects = pgTable("projects", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  instructions: text("instructions").notNull().default(""),
  defaultModel: text("default_model").notNull(),
  defaultPermissionMode: text("default_permission_mode").notNull().default("inherit"),
  permission: jsonb("permission").notNull().default({}),
  filesRoot: text("files_root"),
  kbConfig: jsonb("kb_config"),
  /** Sampling / reasoning parameters for the project's chats (GenerationParams). */
  generation: jsonb("generation").notNull().default({}),
  /** MCP connection ids switched off for this project; every other enabled server stays on. */
  mcpDisabled: jsonb("mcp_disabled").$type<string[]>().notNull().default([]),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

// Files & version history. Each overwrite/delete pushes a version record.
export const files = pgTable("files", {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: uuid("project_id"),
  name: text("name").notNull(),
  mime: text("mime").notNull().default("application/octet-stream"),
  size: integer("size").notNull().default(0),
  version: integer("version").notNull().default(1),
  storageKey: text("storage_key").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  deleted: boolean("deleted").notNull().default(false),
  /** When the file went to the trash; purged after Settings → files.trashDays. */
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
  /** "object" = Neon Object Storage key, "local" = workspace-relative path. */
  source: text("source").notNull().default("object"),
});

export const fileVersions = pgTable("file_versions", {
  id: uuid("id").primaryKey().defaultRandom(),
  fileId: uuid("file_id").notNull().references(() => files.id, { onDelete: "cascade" }),
  version: integer("version").notNull(),
  storageKey: text("storage_key").notNull(),
  size: integer("size").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const kbDocuments = pgTable("kb_documents", {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: uuid("project_id"),
  filename: text("filename").notNull(),
  mime: text("mime").notNull(),
  size: integer("size").notNull(),
  chunkCount: integer("chunk_count").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const kbChunks = pgTable("kb_chunks", {
  id: uuid("id").primaryKey().defaultRandom(),
  documentId: uuid("document_id").notNull().references(() => kbDocuments.id, { onDelete: "cascade" }),
  projectId: uuid("project_id"),
  content: text("content").notNull(),
  // pgvector column (extension created in migration). vector() via raw SQL.
  embedding: text("embedding").notNull(), // stored as "[0.1,0.2,...]"
  bigrams: text("bigrams").array().notNull().default([]),
  /** Dimension of embedding_vector (pgvector column, untyped, added in SQL). */
  embeddingDim: integer("embedding_dim"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index("kb_chunks_project_idx").on(t.projectId),
  index("kb_chunks_doc_idx").on(t.documentId),
  index("kb_chunks_bigrams_idx").using("gin", t.bigrams),
]);

export type MemoryScope = "global" | "project" | "conversation";
export const memories = pgTable("memories", {
  id: uuid("id").primaryKey().defaultRandom(),
  scope: text("scope").notNull(),
  projectId: uuid("project_id"),
  conversationId: uuid("conversation_id"),
  content: text("content").notNull(),
  embedding: text("embedding").notNull(),
  embeddingDim: integer("embedding_dim"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index("memories_scope_idx").on(t.scope),
]);

export const skillsTable = pgTable("skills", {
  name: text("name").primaryKey(),
  data: jsonb("data").notNull(), // SkillMeta
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const mcpConnections = pgTable("mcp_connections", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  transport: text("transport").notNull().default("http"),
  url: text("url").notNull(),
  command: text("command"),
  args: jsonb("args").notNull().default([]),
  env: jsonb("env").notNull().default({}),
  headers: jsonb("headers").notNull().default({}),
  oauth: jsonb("oauth").notNull().default({}),
  enabled: boolean("enabled").notNull().default(true),
  tools: jsonb("tools").notNull().default([]),
});

/** MCP server toolboxes: OrbitMind's own tools exposed to external MCP clients. */
export const mcpServerToolboxes = pgTable("mcp_server_toolboxes", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  enabled: boolean("enabled").notNull().default(true),
  toolNames: jsonb("tool_names").notNull().default([]),
  /** sha256 of the bearer token external MCP clients use for this toolbox. */
  tokenHash: text("token_hash"),
});

export const agents = pgTable("agents", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  projectId: uuid("project_id"),
  model: text("model").notNull().default(""),
  systemPrompt: text("system_prompt"),
  tools: jsonb("tools").notNull().default([]),
  enabled: boolean("enabled").notNull().default(true),
  /** Permission for this agent's runs; "inherit" = project, then Settings. */
  permissionMode: text("permission_mode").notNull().default("inherit"),
  /** Step budget per run; null = Settings → agent.taskMaxSteps. */
  maxSteps: integer("max_steps"),
  /** Sampling / reasoning parameters for this agent (GenerationParams). */
  generation: jsonb("generation").notNull().default({}),
  /** sha256 of the bearer token other agents use to call this one over A2A (null = not exposed). */
  a2aTokenHash: text("a2a_token_hash"),
});

export const tasks = pgTable("tasks", {
  id: uuid("id").primaryKey().defaultRandom(),
  agentId: uuid("agent_id").notNull(),
  title: text("title").notNull(),
  prompt: text("prompt").notNull(),
  status: text("status").notNull().default("queued"),
  priority: text("priority").notNull().default("normal"),
  dependsOn: jsonb("depends_on").notNull().default([]),
  maxConcurrency: integer("max_concurrency"),
  result: text("result"),
  conversationId: uuid("conversation_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  startedAt: timestamp("started_at", { withTimezone: true }),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
  /** Last sign of life from the worker running this task (null = never). */
  heartbeatAt: timestamp("heartbeat_at", { withTimezone: true }),
});

export const groupChats = pgTable("group_chats", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  agentIds: jsonb("agent_ids").notNull().default([]),
  mode: text("mode").notNull().default("round-robin"),
});

export const groupChatMessages = pgTable("group_chat_messages", {
  id: uuid("id").primaryKey().defaultRandom(),
  chatId: uuid("chat_id").notNull().references(() => groupChats.id, { onDelete: "cascade" }),
  authorId: uuid("author_id"),
  authorName: text("author_name"),
  content: text("content").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const approvals = pgTable("approvals", {
  id: uuid("id").primaryKey().defaultRandom(),
  agentId: uuid("agent_id"),
  conversationId: uuid("conversation_id"),
  /** approval | question | client_exec */
  kind: text("kind").notNull().default("approval"),
  payload: jsonb("payload"),
  response: jsonb("response"),
  toolName: text("tool_name").notNull(),
  input: jsonb("input").notNull().default({}),
  status: text("status").notNull().default("pending"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  resolvedAt: timestamp("resolved_at", { withTimezone: true }),
});

export const schedules = pgTable("schedules", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  type: text("type").notNull(),
  spec: text("spec").notNull(),
  timezone: text("timezone").notNull().default("UTC"),
  task: jsonb("task"),
  enabled: boolean("enabled").notNull().default(true),
  lastRun: timestamp("last_run", { withTimezone: true }),
  nextRun: timestamp("next_run", { withTimezone: true }),
});

export const usageRecords = pgTable("usage_records", {
  id: uuid("id").primaryKey().defaultRandom(),
  date: text("date").notNull(), // YYYY-MM-DD
  conversationId: uuid("conversation_id"),
  projectId: uuid("project_id"),
  kind: text("kind").notNull(),
  provider: text("provider"),
  model: text("model"),
  inputTokens: integer("input_tokens").notNull().default(0),
  outputTokens: integer("output_tokens").notNull().default(0),
  cost: real("cost").notNull().default(0),
}, (t) => [
  index("usage_records_date_idx").on(t.date),
]);

// Secrets vault — ciphertext only.
export const secretsTable = pgTable("secrets", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull().unique(),
  allowedDomains: jsonb("allowed_domains").notNull().default([]),
  ciphertext: text("ciphertext").notNull(),
  iv: text("iv").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const auditLogs = pgTable("audit_logs", {
  id: uuid("id").primaryKey().defaultRandom(),
  action: text("action").notNull(),
  detail: jsonb("detail"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const backups = pgTable("backups", {
  id: uuid("id").primaryKey().defaultRandom(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  storageKey: text("storage_key").notNull(),
  size: integer("size").notNull().default(0),
});

/** Remote agents reachable over the A2A protocol. */
export const remoteAgents = pgTable("remote_agents", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  url: text("url").notNull(),
  keyRef: text("key_ref"),
  card: jsonb("card"),
  enabled: boolean("enabled").notNull().default(true),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/** One row per agent run in progress, shared by every server instance: it
 *  keeps a conversation to one run at a time, tells any instance which runs
 *  are live (heartbeat), and carries a stop request to the instance that
 *  owns the run. */
export const agentRuns = pgTable("agent_runs", {
  conversationId: uuid("conversation_id").primaryKey(),
  instanceId: text("instance_id").notNull(),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
  heartbeatAt: timestamp("heartbeat_at", { withTimezone: true }).notNull().defaultNow(),
  stopRequested: boolean("stop_requested").notNull().default(false),
});

/** The agent's todo list for one conversation (one row per conversation).
 *  `items` is the serialized list; no FK so a restore never fails on a
 *  todo whose conversation row is gone. */
export const todos = pgTable("todos", {
  id: uuid("id").primaryKey().defaultRandom(),
  conversationId: uuid("conversation_id").notNull().unique(),
  items: jsonb("items").notNull().default([]),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
