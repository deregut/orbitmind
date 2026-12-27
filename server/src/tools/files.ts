import { readFile, writeFile, readdir, stat, mkdir, unlink, realpath, copyFile } from "node:fs/promises";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Local workspace file space used by the file_* tools. Every path is
 * resolved against WORKSPACE_ROOT and must stay inside it, including after
 * symlinks are resolved. Old contents are snapshotted under `.versions/`
 * before every overwrite, edit or delete.
 */

/** The deployment-wide workspace (WORKSPACE_ROOT). */
export function baseRoot(): string {
  return path.resolve(process.env.WORKSPACE_ROOT ?? "/workspace");
}

interface FileScope { root: string; projectId: string | null }
const scope = new AsyncLocalStorage<FileScope>();

/** Root for the current call: the project's file space inside a project,
 *  otherwise the base workspace. */
export function workspaceRoot(): string {
  return scope.getStore()?.root ?? baseRoot();
}
export function currentProjectId(): string | null {
  return scope.getStore()?.projectId ?? null;
}

/** The folder a project gets when it is created: projects/<name>-<id8>
 *  (just projects/<id8> when the name has no ASCII letters or digits). */
export function projectFolderFor(name: string, id: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");
  const short = id.replace(/-/g, "").slice(0, 8);
  return `projects/${slug ? `${slug}-` : ""}${short}`;
}

/** A project's file space: `filesRoot` is a sub-directory of the workspace. */
export function projectRoot(filesRoot?: string | null): string {
  const base = baseRoot();
  if (!filesRoot || !filesRoot.trim()) return base;
  const p = path.resolve(base, filesRoot);
  const rel = path.relative(base, p);
  if (rel.startsWith("..") || path.isAbsolute(rel) || rel.split(path.sep).includes(VERSIONS_DIR)) {
    throw new Error("Invalid project file space");
  }
  return p;
}

export async function withFileScope<T>(s: { filesRoot?: string | null; projectId?: string | null }, fn: () => Promise<T>): Promise<T> {
  const root = projectRoot(s.filesRoot);
  await mkdir(root, { recursive: true });
  return scope.run({ root, projectId: s.projectId ?? null }, fn);
}

export const VERSIONS_DIR = ".versions";

function isInside(root: string, p: string): boolean {
  const rel = path.relative(root, p);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Resolve a workspace-relative path, refusing anything that escapes the
 *  workspace lexically or through a symlink, and the version store itself. */
export async function resolveInWorkspace(rel: string, { allowVersions = false } = {}): Promise<string> {
  if (typeof rel !== "string" || rel.length === 0 || rel.includes("\0")) throw new Error("Invalid path");
  const root = workspaceRoot();
  const p = path.resolve(root, rel);
  if (!isInside(root, p) || p === root) throw new Error("Path escapes workspace");
  const relNorm = path.relative(root, p).split(path.sep);
  if (!allowVersions && relNorm.includes(VERSIONS_DIR)) throw new Error("Path is reserved");
  if (relNorm[0] === ".orbitmind-objects") throw new Error("Path is reserved");

  // Resolve symlinks on the deepest existing ancestor.
  const realRoot = await realpath(root).catch(() => root);
  let probe = p;
  while (true) {
    try {
      const real = await realpath(probe);
      if (!isInside(realRoot, real)) throw new Error("Path escapes workspace");
      break;
    } catch (e) {
      if ((e as Error).message === "Path escapes workspace") throw e;
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
  }
  return p;
}

export function toRel(abs: string): string {
  return path.relative(workspaceRoot(), abs).split(path.sep).join("/");
}

export async function listFiles(root: string, recursive = true): Promise<Array<{ path: string; size: number }>> {
  const out: Array<{ path: string; size: number }> = [];
  async function walk(dir: string, depth: number) {
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith(".")) continue;
      if (e.isSymbolicLink()) continue; // never follow links while walking
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (recursive && depth < 8) await walk(full, depth + 1);
      } else if (e.isFile()) {
        try { const s = await stat(full); out.push({ path: toRel(full), size: s.size }); } catch {}
      }
      if (out.length >= 5000) return;
    }
  }
  await walk(root, 0);
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

export async function readText(rel: string): Promise<string> {
  const p = await resolveInWorkspace(rel);
  try {
    const s = await stat(p);
    if (s.size > 5_000_000) throw new Error("File too large to read (>5 MB)");
    return await readFile(p, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new Error("File not found");
    throw e;
  }
}

/** Copy the current contents (if any) to `.versions/<rel>.v<n>` and return
 *  the snapshot's workspace-relative path, or null for a new file. */
export async function snapshotVersion(rel: string, version: number): Promise<{ key: string; size: number } | null> {
  const p = await resolveInWorkspace(rel);
  let size: number;
  try { size = (await stat(p)).size; } catch { return null; }
  const key = path.posix.join(VERSIONS_DIR, `${toRel(p)}.v${version}`);
  const dest = await resolveInWorkspace(key, { allowVersions: true });
  await mkdir(path.dirname(dest), { recursive: true });
  await copyFile(p, dest);
  return { key, size };
}

export async function restoreSnapshot(rel: string, key: string): Promise<void> {
  const src = await resolveInWorkspace(key, { allowVersions: true });
  const dest = await resolveInWorkspace(rel);
  await mkdir(path.dirname(dest), { recursive: true });
  await copyFile(src, dest);
}

export async function writeText(rel: string, content: string, mode: "overwrite" | "append" = "overwrite"): Promise<void> {
  const p = await resolveInWorkspace(rel);
  await mkdir(path.dirname(p), { recursive: true });
  await writeFile(p, content, { flag: mode === "append" ? "a" : "w" });
}

export async function deleteFile(rel: string): Promise<void> {
  const p = await resolveInWorkspace(rel);
  try {
    await unlink(p);
  } catch {
    throw new Error("File not found");
  }
}

const BINARY_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp", "mp4", "wasm", "bin", "zip", "pdf", "gz", "ico", "woff", "woff2"]);

/** Simple glob → RegExp (supports *, **, ?). */
function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!;
    if (ch === "*") {
      if (glob[i + 1] === "*") { re += ".*"; i++; if (glob[i + 1] === "/") i++; }
      else re += "[^/]*";
    } else if (ch === "?") re += "[^/]";
    else re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

export async function searchFiles(query: string, glob?: string): Promise<Array<{ path: string; line: number; text: string }>> {
  const all = await listFiles(workspaceRoot(), true);
  const out: Array<{ path: string; line: number; text: string }> = [];
  const q = query.toLowerCase();
  const matcher = glob ? globToRegExp(glob.includes("/") ? glob : `**/${glob}`) : null;
  for (const f of all) {
    if (f.size > 2_000_000) continue;
    if (matcher && !matcher.test(f.path) && !matcher.test(path.posix.basename(f.path))) continue;
    if (BINARY_EXT.has(path.extname(f.path).slice(1).toLowerCase())) continue;
    try {
      const lines = (await readText(f.path)).split("\n");
      for (let i = 0; i < lines.length; i++) {
        if (lines[i]!.toLowerCase().includes(q)) {
          out.push({ path: f.path, line: i + 1, text: lines[i]!.slice(0, 200) });
          if (out.length >= 50) return out;
        }
      }
    } catch {}
  }
  return out;
}
