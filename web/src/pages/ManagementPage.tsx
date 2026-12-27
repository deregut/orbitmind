import { useEffect, useState } from "react";
import { api } from "../lib/client";
import { t } from "../lib/i18n";
import { Button } from "../components/ui/button";
import { Card, CardHeader } from "../components/ui/card";
import { Badge } from "../components/ui/badge";

interface Backup { key: string; size: number; createdAt: number; }
interface Secret { id: string; name: string; allowedDomains: string[]; }

export function ManagementPage() {
  const [backups, setBackups] = useState<Backup[]>([]);
  const [health, setHealth] = useState<{ ok: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [secretForm, setSecretForm] = useState({ name: "", value: "", allowedDomains: "" });
  const [secrets, setSecrets] = useState<Secret[]>([]);
  const [msg, setMsg] = useState("");
  const [warn, setWarn] = useState("");
  const [audit, setAudit] = useState<Array<{ id: string; action: string; detail: unknown; createdAt: string }>>([]);

  const loadSecrets = () => api.get<Secret[]>("/api/vault").then(setSecrets).catch(() => {});
  useEffect(() => {
    api.get<{ ok: boolean }>("/api/health").then(setHealth).catch(() => {});
    api.get<Backup[]>("/api/backups").then(setBackups).catch(() => {});
    loadSecrets();
    api.get<typeof audit>("/api/audit").then(setAudit).catch(() => {});
  }, []);

  const createBackup = async () => {
    setBusy(true);
    setMsg("");
    setWarn("");
    try {
      const r = await api.post<{ objectsMissing?: number }>("/api/backups");
      setBackups(await api.get<Backup[]>("/api/backups"));
      // A backup with missing bodies is not a full backup: say so.
      if (r.objectsMissing) setWarn(t("admin.backupMissing", { n: r.objectsMissing }));
    }
    catch (e) { setMsg((e as Error).message); }
    finally { setBusy(false); }
  };

  const restore = async (key: string) => {
    if (!window.confirm(t("admin.restoreConfirm"))) return;
    setBusy(true);
    setMsg("");
    setWarn("");
    try {
      const r = await api.post<{ objectsMissing?: string[] }>("/api/backups/restore", { storageKey: key });
      if (r.objectsMissing?.length) {
        // Don't reload past the warning: some bodies did not come back.
        setWarn(t("admin.restoreMissing", { n: r.objectsMissing.length }));
      } else {
        window.location.reload();
      }
    }
    catch (e) { setMsg((e as Error).message); }
    finally { setBusy(false); }
  };

  const addSecret = async () => {
    setMsg("");
    const allowedDomains = secretForm.allowedDomains.split(",").map((s) => s.trim()).filter(Boolean);
    if (!allowedDomains.length) return setMsg(t("vault.domainsRequired"));
    try {
      await api.post("/api/vault", { name: secretForm.name, value: secretForm.value, allowedDomains });
      setSecretForm({ name: "", value: "", allowedDomains: "" });
      loadSecrets();
    } catch (e) {
      setMsg((e as Error).message);
    }
  };

  return (
    <div className="p-6 max-w-4xl mx-auto space-y-6">
      <h1 className="text-xl font-semibold">{t("admin.title")}</h1>

      <Card>
        <CardHeader>{t("admin.status")}</CardHeader>
        <div className="flex items-center gap-2">
          <span className={`w-2.5 h-2.5 rounded-full ${health?.ok ? "bg-green-500" : "bg-red-500"}`} />
          <span className={`text-sm ${health?.ok ? "text-green-400" : "text-red-400"}`}>
            {health?.ok ? t("admin.statusOk") : t("admin.statusDbUnreachable")}
          </span>
        </div>
      </Card>

      <Card>
        <CardHeader>{t("admin.backup")}</CardHeader>
        <div className="flex gap-2 mb-3">
          <Button variant="accent" onClick={createBackup} loading={busy}>{t("admin.backupNow")}</Button>
        </div>
        {warn && <p className="text-sm text-amber-300 mb-3">{warn}</p>}
        <div className="space-y-2">
          {backups.map((b) => (
            <div key={b.key} className="flex items-center gap-3 text-sm">
              <span className="flex-1 font-mono text-xs truncate">{b.key}</span>
              <Badge>{(b.size / 1024).toFixed(1)} KB</Badge>
              <Button size="sm" variant="outline" onClick={() => restore(b.key)}>{t("admin.restore")}</Button>
            </div>
          ))}
          {backups.length === 0 && <p className="text-xs text-slate-500">{t("common.none")}</p>}
        </div>
      </Card>

      <Card>
        <CardHeader>{t("settings.vault")}</CardHeader>
        <div className="grid grid-cols-1 md:grid-cols-[1fr_1fr_1fr_auto] gap-2">
          <input className="h-9 rounded-lg bg-ink-900 border border-ink-700 px-3 text-sm" placeholder={t("settings.vaultName")} value={secretForm.name} onChange={(e) => setSecretForm({ ...secretForm, name: e.target.value })} />
          <input type="password" className="h-9 rounded-lg bg-ink-900 border border-ink-700 px-3 text-sm" placeholder={t("settings.vaultValue")} value={secretForm.value} onChange={(e) => setSecretForm({ ...secretForm, value: e.target.value })} />
          <input className="h-9 rounded-lg bg-ink-900 border border-ink-700 px-3 text-sm" placeholder={t("settings.vaultAllowed")} value={secretForm.allowedDomains} onChange={(e) => setSecretForm({ ...secretForm, allowedDomains: e.target.value })} />
          <Button variant="accent" onClick={addSecret}>+</Button>
        </div>
        <div className="mt-3 space-y-1">
          {secrets.map((s) => (
            <div key={s.id} className="flex items-center gap-3 text-sm">
              <span className="font-mono text-xs">{s.name}</span>
              <span className="flex-1 text-xs text-slate-500 truncate">{s.allowedDomains.join(", ")}</span>
              <Button size="sm" variant="ghost" onClick={async () => { await api.del(`/api/vault/${s.id}`); loadSecrets(); }}>✕</Button>
            </div>
          ))}
        </div>
      </Card>
      {msg && <p className="text-sm text-red-400">{msg}</p>}

      <Card>
        <CardHeader>{t("admin.auditLog")}</CardHeader>
        <div className="max-h-72 overflow-y-auto space-y-1">
          {audit.map((a) => (
            <div key={a.id} className="flex gap-3 text-xs">
              <span className="text-slate-500 whitespace-nowrap">{new Date(a.createdAt).toLocaleString()}</span>
              <span className="font-mono text-slate-300">{a.action}</span>
              <span className="text-slate-500 truncate">{JSON.stringify(a.detail)}</span>
            </div>
          ))}
          {audit.length === 0 && <p className="text-xs text-slate-500">{t("common.none")}</p>}
        </div>
      </Card>
    </div>
  );
}
