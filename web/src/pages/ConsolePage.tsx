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
import { InteractionCard, type Interaction } from "../components/InteractionCard";
import { BUILTIN_TOOLS } from "@orbitmind/shared";
import { PermissionSelect } from "../components/PermissionSelect";
import { GenerationFields } from "../components/GenerationFields";
import type { GenerationParams } from "@orbitmind/shared";

interface Agent { id: string; name: string; description?: string; model: string; systemPrompt?: string | null; tools: string[]; enabled: boolean; projectId?: string | null; a2aEnabled?: boolean; permissionMode?: string; maxSteps?: number | null; generation?: GenerationParams }
interface Task { id: string; title: string; status: string; priority: string; agentId: string; result?: string | null; conversationId?: string | null; dependsOn: string[]; createdAt: string }
interface Remote { id: string; name: string; url: string; enabled: boolean; card?: { name?: string; description?: string; skills?: Array<{ name?: string }> } | null }
type Tab = "agents" | "tasks" | "approvals" | "remote";

const STATUS_COLOR: Record<string, string> = {
  done: "bg-green-900/40 text-green-300", failed: "bg-red-900/40 text-red-300", running: "bg-blue-900/40 text-blue-300",
  cancelled: "bg-ink-800 text-slate-500",
};

export function ConsolePage() {
  const navigate = useNavigate();
  const [tab, setTab] = useState<Tab>("agents");
  const [agents, setAgents] = useState<Agent[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [pending, setPending] = useState<Interaction[]>([]);
  const [remotes, setRemotes] = useState<Remote[]>([]);
  const [editing, setEditing] = useState<Partial<Agent> | null>(null);
  const [taskForm, setTaskForm] = useState({ agentId: "", title: "", prompt: "", priority: "normal", dependsOn: [] as string[] });
  const [remoteForm, setRemoteForm] = useState({ name: "", url: "", token: "" });
  const [error, setError] = useState("");
  const [expanded, setExpanded] = useState<string | null>(null);

  const [a2aToken, setA2aToken] = useState<{ name: string; path: string; token: string } | null>(null);
  const exposeA2A = async (a: Agent) => {
    const r = await api.post<{ path: string; token: string }>(`/api/agents/${a.id}/a2a`);
    setA2aToken({ name: a.name, path: r.path, token: r.token });
    load();
  };
  const stopA2A = async (a: Agent) => {
    if (!window.confirm(t("console.a2aStopConfirm"))) return;
    await api.del(`/api/agents/${a.id}/a2a`);
    load();
  };

  const load = () => {
    api.get<Agent[]>("/api/agents").then(setAgents).catch(() => {});
    api.get<Task[]>("/api/tasks").then(setTasks).catch(() => {});
    api.get<Interaction[]>("/api/approvals").then((l) => setPending(l.filter((i) => i.kind !== "client_exec"))).catch(() => {});
    api.get<Remote[]>("/api/remote-agents").then(setRemotes).catch(() => {});
  };
  useEffect(() => {
    load();
    // Pause while hidden (each load is four API calls); refresh at once
    // when the tab comes back.
    const iv = setInterval(() => { if (!document.hidden) load(); }, 4000);
    const onVisible = () => { if (!document.hidden) load(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(iv);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  const wrap = async (fn: () => Promise<unknown>) => {
    setError("");
    try { await fn(); load(); } catch (e) { setError((e as Error).message); }
  };

  const saveAgent = () => wrap(async () => {
    if (!editing) return;
    const payload = {
      name: editing.name, description: editing.description ?? "", model: editing.model ?? "",
      systemPrompt: editing.systemPrompt ?? undefined, tools: editing.tools ?? [], enabled: editing.enabled ?? true,
      permissionMode: editing.permissionMode ?? "inherit", maxSteps: editing.maxSteps ?? null, generation: editing.generation ?? {},
    };
    if (editing.id) await api.put(`/api/agents/${editing.id}`, payload);
    else await api.post("/api/agents", payload);
    setEditing(null);
  });

  const addTask = () => wrap(async () => {
    await api.post("/api/tasks", taskForm);
    setTaskForm({ agentId: "", title: "", prompt: "", priority: "normal", dependsOn: [] });
  });

  const addRemote = () => wrap(async () => {
    await api.post("/api/remote-agents", { name: remoteForm.name, url: remoteForm.url, token: remoteForm.token || undefined });
    setRemoteForm({ name: "", url: "", token: "" });
  });

  const agentName = (id: string) => agents.find((a) => a.id === id)?.name ?? id.slice(0, 8);

  return (
    <div className="p-6 max-w-5xl mx-auto">
      <h1 className="text-xl font-semibold mb-5">{t("console.title")}</h1>
      <div className="flex gap-2 mb-5">
        {(["agents", "tasks", "approvals", "remote"] as const).map((k) => (
          <Button key={k} variant={tab === k ? "accent" : "outline"} size="sm" onClick={() => setTab(k)}>
            {t(`console.${k}`)}
            {k === "approvals" && pending.length > 0 && <Badge className="bg-white/20">{pending.length}</Badge>}
          </Button>
        ))}
      </div>
      {error && <p className="text-sm text-red-400 mb-3">{error}</p>}

      {tab === "agents" && (
        <div className="space-y-3">
          <Button variant="accent" size="sm" onClick={() => setEditing({ name: "", model: "", tools: [], enabled: true })}>+ {t("console.newAgent")}</Button>
          {a2aToken && (
            <Card className="border-amber-700/60">
              <CardHeader>{t("console.a2aTokenOnce", { name: a2aToken.name })}</CardHeader>
              <div className="text-xs space-y-1 font-mono break-all">
                <div>URL: {window.location.origin}{a2aToken.path}</div>
                <div>Agent card: {window.location.origin}{a2aToken.path}/.well-known/agent-card.json</div>
                <div>Authorization: Bearer {a2aToken.token}</div>
              </div>
              <Button size="sm" variant="ghost" className="mt-2" onClick={() => setA2aToken(null)}>{t("common.close")}</Button>
            </Card>
          )}
          <div className="grid gap-2 md:grid-cols-2">
            {agents.map((a) => (
              <Card key={a.id} className="flex flex-wrap items-center gap-2 py-2.5">
                <div className="flex-1 min-w-0">
                  <div className="text-sm font-medium">{a.name}</div>
                  <div className="text-xs text-slate-500 truncate">{a.model || t("common.default")} · {a.tools.length ? t("files.tools", { n: a.tools.length }) : t("console.allTools")}</div>
                </div>
                <Badge className={a.enabled ? "bg-green-900/40 text-green-300" : ""}>{a.enabled ? t("console.enabledOn") : t("console.enabledOff")}</Badge>
                {a.a2aEnabled && <Badge className="bg-accent-700/30 text-accent-300">A2A</Badge>}
                <Button size="sm" variant="outline" onClick={() => exposeA2A(a)}>{a.a2aEnabled ? t("console.a2aNewToken") : t("console.a2aExpose")}</Button>
                {a.a2aEnabled && <Button size="sm" variant="ghost" onClick={() => stopA2A(a)}>{t("console.a2aStop")}</Button>}
                <Button size="sm" variant="outline" onClick={() => setEditing(a)}>{t("common.edit")}</Button>
              </Card>
            ))}
            {agents.length === 0 && <p className="text-slate-500 text-sm">{t("common.none")}</p>}
          </div>
        </div>
      )}

      {tab === "tasks" && (
        <div className="space-y-4">
          <Card>
            <CardHeader>{t("console.dispatch")}</CardHeader>
            <div className="grid gap-2">
              <div className="flex gap-2">
                <Select value={taskForm.agentId} onChange={(e) => setTaskForm({ ...taskForm, agentId: e.target.value })}>
                  <option value="">{t("console.selectAgent")}</option>
                  {agents.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                </Select>
                <Input placeholder={t("console.titlePlaceholder")} value={taskForm.title} onChange={(e) => setTaskForm({ ...taskForm, title: e.target.value })} />
                <Select value={taskForm.priority} onChange={(e) => setTaskForm({ ...taskForm, priority: e.target.value })}>
                  <option value="low">{t("console.priorityLow")}</option>
                  <option value="normal">{t("console.priorityNormal")}</option>
                  <option value="high">{t("console.priorityHigh")}</option>
                </Select>
              </div>
              <Textarea placeholder={t("console.promptPlaceholder")} value={taskForm.prompt} onChange={(e) => setTaskForm({ ...taskForm, prompt: e.target.value })} />
              {tasks.some((x) => x.status === "queued" || x.status === "running") && (
                <div className="flex flex-wrap gap-2 text-xs text-slate-400 items-center">
                  {t("console.dependsOn")}:
                  {tasks.filter((x) => x.status !== "cancelled" && x.status !== "failed").slice(0, 20).map((x) => (
                    <label key={x.id} className="flex items-center gap-1">
                      <input type="checkbox" checked={taskForm.dependsOn.includes(x.id)}
                        onChange={(e) => setTaskForm({ ...taskForm, dependsOn: e.target.checked ? [...taskForm.dependsOn, x.id] : taskForm.dependsOn.filter((d) => d !== x.id) })} />
                      {x.title}
                    </label>
                  ))}
                </div>
              )}
              <Button variant="accent" onClick={addTask} disabled={!taskForm.agentId || !taskForm.title || !taskForm.prompt}>{t("console.dispatch")}</Button>
            </div>
          </Card>
          <div className="space-y-2">
            {tasks.map((task) => (
              <Card key={task.id} className="py-2.5">
                <div className="flex items-center gap-3 cursor-pointer" onClick={() => setExpanded(expanded === task.id ? null : task.id)}>
                  <div className="flex-1 min-w-0">
                    <div className="text-sm font-medium">{task.title}</div>
                    <div className="text-xs text-slate-500">{agentName(task.agentId)} · {new Date(task.createdAt).toLocaleString()}</div>
                  </div>
                  <Badge>{t(`console.priority${task.priority[0]!.toUpperCase()}${task.priority.slice(1)}`)}</Badge>
                  <Badge className={STATUS_COLOR[task.status] ?? ""}>{task.status}</Badge>
                  {(task.status === "queued" || task.status === "running") && <Button size="sm" variant="ghost" onClick={(e) => { e.stopPropagation(); wrap(() => api.post(`/api/tasks/${task.id}/cancel`)); }}>{t("common.cancel")}</Button>}
                  {task.conversationId && <Button size="sm" variant="ghost" onClick={(e) => { e.stopPropagation(); navigate(`/chat/${task.conversationId}`); }}>↗</Button>}
                </div>
                {expanded === task.id && task.result && <pre className="mt-2 text-xs text-slate-300 whitespace-pre-wrap max-h-64 overflow-auto">{task.result}</pre>}
              </Card>
            ))}
            {tasks.length === 0 && <p className="text-slate-500 text-sm">{t("common.none")}</p>}
          </div>
        </div>
      )}

      {tab === "approvals" && (
        <div className="space-y-2">
          {pending.map((it) => (
            <div key={it.id}>
              {it.conversationId && <button className="text-xs text-slate-500 hover:text-slate-300 mb-1" onClick={() => navigate(`/chat/${it.conversationId}`)}>↗ {t("chat.conversation")}</button>}
              <InteractionCard item={it} onDone={load} />
            </div>
          ))}
          {pending.length === 0 && <p className="text-slate-500 text-sm">{t("common.none")}</p>}
        </div>
      )}

      {tab === "remote" && (
        <div className="space-y-4">
          <Card>
            <CardHeader>{t("console.addRemote")}</CardHeader>
            <p className="text-xs text-slate-500 mb-2">{t("console.remoteHint")}</p>
            <div className="grid md:grid-cols-[1fr_2fr_1fr_auto] gap-2">
              <Input placeholder={t("console.namePlaceholder")} value={remoteForm.name} onChange={(e) => setRemoteForm({ ...remoteForm, name: e.target.value })} />
              <Input placeholder="https://agent.example.com" value={remoteForm.url} onChange={(e) => setRemoteForm({ ...remoteForm, url: e.target.value })} />
              <Input type="password" autoComplete="off" placeholder={t("console.tokenPaste")} value={remoteForm.token} onChange={(e) => setRemoteForm({ ...remoteForm, token: e.target.value })} />
              <Button variant="accent" onClick={addRemote} disabled={!remoteForm.name || !remoteForm.url}>+</Button>
            </div>
          </Card>
          {remotes.map((r) => (
            <Card key={r.id} className="flex items-center gap-3 py-2.5">
              <span>🌐</span>
              <div className="flex-1 min-w-0">
                <div className="text-sm font-medium">{r.name} <span className="text-xs text-slate-500">{r.card?.name}</span></div>
                <div className="text-xs text-slate-500 truncate">{r.card?.description ?? r.url}</div>
                {!!r.card?.skills?.length && <div className="text-xs text-slate-500 truncate">{r.card.skills.map((s) => s.name).filter(Boolean).join(", ")}</div>}
              </div>
              <Button size="sm" variant="ghost" onClick={() => wrap(() => api.post(`/api/remote-agents/${r.id}/refresh`))}>↻</Button>
              <Button size="sm" variant="outline" onClick={() => wrap(() => api.put(`/api/remote-agents/${r.id}`, { enabled: !r.enabled }))}>{r.enabled ? t("console.enabledOn") : t("console.enabledOff")}</Button>
              <Button size="sm" variant="ghost" onClick={() => wrap(() => api.del(`/api/remote-agents/${r.id}`))}>✕</Button>
            </Card>
          ))}
          {remotes.length === 0 && <p className="text-slate-500 text-sm">{t("common.none")}</p>}
        </div>
      )}

      <Modal open={!!editing} onClose={() => setEditing(null)} title={editing?.id ? t("common.edit") : t("console.newAgent")}>
        {editing && (
          <div className="space-y-3">
            <Input placeholder={t("console.namePlaceholder")} value={editing.name ?? ""} onChange={(e) => setEditing({ ...editing, name: e.target.value })} />
            <ModelSelect className="w-full" value={editing.model ?? ""} onChange={(v) => setEditing({ ...editing, model: v })} />
            <Textarea rows={4} placeholder={t("console.systemPrompt")} value={editing.systemPrompt ?? ""} onChange={(e) => setEditing({ ...editing, systemPrompt: e.target.value })} />
            <div className="text-xs text-slate-400">{t("console.toolsHint")}</div>
            <div className="max-h-40 overflow-y-auto grid grid-cols-2 gap-1">
              {[...BUILTIN_TOOLS.map((x) => x.name), "mcp"].map((name) => (
                <label key={name} className="flex items-center gap-2 text-xs font-mono">
                  <input type="checkbox" checked={(editing.tools ?? []).includes(name)}
                    onChange={(e) => setEditing({ ...editing, tools: e.target.checked ? [...(editing.tools ?? []), name] : (editing.tools ?? []).filter((n) => n !== name) })} />
                  {name}
                </label>
              ))}
            </div>
            <div className="text-xs text-slate-400">{t("console.permission")}</div>
            <PermissionSelect value={editing.permissionMode ?? "inherit"}
              onChange={(v) => { if (v !== "root" || window.confirm(t("perm.rootConfirm"))) setEditing({ ...editing, permissionMode: v }); }} />
            <div className="text-xs text-slate-400">{t("gen.title")}</div>
            <GenerationFields value={editing.generation} onChange={(generation) => setEditing({ ...editing, generation })} />
            <Input type="number" min={1} max={1000} placeholder={t("console.maxSteps")} value={editing.maxSteps ?? ""}
              onChange={(e) => setEditing({ ...editing, maxSteps: e.target.value === "" ? null : Math.max(1, Math.min(1000, Math.floor(Number(e.target.value)) || 1)) })} />
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={editing.enabled ?? true} onChange={(e) => setEditing({ ...editing, enabled: e.target.checked })} />{t("settings.enabled")}</label>
            <Button variant="accent" className="w-full justify-center" onClick={saveAgent} disabled={!editing.name}>{t("common.save")}</Button>
          </div>
        )}
      </Modal>
    </div>
  );
}
