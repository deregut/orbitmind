import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { api } from "../lib/client";
import { t } from "../lib/i18n";
import { Button } from "../components/ui/button";
import { Input, Textarea } from "../components/ui/input";
import { Select } from "../components/ui/select";
import { Card, CardHeader } from "../components/ui/card";
import { Badge } from "../components/ui/badge";
import { Modal } from "../components/ui/modal";
import { ModelSelect } from "../components/ModelSelect";

interface Project {
  id: string;
  name: string;
  instructions: string;
  defaultModel: string;
  defaultPermissionMode: string;
  filesRoot?: string | null;
}

const EMPTY = { name: "", instructions: "", defaultModel: "", defaultPermissionMode: "ask", filesRoot: "" };

export function ProjectsPage() {
  const navigate = useNavigate();
  const [projects, setProjects] = useState<Project[]>([]);
  const [editing, setEditing] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState(EMPTY);
  const [error, setError] = useState("");

  const load = () => api.get<Project[]>("/api/projects").then(setProjects).catch(() => {});
  useEffect(() => { load(); }, []);

  const startNew = () => { setEditing(null); setForm(EMPTY); setError(""); setOpen(true); };
  const startEdit = (p: Project) => {
    setEditing(p.id);
    setForm({ name: p.name, instructions: p.instructions, defaultModel: p.defaultModel, defaultPermissionMode: p.defaultPermissionMode, filesRoot: p.filesRoot ?? "" });
    setError("");
    setOpen(true);
  };

  const save = async () => {
    setError("");
    try {
      const payload = { ...form, filesRoot: form.filesRoot.trim() || undefined };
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

  const perm = (m: string) => (m === "auto" ? t("project.permissionAuto") : m === "deny" ? t("project.permissionDeny") : t("project.permissionAsk"));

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
              {p.filesRoot && <Badge>📁 {p.filesRoot}</Badge>}
            </div>
            <div className="mt-3 flex gap-2">
              <Button size="sm" variant="accent" onClick={() => newChat(p)}>{t("project.newChat")}</Button>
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
          <Input placeholder={t("project.filesRootPh")} value={form.filesRoot} onChange={(e) => setForm({ ...form, filesRoot: e.target.value })} />
          <Select className="w-full" value={form.defaultPermissionMode} onChange={(e) => setForm({ ...form, defaultPermissionMode: e.target.value })}>
            <option value="ask">{t("project.permissionAsk")}</option>
            <option value="auto">{t("project.permissionAuto")}</option>
            <option value="deny">{t("project.permissionDeny")}</option>
          </Select>
          {error && <p className="text-xs text-red-400">{error}</p>}
          <Button variant="accent" className="w-full justify-center" onClick={save} disabled={!form.name.trim()}>{t("common.save")}</Button>
        </div>
      </Modal>
    </div>
  );
}
