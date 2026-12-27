import { useEffect, useState } from "react";
import { api } from "../lib/client";
import { t } from "../lib/i18n";
import { Button } from "../components/ui/button";
import { Card } from "../components/ui/card";
import { Badge } from "../components/ui/badge";
import { Modal } from "../components/ui/modal";
import { renderMarkdown } from "../lib/markdown";
import { PdfView } from "../components/PdfView";

const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|jsonl|ya?ml|toml|ini|cfg|conf|log|xml|html?|css|scss|less|js|mjs|cjs|jsx|ts|tsx|py|rb|go|rs|java|kt|kts|swift|c|h|cc|cpp|hpp|cs|php|sh|bash|zsh|ps1|sql|r|lua|pl|dart|vue|svelte)$/i;
type PreviewKind = "image" | "pdf" | "markdown" | "text" | null;
function previewKind(f: { name: string; mime: string }): PreviewKind {
  if (/^image\/(png|jpeg|gif|webp)$/.test(f.mime)) return "image";
  if (f.mime === "application/pdf" || /\.pdf$/i.test(f.name)) return "pdf";
  if (/\.(md|markdown)$/i.test(f.name) || f.mime === "text/markdown") return "markdown";
  if (/^text\//.test(f.mime) || /json|xml|yaml|javascript|typescript|x-sh|sql|toml/.test(f.mime) || TEXT_EXT.test(f.name) || /(^|\/)(Dockerfile|Makefile)$/.test(f.name)) return "text";
  return null;
}

interface FileRow {
  id: string;
  name: string;
  size: number;
  version: number;
  mime: string;
  source?: "object" | "local";
}
interface Version { version: number; size: number; createdAt: string }

const PART_SIZE = 16 * 1024 * 1024;      // 16 MiB parts
const MULTIPART_THRESHOLD = 64 * 1024 * 1024;

/** One project's files (its own folder in the workspace). */
export function FilesPage({ projectId, title }: { projectId?: string; title?: string } = {}) {
  const q = projectId ? `projectId=${encodeURIComponent(projectId)}` : "";
  const [files, setFiles] = useState<FileRow[]>([]);
  const [uploading, setUploading] = useState("");
  const [error, setError] = useState("");
  const [versions, setVersions] = useState<{ file: FileRow; list: Version[] } | null>(null);
  const [preview, setPreview] = useState<{ file: FileRow; kind: PreviewKind; text?: string; html?: string } | null>(null);

  const [objectStorage, setObjectStorage] = useState(true);
  const load = () => api.get<FileRow[]>(`/api/files${q ? `?${q}` : ""}`).then(setFiles).catch(() => {});
  useEffect(() => {
    load();
    api.get<{ objectStorage: boolean }>("/api/files/storage").then((r) => setObjectStorage(r.objectStorage)).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  const uploadOne = async (file: File) => {
    if (!objectStorage) {
      // No S3 configured: stream the file straight into the workspace volume.
      setUploading(file.name);
      const res = await fetch(`/api/files/upload?name=${encodeURIComponent(file.name)}${q ? `&${q}` : ""}`, {
        method: "POST", body: file, credentials: "include",
        headers: { "content-type": file.type || "application/octet-stream" },
      });
      if (!res.ok) throw new Error((await res.json().catch(() => null))?.error ?? `Upload failed (${res.status})`);
      return;
    }
    const safeName = file.name.replace(/[^\w.\-]+/g, "_").slice(-120) || "file";
    const key = `files/${Date.now()}-${safeName}`;
    const mime = file.type || "application/octet-stream";
    if (file.size >= MULTIPART_THRESHOLD) {
      const partCount = Math.ceil(file.size / PART_SIZE);
      const mp = await api.post<{ uploadId: string; partUrls: string[] }>("/api/files/multipart", { key, partCount, mime });
      try {
        const parts: Array<{ partNumber: number; etag: string }> = [];
        for (let i = 0; i < partCount; i++) {
          setUploading(`${file.name} ${Math.round((i / partCount) * 100)}%`);
          const res = await fetch(mp.partUrls[i]!, { method: "PUT", body: file.slice(i * PART_SIZE, (i + 1) * PART_SIZE) });
          const etag = res.headers.get("etag");
          if (!res.ok) throw new Error(`Part ${i + 1} failed (${res.status})`);
          if (!etag) throw new Error(t("files.etagMissing"));
          parts.push({ partNumber: i + 1, etag });
        }
        await api.post("/api/files/multipart/complete", { key, uploadId: mp.uploadId, parts });
      } catch (e) {
        await api.post("/api/files/multipart/abort", { key, uploadId: mp.uploadId }).catch(() => {});
        throw e;
      }
    } else {
      setUploading(file.name);
      const { url } = await api.post<{ url: string }>("/api/files/presign", { key, mime });
      const put = await fetch(url, { method: "PUT", body: file, headers: { "content-type": mime } });
      if (!put.ok) throw new Error(`Upload failed (${put.status})`);
    }
    await api.post("/api/files/meta", { name: file.name, mime, size: file.size, storageKey: key, projectId: projectId ?? null });
  };

  const upload = async (list: FileList) => {
    setError("");
    for (const f of Array.from(list)) {
      try { await uploadOne(f); } catch (e) { setError(`${f.name}: ${(e as Error).message}`); }
    }
    setUploading("");
    load();
  };

  const open = async (f: FileRow) => {
    if (f.source === "local") window.open(`/api/files/${f.id}/raw`, "_blank", "noopener");
    else {
      const { url } = await api.get<{ url: string }>(`/api/files/${f.id}/download`);
      window.open(url, "_blank", "noopener");
    }
  };

  const showPreview = async (f: FileRow) => {
    const kind = previewKind(f);
    setPreview({ file: f, kind });
    if (kind === "text" || kind === "markdown") {
      const res = await fetch(`/api/files/${f.id}/raw?preview=1`, { credentials: "include" });
      const text = res.ok ? await res.text() : `Error ${res.status}`;
      const html = kind === "markdown" ? await renderMarkdown(text) : undefined;
      setPreview((p) => (p && p.file.id === f.id ? { ...p, text, html } : p));
    }
  };

  const showVersions = async (f: FileRow) => {
    const list = await api.get<Version[]>(`/api/files/${f.id}/versions`);
    setVersions({ file: f, list });
  };

  const restore = async (v: Version) => {
    if (!versions) return;
    await api.post(`/api/files/${versions.file.id}/versions/${v.version}/restore`);
    setVersions(null);
    load();
  };

  const remove = async (f: FileRow) => {
    if (!window.confirm(t("files.deleteConfirm"))) return;
    await api.del(`/api/files/${f.id}`);
    load();
  };

  return (
    <div className="p-6 max-w-4xl mx-auto">
      <div className="flex items-center justify-between mb-5">
        <h1 className="text-xl font-semibold">{title ?? t("nav.files")}</h1>
        <div className="flex items-center gap-2">
        {files.length > 0 && <a href={`/api/files/zip${q ? `?${q}` : ""}`} download className="inline-flex items-center h-9 px-4 rounded-lg border border-ink-700 text-sm hover:bg-ink-800">{t("files.downloadZip")}</a>}
        <label className={`cursor-pointer inline-flex items-center h-9 px-4 rounded-lg bg-accent text-white text-sm font-medium hover:opacity-90 ${uploading ? "opacity-50 pointer-events-none" : ""}`}>
          {uploading ? `${t("files.uploading")} ${uploading}` : t("files.upload")}
          <input type="file" multiple className="hidden" disabled={!!uploading}
            onChange={(e) => { if (e.target.files?.length) upload(e.target.files); e.target.value = ""; }} />
        </label>
        </div>
      </div>
      {error && <p className="text-sm text-red-400 mb-3">{error}</p>}

      <div className="space-y-2">
        {files.map((f) => (
          <Card key={f.id} className="flex items-center gap-3 py-2.5">
            <span className="text-lg">{f.mime.startsWith("image/") ? "🖼️" : "📄"}</span>
            <div className="flex-1 min-w-0">
              <div className="text-sm font-medium truncate">{f.name}</div>
              <div className="text-xs text-slate-500">{(f.size / 1024).toFixed(1)} KB · v{f.version} · {f.source === "local" ? t("files.workspace") : t("files.storage")}</div>
            </div>
            <Badge>{f.mime}</Badge>
            {previewKind(f) && <Button size="sm" variant="outline" onClick={() => showPreview(f)}>{t("files.preview")}</Button>}
            <Button size="sm" variant="outline" onClick={() => open(f)}>{t("common.download")}</Button>
            {f.source === "local" && <Button size="sm" variant="ghost" onClick={() => showVersions(f)}>{t("files.versions")}</Button>}
            <Button size="sm" variant="ghost" onClick={() => remove(f)}>✕</Button>
          </Card>
        ))}
        {files.length === 0 && <p className="text-slate-500 text-sm">{t("files.empty")}</p>}
      </div>

      <Modal wide open={!!preview} onClose={() => setPreview(null)} title={preview?.file.name ?? ""}>
        {preview && (
          <div className="min-h-0 overflow-auto -mx-1 px-1" style={{ maxHeight: "calc(90vh - 6rem)" }}>
            {preview.kind === "image" && <img src={`/api/files/${preview.file.id}/raw`} alt={preview.file.name} className="max-w-full mx-auto rounded" />}
            {preview.kind === "pdf" && <PdfView url={`/api/files/${preview.file.id}/raw`} />}
            {preview.kind === "markdown" && (preview.html === undefined
              ? <p className="text-sm text-slate-400">{t("common.loading")}</p>
              : <div className="md-content text-sm" dangerouslySetInnerHTML={{ __html: preview.html }} />)}
            {preview.kind === "text" && (preview.text === undefined
              ? <p className="text-sm text-slate-400">{t("common.loading")}</p>
              : <pre className="text-xs font-mono whitespace-pre-wrap break-words bg-ink-950 border border-ink-700 rounded-lg p-3">{preview.text}</pre>)}
          </div>
        )}
      </Modal>

      <Modal open={!!versions} onClose={() => setVersions(null)} title={`${t("files.versionHistory")} · ${versions?.file.name ?? ""}`}>
        <div className="space-y-2">
          {versions?.list.map((v) => (
            <div key={v.version} className="flex items-center gap-3 text-sm">
              <span className="font-mono">v{v.version}</span>
              <span className="flex-1 text-xs text-slate-500">{new Date(v.createdAt).toLocaleString()} · {(v.size / 1024).toFixed(1)} KB</span>
              <Button size="sm" variant="outline" onClick={() => restore(v)}>{t("files.restore")}</Button>
            </div>
          ))}
          {versions?.list.length === 0 && <p className="text-xs text-slate-500">{t("common.none")}</p>}
        </div>
      </Modal>
    </div>
  );
}
