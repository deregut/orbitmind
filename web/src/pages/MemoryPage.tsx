import { useEffect, useState } from "react";
import { api } from "../lib/client";
import { t } from "../lib/i18n";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Select } from "../components/ui/select";
import { Card } from "../components/ui/card";
import { Badge } from "../components/ui/badge";

interface Memory {
  id: string;
  scope: string;
  content: string;
  updatedAt: string;
}

export function MemoryPage() {
  const [memories, setMemories] = useState<Memory[]>([]);
  const [content, setContent] = useState("");
  const [scope, setScope] = useState("global");

  const load = () => api.get<Memory[]>("/api/memory").then(setMemories).catch(() => {});
  useEffect(() => { load(); }, []);

  const save = async () => {
    if (!content.trim()) return;
    await api.post("/api/memory", { content, scope });
    setContent("");
    load();
  };

  return (
    <div className="p-6 max-w-4xl mx-auto">
      <h1 className="text-xl font-semibold mb-1">{t("memory.title")}</h1>
      <p className="text-sm text-slate-500 mb-5">{t("memory.topK")}: 6</p>

      <div className="flex gap-2 mb-6">
        <Select value={scope} onChange={(e) => setScope(e.target.value)} className="w-40">
          <option value="global">{t("memory.scopeGlobal")}</option>
          <option value="project">{t("memory.scopeProject")}</option>
          <option value="conversation">{t("memory.scopeConversation")}</option>
        </Select>
        <Input placeholder={t("memory.save")} value={content} onChange={(e) => setContent(e.target.value)} />
        <Button variant="accent" onClick={save}>{t("memory.save")}</Button>
      </div>

      <div className="space-y-2">
        {memories.map((m) => (
          <Card key={m.id} className="flex items-start gap-3 py-2.5">
            <div className="flex-1 text-sm">{m.content}</div>
            <Badge>{m.scope}</Badge>
            <Button size="sm" variant="ghost" onClick={async () => { await api.del(`/api/memory/${m.id}`); load(); }}>✕</Button>
          </Card>
        ))}
        {memories.length === 0 && <p className="text-slate-500 text-sm">{t("common.none")}</p>}
      </div>
    </div>
  );
}
