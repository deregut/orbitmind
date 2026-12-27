import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { api } from "../lib/client";
import { t } from "../lib/i18n";
import { streamPost } from "../lib/sse";
import { renderMarkdown } from "../lib/markdown";
import { Button } from "../components/ui/button";
import { Input, Textarea } from "../components/ui/input";
import { Select } from "../components/ui/select";
import { Modal } from "../components/ui/modal";
import { Badge } from "../components/ui/badge";
import { InteractionCard, type Interaction } from "../components/InteractionCard";

interface Agent { id: string; name: string; enabled: boolean }
interface Group { id: string; name: string; agentIds: string[]; mode: string }
interface GroupMsg { id: string; authorId: string | null; authorName: string | null; content: string; createdAt: string }

type GroupEvent =
  | { type: "group_message"; message: GroupMsg }
  | { type: "speaker"; agentId: string; name: string }
  | { type: "agent_event"; agentId: string; event: { type: string; delta?: string; interaction?: Interaction; name?: string } }
  | { type: "done" }
  | { type: "error"; message: string };

const MODES = ["round-robin", "moderator", "debate"] as const;

export function GroupChatPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [listOpen, setListOpen] = useState(false);
  useEffect(() => setListOpen(false), [id]);
  const [groups, setGroups] = useState<Group[]>([]);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [msgs, setMsgs] = useState<GroupMsg[]>([]);
  const [input, setInput] = useState("");
  const [speaker, setSpeaker] = useState<{ name: string; text: string; tool?: string } | null>(null);
  const [interactions, setInteractions] = useState<Interaction[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState<{ name: string; mode: string; agentIds: string[] }>({ name: "", mode: "round-robin", agentIds: [] });
  const abortRef = useRef<AbortController | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);

  const loadGroups = useCallback(() => api.get<Group[]>("/api/group-chats").then(setGroups).catch(() => {}), []);
  useEffect(() => {
    loadGroups();
    api.get<Agent[]>("/api/agents").then(setAgents).catch(() => {});
  }, [loadGroups]);
  useEffect(() => {
    setMsgs([]);
    if (id) api.get<GroupMsg[]>(`/api/group-chats/${id}/messages`).then(setMsgs).catch((e) => setError((e as Error).message));
  }, [id]);
  useEffect(() => { bottomRef.current?.scrollIntoView({ behavior: "smooth" }); }, [msgs, speaker]);

  const group = groups.find((g) => g.id === id);
  const nameOf = (aid: string) => agents.find((a) => a.id === aid)?.name ?? aid.slice(0, 8);

  const send = async () => {
    const text = input.trim();
    if (!id || !text || busy) return;
    setInput("");
    setError("");
    setBusy(true);
    abortRef.current = new AbortController();
    try {
      await streamPost<GroupEvent>(`/api/group-chats/${id}/messages`, { content: text }, (e) => {
        if (e.type === "group_message") {
          setMsgs((m) => [...m, e.message]);
          setSpeaker(null);
          setInteractions([]);
        } else if (e.type === "speaker") setSpeaker({ name: e.name, text: "" });
        else if (e.type === "agent_event") {
          const ev = e.event;
          if (ev.type === "text" && ev.delta) setSpeaker((s) => (s ? { ...s, text: s.text + ev.delta } : s));
          else if (ev.type === "tool_call") setSpeaker((s) => (s ? { ...s, tool: ev.name } : s));
          else if (ev.type === "interaction" && ev.interaction) setInteractions((l) => [...l, ev.interaction!]);
        } else if (e.type === "error") setError(e.message);
      }, abortRef.current.signal);
    } catch (e) {
      if ((e as Error).name !== "AbortError") setError((e as Error).message);
    } finally {
      setBusy(false);
      setSpeaker(null);
      setInteractions([]);
      abortRef.current = null;
    }
  };

  const save = async () => {
    if (!form.name.trim() || !form.agentIds.length) return;
    const g = await api.post<Group>("/api/group-chats", form);
    setOpen(false);
    setForm({ name: "", mode: "round-robin", agentIds: [] });
    await loadGroups();
    navigate(`/groups/${g.id}`);
  };

  const remove = async (g: Group) => {
    if (!window.confirm(t("group.deleteConfirm"))) return;
    await api.del(`/api/group-chats/${g.id}`);
    await loadGroups();
    if (g.id === id) navigate("/groups");
  };

  const changeMode = async (mode: string) => {
    if (!group) return;
    await api.put(`/api/group-chats/${group.id}`, { mode });
    loadGroups();
  };

  return (
    <div className="h-full flex relative">
      {listOpen && <div className="md:hidden absolute inset-0 z-20 bg-black/50" onClick={() => setListOpen(false)} />}
      <aside className={`${listOpen ? "flex" : "hidden"} md:flex w-64 md:w-60 shrink-0 border-r border-ink-700 flex-col bg-ink-900 md:bg-transparent absolute md:static inset-y-0 left-0 z-30`}>
        <div className="p-3 border-b border-ink-700">
          <Button variant="accent" size="sm" className="w-full justify-center" onClick={() => setOpen(true)}>+ {t("group.new")}</Button>
        </div>
        <div className="flex-1 overflow-y-auto py-1">
          {groups.map((g) => (
            <div key={g.id} onClick={() => navigate(`/groups/${g.id}`)}
              className={`group flex items-center px-3 py-1.5 text-sm cursor-pointer ${g.id === id ? "bg-ink-800 text-slate-100" : "text-slate-400 hover:bg-ink-800/60"}`}>
              <span className="flex-1 truncate">{g.name}</span>
              <button className="md:hidden md:group-hover:block text-xs text-slate-500 hover:text-red-400" onClick={(e) => { e.stopPropagation(); remove(g); }}>✕</button>
            </div>
          ))}
          {groups.length === 0 && <p className="px-3 py-2 text-xs text-slate-500">{t("common.none")}</p>}
        </div>
      </aside>

      <div className="flex-1 min-w-0 flex flex-col">
        <header className="flex items-center gap-3 px-3 md:px-5 h-14 border-b border-ink-700 overflow-x-auto">
          <button aria-label="List" className="md:hidden w-8 h-8 -ml-2 flex items-center justify-center rounded-lg text-slate-300 hover:bg-ink-800 shrink-0" onClick={() => setListOpen(true)}>
            <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="M4 5h12M4 10h12M4 15h8" /></svg>
          </button>
          <span className="font-semibold text-slate-100">{group?.name ?? t("nav.groups")}</span>
          {group && (
            <>
              <div className="flex gap-1">{(group.agentIds as string[]).map((a) => <Badge key={a}>@{nameOf(a)}</Badge>)}</div>
              <div className="flex-1" />
              <Select value={group.mode} onChange={(e) => changeMode(e.target.value)} className="h-8">
                {MODES.map((m) => <option key={m} value={m}>{t(`group.mode.${m}`)}</option>)}
              </Select>
            </>
          )}
        </header>

        <div className="flex-1 overflow-y-auto px-4 py-6">
          <div className="max-w-3xl mx-auto space-y-3">
            {!id && <p className="text-center text-slate-500 py-20">{t("group.empty")}</p>}
            {msgs.map((m) => <GroupBubble key={m.id} m={m} />)}
            {speaker && (
              <div className="rounded-xl border border-ink-700 bg-ink-900 px-4 py-2.5">
                <div className="text-xs text-accent-300 mb-1">{speaker.name} {speaker.tool ? `· ⚙ ${speaker.tool}` : ""}</div>
                <p className="text-sm whitespace-pre-wrap text-slate-200">{speaker.text || <span className="animate-pulse text-slate-500">{t("chat.thinking")}</span>}</p>
              </div>
            )}
            {interactions.map((it) => <InteractionCard key={it.id} item={it} />)}
            {error && <div className="text-sm text-red-400">{error}</div>}
            <div ref={bottomRef} />
          </div>
        </div>

        {id && (
          <footer className="border-t border-ink-700 p-4">
            <div className="max-w-3xl mx-auto flex items-end gap-2">
              <Textarea rows={2} value={input} placeholder={t("group.placeholder")} onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); } }} />
              {busy
                ? <Button variant="danger" onClick={() => abortRef.current?.abort()}>{t("chat.stop")}</Button>
                : <Button variant="accent" onClick={send} disabled={!input.trim()}>{t("chat.send")}</Button>}
            </div>
          </footer>
        )}
      </div>

      <Modal open={open} onClose={() => setOpen(false)} title={t("group.new")}>
        <div className="space-y-3">
          <Input placeholder={t("group.name")} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          <Select value={form.mode} onChange={(e) => setForm({ ...form, mode: e.target.value })} className="w-full">
            {MODES.map((m) => <option key={m} value={m}>{t(`group.mode.${m}`)}</option>)}
          </Select>
          <div className="text-xs text-slate-400">{t("group.pickAgents")}</div>
          <div className="max-h-48 overflow-y-auto space-y-1">
            {agents.filter((a) => a.enabled).map((a) => (
              <label key={a.id} className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={form.agentIds.includes(a.id)}
                  onChange={(e) => setForm({ ...form, agentIds: e.target.checked ? [...form.agentIds, a.id] : form.agentIds.filter((x) => x !== a.id) })} />
                {a.name}
              </label>
            ))}
            {agents.length === 0 && <p className="text-xs text-slate-500">{t("group.noAgents")}</p>}
          </div>
          <Button variant="accent" className="w-full justify-center" onClick={save} disabled={!form.name.trim() || !form.agentIds.length}>{t("common.create")}</Button>
        </div>
      </Modal>
    </div>
  );
}

function GroupBubble({ m }: { m: GroupMsg }) {
  const [html, setHtml] = useState("");
  const isUser = !m.authorId;
  useEffect(() => { if (!isUser) renderMarkdown(m.content).then(setHtml); }, [m.content, isUser]);
  return (
    <div className={`flex ${isUser ? "justify-end" : "justify-start"}`}>
      <div className={`max-w-[85%] rounded-xl px-4 py-2.5 ${isUser ? "bg-accent-700 text-white" : "bg-ink-900 border border-ink-700"}`}>
        {!isUser && <div className="text-xs text-accent-300 mb-1">{m.authorName}</div>}
        {isUser ? <p className="text-sm whitespace-pre-wrap">{m.content}</p> : <div className="md-content text-sm" dangerouslySetInnerHTML={{ __html: html }} />}
      </div>
    </div>
  );
}
