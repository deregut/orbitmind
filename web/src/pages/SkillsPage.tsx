import { useEffect, useState } from "react";
import { api } from "../lib/client";
import { t } from "../lib/i18n";
import { Button } from "../components/ui/button";
import { Input, Textarea } from "../components/ui/input";
import { Card, CardHeader } from "../components/ui/card";
import { Modal } from "../components/ui/modal";

interface Skill {
  name: string;
  description: string;
  content?: string;
  files: string[];
}

type Mode = "paste" | "url";

export function SkillsPage() {
  const [skills, setSkills] = useState<Skill[]>([]);
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<Mode>("paste");
  const [markdown, setMarkdown] = useState("");
  const [url, setUrl] = useState("");
  /** Set when editing an existing skill, so a renamed heading still saves to it. */
  const [editing, setEditing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");

  const load = () => api.get<Skill[]>("/api/skills").then(setSkills).catch(() => {});
  useEffect(() => { load(); }, []);

  const openNew = () => {
    setEditing(null); setMode("paste"); setMarkdown(""); setUrl(""); setError(""); setOpen(true);
  };
  const openEdit = (s: Skill) => {
    setEditing(s.name); setMode("paste"); setMarkdown(s.content ?? ""); setUrl(""); setError(""); setOpen(true);
  };

  const save = async () => {
    setBusy(true); setError(""); setNote("");
    try {
      const r = await api.post<{ name: string; replaced: boolean }>("/api/skills/import",
        mode === "paste"
          ? { markdown, ...(editing ? { name: editing } : {}) }
          : { url });
      setOpen(false);
      setNote(t(r.replaced ? "skills.updated" : "skills.added", { name: r.name }));
      load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (s: Skill) => {
    if (!window.confirm(t("skills.confirmDelete", { name: s.name }))) return;
    await api.del(`/api/skills/${encodeURIComponent(s.name)}`);
    load();
  };

  const canSave = mode === "paste" ? markdown.trim().length > 0 : /^https?:\/\/\S+$/.test(url.trim());

  return (
    <div className="p-6 max-w-4xl mx-auto">
      <div className="flex items-center justify-between mb-5">
        <h1 className="text-xl font-semibold">{t("skills.title")}</h1>
        <Button variant="accent" onClick={openNew}>+ {t("skills.create")}</Button>
      </div>
      {note && <p className="text-sm text-emerald-400 mb-3">{note}</p>}

      <div className="grid gap-3 md:grid-cols-2">
        {skills.map((s) => (
          <Card key={s.name} className="cursor-pointer" onClick={() => openEdit(s)}>
            <div className="flex items-start gap-2">
              <CardHeader className="flex-1 min-w-0 truncate">{s.name}</CardHeader>
              <Button size="sm" variant="ghost" onClick={(e) => { e.stopPropagation(); void remove(s); }}>✕</Button>
            </div>
            <p className="text-sm text-slate-400 line-clamp-3">{s.description}</p>
          </Card>
        ))}
        {skills.length === 0 && <p className="text-slate-500 text-sm col-span-2">{t("common.none")}</p>}
      </div>

      <Modal open={open} onClose={() => setOpen(false)} title={editing ? editing : t("skills.create")}>
        <div className="space-y-3">
          {!editing && (
            <div className="flex gap-2">
              <Button size="sm" variant={mode === "paste" ? "accent" : "outline"} onClick={() => setMode("paste")}>{t("skills.modePaste")}</Button>
              <Button size="sm" variant={mode === "url" ? "accent" : "outline"} onClick={() => setMode("url")}>{t("skills.modeUrl")}</Button>
            </div>
          )}
          {mode === "paste" ? (
            <>
              <Textarea placeholder={t("skills.pastePlaceholder")} rows={14} className="font-mono text-xs"
                value={markdown} onChange={(e) => setMarkdown(e.target.value)} />
              <p className="text-xs text-slate-500">{t("skills.pasteHint")}</p>
            </>
          ) : (
            <>
              <Input placeholder="https://github.com/owner/repo/blob/main/skills/x/SKILL.md" value={url}
                onChange={(e) => setUrl(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && canSave) void save(); }} />
              <p className="text-xs text-slate-500">{t("skills.urlHint")}</p>
            </>
          )}
          {error && <p className="text-sm text-red-400">{error}</p>}
          <Button variant="accent" className="w-full justify-center" disabled={!canSave || busy} onClick={save}>
            {busy ? "…" : t("common.save")}
          </Button>
        </div>
      </Modal>
    </div>
  );
}
