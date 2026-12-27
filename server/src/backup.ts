import { createHash, randomBytes } from "node:crypto";
import * as fsp from "node:fs/promises";
import * as nodePath from "node:path";
import { getTableColumns, getTableName, eq } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { getDb, runAtomicBatch, runRaw, type BatchQuery } from "./db/client";
import { putObject, getObject, deleteObject, listObjects, assertObjectKey } from "./storage";
import { projectRoot, objectKeyFor, mirrorEnabled } from "./tools/files";
import * as schema from "./db/schema";

/**
 * One-click full backup / restore. Every table is dumped to one JSON object
 * in object storage (or .orbitmind-objects on the workspace volume).
 * pgvector / tsvector columns are not in the Drizzle schema, so after
 * restore they are rebuilt (vectors are re-derived from the text-serialized
 * `embedding` copies; `fts` is a generated column).
 *
 * Format v3 also copies file bodies: every object referenced by a `files`
 * or `file_versions` row is copied to `backups/<stem>/objects/<index>` and
 * recorded in the dump's `objects` manifest, so a restore brings the bytes
 * back, not just the rows pointing at them. Local-source files are read
 * from the workspace (or its object-storage mirror) and restored there.
 * A body that cannot be read at backup time is recorded in the manifest
 * with status "missing" — explicit, never silently dropped. Restoring a
 * v<=2 dump still works; it simply has no bodies to bring back.
 *
 * Restore order: validate the manifest, take a safety backup, write the
 * bodies back, then swap the database contents atomically (one transaction
 * on node-postgres, one Neon batch transaction on the HTTP driver — see
 * runAtomicBatch). Bodies go first so a corrupt/missing backup object
 * aborts before the database is touched; if a body write fails partway,
 * the safety backup holds the previous state. Files/objects that exist
 * now but are not in the backup are left alone (the safety backup covers
 * undoing a restore).
 *
 * Note: vault secrets are restored as ciphertext and only decrypt with the
 * same ENCRYPTION_KEY that created them.
 */

export const BACKUP_FORMAT_VERSION = 3;

// Parents before children (restore order); deletion runs in reverse.
const TABLES: Array<[string, PgTable]> = [
  ["settings", schema.settingsTable],
  ["projects", schema.projects],
  ["conversations", schema.conversations],
  ["todos", schema.todos],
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

// ---------- object manifest (format v3) ----------

export type BackupObjectKind = "object" | "local";

export interface PlannedBackupObject {
  kind: BackupObjectKind;
  /** Original object key (kind "object") or workspace-relative path in the
   *  file's project space (kind "local"). */
  storageKey: string;
  /** Owning project for local files (their path is project-relative);
   *  always null for object files. */
  projectId: string | null;
  /** Where the body copy lives inside this backup. */
  backupKey: string;
}

export interface BackupObjectEntry extends Omit<PlannedBackupObject, "backupKey"> {
  backupKey: string | null;
  size: number | null;
  sha256: string | null;
  status: "stored" | "missing";
  /** Why the body could not be copied (status "missing" only). */
  error?: string;
}

/** Prefix holding a backup's copied bodies, derived from its dump key.
 *  `backups/<stem>.json` → `backups/<stem>/objects/`; null for other keys. */
export function backupObjectsPrefix(backupKey: string): string | null {
  const m = /^backups\/([^/]+)\.json$/.exec(backupKey);
  return m ? `backups/${m[1]}/objects/` : null;
}

interface PlanFileRow { id: string; storageKey: string; source: string; projectId: string | null }
interface PlanVersionRow { fileId: string; storageKey: string }

/**
 * Plan which bodies a backup must copy: every `files` row plus every
 * `file_versions` row (a version inherits its parent file's kind/project),
 * deduplicated so a body referenced twice is copied once. Backup keys are
 * index-based under the objects prefix, so arbitrary storage keys / paths
 * (spaces, unicode, deep nesting) never leak into object-key syntax.
 */
export function planBackupObjects(
  files: PlanFileRow[],
  fileVersions: PlanVersionRow[],
  objectsPrefix: string,
): PlannedBackupObject[] {
  const byId = new Map(files.map((f) => [f.id, f]));
  const planned = new Map<string, PlannedBackupObject>();
  const add = (kind: BackupObjectKind, storageKey: string, projectId: string | null) => {
    const dedupKey = `${kind}\0${projectId ?? ""}\0${storageKey}`;
    if (planned.has(dedupKey)) return;
    planned.set(dedupKey, {
      kind,
      storageKey,
      projectId,
      backupKey: `${objectsPrefix}${String(planned.size).padStart(6, "0")}`,
    });
  };
  for (const f of files) {
    if (f.source === "local") add("local", f.storageKey, f.projectId ?? null);
    else add("object", f.storageKey, null);
  }
  for (const v of fileVersions) {
    const parent = byId.get(v.fileId);
    if (parent?.source === "local") add("local", v.storageKey, parent.projectId ?? null);
    else add("object", v.storageKey, null);
  }
  return [...planned.values()];
}

/**
 * Validate and normalize the `objects` manifest of a dump. v<=2 dumps have
 * no manifest and yield []. A stored entry's backupKey must live under this
 * backup's own objects prefix — a manifest pointing elsewhere is corrupt
 * (or hostile) and aborts the restore before anything is written.
 */
export function parseBackupManifest(dump: Record<string, unknown>, storageKey: string): BackupObjectEntry[] {
  const version = Number(dump.version ?? 1);
  if (version < 3) return [];
  const bad = (why: string) => Object.assign(new Error(`Backup manifest is invalid: ${why}`), { status: 422 });
  if (!Array.isArray(dump.objects)) throw bad("v3 dump has no objects manifest");
  const prefix = backupObjectsPrefix(storageKey);
  if (!prefix) throw bad(`cannot derive objects prefix from ${storageKey}`);
  return dump.objects.map((raw, i) => {
    const e = raw as Partial<BackupObjectEntry> | null;
    if (!e || typeof e !== "object") throw bad(`entry ${i} is not an object`);
    if (e.kind !== "object" && e.kind !== "local") throw bad(`entry ${i} has unknown kind`);
    if (typeof e.storageKey !== "string" || !e.storageKey) throw bad(`entry ${i} has no storageKey`);
    if (e.status !== "stored" && e.status !== "missing") throw bad(`entry ${i} has unknown status`);
    const entry: BackupObjectEntry = {
      kind: e.kind,
      storageKey: e.storageKey,
      projectId: typeof e.projectId === "string" ? e.projectId : null,
      backupKey: typeof e.backupKey === "string" ? e.backupKey : null,
      size: typeof e.size === "number" ? e.size : null,
      sha256: typeof e.sha256 === "string" ? e.sha256 : null,
      status: e.status,
      ...(typeof e.error === "string" ? { error: e.error } : {}),
    };
    if (entry.status === "stored") {
      if (!entry.backupKey || !entry.backupKey.startsWith(prefix)) {
        throw bad(`entry ${i} backupKey is outside this backup's objects prefix`);
      }
      try {
        assertObjectKey(entry.backupKey);
        if (entry.kind === "object") assertObjectKey(entry.storageKey);
      } catch {
        throw bad(`entry ${i} has an invalid object key`);
      }
      if (entry.kind === "local") {
        // Lexical check up front so a hostile path aborts before any body
        // is written (symlink checks still happen at write time).
        const segments = entry.storageKey.split("/");
        if (entry.storageKey.startsWith("/") || segments.includes("..") || segments[0] === ".orbitmind-objects") {
          throw bad(`entry ${i} has an invalid local path`);
        }
      }
    }
    return entry;
  });
}

// ---------- local workspace bodies ----------

/** Resolve a local file's path inside its project space, refusing anything
 *  that escapes lexically or through a symlink (same rules as the file
 *  tools, but .versions snapshots are legitimate backup targets). */
async function resolveLocalPath(filesRoot: string | null, rel: string): Promise<string> {
  if (typeof rel !== "string" || !rel || rel.includes("\0")) throw new Error("Invalid path");
  const root = projectRoot(filesRoot);
  const p = nodePath.resolve(root, rel);
  const relNorm = nodePath.relative(root, p);
  if (!relNorm || relNorm.startsWith("..") || nodePath.isAbsolute(relNorm)) throw new Error("Path escapes workspace");
  if (relNorm.split(nodePath.sep)[0] === ".orbitmind-objects") throw new Error("Path is reserved");
  const realRoot = await fsp.realpath(root).catch(() => root);
  let probe = p;
  for (;;) {
    try {
      const real = await fsp.realpath(probe);
      const inside = nodePath.relative(realRoot, real);
      if (inside.startsWith("..") || nodePath.isAbsolute(inside)) throw new Error("Path escapes workspace");
      break;
    } catch (e) {
      if ((e as Error).message === "Path escapes workspace") throw e;
      const parent = nodePath.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
  }
  return p;
}

async function readLocalBody(filesRoot: string | null, rel: string): Promise<Uint8Array<ArrayBuffer>> {
  const p = await resolveLocalPath(filesRoot, rel);
  try {
    return new Uint8Array(await fsp.readFile(p));
  } catch (e) {
    // Not cached on this host: the object-storage mirror may hold it.
    if (mirrorEnabled()) return new Uint8Array(await getObject(objectKeyFor(p)));
    throw e;
  }
}

async function writeLocalBody(filesRoot: string | null, rel: string, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
  const p = await resolveLocalPath(filesRoot, rel);
  await fsp.mkdir(nodePath.dirname(p), { recursive: true });
  await fsp.writeFile(p, bytes);
  if (mirrorEnabled()) await putObject(objectKeyFor(p), bytes);
}

/** projectId → filesRoot, from project rows (live or from a dump). */
function projectRoots(rows: unknown): Map<string, string | null> {
  const map = new Map<string, string | null>();
  if (Array.isArray(rows)) {
    for (const r of rows as Array<Record<string, unknown>>) {
      if (typeof r?.id === "string") map.set(r.id, typeof r.filesRoot === "string" ? r.filesRoot : null);
    }
  }
  return map;
}

function filesRootFor(roots: Map<string, string | null>, projectId: string | null): string | null {
  if (!projectId) return null;
  if (!roots.has(projectId)) throw new Error(`project ${projectId} not found`);
  return roots.get(projectId) ?? null;
}

// ---------- create / list / prune ----------

export async function createBackup(): Promise<{ key: string; size: number; objectsStored: number; objectsMissing: number }> {
  const db = getDb();
  const dump: Record<string, unknown> = {
    version: BACKUP_FORMAT_VERSION,
    exportedAt: new Date().toISOString(),
  };
  for (const [name, table] of TABLES) {
    dump[name] = await db.select().from(table);
  }

  const stem = `orbitmind-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(3).toString("hex")}`;
  const key = `backups/${stem}.json`;
  const objectsPrefix = `backups/${stem}/objects/`;
  const roots = projectRoots(dump.projects);
  const plan = planBackupObjects(
    (dump.files ?? []) as PlanFileRow[],
    (dump.file_versions ?? []) as PlanVersionRow[],
    objectsPrefix,
  );

  // Copy bodies one at a time (bounded by the largest single file, never
  // the whole set). An unreadable body is recorded as missing; a failed
  // copy aborts the backup and cleans up what was already copied.
  const manifest: BackupObjectEntry[] = [];
  const copied: string[] = [];
  let objectsBytes = 0;
  try {
    for (const item of plan) {
      let bytes: Uint8Array<ArrayBuffer>;
      try {
        bytes = item.kind === "object"
          ? new Uint8Array(await getObject(assertObjectKey(item.storageKey)))
          : await readLocalBody(filesRootFor(roots, item.projectId), item.storageKey);
      } catch (e) {
        manifest.push({ ...item, backupKey: null, size: null, sha256: null, status: "missing", error: (e as Error).message });
        continue;
      }
      await putObject(item.backupKey, bytes);
      copied.push(item.backupKey);
      objectsBytes += bytes.length;
      manifest.push({
        ...item,
        size: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        status: "stored",
      });
    }
    dump.objects = manifest;
    const jsonBytes = new TextEncoder().encode(JSON.stringify(dump));
    await putObject(key, jsonBytes, "application/json");
    copied.push(key);
    // Total footprint (dump + bodies); clamped to the integer column.
    const size = Math.min(jsonBytes.length + objectsBytes, 2_147_483_647);
    await db.insert(schema.backups).values({ storageKey: key, size });
    return {
      key,
      size,
      objectsStored: manifest.filter((e) => e.status === "stored").length,
      objectsMissing: manifest.filter((e) => e.status === "missing").length,
    };
  } catch (e) {
    for (const k of copied) await deleteObject(k).catch(() => {});
    throw e;
  }
}

export async function listBackups(): Promise<Array<{ key: string; size: number; createdAt: number }>> {
  const rows = await getDb().select().from(schema.backups);
  return rows
    .map((r) => ({ key: r.storageKey, size: r.size, createdAt: new Date(r.createdAt).getTime() }))
    .sort((a, b) => b.createdAt - a.createdAt);
}

/** Which backup rows fall outside the newest `keep` (pure; newest first). */
export function selectBackupsToPrune<T extends { storageKey: string; createdAt: Date | string | number }>(
  rows: T[],
  keep: number,
): T[] {
  const sorted = [...rows].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  const k = Number.isFinite(keep) ? Math.max(0, Math.floor(keep)) : 0;
  return sorted.slice(k);
}

/**
 * Delete all but the newest `keep` backups (at least 1 is always kept):
 * copied bodies under the objects prefix, the dump object, then the row.
 * A backup whose deletion fails keeps its row so the next prune retries;
 * failures are reported, not thrown, so a scheduler tick can log and move on.
 */
export async function pruneBackups(keep = 10): Promise<{ deleted: string[]; errors: Array<{ key: string; error: string }> }> {
  const db = getDb();
  const rows = await db.select().from(schema.backups);
  const excess = selectBackupsToPrune(rows, Math.max(1, Number.isFinite(keep) ? keep : 10));
  const deleted: string[] = [];
  const errors: Array<{ key: string; error: string }> = [];
  for (const row of excess) {
    try {
      const prefix = backupObjectsPrefix(row.storageKey);
      if (prefix) {
        for (const k of await listObjects(prefix, 100_000)) await deleteObject(k);
      }
      await deleteObject(row.storageKey);
      await db.delete(schema.backups).where(eq(schema.backups.id, row.id));
      deleted.push(row.storageKey);
    } catch (e) {
      errors.push({ key: row.storageKey, error: (e as Error).message });
    }
  }
  return { deleted, errors };
}

// ---------- restore ----------

/** Tables a v<=2 dump legitimately lacks (added after format v2). */
const TABLES_ADDED_AFTER_V2 = new Set(["todos"]);

/**
 * Validate a dump's table payloads before anything is written. Every
 * table the format version carries must be present as an array of row
 * objects; a missing or malformed table aborts the restore with the
 * database untouched. (Previously only `settings` was checked, and the
 * swap deleted every table, then silently skipped non-array payloads —
 * a truncated dump restored as an empty database.)
 */
export function validateBackupDump(dump: Record<string, unknown>): void {
  const bad = (why: string) => Object.assign(new Error(`Backup is invalid: ${why}`), { status: 422 });
  const version = Number(dump.version ?? 1);
  if (!Number.isFinite(version) || version < 1) throw bad("missing or invalid format version");
  if (version > BACKUP_FORMAT_VERSION) {
    throw bad(`format v${version} is newer than this server supports`);
  }
  for (const [name] of TABLES) {
    const rows = dump[name];
    if (rows === undefined && version <= 2 && TABLES_ADDED_AFTER_V2.has(name)) continue;
    if (!Array.isArray(rows)) throw bad(`table "${name}" is missing or not an array`);
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i] as unknown;
      if (!r || typeof r !== "object" || Array.isArray(r)) throw bad(`table "${name}" row ${i} is not an object`);
    }
  }
  if (!Array.isArray(dump.settings) || dump.settings.length === 0) {
    throw bad("no settings row; refusing to restore (it would lock you out)");
  }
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

export function chunkArray<T>(rows: T[], size = 200): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < rows.length; i += size) chunks.push(rows.slice(i, i + size));
  return chunks;
}

export async function restoreBackup(storageKey: string): Promise<{
  safetyBackup: string;
  formatVersion: number;
  objectsRestored: number;
  objectsMissing: string[];
}> {
  const db = getDb();
  // Only restore backups this instance recorded (no arbitrary object keys).
  const known = await db.select().from(schema.backups).where(eq(schema.backups.storageKey, storageKey));
  if (!known.length || !storageKey.startsWith("backups/")) throw Object.assign(new Error("Unknown backup"), { status: 404 });

  const dump = JSON.parse(new TextDecoder().decode(await getObject(storageKey))) as Record<string, unknown>;
  const version = Number(dump.version ?? 1);
  // Full payload validation up front: a malformed dump aborts here,
  // before the safety backup and before any body or row is written.
  validateBackupDump(dump);
  const manifest = parseBackupManifest(dump, storageKey);
  const roots = projectRoots(dump.projects);

  const safety = await createBackup();
  if (safety.objectsMissing > 0) {
    // The safety backup is the undo path for this restore; if some
    // current file bodies could not be copied into it, restoring would
    // destroy them with no way back. Abort (the partial safety backup
    // stays listed; fix the missing bodies and retry).
    throw Object.assign(
      new Error(`Restore aborted: the safety backup could not copy ${safety.objectsMissing} file ${safety.objectsMissing === 1 ? "body" : "bodies"}, so the current state cannot be fully restored afterwards. Safety backup: ${safety.key}`),
      { status: 422 },
    );
  }

  // Bodies first: a stored entry that cannot be fetched, verified, or
  // written aborts the restore before the database is touched. Entries
  // recorded missing at backup time (or whose project is gone from the
  // dump, so their path is unknown) are reported and skipped — their rows
  // still restore, and the body copy stays in the backup for manual rescue.
  const objectsMissing: string[] = [];
  let objectsRestored = 0;
  for (const entry of manifest) {
    if (entry.status === "missing") {
      objectsMissing.push(`${entry.kind}:${entry.storageKey}`);
      continue;
    }
    let filesRoot: string | null = null;
    if (entry.kind === "local") {
      try {
        filesRoot = filesRootFor(roots, entry.projectId);
      } catch {
        objectsMissing.push(`${entry.kind}:${entry.storageKey}`);
        continue;
      }
    }
    const bytes = new Uint8Array(await getObject(entry.backupKey!));
    if (entry.size !== null && bytes.length !== entry.size) {
      throw Object.assign(new Error(`Backup object ${entry.backupKey} is corrupt (size mismatch); restore aborted`), { status: 422 });
    }
    if (entry.sha256 && createHash("sha256").update(bytes).digest("hex") !== entry.sha256) {
      throw Object.assign(new Error(`Backup object ${entry.backupKey} is corrupt (sha256 mismatch); restore aborted`), { status: 422 });
    }
    if (entry.kind === "object") await putObject(entry.storageKey, bytes);
    else await writeLocalBody(filesRoot, entry.storageKey, bytes);
    objectsRestored++;
  }

  // Swap the database contents atomically on either driver: one interactive
  // transaction on node-postgres, one batch transaction on Neon HTTP.
  await runAtomicBatch((tx) => {
    const queries: BatchQuery[] = [];
    for (const [, table] of [...TABLES].reverse()) queries.push(tx.delete(table) as BatchQuery);
    for (const [name, table] of TABLES) {
      const rows = dump[name];
      if (!Array.isArray(rows) || rows.length === 0) continue;
      const revived = rows.map((r) => reviveRow(table, r as Record<string, unknown>));
      for (const chunk of chunkArray(revived, 200)) {
        queries.push(tx.insert(table).values(chunk as never) as BatchQuery);
      }
    }
    return queries;
  });

  // Rebuild pgvector columns from their text copies.
  await runRaw(`UPDATE kb_chunks SET embedding_vector = embedding::vector, embedding_dim = vector_dims(embedding::vector)
                WHERE embedding LIKE '[%' AND embedding <> '[]'`);
  await runRaw(`UPDATE memories SET embedding_vector = embedding::vector, embedding_dim = vector_dims(embedding::vector)
                WHERE embedding LIKE '[%' AND embedding <> '[]'`);

  await db.insert(schema.auditLogs).values({
    action: "backup.restore",
    detail: { storageKey, safetyBackup: safety.key, formatVersion: version, objectsRestored, objectsMissing },
  });
  return { safetyBackup: safety.key, formatVersion: version, objectsRestored, objectsMissing };
}
