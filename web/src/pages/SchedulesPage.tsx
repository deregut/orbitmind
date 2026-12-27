import { useEffect, useState } from "react";
import { api } from "../lib/client";
import { t } from "../lib/i18n";
import { Button } from "../components/ui/button";
import { Input, Textarea } from "../components/ui/input";
import { Select } from "../components/ui/select";
import { Card } from "../components/ui/card";
import { Badge } from "../components/ui/badge";
import { Modal } from "../components/ui/modal";

interface Schedule {
  id: string;
  name: string;
  type: string;
  spec: string;
  timezone: string;
  enabled: boolean;
  lastRun?: string | null;
  nextRun?: string | null;
  task?: { agentId: string; prompt: string } | null;
}
interface Agent { id: string; name: string }

const SPEC_EXAMPLE: Record<string, string> = { once: "2027-01-01T09:00", interval: "30m", daily: "09:00", weekly: "1 09:00", cron: "0 9 * * 1-5" };

export function SchedulesPage() {
  const [list, setList] = useState<Schedule[]>([]);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState("");
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const [form, setForm] = useState({ name: "", type: "daily", spec: "09:00", timezone: tz, agentId: "", prompt: "" });

  const load = () => {
    api.get<Schedule[]>("/api/schedules").then(setList).catch(() => {});
    api.get<Agent[]>("/api/agents").then(setAgents).catch(() => {});
  };
  useEffect(() => { load(); }, []);

  const save = async () => {
    setError("");
    try {
      await api.post("/api/schedules", {
        name: form.name, type: form.type, spec: form.spec, timezone: form.timezone, enabled: true,
        task: form.agentId && form.prompt.trim() ? { agentId: form.agentId, prompt: form.prompt } : null,
      });
      setOpen(false);
      load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const agentName = (id?: string) => agents.find((a) => a.id === id)?.name ?? "";

  return (
    <div className="p-6 max-w-4xl mx-auto">
      <div className="flex items-center justify-between mb-5">
        <h1 className="text-xl font-semibold">{t("schedule.title")}</h1>
        <Button variant="accent" onClick={() => { setError(""); setOpen(true); }}>+ {t("schedule.new")}</Button>
      </div>

      <div className="space-y-2">
        {list.map((s) => (
          <Card key={s.id} className="flex items-center gap-3 py-2.5">
            <span>⏰</span>
            <div className="flex-1 min-w-0">
              <div className="text-sm font-medium">{s.name}</div>
              <div className="text-xs text-slate-500 font-mono">{s.type} · {s.spec} · {s.timezone}</div>
              {s.task && <div className="text-xs text-slate-500 truncate">→ {agentName(s.task.agentId)}: {s.task.prompt}</div>}
              <div className="text-xs text-slate-500">
                {s.nextRun && <>{t("schedule.nextRun")}: {new Date(s.nextRun).toLocaleString()} </>}
                {s.lastRun && <>· {t("schedule.lastRun")}: {new Date(s.lastRun).toLocaleString()}</>}
              </div>
            </div>
            <Button size="sm" variant="outline" onClick={async () => { await api.put(`/api/schedules/${s.id}`, { enabled: !s.enabled }); load(); }}>
              {s.enabled ? t("schedule.enabledOn") : t("schedule.enabledOff")}
            </Button>
            <Button size="sm" variant="ghost" onClick={async () => { await api.del(`/api/schedules/${s.id}`); load(); }}>✕</Button>
          </Card>
        ))}
        {list.length === 0 && <p className="text-slate-500 text-sm">{t("common.none")}</p>}
      </div>

      <Modal open={open} onClose={() => setOpen(false)} title={t("schedule.new")}>
        <div className="space-y-3">
          <Input placeholder={t("schedule.namePlaceholder")} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          <Select className="w-full" value={form.type} onChange={(e) => setForm({ ...form, type: e.target.value, spec: SPEC_EXAMPLE[e.target.value] ?? "" })}>
            <option value="once">{t("schedule.typeOnce")}</option>
            <option value="interval">{t("schedule.typeInterval")}</option>
            <option value="daily">{t("schedule.typeDaily")}</option>
            <option value="weekly">{t("schedule.typeWeekly")}</option>
            <option value="cron">{t("schedule.typeCron")}</option>
          </Select>
          <Input placeholder={SPEC_EXAMPLE[form.type]} value={form.spec} onChange={(e) => setForm({ ...form, spec: e.target.value })} />
          <Input placeholder={t("schedule.timezonePlaceholder")} value={form.timezone} onChange={(e) => setForm({ ...form, timezone: e.target.value })} />
          <Select className="w-full" value={form.agentId} onChange={(e) => setForm({ ...form, agentId: e.target.value })}>
            <option value="">{t("schedule.pickAgent")}</option>
            {agents.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </Select>
          {form.agentId && <Textarea rows={3} placeholder={t("console.promptPlaceholder")} value={form.prompt} onChange={(e) => setForm({ ...form, prompt: e.target.value })} />}
          {error && <p className="text-xs text-red-400">{error}</p>}
          <Button variant="accent" className="w-full justify-center" onClick={save} disabled={!form.name || !form.spec}>{t("common.save")}</Button>
        </div>
      </Modal>
    </div>
  );
}
