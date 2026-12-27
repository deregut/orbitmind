import { useEffect, useState } from "react";
import { api } from "../lib/client";
import { t } from "../lib/i18n";
import { Button } from "../components/ui/button";
import { Card } from "../components/ui/card";
import { Badge } from "../components/ui/badge";
import { extractText, ACCEPT } from "../lib/extract-text";

interface Doc {
  id: string;
  filename: string;
  size: number;
  chunkCount: number;
}

export function KnowledgeBasePage() {
  const [docs, setDocs] = useState<Doc[]>([]);
  const [error, setError] = useState("");
  const load = () => api.get<Doc[]>("/api/kb").then(setDocs).catch(() => {});
  useEffect(() => { load(); }, []);

  const [progress, setProgress] = useState("");
  const upload = async (list: FileList) => {
    setError("");
    for (const file of Array.from(list)) {
      try {
        setProgress(file.name);
        const text = await extractText(file, (m) => setProgress(`${file.name} · ${m}`));
        if (!text.trim()) throw new Error(`${file.name}: no text found`);
        setProgress(`${file.name} · ${t("kb.indexing")}`);
        await api.post("/api/kb/documents", { filename: file.name, mime: file.type || "text/plain", text });
      } catch (e) {
        setError((e as Error).message);
      }
    }
    setProgress("");
    load();
  };

  return (
    <div className="p-6 max-w-4xl mx-auto">
      <div className="flex items-center justify-between mb-5">
        <div>
          <h1 className="text-xl font-semibold">{t("kb.title")}</h1>
          <p className="text-sm text-slate-500 mt-1">{t("kb.hybrid")}</p>
        </div>
        <label className="cursor-pointer inline-flex items-center h-9 px-4 rounded-lg bg-accent text-white text-sm font-medium hover:opacity-90">
          {t("kb.upload")}
          <input type="file" multiple accept={ACCEPT} className="hidden" onChange={(e) => { if (e.target.files?.length) upload(e.target.files); e.target.value = ""; }} />
        </label>
      </div>
      {progress && <p className="text-sm text-slate-400 mb-3 animate-pulse">{progress}</p>}
      {error && <p className="text-sm text-red-400 mb-3">{error}</p>}

      <div className="space-y-2">
        {docs.map((d) => (
          <Card key={d.id} className="flex items-center gap-3 py-2.5">
            <span>📚</span>
            <div className="flex-1">
              <div className="text-sm font-medium">{d.filename}</div>
              <div className="text-xs text-slate-500">{(d.size / 1024).toFixed(1)} KB</div>
            </div>
            <Badge>{d.chunkCount} {t("kb.chunks")}</Badge>
            <Button size="sm" variant="ghost" onClick={async () => { await api.del(`/api/kb/documents/${d.id}`); load(); }}>✕</Button>
          </Card>
        ))}
        {docs.length === 0 && <p className="text-slate-500 text-sm">{t("common.none")}</p>}
      </div>
    </div>
  );
}
