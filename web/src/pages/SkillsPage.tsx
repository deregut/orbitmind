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
  files: string[];
}

export function SkillsPage() {
  const [skills, setSkills] = useState<Skill[]>([]);
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ name: "", description: "", content: "" });

  const load = () => api.get<Skill[]>("/api/skills").then(setSkills).catch(() => {});
  useEffect(() => { load(); }, []);

  const save = async () => {
    await api.put(`/api/skills/${form.name}`, { name: form.name, description: form.description, content: form.content, files: [] });
    setOpen(false);
    load();
  };

  return (
    <div className="p-6 max-w-4xl mx-auto">
      <div className="flex items-center justify-between mb-5">
        <h1 className="text-xl font-semibold">{t("skills.title")}</h1>
        <Button variant="accent" onClick={() => setOpen(true)}>+ {t("skills.create")}</Button>
      </div>

      <div className="grid gap-3 md:grid-cols-2">
        {skills.map((s) => (
          <Card key={s.name}>
            <CardHeader>{s.name}</CardHeader>
            <p className="text-sm text-slate-400">{s.description}</p>
          </Card>
        ))}
        {skills.length === 0 && <p className="text-slate-500 text-sm col-span-2">{t("common.none")}</p>}
      </div>

      <Modal open={open} onClose={() => setOpen(false)} title={t("skills.create")}>
        <div className="space-y-3">
          <Input placeholder="name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          <Input placeholder={t("skills.description")} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
          <Textarea placeholder="SKILL.md content" rows={8} value={form.content} onChange={(e) => setForm({ ...form, content: e.target.value })} />
          <Button variant="accent" className="w-full" onClick={save}>{t("common.save")}</Button>
        </div>
      </Modal>
    </div>
  );
}
