import { describe, it, expect, beforeAll, afterAll } from "vitest";
import http from "node:http";
import { mkdtemp, readFile, rm, stat, writeFile, mkdir, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * File lifecycle and storage:
 *  - delete → trash → restore / purge (rows, versions, bytes all removed)
 *  - the index follows files added or removed on disk
 *  - with working S3 variables, the bucket holds the workspace and the disk is a cache
 *  - with broken S3 variables, files stay on disk and the reason is reported
 */

const hasDb = !!process.env.DATABASE_URL;

// A tiny S3: path-style PUT/GET/HEAD/DELETE and ListObjectsV2 (signatures not checked).
const objects = new Map<string, Buffer>();
const s3 = http.createServer((req, res) => {
  const url = new URL(req.url!, "http://x");
  const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  const key = parts.slice(1).join("/");
  const chunks: Buffer[] = [];
  req.on("data", (d) => chunks.push(d));
  req.on("end", () => {
    if (req.method === "GET" && !key && url.searchParams.get("list-type") === "2") {
      const prefix = url.searchParams.get("prefix") ?? "";
      const keys = [...objects.keys()].filter((k) => k.startsWith(prefix));
      res.end(`<?xml version="1.0"?><ListBucketResult>${keys.map((k) => `<Contents><Key>${k.replace(/&/g, "&amp;")}</Key></Contents>`).join("")}<IsTruncated>false</IsTruncated></ListBucketResult>`);
      return;
    }
    if (req.method === "PUT") { objects.set(key, Buffer.concat(chunks)); res.end(); return; }
    const v = objects.get(key);
    if (req.method === "DELETE") { objects.delete(key); res.statusCode = 204; res.end(); return; }
    if (!v) { res.statusCode = 404; res.end(); return; }
    if (req.method === "HEAD") { res.end(); return; }
    res.end(v);
  });
});

describe.skipIf(!hasDb)("files: trash, disk reconcile, object storage", () => {
  let app: { request: (p: string, init?: RequestInit) => Promise<Response> };
  let cookie = "";
  let ws = "";
  let s3Url = "";
  const call = (p: string, init: RequestInit & { json?: unknown } = {}) => {
    const headers = new Headers(init.headers);
    if (cookie) headers.set("cookie", cookie);
    if (init.json !== undefined) headers.set("content-type", "application/json");
    return app.request(`http://localhost${p}`, { ...init, headers, body: init.json !== undefined ? JSON.stringify(init.json) : init.body });
  };
  const runTool = async (conversationId: string, tool: string, input: Record<string, unknown>) =>
    (await call("/api/chat/run", { method: "POST", json: { conversationId, tool, input } })).json() as Promise<{ ok: boolean; output: string }>;
  const exists = (p: string) => stat(p).then(() => true, () => false);
  const setS3 = (endpoint: string | null) => {
    for (const k of ["S3_ENDPOINT", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY", "S3_BUCKET"]) delete process.env[k];
    if (!endpoint) return;
    Object.assign(process.env, { S3_ENDPOINT: endpoint, S3_ACCESS_KEY_ID: "k", S3_SECRET_ACCESS_KEY: "s", S3_BUCKET: "b" });
  };

  beforeAll(async () => {
    await new Promise<void>((r) => s3.listen(0, "127.0.0.1", r));
    s3Url = `http://127.0.0.1:${(s3.address() as { port: number }).port}`;
    setS3(null);
    process.env.SESSION_SECRET = "s".repeat(40);
    process.env.ENCRYPTION_KEY = "e".repeat(64);
    ws = await mkdtemp(path.join(os.tmpdir(), "om-files-"));
    process.env.WORKSPACE_ROOT = ws;
    const { runMigrations } = await import("../src/db/migrate");
    const { runRaw } = await import("../src/db/client");
    await runMigrations();
    for (const t of ["settings", "conversations", "files", "file_versions", "projects"]) await runRaw(`DELETE FROM ${t}`);
    const { createApp } = await import("../src/app");
    app = createApp() as never;
    const res = await call("/api/auth/setup", { method: "POST", json: { password: "correct horse battery" } });
    cookie = (res.headers.get("set-cookie") ?? "").split(";")[0]!;
    await call("/api/settings", { method: "PUT", json: { permissionMode: "root" } });
  });

  afterAll(async () => {
    setS3(null);
    s3.close();
    const { closeDb } = await import("../src/db/client");
    await closeDb();
  });

  it("deletes to the trash, restores, and purges everything after the retention", async () => {
    const project = await (await call("/api/projects", { method: "POST", json: { name: "Trash Test" } })).json();
    const conv = await (await call("/api/conversations", { method: "POST", json: { title: "t", projectId: project.id, permissionMode: "root" } })).json();
    const dir = path.join(ws, project.filesRoot);
    expect((await runTool(conv.id, "file_write", { path: "a.md", content: "one" })).ok).toBe(true);
    expect((await runTool(conv.id, "file_write", { path: "a.md", content: "two" })).ok).toBe(true);
    const [row] = await (await call(`/api/files?projectId=${project.id}`)).json();
    expect(row.name).toBe("a.md");

    // Delete → trash, gone from the list and the disk, listed in the trash with a purge date.
    expect((await call(`/api/files/${row.id}`, { method: "DELETE" })).status).toBe(200);
    expect(await exists(path.join(dir, "a.md"))).toBe(false);
    expect((await (await call(`/api/files?projectId=${project.id}`)).json()).length).toBe(0);
    const trash = await (await call(`/api/files?projectId=${project.id}&trash=1`)).json();
    expect(trash.length).toBe(1);
    const days = (new Date(trash[0].purgeAt).getTime() - new Date(trash[0].deletedAt).getTime()) / 86_400_000;
    expect(Math.round(days)).toBe(7);

    // Restore brings back the latest content.
    expect((await call(`/api/files/${row.id}/restore`, { method: "POST" })).status).toBe(200);
    expect(await readFile(path.join(dir, "a.md"), "utf8")).toBe("two");

    // Trash again, then the hourly purge after 8 days removes the record, versions and snapshots.
    await call(`/api/files/${row.id}`, { method: "DELETE" });
    const { purgeExpired } = await import("../src/file-trash");
    expect(await purgeExpired(new Date(Date.now() + 8 * 86_400_000))).toBeGreaterThanOrEqual(1);
    const { runRaw } = await import("../src/db/client");
    expect(await runRaw(`SELECT 1 FROM files WHERE id = $1`, [row.id])).toEqual([]);
    expect(await runRaw(`SELECT 1 FROM file_versions WHERE file_id = $1`, [row.id])).toEqual([]);
    expect(await exists(path.join(dir, ".versions", "a.md.v1"))).toBe(false);
    expect(await exists(path.join(dir, ".versions", "a.md.v2"))).toBe(false);

    // Permanent delete skips the trash.
    await runTool(conv.id, "file_write", { path: "b.md", content: "x" });
    const [b] = await (await call(`/api/files?projectId=${project.id}`)).json();
    await call(`/api/files/${b.id}?permanent=1`, { method: "DELETE" });
    expect(await runRaw(`SELECT 1 FROM files WHERE id = $1`, [b.id])).toEqual([]);
  });

  it("keeps the same path in two projects apart, and keeps project folders out of other chats", async () => {
    const a = await (await call("/api/projects", { method: "POST", json: { name: "Same A" } })).json();
    const b = await (await call("/api/projects", { method: "POST", json: { name: "Same B" } })).json();
    for (const p of [a, b]) {
      const conv = await (await call("/api/conversations", { method: "POST", json: { title: "same", projectId: p.id, permissionMode: "root" } })).json();
      expect((await runTool(conv.id, "file_write", { path: "README.md", content: p.name })).ok).toBe(true);
      const rows = await (await call(`/api/files?projectId=${p.id}`)).json();
      expect(rows.map((r: { name: string }) => r.name)).toEqual(["README.md"]);
    }
    const outside = await (await call("/api/conversations", { method: "POST", json: { title: "outside", permissionMode: "root" } })).json();
    const read = await runTool(outside.id, "file_read", { path: `${a.filesRoot}/README.md` });
    expect(read.ok === false || /belongs to a project/.test(read.output)).toBe(true);
    expect((await runTool(outside.id, "file_list", {})).output).not.toContain("projects/");
  });

  it("follows files added or removed on disk", async () => {
    const project = await (await call("/api/projects", { method: "POST", json: { name: "Disk Sync" } })).json();
    const dir = path.join(ws, project.filesRoot);
    await mkdir(path.join(dir, "docs"), { recursive: true });
    await writeFile(path.join(dir, "docs", "added.txt"), "by hand");
    let list = await (await call(`/api/files?projectId=${project.id}`)).json();
    expect(list.map((f: { name: string }) => f.name)).toContain("docs/added.txt");
    await unlink(path.join(dir, "docs", "added.txt"));
    // The listing re-checks at most every 30 s per folder; run it now.
    await reconcileNow(project.id);
    list = await (await call(`/api/files?projectId=${project.id}`)).json();
    expect(list.map((f: { name: string }) => f.name)).not.toContain("docs/added.txt");
    const trash = await (await call(`/api/files?projectId=${project.id}&trash=1`)).json();
    expect(trash.map((f: { name: string }) => f.name)).toContain("docs/added.txt");
  });

  it("with working S3 variables, keeps the workspace in the bucket and reads it back after the disk is wiped", async () => {
    setS3(s3Url);
    const { probeObjectStorage, objectStorageStatus } = await import("../src/storage");
    await probeObjectStorage();
    expect(objectStorageStatus()).toMatchObject({ configured: true, active: true });

    const project = await (await call("/api/projects", { method: "POST", json: { name: "Bucket" } })).json();
    const conv = await (await call("/api/conversations", { method: "POST", json: { title: "s3", projectId: project.id, permissionMode: "root" } })).json();
    await runTool(conv.id, "file_write", { path: "notes/plan.md", content: "v1" });
    await runTool(conv.id, "file_write", { path: "notes/plan.md", content: "v2" });
    const key = `workspace/${project.filesRoot}/notes/plan.md`;
    expect(objects.get(key)?.toString()).toBe("v2");
    expect(objects.get(`workspace/${project.filesRoot}/.versions/notes/plan.md.v1`)?.toString()).toBe("v1");

    // A fresh instance: nothing on disk.
    await rm(path.join(ws, project.filesRoot), { recursive: true, force: true });
    const listed = await runTool(conv.id, "file_list", {});
    expect(listed.output).toContain("notes/plan.md");
    expect((await runTool(conv.id, "file_read", { path: "notes/plan.md" })).output).toBe("v2");
    expect((await runTool(conv.id, "file_search", { query: "v2" })).output).toContain("notes/plan.md");

    // Browser uploads land in the project's folder in the bucket, and the agent can read them.
    const pre = await (await call("/api/files/presign", { method: "POST", json: { name: "report.csv", projectId: project.id, mime: "text/csv" } })).json();
    expect(pre.key).toBe(`workspace/${project.filesRoot}/uploads/report.csv`);
    objects.set(pre.key, Buffer.from("a,b\n1,2\n")); // what the presigned PUT does
    const meta = await call("/api/files/meta", { method: "POST", json: { name: pre.path, mime: "text/csv", size: 8, storageKey: pre.key, projectId: project.id, path: pre.path } });
    expect(meta.status).toBe(200);
    expect((await runTool(conv.id, "file_read", { path: "uploads/report.csv" })).output).toBe("a,b\n1,2\n");
    const raw = await call(`/api/files/${(await meta.json()).id}/raw`);
    expect(await raw.text()).toBe("a,b\n1,2\n");

    // Delete for good removes the objects too.
    const rows = await (await call(`/api/files?projectId=${project.id}`)).json();
    const plan = rows.find((r: { name: string }) => r.name === "notes/plan.md");
    await call(`/api/files/${plan.id}?permanent=1`, { method: "DELETE" });
    expect(objects.has(key)).toBe(false);
    expect(objects.has(`workspace/${project.filesRoot}/.versions/notes/plan.md.v1`)).toBe(false);

    // Deleting the project removes its folder in the bucket.
    await call(`/api/projects/${project.id}`, { method: "DELETE" });
    expect([...objects.keys()].some((k) => k.startsWith(`workspace/${project.filesRoot}/`))).toBe(false);
  });

  it("uploads files written before object storage was switched on", async () => {
    setS3(null);
    const { probeObjectStorage } = await import("../src/storage");
    await probeObjectStorage();
    const project = await (await call("/api/projects", { method: "POST", json: { name: "Before" } })).json();
    const conv = await (await call("/api/conversations", { method: "POST", json: { title: "b", projectId: project.id, permissionMode: "root" } })).json();
    await runTool(conv.id, "file_write", { path: "old.txt", content: "kept" });
    expect([...objects.keys()].some((k) => k.endsWith("/old.txt"))).toBe(false);
    setS3(s3Url);
    await probeObjectStorage();
    const { syncWorkspaceToObjectStorage } = await import("../src/file-trash");
    expect(await syncWorkspaceToObjectStorage()).toBeGreaterThanOrEqual(1);
    expect(objects.get(`workspace/${project.filesRoot}/old.txt`)?.toString()).toBe("kept");
  });

  it("with broken S3 variables, stays on disk and says why", async () => {
    setS3("http://127.0.0.1:1");
    const { probeObjectStorage, objectStorageStatus, hasObjectStorage } = await import("../src/storage");
    await probeObjectStorage();
    expect(hasObjectStorage()).toBe(false);
    const st = await (await call("/api/files/storage")).json();
    expect(st).toMatchObject({ configured: true, active: false, objectStorage: false });
    expect(st.error).toBeTruthy();
    expect(objectStorageStatus().active).toBe(false);
    const project = await (await call("/api/projects", { method: "POST", json: { name: "Fallback" } })).json();
    const conv = await (await call("/api/conversations", { method: "POST", json: { title: "f", projectId: project.id, permissionMode: "root" } })).json();
    await runTool(conv.id, "file_write", { path: "here.txt", content: "disk" });
    expect(await readFile(path.join(ws, project.filesRoot, "here.txt"), "utf8")).toBe("disk");
    setS3(null);
    await probeObjectStorage();
  });

  async function reconcileNow(projectId: string) {
    const m = await import("../src/file-trash");
    m.resetReconcileThrottle();
    await m.reconcile(projectId);
  }
});
