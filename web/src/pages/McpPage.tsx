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

interface McpOAuth { enabled: boolean; flow?: "oauth" | "token"; authorized: boolean; expiresAt?: number }
interface Mcp { id: string; name: string; transport: string; url: string; enabled: boolean; tools: string[]; error?: string; needsAuth?: boolean; oauth?: McpOAuth }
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
  const [note, setNote] = useState("");
  /** Connection waiting for a manually registered OAuth client. */
  const [clientFor, setClientFor] = useState<Mcp | null>(null);
  const [clientForm, setClientForm] = useState({ clientId: "", clientSecret: "" });

  const load = () => {
    api.get<Mcp[]>("/api/mcp").then(setList).catch(() => {});
    api.get<Toolbox[]>("/api/mcp-toolboxes").then(setBoxes).catch(() => {});
  };
  useEffect(() => {
    load();
    // Back from an OAuth sign-in (server redirects to /mcp?oauth=…).
    const q = new URLSearchParams(window.location.search);
    const result = q.get("oauth");
    if (result) {
      if (result === "ok") {
        setNote(t("mcp.oauthDone", { name: q.get("name") ?? "" }));
        if (q.get("message")) setMsg(q.get("message")!);
      } else {
        setMsg(`${t("mcp.oauthFailed")}: ${q.get("message") ?? ""}`);
      }
      window.history.replaceState(null, "", window.location.pathname);
    }
  }, []);

  /** Send the browser to the server's sign-in page; it comes back to /mcp. */
  const signIn = async (m: Mcp, client?: { clientId: string; clientSecret: string }) => {
    setMsg(""); setNote("");
    try {
      const r = await api.post<{ authorizeUrl: string }>(`/api/mcp/${m.id}/oauth/start`, {
        clientId: client?.clientId || undefined, clientSecret: client?.clientSecret || undefined,
      });
      window.location.href = r.authorizeUrl;
    } catch (e) {
      const message = (e as Error).message;
      if (/dynamic client registration/i.test(message)) { setClientFor(m); return; }
      setMsg(`${m.name}: ${message}`);
    }
  };
  const disconnect = async (m: Mcp) => {
    await api.post(`/api/mcp/${m.id}/oauth/disconnect`);
    load();
  };

  const save = async () => {
    setMsg("");
    try {
      const r = await api.post<Mcp>("/api/mcp", {
        name: form.name, transport: form.transport, url: form.url,
        token: form.token || undefined,
      });
      setOpen(false);
      setForm({ name: "", transport: "http", url: "", token: "" });
      load();
      // The server answered 401 and we hold no token: sign in with OAuth.
      if (r.needsAuth) { await signIn(r); return; }
      if (r.error) setMsg(`${r.name}: ${r.error}`);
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
        {note && <p className="text-sm text-emerald-400 mb-2">{note}</p>}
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
              {m.oauth?.flow === "oauth" && <Badge>{m.oauth.authorized ? t("mcp.oauthOn") : t("mcp.oauthOff")}</Badge>}
              <Badge>{t("files.tools", { n: m.tools.length })}</Badge>
              {m.oauth?.flow !== "token" && (
                <Button size="sm" variant="outline" onClick={() => signIn(m)}>
                  {m.oauth?.authorized ? t("mcp.oauthReauth") : t("mcp.oauthSignIn")}
                </Button>
              )}
              {m.oauth?.flow === "oauth" && m.oauth.authorized && (
                <Button size="sm" variant="ghost" onClick={() => disconnect(m)}>{t("mcp.oauthDisconnect")}</Button>
              )}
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

      <Modal open={!!clientFor} onClose={() => setClientFor(null)} title={t("mcp.oauthClientTitle")}>
        <div className="space-y-3">
          <p className="text-xs text-slate-500">{t("mcp.oauthClientHint", { url: `${window.location.origin}/api/mcp/oauth/callback` })}</p>
          <Input placeholder={t("mcp.oauthClientId")} value={clientForm.clientId} onChange={(e) => setClientForm({ ...clientForm, clientId: e.target.value })} />
          <Input type="password" autoComplete="off" placeholder={t("mcp.oauthClientSecret")} value={clientForm.clientSecret} onChange={(e) => setClientForm({ ...clientForm, clientSecret: e.target.value })} />
          <Button variant="accent" className="w-full justify-center" disabled={!clientForm.clientId.trim()}
            onClick={() => { const m = clientFor!; setClientFor(null); void signIn(m, clientForm); }}>{t("mcp.oauthSignIn")}</Button>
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
