import { getTableColumns, getTableName, eq } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { getDb, withTransaction, runRaw, type Db } from "./db/client";
import { putObject, getObject } from "./storage";
import * as schema from "./db/schema";

/**
 * One-click full backup / restore. Every table is dumped to one JSON object
 * in Neon Object Storage. pgvector / tsvector columns are not in the Drizzle
 * schema, so after restore they are rebuilt (vectors are re-derived from the
 * text-serialized `embedding` copies; `fts` is a generated column).
 *
 * Restore order respects foreign keys; on node-postgres it runs in one
 * transaction, and on every driver a safety backup is taken first.
 *
 * Note: vault secrets are restored as ciphertext and only decrypt with the
 * same ENCRYPTION_KEY that created them.
 */

export const BACKUP_FORMAT_VERSION = 2;

// Parents before children (restore order); deletion runs in reverse.
const TABLES: Array<[string, PgTable]> = [
  ["settings", schema.settingsTable],
  ["projects", schema.projects],
  ["conversations", schema.conversations],
  ["messages", schema.messages],
  ["files", schema.files],
  ["file_versions", schema.fileVersions],
  ["kb_documents", schema.kbDocuments],
  ["kb_chunks", schema.kbChunks],
  ["memories", schema.memories],
  ["skills", schema.skillsTable],
  ["mcp_connections", schema.mcpConnections],
  ["mcp_server_toolboxes", schema.mcpServerToolboxes],
  ["agents", schema.agents],
  ["tasks", schema.tasks],
  ["group_chats", schema.groupChats],
  ["group_chat_messages", schema.groupChatMessages],
  ["approvals", schema.approvals],
  ["schedules", schema.schedules],
  ["usage_records", schema.usageRecords],
  ["secrets", schema.secretsTable],
  ["audit_logs", schema.auditLogs],
  ["remote_agents", schema.remoteAgents],
];

// Sanity: keys must match the real SQL table names.
for (const [name, table] of TABLES) {
  if (getTableName(table) !== name) throw new Error(`backup table map mismatch: ${name} ≠ ${getTableName(table)}`);
}

export async function createBackup(): Promise<{ key: string; size: number }> {
  const db = getDb();
  const dump: Record<string, unknown> = {
    version: BACKUP_FORMAT_VERSION,
    exportedAt: new Date().toISOString(),
  };
  for (const [name, table] of TABLES) {
    dump[name] = await db.select().from(table);
  }
  const json = JSON.stringify(dump);
  const key = `backups/orbitmind-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
  const bytes = new TextEncoder().encode(json);
  await putObject(key, bytes, "application/json");
  await db.insert(schema.backups).values({ storageKey: key, size: bytes.length });
  return { key, size: bytes.length };
}

export async function listBackups(): Promise<Array<{ key: string; size: number; createdAt: number }>> {
  const rows = await getDb().select().from(schema.backups);
  return rows
    .map((r) => ({ key: r.storageKey, size: r.size, createdAt: new Date(r.createdAt).getTime() }))
    .sort((a, b) => b.createdAt - a.createdAt);
}

/** JSON turns Dates into strings; convert them back for timestamp columns. */
function reviveRow(table: PgTable, row: Record<string, unknown>): Record<string, unknown> {
  const cols = getTableColumns(table);
  const out: Record<string, unknown> = {};
  for (const [key, col] of Object.entries(cols)) {
    if (!(key in row)) continue;
    const v = row[key];
    out[key] = col.columnType === "PgTimestamp" && typeof v === "string" ? new Date(v) : v;
  }
  return out;
}

async function insertChunked(tx: Db, table: PgTable, rows: Record<string, unknown>[]): Promise<void> {
  const size = 200;
  for (let i = 0; i < rows.length; i += size) {
    await tx.insert(table).values(rows.slice(i, i + size) as never);
  }
}

export async function restoreBackup(storageKey: string): Promise<{ safetyBackup: string }> {
  const db = getDb();
  // Only restore backups this instance recorded (no arbitrary object keys).
  const known = await db.select().from(schema.backups).where(eq(schema.backups.storageKey, storageKey));
  if (!known.length || !storageKey.startsWith("backups/")) throw Object.assign(new Error("Unknown backup"), { status: 404 });

  const dump = JSON.parse(new TextDecoder().decode(await getObject(storageKey))) as Record<string, unknown>;
  const version = Number(dump.version ?? 1);
  if (version > BACKUP_FORMAT_VERSION) {
    throw Object.assign(new Error(`Backup format v${version} is newer than this server supports`), { status: 422 });
  }
  if (!Array.isArray(dump.settings) || dump.settings.length === 0) {
    throw Object.assign(new Error("Backup has no settings row; refusing to restore (it would lock you out)."), { status: 422 });
  }

  const safety = await createBackup();

  await withTransaction(async (tx) => {
    for (const [, table] of [...TABLES].reverse()) await tx.delete(table);
    for (const [name, table] of TABLES) {
      const rows = dump[name];
      if (!Array.isArray(rows) || rows.length === 0) continue;
      await insertChunked(tx, table, rows.map((r) => reviveRow(table, r as Record<string, unknown>)));
    }
  });

  // Rebuild pgvector columns from their text copies.
  await runRaw(`UPDATE kb_chunks SET embedding_vector = embedding::vector, embedding_dim = vector_dims(embedding::vector)
                WHERE embedding LIKE '[%' AND embedding <> '[]'`);
  await runRaw(`UPDATE memories SET embedding_vector = embedding::vector, embedding_dim = vector_dims(embedding::vector)
                WHERE embedding LIKE '[%' AND embedding <> '[]'`);

  await db.insert(schema.auditLogs).values({ action: "backup.restore", detail: { storageKey, safetyBackup: safety.key } });
  return { safetyBackup: safety.key };
}
