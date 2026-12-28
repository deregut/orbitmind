import { useEffect, useState } from "react";
import { api } from "../lib/client";
import { t } from "../lib/i18n";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Select } from "../components/ui/select";
import { Card, CardHeader } from "../components/ui/card";
import { Badge } from "../components/ui/badge";
import { Modal } from "../components/ui/modal";
import { BUILTIN_TOOLS } from "@orbitmind/shared";

interface Mcp { id: string; name: string; transport: string; url: string; enabled: boolean; tools: string[]; error?: string }
interface Toolbox { id: string; name: string; enabled: boolean; toolNames: string[]; path: string; hasToken: boolean }

export function McpPage() {
  const [list, setList] = useState<Mcp[]>([]);
  const [boxes, setBoxes] = useState<Toolbox[]>([]);
  const [open, setOpen] = useState(false);
  const [boxOpen, setBoxOpen] = useState(false);
  const [form, setForm] = useState({ name: "", transport: "http", url: "", token: "" });
  const [boxForm, setBoxForm] = useState<{ name: string; toolNames: string[] }>({ name: "", toolNames: [] });
  const [token, setToken] = useState<{ path: string; token: string } | null>(null);
  const [msg, setMsg] = useState("");

  const load = () => {
    api.get<Mcp[]>("/api/mcp").then(setList).catch(() => {});
    api.get<Toolbox[]>("/api/mcp-toolboxes").then(setBoxes).catch(() => {});
  };
  useEffect(() => { load(); }, []);

  const save = async () => {
    setMsg("");
    try {
      const r = await api.post<Mcp>("/api/mcp", {
        name: form.name, transport: form.transport, url: form.url,
        token: form.token || undefined,
      });
      if (r.error) setMsg(`${r.name}: ${r.error}`);
      setOpen(false);
      setForm({ name: "", transport: "http", url: "", token: "" });
      load();
    } catch (e) {
      setMsg((e as Error).message);
    }
  };
  const refresh = async (m: Mcp) => {
    setMsg("");
    try { await api.post(`/api/mcp/${m.id}/refresh`); load(); } catch (e) { setMsg(`${m.name}: ${(e as Error).message}`); }
  };

  const saveBox = async () => {
    const r = await api.post<{ path: string; token: string }>("/api/mcp-toolboxes", { ...boxForm, enabled: true });
    setBoxOpen(false);
    setBoxForm({ name: "", toolNames: [] });
    setToken({ path: r.path, token: r.token });
    load();
  };
  const rotate = async (b: Toolbox) => {
    const r = await api.post<{ token: string }>(`/api/mcp-toolboxes/${b.id}/token`);
    setToken({ path: b.path, token: r.token });
  };

  return (
    <div className="p-6 max-w-4xl mx-auto space-y-8">
      <section>
        <div className="flex items-center justify-between mb-4">
          <h1 className="text-xl font-semibold">{t("mcp.title")}</h1>
          <Button variant="accent" onClick={() => setOpen(true)}>+ {t("mcp.add")}</Button>
        </div>
        {msg && <p className="text-sm text-red-400 mb-2">{msg}</p>}
        <div className="space-y-2">
          {list.map((m) => (
            <Card key={m.id} className="flex items-center gap-3 py-2.5">
              <span>🔌</span>
              <div className="flex-1 min-w-0">
                <div className="text-sm font-medium">{m.name}</div>
                <div className="text-xs text-slate-500 font-mono truncate">{m.url}</div>
                {m.tools.length > 0 && <div className="text-xs text-slate-500 truncate">{m.tools.join(", ")}</div>}
              </div>
              <Badge>{m.transport}</Badge>
              <Badge>{t("files.tools", { n: m.tools.length })}</Badge>
              <Button size="sm" variant="ghost" onClick={() => refresh(m)}>↻</Button>
              <Button size="sm" variant="outline" onClick={async () => { await api.put(`/api/mcp/${m.id}`, { enabled: !m.enabled }); load(); }}>
                {m.enabled ? t("mcp.enabledOn") : t("mcp.enabledOff")}
              </Button>
              <Button size="sm" variant="ghost" onClick={async () => { await api.del(`/api/mcp/${m.id}`); load(); }}>✕</Button>
            </Card>
          ))}
          {list.length === 0 && <p className="text-slate-500 text-sm">{t("common.none")}</p>}
        </div>
      </section>

      <section>
        <div className="flex items-center justify-between mb-2">
          <h2 className="text-lg font-semibold">{t("mcp.toolboxes")}</h2>
          <Button variant="outline" onClick={() => setBoxOpen(true)}>+ {t("mcp.newToolbox")}</Button>
        </div>
        <p className="text-xs text-slate-500 mb-3">{t("mcp.toolboxHint")}</p>
        {token && (
          <Card className="mb-3 border-amber-700/60">
            <CardHeader>{t("mcp.tokenOnce")}</CardHeader>
            <div className="text-xs space-y-1 font-mono break-all">
              <div>URL: {window.location.origin}{token.path}</div>
              <div>SSE: {window.location.origin}{token.path}/sse</div>
              <div>Authorization: Bearer {token.token}</div>
            </div>
            <Button size="sm" variant="ghost" className="mt-2" onClick={() => setToken(null)}>{t("common.close")}</Button>
          </Card>
        )}
        <div className="space-y-2">
          {boxes.map((b) => (
            <Card key={b.id} className="flex items-center gap-3 py-2.5">
              <span>🧰</span>
              <div className="flex-1 min-w-0">
                <div className="text-sm font-medium">{b.name}</div>
                <div className="text-xs text-slate-500 truncate">{b.toolNames.join(", ")}</div>
              </div>
              <Button size="sm" variant="outline" onClick={() => rotate(b)}>{t("mcp.newToken")}</Button>
              <Button size="sm" variant="outline" onClick={async () => { await api.put(`/api/mcp-toolboxes/${b.id}`, { enabled: !b.enabled }); load(); }}>
                {b.enabled ? t("mcp.enabledOn") : t("mcp.enabledOff")}
              </Button>
              <Button size="sm" variant="ghost" onClick={async () => { await api.del(`/api/mcp-toolboxes/${b.id}`); load(); }}>✕</Button>
            </Card>
          ))}
          {boxes.length === 0 && <p className="text-slate-500 text-sm">{t("common.none")}</p>}
        </div>
      </section>

      <Modal open={open} onClose={() => setOpen(false)} title={t("mcp.add")}>
        <div className="space-y-3">
          <Input placeholder={t("mcp.namePlaceholder")} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          <Select className="w-full" value={form.transport} onChange={(e) => setForm({ ...form, transport: e.target.value })}>
            <option value="http">{t("mcp.transportHttp")}</option>
            <option value="sse">{t("mcp.transportSse")}</option>
          </Select>
          <Input placeholder={t("mcp.url")} value={form.url} onChange={(e) => setForm({ ...form, url: e.target.value })} />
          <Input type="password" autoComplete="off" placeholder={t("mcp.tokenPaste")} value={form.token} onChange={(e) => setForm({ ...form, token: e.target.value })} />
          <Button variant="accent" className="w-full justify-center" onClick={save}>{t("mcp.connect")}</Button>
        </div>
      </Modal>

      <Modal open={boxOpen} onClose={() => setBoxOpen(false)} title={t("mcp.newToolbox")}>
        <div className="space-y-3">
          <Input placeholder={t("mcp.namePlaceholder")} value={boxForm.name} onChange={(e) => setBoxForm({ ...boxForm, name: e.target.value })} />
          <div className="max-h-64 overflow-y-auto grid grid-cols-2 gap-1">
            {BUILTIN_TOOLS.map((tool) => (
              <label key={tool.name} className="flex items-center gap-2 text-xs">
                <input type="checkbox" checked={boxForm.toolNames.includes(tool.name)}
                  onChange={(e) => setBoxForm({ ...boxForm, toolNames: e.target.checked ? [...boxForm.toolNames, tool.name] : boxForm.toolNames.filter((n) => n !== tool.name) })} />
                <span className="font-mono">{tool.name}</span>
                <span className="text-slate-500">{tool.risk}</span>
              </label>
            ))}
          </div>
          <Button variant="accent" className="w-full justify-center" disabled={!boxForm.name || !boxForm.toolNames.length} onClick={saveBox}>{t("common.create")}</Button>
        </div>
      </Modal>
    </div>
  );
}
