import { runRaw } from "./client";

/**
 * Embedded migrations, run on startup so the single container bootstraps a
 * fresh database with no separate migrate step.
 *
 * Each migration is a list of single statements (the Neon HTTP driver runs
 * one statement per request). Every statement is idempotent, and a migration
 * is recorded only after all its statements succeed.
 */

export const VECTOR_INDEX_DIMS = [384, 768, 1024, 1536] as const;

const MIGRATIONS: Array<{ id: string; statements: string[] }> = [
  {
    id: "0000_base_tables",
    statements: [
      `CREATE TABLE IF NOT EXISTS settings (
        id text PRIMARY KEY DEFAULT 'singleton',
        data jsonb NOT NULL,
        updated_at timestamptz NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS projects (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        name text NOT NULL,
        instructions text NOT NULL DEFAULT '',
        default_model text NOT NULL DEFAULT '',
        default_permission_mode text NOT NULL DEFAULT 'auto',
        permission jsonb NOT NULL DEFAULT '{}',
        files_root text,
        kb_config jsonb,
        created_at timestamptz NOT NULL DEFAULT now()
      )`,
      `CREATE TABLE IF NOT EXISTS conversations (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        title text NOT NULL,
        project_id uuid,
        agent_id uuid,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        archived boolean NOT NULL DEFAULT false,
        model text NOT NULL DEFAULT '',
        permission_mode text NOT NULL DEFAULT 'auto',
        permission jsonb NOT NULL DEFAULT '{}',
        root_message_ids jsonb NOT NULL DEFAULT '[]'
      )`,
      `CREATE TABLE IF NOT EXISTS messages (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        parent_id uuid,
        branch_root_id uuid NOT NULL,
        role text NOT NULL,
        content text NOT NULL DEFAULT '',
        parts jsonb NOT NULL DEFAULT '[]',
        reasoning text,
        hidden boolean NOT NULL DEFAULT false,
        tool_calls jsonb NOT NULL DEFAULT '[]',
        model text,
        provider text,
        usage jsonb,
        created_at timestamptz NOT NULL DEFAULT now(),
        author_agent_id uuid
      )`,
      `CREATE INDEX IF NOT EXISTS messages_conversation_idx ON messages (conversation_id, created_at)`,
      `CREATE INDEX IF NOT EXISTS messages_parent_idx ON messages (parent_id)`,
      `CREATE TABLE IF NOT EXISTS files (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        project_id uuid,
        name text NOT NULL,
        mime text NOT NULL DEFAULT 'application/octet-stream',
        size integer NOT NULL DEFAULT 0,
        version integer NOT NULL DEFAULT 1,
        storage_key text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted boolean NOT NULL DEFAULT false,
        source text NOT NULL DEFAULT 'object'
      )`,
      `CREATE TABLE IF NOT EXISTS file_versions (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        file_id uuid NOT NULL REFERENCES files(id) ON DELETE CASCADE,
        version integer NOT NULL,
        storage_key text NOT NULL,
        size integer NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      )`,
      `CREATE TABLE IF NOT EXISTS kb_documents (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        project_id uuid,
        filename text NOT NULL,
        mime text NOT NULL,
        size integer NOT NULL,
        chunk_count integer NOT NULL DEFAULT 0,
        created_at timestamptz NOT NULL DEFAULT now()
      )`,
      `CREATE TABLE IF NOT EXISTS kb_chunks (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        document_id uuid NOT NULL REFERENCES kb_documents(id) ON DELETE CASCADE,
        project_id uuid,
        content text NOT NULL,
        embedding text NOT NULL,
        bigrams text[] NOT NULL DEFAULT '{}',
        embedding_dim integer,
        created_at timestamptz NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS kb_chunks_project_idx ON kb_chunks (project_id)`,
      `CREATE INDEX IF NOT EXISTS kb_chunks_doc_idx ON kb_chunks (document_id)`,
      `CREATE TABLE IF NOT EXISTS memories (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        scope text NOT NULL,
        project_id uuid,
        conversation_id uuid,
        content text NOT NULL,
        embedding text NOT NULL,
        embedding_dim integer,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS memories_scope_idx ON memories (scope)`,
      `CREATE TABLE IF NOT EXISTS skills (
        name text PRIMARY KEY,
        data jsonb NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now()
      )`,
      `CREATE TABLE IF NOT EXISTS mcp_connections (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        name text NOT NULL,
        transport text NOT NULL DEFAULT 'http',
        url text NOT NULL,
        command text,
        args jsonb NOT NULL DEFAULT '[]',
        env jsonb NOT NULL DEFAULT '{}',
        headers jsonb NOT NULL DEFAULT '{}',
        oauth jsonb NOT NULL DEFAULT '{}',
        enabled boolean NOT NULL DEFAULT true,
        tools jsonb NOT NULL DEFAULT '[]'
      )`,
      `CREATE TABLE IF NOT EXISTS agents (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        name text NOT NULL,
        description text NOT NULL DEFAULT '',
        project_id uuid,
        model text NOT NULL DEFAULT '',
        system_prompt text,
        tools jsonb NOT NULL DEFAULT '[]',
        enabled boolean NOT NULL DEFAULT true
      )`,
      `CREATE TABLE IF NOT EXISTS tasks (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        agent_id uuid NOT NULL,
        title text NOT NULL,
        prompt text NOT NULL,
        status text NOT NULL DEFAULT 'queued',
        priority text NOT NULL DEFAULT 'normal',
        depends_on jsonb NOT NULL DEFAULT '[]',
        max_concurrency integer,
        result text,
        conversation_id uuid,
        created_at timestamptz NOT NULL DEFAULT now(),
        started_at timestamptz,
        finished_at timestamptz
      )`,
      `CREATE TABLE IF NOT EXISTS group_chats (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        name text NOT NULL,
        agent_ids jsonb NOT NULL DEFAULT '[]',
        mode text NOT NULL DEFAULT 'round-robin'
      )`,
      `CREATE TABLE IF NOT EXISTS group_chat_messages (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        chat_id uuid NOT NULL REFERENCES group_chats(id) ON DELETE CASCADE,
        author_id uuid,
        content text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      )`,
      `CREATE TABLE IF NOT EXISTS approvals (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        agent_id uuid,
        conversation_id uuid,
        tool_name text NOT NULL,
        input jsonb NOT NULL DEFAULT '{}',
        status text NOT NULL DEFAULT 'pending',
        created_at timestamptz NOT NULL DEFAULT now(),
        resolved_at timestamptz
      )`,
      `CREATE TABLE IF NOT EXISTS schedules (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        name text NOT NULL,
        type text NOT NULL,
        spec text NOT NULL,
        timezone text NOT NULL DEFAULT 'UTC',
        task jsonb,
        enabled boolean NOT NULL DEFAULT true,
        last_run timestamptz,
        next_run timestamptz
      )`,
      `CREATE TABLE IF NOT EXISTS usage_records (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        date text NOT NULL,
        conversation_id uuid,
        project_id uuid,
        kind text NOT NULL,
        provider text,
        model text,
        input_tokens integer NOT NULL DEFAULT 0,
        output_tokens integer NOT NULL DEFAULT 0,
        cost real NOT NULL DEFAULT 0
      )`,
      `CREATE INDEX IF NOT EXISTS usage_records_date_idx ON usage_records (date)`,
      `CREATE TABLE IF NOT EXISTS secrets (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        name text NOT NULL UNIQUE,
        allowed_domains jsonb NOT NULL DEFAULT '[]',
        ciphertext text NOT NULL,
        iv text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      )`,
      `CREATE TABLE IF NOT EXISTS audit_logs (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        action text NOT NULL,
        detail jsonb,
        created_at timestamptz NOT NULL DEFAULT now()
      )`,
      `CREATE TABLE IF NOT EXISTS backups (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        created_at timestamptz NOT NULL DEFAULT now(),
        storage_key text NOT NULL,
        size integer NOT NULL DEFAULT 0
      )`,
    ],
  },
  {
    id: "0001_vector_extensions",
    statements: [`CREATE EXTENSION IF NOT EXISTS vector`, `CREATE EXTENSION IF NOT EXISTS pg_trgm`],
  },
  {
    id: "0002_chunks_vector_column",
    statements: [`ALTER TABLE kb_chunks ADD COLUMN IF NOT EXISTS embedding_vector vector`],
  },
  {
    id: "0003_chunks_tsvector_column",
    statements: [
      `ALTER TABLE kb_chunks ADD COLUMN IF NOT EXISTS fts tsvector GENERATED ALWAYS AS (
        to_tsvector('simple', coalesce(content,''))
      ) STORED`,
    ],
  },
  { id: "0004_hnsw_index", statements: [] }, // superseded by 0010 (per-dimension indexes)
  {
    id: "0005_tsvector_index",
    statements: [`CREATE INDEX IF NOT EXISTS kb_chunks_fts_idx ON kb_chunks USING gin (fts)`],
  },
  {
    id: "0006_memories_vector_column",
    statements: [`ALTER TABLE memories ADD COLUMN IF NOT EXISTS embedding_vector vector`],
  },
  {
    id: "0007_mcp_server_toolboxes",
    statements: [
      `CREATE TABLE IF NOT EXISTS mcp_server_toolboxes (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        name text NOT NULL,
        enabled boolean NOT NULL DEFAULT true,
        tool_names jsonb NOT NULL DEFAULT '[]'
      )`,
    ],
  },
  {
    id: "0008_project_permission_column",
    statements: [`ALTER TABLE projects ADD COLUMN IF NOT EXISTS permission jsonb NOT NULL DEFAULT '{}'`],
  },
  {
    id: "0009_conversation_permission_column",
    statements: [`ALTER TABLE conversations ADD COLUMN IF NOT EXISTS permission jsonb NOT NULL DEFAULT '{}'`],
  },
  {
    // Embeddings of any dimension: untyped vector column + recorded dim +
    // one partial HNSW expression index per common dimension.
    id: "0010_flexible_vector_dims",
    statements: [
      `DROP INDEX IF EXISTS kb_chunks_hnsw_idx`,
      `ALTER TABLE kb_chunks ALTER COLUMN embedding_vector TYPE vector`,
      `ALTER TABLE kb_chunks ADD COLUMN IF NOT EXISTS embedding_dim integer`,
      `UPDATE kb_chunks SET embedding_dim = vector_dims(embedding_vector) WHERE embedding_vector IS NOT NULL AND embedding_dim IS NULL`,
      `ALTER TABLE memories ALTER COLUMN embedding_vector TYPE vector`,
      `ALTER TABLE memories ADD COLUMN IF NOT EXISTS embedding_dim integer`,
      `UPDATE memories SET embedding_dim = vector_dims(embedding_vector) WHERE embedding_vector IS NOT NULL AND embedding_dim IS NULL`,
      ...VECTOR_INDEX_DIMS.map(
        (d) => `CREATE INDEX IF NOT EXISTS kb_chunks_hnsw_${d}_idx ON kb_chunks
          USING hnsw ((embedding_vector::vector(${d})) vector_cosine_ops)
          WITH (m = 16, ef_construction = 64) WHERE embedding_dim = ${d}`,
      ),
    ],
  },
  {
    // Bring databases created by older builds in line with schema.ts.
    id: "0011_schema_alignment",
    statements: [
      `UPDATE projects SET permission = '{}' WHERE permission IS NULL`,
      `ALTER TABLE projects ALTER COLUMN permission SET DEFAULT '{}'`,
      `ALTER TABLE projects ALTER COLUMN permission SET NOT NULL`,
      `UPDATE conversations SET permission = '{}' WHERE permission IS NULL`,
      `ALTER TABLE conversations ALTER COLUMN permission SET DEFAULT '{}'`,
      `ALTER TABLE conversations ALTER COLUMN permission SET NOT NULL`,
      `ALTER TABLE agents ALTER COLUMN project_id DROP NOT NULL`,
      `ALTER TABLE agents ALTER COLUMN model SET DEFAULT ''`,
      `ALTER TABLE tasks ADD COLUMN IF NOT EXISTS conversation_id uuid`,
      `ALTER TABLE tasks ADD COLUMN IF NOT EXISTS started_at timestamptz`,
      `ALTER TABLE tasks ADD COLUMN IF NOT EXISTS finished_at timestamptz`,
      `ALTER TABLE approvals ADD COLUMN IF NOT EXISTS conversation_id uuid`,
      `ALTER TABLE approvals ADD COLUMN IF NOT EXISTS resolved_at timestamptz`,
      `ALTER TABLE files ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'object'`,
      `CREATE INDEX IF NOT EXISTS schedules_due_idx ON schedules (enabled, next_run)`,
      `CREATE INDEX IF NOT EXISTS tasks_status_idx ON tasks (status)`,
      `CREATE INDEX IF NOT EXISTS approvals_status_idx ON approvals (status)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS files_local_name_idx ON files (name) WHERE source = 'local'`,
    ],
  },
  {
    id: "0012_streaming_branches_interactions",
    statements: [
      `ALTER TABLE conversations ADD COLUMN IF NOT EXISTS active_leaf_id uuid`,
      `ALTER TABLE conversations ADD COLUMN IF NOT EXISTS summary text`,
      `ALTER TABLE conversations ADD COLUMN IF NOT EXISTS summary_upto timestamptz`,
      `ALTER TABLE approvals ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'approval'`,
      `ALTER TABLE approvals ADD COLUMN IF NOT EXISTS payload jsonb`,
      `ALTER TABLE approvals ADD COLUMN IF NOT EXISTS response jsonb`,
      `ALTER TABLE group_chat_messages ADD COLUMN IF NOT EXISTS author_name text`,
      `ALTER TABLE mcp_server_toolboxes ADD COLUMN IF NOT EXISTS token_hash text`,
      `CREATE TABLE IF NOT EXISTS remote_agents (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        name text NOT NULL,
        url text NOT NULL,
        key_ref text,
        card jsonb,
        enabled boolean NOT NULL DEFAULT true,
        created_at timestamptz NOT NULL DEFAULT now()
      )`,
    ],
  },
  {
    id: "0013_a2a_inbound",
    statements: [`ALTER TABLE agents ADD COLUMN IF NOT EXISTS a2a_token_hash text`],
  },
  {
    // Permission levels: every level can inherit, agents get their own mode
    // and step budget, and the column defaults match the API ("inherit").
    id: "0014_permission_inherit_agent_limits",
    statements: [
      `ALTER TABLE agents ADD COLUMN IF NOT EXISTS permission_mode text NOT NULL DEFAULT 'inherit'`,
      `ALTER TABLE agents ADD COLUMN IF NOT EXISTS max_steps integer`,
      `ALTER TABLE conversations ALTER COLUMN permission_mode SET DEFAULT 'inherit'`,
      `ALTER TABLE projects ALTER COLUMN default_permission_mode SET DEFAULT 'inherit'`,
    ],
  },
  {
    // Generation parameters per level, and run coordination across instances.
    id: "0015_generation_params_agent_runs",
    statements: [
      `ALTER TABLE conversations ADD COLUMN IF NOT EXISTS generation jsonb NOT NULL DEFAULT '{}'::jsonb`,
      `ALTER TABLE projects ADD COLUMN IF NOT EXISTS generation jsonb NOT NULL DEFAULT '{}'::jsonb`,
      `ALTER TABLE agents ADD COLUMN IF NOT EXISTS generation jsonb NOT NULL DEFAULT '{}'::jsonb`,
      `CREATE TABLE IF NOT EXISTS agent_runs (
        conversation_id uuid PRIMARY KEY,
        instance_id text NOT NULL,
        started_at timestamptz NOT NULL DEFAULT now(),
        heartbeat_at timestamptz NOT NULL DEFAULT now(),
        stop_requested boolean NOT NULL DEFAULT false
      )`,
    ],
  },
  {
    // Every project has its own folder: projects/<name>-<id8>, like new ones.
    id: "0016_project_folders",
    statements: [
      `UPDATE projects SET files_root = 'projects/' ||
         COALESCE(NULLIF(trim(both '-' from left(regexp_replace(lower(name), '[^a-z0-9]+', '-', 'g'), 40)), '') || '-', '') ||
         left(replace(id::text, '-', ''), 8)
       WHERE files_root IS NULL OR trim(files_root) = ''`,
    ],
  },
  {
    // Trash: files deleted before now start their retention today.
    id: "0017_file_trash",
    statements: [
      `ALTER TABLE files ADD COLUMN IF NOT EXISTS deleted_at timestamptz`,
      `UPDATE files SET deleted_at = now() WHERE deleted AND deleted_at IS NULL`,
      `CREATE INDEX IF NOT EXISTS files_trash_idx ON files (deleted_at) WHERE deleted`,
      `CREATE INDEX IF NOT EXISTS files_project_idx ON files (project_id, deleted)`,
    ],
  },
  {
    // The same path in two projects is two files (the old index was on name
    // alone, so the second project's file was silently not recorded).
    id: "0018_files_unique_per_project",
    statements: [
      `DROP INDEX IF EXISTS files_local_name_idx`,
      `CREATE UNIQUE INDEX IF NOT EXISTS files_local_scope_name_idx ON files (COALESCE(project_id, '00000000-0000-0000-0000-000000000000'::uuid), name) WHERE source = 'local'`,
      `CREATE INDEX IF NOT EXISTS file_versions_file_idx ON file_versions (file_id, version)`,
    ],
  },
  {
    // Audit fixes: task heartbeat for stale-run detection, persisted
    // per-conversation todos, and the two indexes the list/search queries
    // were missing (conversation recency, keyword-arm bigram overlap).
    id: "0019_audit_fixes",
    statements: [
      `ALTER TABLE tasks ADD COLUMN IF NOT EXISTS heartbeat_at timestamptz`,
      `CREATE TABLE IF NOT EXISTS todos (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        conversation_id uuid NOT NULL UNIQUE,
        items jsonb NOT NULL DEFAULT '[]'::jsonb,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS conversations_updated_idx ON conversations (updated_at)`,
      `CREATE INDEX IF NOT EXISTS kb_chunks_bigrams_idx ON kb_chunks USING gin (bigrams)`,
    ],
  },
  {
    // Per-project MCP selection, stored as the servers switched off so a
    // newly added server is on everywhere until a project unticks it.
    id: "0020_project_mcp_selection",
    statements: [
      `ALTER TABLE projects ADD COLUMN IF NOT EXISTS mcp_disabled jsonb NOT NULL DEFAULT '[]'::jsonb`,
    ],
  },
];

export const MIGRATION_IDS = MIGRATIONS.map((m) => m.id);

export async function runMigrations(url?: string): Promise<void> {
  await runRaw(
    `CREATE TABLE IF NOT EXISTS _orbitmind_migrations (
       id text PRIMARY KEY,
       applied_at timestamptz NOT NULL DEFAULT now()
     )`,
    [],
    url,
  );
  const applied = new Set(
    ((await runRaw(`SELECT id FROM _orbitmind_migrations`, [], url)) as Array<{ id: string }>).map((r) => r.id),
  );
  for (const m of MIGRATIONS) {
    if (applied.has(m.id)) continue;
    for (const stmt of m.statements) {
      try {
        await runRaw(stmt, [], url);
      } catch (e) {
        throw new Error(`Migration ${m.id} failed on:\n${stmt.trim().slice(0, 200)}\n→ ${(e as Error).message}`);
      }
    }
    await runRaw(`INSERT INTO _orbitmind_migrations (id) VALUES ($1) ON CONFLICT DO NOTHING`, [m.id], url);
  }
}
