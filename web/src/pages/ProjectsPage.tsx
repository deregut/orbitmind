import { useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { FilesPage } from "./FilesPage";
import { api } from "../lib/client";
import { t } from "../lib/i18n";
import { Button } from "../components/ui/button";
import { Input, Textarea } from "../components/ui/input";
import { Card, CardHeader } from "../components/ui/card";
import { Badge } from "../components/ui/badge";
import { Modal } from "../components/ui/modal";
import { ModelSelect } from "../components/ModelSelect";
import { PermissionSelect } from "../components/PermissionSelect";
import { GenerationFields } from "../components/GenerationFields";
import type { GenerationParams } from "@orbitmind/shared";

interface Project {
  id: string;
  name: string;
  instructions: string;
  defaultModel: string;
  defaultPermissionMode: string;
  filesRoot?: string | null;
  generation?: GenerationParams;
  mcpDisabled?: string[];
}

interface McpServer { id: string; name: string; enabled: boolean; tools: string[] }

// The project's folder is created by the server (projects/<name>-<id>).
// mcpDisabled lists the servers unticked for the project: a new project and a
// newly added server are both ticked by default.
const EMPTY: { name: string; instructions: string; defaultModel: string; defaultPermissionMode: string; generation: GenerationParams; mcpDisabled: string[] } =
  { name: "", instructions: "", defaultModel: "", defaultPermissionMode: "inherit", generation: {}, mcpDisabled: [] };

export function ProjectsPage() {
  const navigate = useNavigate();
  const [projects, setProjects] = useState<Project[]>([]);
  const [editing, setEditing] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState(EMPTY);
  const [error, setError] = useState("");
  const [mcps, setMcps] = useState<McpServer[]>([]);

  const load = () => api.get<Project[]>("/api/projects").then(setProjects).catch(() => {});
  useEffect(() => { load(); }, []);
  // Fresh list each time the dialog opens, so a server added meanwhile shows up.
  useEffect(() => { if (open) api.get<McpServer[]>("/api/mcp").then(setMcps).catch(() => setMcps([])); }, [open]);

  const toggleMcp = (id: string, on: boolean) => setForm((f) => ({
    ...f,
    mcpDisabled: on ? f.mcpDisabled.filter((x) => x !== id) : [...f.mcpDisabled.filter((x) => x !== id), id],
  }));

  const startNew = () => { setEditing(null); setForm(EMPTY); setError(""); setOpen(true); };
  const startEdit = (p: Project) => {
    setEditing(p.id);
    setForm({ name: p.name, instructions: p.instructions, defaultModel: p.defaultModel, defaultPermissionMode: p.defaultPermissionMode, generation: p.generation ?? {}, mcpDisabled: p.mcpDisabled ?? [] });
    setError("");
    setOpen(true);
  };

  const save = async () => {
    setError("");
    try {
      // Keep only ids of servers that still exist.
      const known = new Set(mcps.map((m) => m.id));
      const payload = { ...form, mcpDisabled: form.mcpDisabled.filter((id) => known.has(id)) };
      if (editing) await api.put(`/api/projects/${editing}`, payload);
      else await api.post("/api/projects", payload);
      setOpen(false);
      load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const remove = async (p: Project) => {
    if (!window.confirm(t("project.deleteConfirm"))) return;
    await api.del(`/api/projects/${p.id}`);
    load();
  };

  const newChat = async (p: Project) => {
    const c = await api.post<{ id: string }>("/api/conversations", { title: `${p.name}: ${t("chat.new")}`, projectId: p.id });
    navigate(`/chat/${c.id}`);
  };

  const perm = (m: string) => t(`perm.mode.${m || "inherit"}`);

  return (
    <div className="p-6 max-w-4xl mx-auto">
      <div className="flex items-center justify-between mb-5">
        <h1 className="text-xl font-semibold">{t("nav.projects")}</h1>
        <Button variant="accent" onClick={startNew}>+ {t("project.new")}</Button>
      </div>

      <div className="grid gap-3 md:grid-cols-2">
        {projects.map((p) => (
          <Card key={p.id}>
            <CardHeader>{p.name}</CardHeader>
            <p className="text-sm text-slate-400 line-clamp-3">{p.instructions || t("project.noInstructions")}</p>
            <div className="mt-3 flex flex-wrap gap-2">
              <Badge>{p.defaultModel || t("common.default")}</Badge>
              <Badge>{perm(p.defaultPermissionMode)}</Badge>
              {p.filesRoot && <Badge title={t("project.folder")}>📁 {p.filesRoot}</Badge>}
            </div>
            <div className="mt-3 flex gap-2">
              <Button size="sm" variant="accent" onClick={() => newChat(p)}>{t("project.newChat")}</Button>
              <Button size="sm" variant="outline" onClick={() => navigate(`/projects/${p.id}/files`)}>{t("project.files")}</Button>
              <Button size="sm" variant="outline" onClick={() => startEdit(p)}>{t("common.edit")}</Button>
              <Button size="sm" variant="ghost" onClick={() => remove(p)}>{t("common.delete")}</Button>
            </div>
          </Card>
        ))}
        {projects.length === 0 && <p className="text-slate-500 text-sm col-span-2">{t("common.none")}</p>}
      </div>

      <Modal open={open} onClose={() => setOpen(false)} title={editing ? t("common.edit") : t("project.new")}>
        <div className="space-y-3">
          <Input placeholder={t("project.name")} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          <Textarea placeholder={t("project.instructions")} rows={4} value={form.instructions} onChange={(e) => setForm({ ...form, instructions: e.target.value })} />
          <ModelSelect className="w-full" value={form.defaultModel} onChange={(v) => setForm({ ...form, defaultModel: v })} />
          <div className="text-xs text-slate-400">{t("project.defaultPermission")}</div>
          <PermissionSelect value={form.defaultPermissionMode}
            onChange={(v) => { if (v !== "root" || window.confirm(t("perm.rootConfirm"))) setForm({ ...form, defaultPermissionMode: v }); }} />
          <div className="text-xs text-slate-400">{t("gen.title")}</div>
          <GenerationFields value={form.generation} onChange={(generation) => setForm({ ...form, generation })} />
          <div className="text-xs text-slate-400">{t("project.mcp")}</div>
          <p className="text-xs text-slate-500">{t("project.mcpHint")}</p>
          {mcps.length === 0
            ? <p className="text-xs text-slate-500">{t("project.mcpNone")}</p>
            : (
              <div className="space-y-1">
                {mcps.map((m) => (
                  <label key={m.id} className={`flex items-center gap-2 text-sm ${m.enabled ? "" : "opacity-50"}`}>
                    <input type="checkbox" checked={!form.mcpDisabled.includes(m.id)} onChange={(e) => toggleMcp(m.id, e.target.checked)} />
                    <span>{m.name}</span>
                    <span className="text-xs text-slate-500">
                      {m.enabled ? t("project.mcpTools", { count: String((m.tools ?? []).length) }) : t("project.mcpOffGlobally")}
                    </span>
                  </label>
                ))}
              </div>
            )}
          {error && <p className="text-xs text-red-400">{error}</p>}
          <Button variant="accent" className="w-full justify-center" onClick={save} disabled={!form.name.trim()}>{t("common.save")}</Button>
        </div>
      </Modal>
    </div>
  );
}

/** A project's own files: everything in its folder, uploads land there too. */
export function ProjectFilesPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [project, setProject] = useState<Project | null>(null);
  useEffect(() => { if (id) api.get<Project>(`/api/projects/${id}`).then(setProject).catch(() => navigate("/projects")); }, [id, navigate]);
  if (!id) return null;
  return (
    <div>
      <div className="px-6 pt-4 max-w-4xl mx-auto flex items-center gap-2 text-sm">
        <button className="text-slate-400 hover:text-slate-200" onClick={() => navigate("/projects")}>← {t("nav.projects")}</button>
        {project?.filesRoot && <span className="text-xs text-slate-500 font-mono">📁 {project.filesRoot}</span>}
      </div>
      <FilesPage projectId={id} title={project ? `${project.name} · ${t("project.files")}` : t("project.files")} />
    </div>
  );
}
