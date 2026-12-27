import { and, desc, eq, inArray, isNull, lt } from "drizzle-orm";
import type { Settings } from "@orbitmind/shared";
import { getDb } from "./db/client";
import * as schema from "./db/schema";
import { loadSettings } from "./llm/config";
import * as files from "./tools/files";
import { handlers } from "./tools";
import { deleteObject, hasObjectStorage, headObject, listObjects } from "./storage";
import { rm } from "node:fs/promises";

/**
 * The file lifecycle: delete → trash (restorable) → purge after
 * Settings → files.trashDays (default 7, 0 = purge at once). Purging removes
 * the index row, every version, and the bytes in object storage and on disk.
 */

type FileRow = typeof schema.files.$inferSelect;

export const DEFAULT_TRASH_DAYS = 7;
export function trashDays(settings: Settings | null): number {
  const d = settings?.files?.trashDays;
  return typeof d === "number" && d >= 0 ? d : DEFAULT_TRASH_DAYS;
}

/** Run inside the file space of a file's project. Resolves to null when the
 *  project no longer exists (its folder is unknown). */
async function inScope<T>(projectId: string | null, fn: () => Promise<T>): Promise<T | null> {
  if (!projectId) return files.withFileScope({}, fn);
  const [p] = await getDb().select({ filesRoot: schema.projects.filesRoot }).from(schema.projects).where(eq(schema.projects.id, projectId));
  if (!p) return null;
  return files.withFileScope({ filesRoot: p.filesRoot, projectId }, fn);
}

/** Move a file to the trash. Local files keep a snapshot for restoring. */
export async function trashFile(row: FileRow): Promise<void> {
  const settings = await loadSettings().catch(() => null);
  if (trashDays(settings) === 0) return purgeFile(row);
  if (row.source === "local") {
    await inScope(row.projectId, async () => {
      try {
        await handlers.file_delete!({ path: row.name }, {});
      } catch {
        // Already gone from disk and storage: only the record is left.
      }
    });
  }
  await getDb().update(schema.files).set({ deleted: true, deletedAt: new Date(), updatedAt: new Date() }).where(eq(schema.files.id, row.id));
}

/** Bring a file back from the trash (its latest version). */
export async function restoreFile(row: FileRow): Promise<void> {
  if (!row.deleted) return;
  if (row.source === "local") {
    const [ver] = await getDb().select().from(schema.fileVersions)
      .where(eq(schema.fileVersions.fileId, row.id)).orderBy(desc(schema.fileVersions.version)).limit(1);
    if (!ver) throw new Error("Nothing to restore: no saved copy of this file");
    const ok = await inScope(row.projectId, async () => { await files.restoreSnapshot(row.name, ver.storageKey); return true; });
    if (!ok) throw new Error("The file's project no longer exists");
    await getDb().update(schema.files).set({ deleted: false, deletedAt: null, size: ver.size, updatedAt: new Date() }).where(eq(schema.files.id, row.id));
    return;
  }
  await getDb().update(schema.files).set({ deleted: false, deletedAt: null, updatedAt: new Date() }).where(eq(schema.files.id, row.id));
}

/** Remove a file for good: bytes, versions, and the record. */
export async function purgeFile(row: FileRow): Promise<void> {
  const db = getDb();
  if (row.source === "local") {
    const versions = await db.select().from(schema.fileVersions).where(eq(schema.fileVersions.fileId, row.id));
    await inScope(row.projectId, async () => {
      await files.removePath(row.storageKey).catch(() => {});
      for (const v of versions) await files.removePath(v.storageKey, { allowVersions: true }).catch(() => {});
    });
  } else {
    await deleteObject(row.storageKey).catch((e) => console.warn("[files] object delete failed:", (e as Error).message));
  }
  await db.delete(schema.files).where(eq(schema.files.id, row.id)); // versions cascade
}

/** Purge everything that has been in the trash longer than trashDays. */
export async function purgeExpired(now = new Date()): Promise<number> {
  const settings = await loadSettings().catch(() => null);
  const cutoff = new Date(now.getTime() - trashDays(settings) * 86_400_000);
  const rows = await getDb().select().from(schema.files)
    .where(and(eq(schema.files.deleted, true), lt(schema.files.deletedAt, cutoff))).limit(500);
  for (const r of rows) await purgeFile(r).catch((e) => console.warn(`[files] purge ${r.name} failed:`, (e as Error).message));
  return rows.length;
}

let lastPurge = 0;
/** Called from the scheduler tick; purges at most once an hour. */
export async function purgeExpiredHourly(): Promise<void> {
  if (Date.now() - lastPurge < 3_600_000) return;
  lastPurge = Date.now();
  const n = await purgeExpired();
  if (n) console.log(`[files] purged ${n} file(s) from the trash`);
}

export async function emptyTrash(projectId: string | null | undefined): Promise<number> {
  const where = projectId === undefined
    ? eq(schema.files.deleted, true)
    : and(eq(schema.files.deleted, true), projectId ? eq(schema.files.projectId, projectId) : isNull(schema.files.projectId));
  const rows = await getDb().select().from(schema.files).where(where);
  for (const r of rows) await purgeFile(r);
  return rows.length;
}

/** Deleting a project deletes its files and its folder (locally and in object storage). */
export async function purgeProjectFiles(projectId: string): Promise<void> {
  const db = getDb();
  const [p] = await db.select().from(schema.projects).where(eq(schema.projects.id, projectId));
  const rows = await db.select().from(schema.files).where(eq(schema.files.projectId, projectId));
  for (const r of rows) await purgeFile(r).catch(() => {});
  if (!p?.filesRoot?.trim()) return;
  const root = files.projectRoot(p.filesRoot);
  if (root === files.baseRoot()) return; // never the shared workspace
  await rm(root, { recursive: true, force: true }).catch(() => {});
  if (hasObjectStorage()) {
    const prefix = files.objectKeyFor(root) + "/";
    for (const key of await listObjects(prefix).catch(() => [] as string[])) await deleteObject(key).catch(() => {});
  }
}

const reconciledAt = new Map<string, number>();
export function resetReconcileThrottle(): void { reconciledAt.clear(); }
/**
 * Keep the index in step with the workspace for one scope: files that
 * appeared on disk get a record; without object storage, records whose file
 * vanished from disk go to the trash. Runs at most every 30 s per scope.
 */
export async function reconcile(projectId: string | null): Promise<void> {
  const k = projectId ?? "";
  if (Date.now() - (reconciledAt.get(k) ?? 0) < 30_000) return;
  reconciledAt.set(k, Date.now());
  const db = getDb();
  await inScope(projectId, async () => {
    const onDisk = (await files.listFiles(files.workspaceRoot(), true))
      .filter((f) => projectId || !f.path.startsWith("projects/"));
    const rows = await db.select().from(schema.files).where(and(
      eq(schema.files.source, "local"),
      projectId ? eq(schema.files.projectId, projectId) : isNull(schema.files.projectId),
    ));
    const byName = new Map(rows.map((r) => [r.name, r]));
    for (const f of onDisk) {
      const r = byName.get(f.path);
      if (!r) {
        await db.insert(schema.files).values({ name: f.path, storageKey: f.path, source: "local", size: f.size, projectId }).onConflictDoNothing();
        if (files.mirrorEnabled()) await files.pushPath(f.path).catch(() => {});
      } else if (r.deleted) {
        // Put back on disk by hand: it is live again.
        await db.update(schema.files).set({ deleted: false, deletedAt: null, size: f.size, updatedAt: new Date() }).where(eq(schema.files.id, r.id));
      }
    }
    if (!files.mirrorEnabled()) {
      const present = new Set(onDisk.map((f) => f.path));
      const gone = rows.filter((r) => !r.deleted && !present.has(r.name)).map((r) => r.id);
      if (gone.length) await db.update(schema.files).set({ deleted: true, deletedAt: new Date(), updatedAt: new Date() }).where(inArray(schema.files.id, gone));
    }
  });
}

/**
 * After object storage is switched on: upload workspace files (and their
 * versions) that are only on disk, so nothing written earlier is lost.
 */
export async function syncWorkspaceToObjectStorage(): Promise<number> {
  if (!files.mirrorEnabled()) return 0;
  const db = getDb();
  const rows = await db.select().from(schema.files).where(and(eq(schema.files.source, "local"))).limit(20_000);
  let pushed = 0;
  for (const r of rows) {
    await inScope(r.projectId, async () => {
      const keys = [r.deleted ? null : r.storageKey, ...(await db.select({ k: schema.fileVersions.storageKey }).from(schema.fileVersions).where(eq(schema.fileVersions.fileId, r.id))).map((v) => v.k)];
      for (const key of keys) {
        if (!key) continue;
        const abs = await files.resolveInWorkspace(key, { allowVersions: true }).catch(() => null);
        if (!abs || !(await files.localExists(abs))) continue;
        if (await headObject(files.objectKeyFor(abs)).catch(() => true)) continue;
        await files.pushPath(key);
        pushed++;
      }
    }).catch(() => {});
  }
  if (pushed) console.log(`[storage] uploaded ${pushed} workspace file(s) that were only on disk`);
  return pushed;
}
