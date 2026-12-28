import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { api } from "../lib/client";
import { t } from "../lib/i18n";
import { renderMarkdown, renderMermaidIn } from "../lib/markdown";
import { streamGet, streamPost } from "../lib/sse";
import {
  buildTree, deepestLeaf, download, pathTo, siblingsOf, toMarkdown, toTurns, turnUsage, formatTokens, splitBlocks,
  type ChatMessage, type Turn,
} from "../lib/chat-tree";
import { Button } from "../components/ui/button";
import { Input, Textarea } from "../components/ui/input";
import { Badge } from "../components/ui/badge";
import { ModelSelect } from "../components/ModelSelect";
import { InteractionCard, type Interaction } from "../components/InteractionCard";
import { PermissionSelect } from "../components/PermissionSelect";
import { GenerationFields } from "../components/GenerationFields";
import { Modal } from "../components/ui/modal";
import type { GenerationParams } from "@orbitmind/shared";

interface Conversation {
  id: string;
  title: string;
  model: string;
  activeLeafId: string | null;
  updatedAt: string;
  permissionMode?: string;
  permission?: Record<string, unknown>;
  generation?: GenerationParams;
}

/** What the live (streaming) turn shows before it is reloaded from the server. */
interface LiveTool { id: string; name: string; arguments: string; ok?: boolean; output?: string }
interface Live {
  text: string;
  reasoning: string;
  tools: LiveTool[];
  interactions: Interaction[];
  steps: number;
  userText?: string;
  compactions: Array<{ beforeTokens: number; afterTokens: number }>;
  /** The run lives on another server instance; only coarse updates arrive. */
  remote?: boolean;
}

type ServerEvent =
  | { type: "start"; userMessageId: string | null; model: string; provider: string }
  | { type: "step"; step: number }
  | { type: "text"; delta: string }
  | { type: "reasoning"; delta: string }
  | { type: "tool_call"; id: string; name: string; arguments: string }
  | { type: "tool_result"; id: string; name: string; ok: boolean; output: string }
  | { type: "interaction"; interaction: Interaction }
  | { type: "message"; id: string; role: string }
  | { type: "usage" }
  | { type: "done"; result: { text: string; stoppedReason: string; model: string; provider: string } }
  | { type: "error"; message: string }
  | { type: "attached"; startedAt?: number; remote?: boolean }
  | { type: "compaction"; beforeTokens: number; afterTokens: number; contextWindow: number }
  | { type: "refresh" }
  | { type: "remote_end" }
  | { type: "idle" };

/** Apply one stream event to the live turn (pure, so events can be batched). */
function reduceLive(cur: Live | null, e: ServerEvent): Live | null {
  if (!cur) return cur;
  switch (e.type) {
    case "step": return cur.steps > 0 ? { ...cur, steps: e.step, text: cur.text ? cur.text + "\n\n" : cur.text } : { ...cur, steps: e.step };
    case "text": return { ...cur, text: cur.text + e.delta };
    case "reasoning": return { ...cur, reasoning: cur.reasoning + e.delta };
    case "tool_call": return { ...cur, tools: [...cur.tools, { id: e.id, name: e.name, arguments: e.arguments }] };
    case "tool_result": return {
      ...cur,
      tools: cur.tools.map((tl) => (tl.id === e.id ? { ...tl, ok: e.ok, output: e.output } : tl)),
      interactions: cur.interactions.filter((i) => i.toolName !== e.name),
    };
    case "interaction": return cur.interactions.some((i) => i.id === e.interaction.id) ? cur : { ...cur, interactions: [...cur.interactions, e.interaction] };
    case "attached": return e.remote ? { ...cur, remote: true } : cur;
    case "compaction": return { ...cur, compactions: [...cur.compactions, { beforeTokens: e.beforeTokens, afterTokens: e.afterTokens }] };
    default: return cur;
  }
}

export function ChatPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [listOpen, setListOpen] = useState(false);
  useEffect(() => setListOpen(false), [id]);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [conv, setConv] = useState<Conversation | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [live, setLive] = useState<Live | null>(null);
  // While regenerating or re-sending an edit, the turns being replaced are hidden.
  const [cutAt, setCutAt] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [modelDraft, setModelDraft] = useState("");
  const bottomRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  /** Follow new output only while the reader is at the bottom. */
  const stick = useRef(true);
  const abortRef = useRef<AbortController | null>(null);
  /** How the last run ended, when the owner may want to continue it. */
  const [stopped, setStopped] = useState<"max_steps" | "error" | null>(null);
  /** Conversation the open stream belongs to. */
  const liveConv = useRef<string | null>(null);

  const loadList = useCallback(() => api.get<Conversation[]>("/api/conversations").then(setConversations).catch(() => {}), []);
  /** Messages already loaded, per conversation, so a finished turn only
   *  fetches what it added. */
  const loaded = useRef<{ convId: string; messages: ChatMessage[] } | null>(null);
  const loadConv = useCallback(async (convId: string, incremental = false) => {
    const prev = incremental && loaded.current?.convId === convId ? loaded.current.messages : null;
    const since = prev?.length ? prev.reduce((a, m) => (m.createdAt > a ? m.createdAt : a), prev[0]!.createdAt) : null;
    const [c, msgs] = await Promise.all([
      api.get<Conversation>(`/api/conversations/${convId}`),
      api.get<ChatMessage[]>(`/api/conversations/${convId}/messages${since ? `?since=${encodeURIComponent(since)}` : ""}`),
    ]);
    let next = msgs;
    if (prev && since) {
      const byId = new Map(prev.map((m) => [m.id, m]));
      for (const m of msgs) byId.set(m.id, m);
      next = [...byId.values()];
    }
    loaded.current = { convId, messages: next };
    setConv(c);
    setModelDraft(c.model ?? "");
    setMessages(next);
  }, []);

  useEffect(() => { loadList(); }, [loadList]);
  useEffect(() => {
    setError("");
    if (!id) { setConv(null); setMessages([]); setModelDraft(""); return; }
    loadConv(id).catch((e) => setError((e as Error).message));
  }, [id, loadConv]);

  const tree = useMemo(() => buildTree(messages), [messages]);
  const path = useMemo(() => pathTo(tree, conv?.activeLeafId), [tree, conv?.activeLeafId]);
  const turns = useMemo(() => toTurns(path), [path]);

  // New turns: jump to the bottom when the reader is there. While streaming,
  // the live block keeps it pinned (once per frame, see flush below).
  const contentRef = useRef<HTMLDivElement>(null);
  useEffect(() => { stick.current = true; }, [id]);
  // Keep the view pinned to the bottom whenever the content grows (new
  // turns, streamed text, Markdown that finishes rendering later) while the
  // reader is at the bottom. One observer instead of a scroll per token.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const content = contentRef.current;
    if (!el || !content) return;
    let frame = 0;
    const pin = () => {
      frame = 0;
      if (stick.current && el.scrollHeight - el.scrollTop - el.clientHeight > 1) el.scrollTop = el.scrollHeight;
    };
    // While streaming, the live turn pins itself once per committed frame
    // (below); the observer covers everything else, such as Markdown that
    // finishes rendering after a turn lands.
    const ro = new ResizeObserver(() => { if (!liveRef.current && !frame) frame = requestAnimationFrame(pin); });
    ro.observe(content);
    pin();
    return () => { ro.disconnect(); if (frame) cancelAnimationFrame(frame); };
  }, []);
  const liveRef = useRef(false);
  liveRef.current = !!live;
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (live && el && stick.current) el.scrollTop = el.scrollHeight;
  }, [live]);
  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (el) stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
  }, []);

  /** Run one streamed agent turn. */
  /** Follow one agent run: a new turn (POST) or one already running (GET). */
  const follow = useCallback(async (convId: string, start: (onEvent: (e: ServerEvent) => void, signal: AbortSignal) => Promise<void>, userText?: string) => {
    setError("");
    setStopped(null);
    setLive({ text: "", reasoning: "", tools: [], interactions: [], steps: 0, userText, compactions: [] });
    const ac = new AbortController();
    abortRef.current = ac;
    liveConv.current = convId;
    // Events arrive per token; apply them once per animation frame so a
    // fast stream is one render per frame instead of one per token.
    let queue: ServerEvent[] = [];
    let frame = 0;
    const flush = () => {
      frame = 0;
      const batch = queue;
      queue = [];
      if (batch.length) setLive((cur) => batch.reduce(reduceLive, cur));
    };
    try {
      await start((e) => {
        queue.push(e);
        if (!frame) frame = requestAnimationFrame(flush);
        if (e.type === "error") { setError(e.message); setStopped("error"); }
        if (e.type === "refresh") loadConv(convId, true).catch(() => {});
        if (e.type === "done" && e.result.stoppedReason === "max_steps") setStopped("max_steps");
      }, ac.signal);
    } catch (e) {
      if ((e as Error).name !== "AbortError") setError((e as Error).message);
    } finally {
      if (frame) cancelAnimationFrame(frame);
      flush();
      // A newer stream (another conversation) may own the view by now.
      if (abortRef.current === ac) {
        abortRef.current = null;
        liveConv.current = null;
        setLive(null);
        setCutAt(null);
        await loadConv(convId, true).catch(() => {});
        loadList();
      }
    }
  }, [loadConv, loadList]);

  const run = useCallback((body: { prompt?: string; parentId?: string | null; regenerate?: boolean }, convId: string, userText?: string) =>
    follow(convId, (onEvent, signal) => streamPost<ServerEvent>("/api/chat/stream", { conversationId: convId, ...body }, onEvent, signal), userText),
  [follow]);

  // Reopening a conversation whose run is still going (tab closed, reload,
  // another device) re-attaches to it instead of showing a frozen chat.
  useEffect(() => {
    // Switching conversations detaches from the old stream (the run itself
    // keeps going on the server).
    if (abortRef.current && liveConv.current !== id) {
      abortRef.current.abort();
      abortRef.current = null;
      liveConv.current = null;
      setLive(null);
    }
    setStopped(null);
    if (!id) return;
    let cancelled = false;
    api.get<Array<{ conversationId: string }>>("/api/chat/active").then((list) => {
      if (cancelled || !list.some((r) => r.conversationId === id) || liveConv.current === id) return;
      follow(id, (onEvent, signal) => streamGet<ServerEvent>(`/api/chat/stream/${id}`, onEvent, signal));
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [id, follow]);

  /** Stop the run on the server (closing the stream alone only detaches). */
  const stop = async () => {
    if (id) await api.post(`/api/chat/stop/${id}`, {}).catch(() => {});
    abortRef.current?.abort();
  };

  const [paramsOpen, setParamsOpen] = useState(false);
  const saveGeneration = async (generation: GenerationParams) => {
    if (!id) return;
    setConv((c) => (c ? { ...c, generation } : c));
    await api.put(`/api/conversations/${id}`, { generation }).catch((e) => setError((e as Error).message));
  };

  const saveMode = async (mode: string) => {
    if (!id) return;
    if (mode === "root" && !window.confirm(t("perm.rootConfirm"))) return;
    const c = await api.put<Conversation>(`/api/conversations/${id}`, { permissionMode: mode });
    setConv(c);
  };

  const send = async (raw: string) => {
    const text = raw.trim();
    if (!text || live) return;
    stick.current = true;
    let convId = id;
    if (!convId) {
      try {
        const c = await api.post<Conversation>("/api/conversations", { title: text.slice(0, 60) });
        convId = c.id;
        navigate(`/chat/${convId}`);
      } catch (e) {
        setError((e as Error).message);
        return;
      }
    }
    await run({ prompt: text }, convId, text);
  };

  const regenerate = (turn: Turn) => {
    if (!id || live) return;
    const parent = turn.head.parentId;
    if (!parent) return;
    setCutAt(turn.head.id);
    run({ parentId: parent, regenerate: true }, id);
  };

  const editAndResend = (msg: ChatMessage, text: string) => {
    if (!id || live || !text.trim()) return;
    setCutAt(msg.id);
    run({ prompt: text.trim(), parentId: msg.parentId ?? null }, id, text.trim());
  };

  const switchBranch = async (target: ChatMessage) => {
    if (!id || live) return;
    const leaf = deepestLeaf(tree, target.id);
    await api.put(`/api/conversations/${id}/active-leaf`, { messageId: leaf });
    setConv((c) => (c ? { ...c, activeLeafId: leaf } : c));
  };

  const saveModel = async (value: string) => {
    setModelDraft(value);
    if (!id || value === (conv?.model ?? "")) return;
    const c = await api.put<Conversation>(`/api/conversations/${id}`, { model: value });
    setConv(c);
  };

  const rename = async (c: Conversation) => {
    const title = window.prompt(t("chat.titleEdit"), c.title);
    if (!title?.trim()) return;
    await api.put(`/api/conversations/${c.id}`, { title: title.trim() });
    loadList();
    if (c.id === id) setConv((cur) => (cur ? { ...cur, title: title.trim() } : cur));
  };
  const remove = async (c: Conversation) => {
    if (!window.confirm(t("chat.deleteConfirm"))) return;
    await api.del(`/api/conversations/${c.id}`);
    loadList();
    if (c.id === id) navigate("/chat");
  };

  const exportAs = (kind: "md" | "json") => {
    const title = conv?.title ?? "conversation";
    const safe = title.replace(/[^\w\u4e00-\u9fff-]+/g, "_").slice(0, 60) || "conversation";
    if (kind === "md") download(`${safe}.md`, toMarkdown(title, path), "text/markdown");
    else download(`${safe}.json`, JSON.stringify({ title, exportedAt: new Date().toISOString(), messages: path, allMessages: messages }, null, 2), "application/json");
  };

  // Stable callbacks for the memoized turns: they read the latest closures.
  const handlers = useRef({ regenerate, editAndResend, switchBranch, rename, remove });
  handlers.current = { regenerate, editAndResend, switchBranch, rename, remove };
  const onRegenerate = useCallback((turn: Turn) => handlers.current.regenerate(turn), []);
  const onEdit = useCallback((m: ChatMessage, text: string) => handlers.current.editAndResend(m, text), []);
  const onSwitch = useCallback((m: ChatMessage) => { void handlers.current.switchBranch(m); }, []);
  const onRename = useCallback((c: Conversation) => { void handlers.current.rename(c); }, []);
  const onRemove = useCallback((c: Conversation) => { void handlers.current.remove(c); }, []);
  const onOpen = useCallback((cid: string) => navigate(`/chat/${cid}`), [navigate]);
  const shownTurns = useMemo(() => visibleTurns(turns, live ? cutAt : null), [turns, live ? cutAt : null]);
  const busy = !!live;

  return (
    <div className="h-full flex relative">
      {/* conversation list (phone: hidden until opened) */}
      {listOpen && <div className="md:hidden absolute inset-0 z-20 bg-black/50" onClick={() => setListOpen(false)} />}
      <aside className={`${listOpen ? "flex" : "hidden"} md:flex w-64 md:w-60 shrink-0 border-r border-ink-700 flex-col bg-ink-900 md:bg-transparent absolute md:static inset-y-0 left-0 z-30`}>
        <ConversationList conversations={conversations} activeId={id} onNew={() => navigate("/chat")}
          onOpen={onOpen} onRename={onRename} onRemove={onRemove} />
      </aside>

      <div className="flex-1 min-w-0 flex flex-col">
        <header className="flex items-center gap-2 px-3 md:px-5 h-14 border-b border-ink-700 overflow-x-auto">
          <button aria-label="List" className="md:hidden w-8 h-8 -ml-2 flex items-center justify-center rounded-lg text-slate-300 hover:bg-ink-800 shrink-0" onClick={() => setListOpen(true)}>
            <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="M4 5h12M4 10h12M4 15h8" /></svg>
          </button>
          <span className="font-semibold text-slate-100 truncate">{conv?.title ?? t("chat.new")}</span>
          <div className="flex-1" />
          {id && (
            <>
              <ModelSelect className="h-8 max-w-[40vw] md:max-w-[260px] shrink-0" value={modelDraft} onChange={saveModel} />
              <div className="shrink-0" title={t("chat.permissionMode")}>
                <PermissionSelect className="h-8 max-w-[160px]" showHint={false}
                  value={conv && Object.keys(conv.permission ?? {}).length ? undefined : conv?.permissionMode} onChange={saveMode} />
              </div>
              <Button size="sm" variant="ghost" onClick={() => setParamsOpen(true)}>{t("chat.params")}</Button>
              <Button size="sm" variant="ghost" onClick={() => exportAs("md")}>{t("chat.exportMarkdown")}</Button>
              <Button size="sm" variant="ghost" onClick={() => exportAs("json")}>{t("chat.exportJson")}</Button>
            </>
          )}
        </header>

        <div ref={scrollRef} onScroll={onScroll} className="flex-1 overflow-y-auto px-4 py-6">
          <div ref={contentRef} className="max-w-3xl mx-auto space-y-4">
            {turns.length === 0 && !live && (
              <div className="text-center text-slate-500 py-20">
                <div className="text-5xl mb-4">🛰️</div>
                <p>{t("chat.emptyState")}</p>
              </div>
            )}
            <TurnList turns={shownTurns} tree={tree} busy={busy} onRegenerate={onRegenerate} onEdit={onEdit} onSwitch={onSwitch} />
            {live && <LiveTurn live={live} />}
            {!live && stopped && id && (
              <div className="flex items-center gap-3 text-sm text-slate-400">
                <span>{stopped === "max_steps" ? t("chat.stoppedMaxSteps") : t("chat.stoppedError")}</span>
                <Button size="sm" variant="outline" onClick={() => run({ prompt: t("chat.continuePrompt") }, id, t("chat.continuePrompt"))}>{t("chat.continue")}</Button>
              </div>
            )}
            {error && <div className="text-sm text-red-400 whitespace-pre-wrap">{error}</div>}
            <div ref={bottomRef} />
          </div>
        </div>

        <Modal open={paramsOpen} onClose={() => setParamsOpen(false)} title={t("gen.title")}>
          <GenerationFields value={conv?.generation} onChange={saveGeneration} />
        </Modal>

        <Composer busy={busy} onSend={send} onStop={stop} />
      </div>
    </div>
  );
}

function BranchSwitcher({ tree, msg, onSwitch, busy }: { tree: ReturnType<typeof buildTree>; msg: ChatMessage; onSwitch: (m: ChatMessage) => void; busy: boolean }) {
  const sibs = siblingsOf(tree, msg);
  if (sibs.length < 2) return null;
  const i = sibs.findIndex((s) => s.id === msg.id);
  return (
    <span className="inline-flex items-center gap-1 text-xs text-slate-500">
      <button disabled={busy || i <= 0} className="px-1 disabled:opacity-30" onClick={() => onSwitch(sibs[i - 1]!)}>‹</button>
      {i + 1}/{sibs.length}
      <button disabled={busy || i >= sibs.length - 1} className="px-1 disabled:opacity-30" onClick={() => onSwitch(sibs[i + 1]!)}>›</button>
    </span>
  );
}

/** The input box. Its text lives here, so typing re-renders only this. */
const Composer = memo(function Composer({ busy, onSend, onStop }: { busy: boolean; onSend: (text: string) => void; onStop: () => void }) {
  const [input, setInput] = useState("");
  const submit = () => {
    if (!input.trim() || busy) return;
    const text = input;
    setInput("");
    onSend(text);
  };
  return (
    <footer className="border-t border-ink-700 p-4">
      <div className="max-w-3xl mx-auto flex items-end gap-2">
        <Textarea
          rows={Math.min(8, Math.max(1, input.split("\n").length))}
          placeholder={t("chat.placeholder")}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); submit(); } }}
          className="min-h-[44px]"
        />
        {busy ? (
          <Button variant="danger" onClick={onStop}>{t("chat.stop")}</Button>
        ) : (
          <Button variant="accent" onClick={submit} disabled={!input.trim()}>{t("chat.send")}</Button>
        )}
      </div>
    </footer>
  );
});

/** The conversation list, with its own search box. */
const ConversationList = memo(function ConversationList({ conversations, activeId, onNew, onOpen, onRename, onRemove }: {
  conversations: Conversation[];
  activeId?: string;
  onNew: () => void;
  onOpen: (id: string) => void;
  onRename: (c: Conversation) => void;
  onRemove: (c: Conversation) => void;
}) {
  const [filter, setFilter] = useState("");
  const shown = useMemo(() => {
    const f = filter.toLowerCase();
    return f ? conversations.filter((c) => c.title.toLowerCase().includes(f)) : conversations;
  }, [conversations, filter]);
  return (
    <>
      <div className="p-3 space-y-2 border-b border-ink-700">
        <Button variant="accent" size="sm" className="w-full justify-center" onClick={onNew}>+ {t("chat.new")}</Button>
        <Input placeholder={t("common.search")} value={filter} onChange={(e) => setFilter(e.target.value)} className="h-8" />
      </div>
      <div className="flex-1 overflow-y-auto py-1">
        {shown.map((c) => (
          <div key={c.id} className={`group flex items-center px-3 py-1.5 text-sm cursor-pointer ${c.id === activeId ? "bg-ink-800 text-slate-100" : "text-slate-400 hover:bg-ink-800/60"}`}
            onClick={() => onOpen(c.id)}>
            <span className="flex-1 truncate">{c.title}</span>
            <button className="md:hidden md:group-hover:block px-1 text-xs text-slate-500 hover:text-slate-200" title={t("chat.titleEdit")} onClick={(e) => { e.stopPropagation(); onRename(c); }}>✎</button>
            <button className="md:hidden md:group-hover:block px-1 text-xs text-slate-500 hover:text-red-400" title={t("common.delete")} onClick={(e) => { e.stopPropagation(); onRemove(c); }}>✕</button>
          </div>
        ))}
      </div>
    </>
  );
});

/** Finished turns. Memoized: streaming a new reply does not re-render them. */
const TurnList = memo(function TurnList({ turns, tree, busy, onRegenerate, onEdit, onSwitch }: {
  turns: Turn[];
  tree: ReturnType<typeof buildTree>;
  busy: boolean;
  onRegenerate: (turn: Turn) => void;
  onEdit: (m: ChatMessage, text: string) => void;
  onSwitch: (m: ChatMessage) => void;
}) {
  return (
    <>
      {turns.map((turn) => (
        <TurnView key={turn.head.id} turn={turn} tree={tree} busy={busy} onRegenerate={onRegenerate} onEdit={onEdit} onSwitch={onSwitch} />
      ))}
    </>
  );
});

const TurnView = memo(function TurnView({ turn, tree, busy, onRegenerate, onEdit, onSwitch }: {
  turn: Turn;
  tree: ReturnType<typeof buildTree>;
  busy: boolean;
  onRegenerate: (turn: Turn) => void;
  onEdit: (m: ChatMessage, text: string) => void;
  onSwitch: (m: ChatMessage) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");

  if (turn.kind === "user") {
    const m = turn.head;
    return (
      <div className="turn-cv flex flex-col items-end gap-1 group">
        {editing ? (
          <div className="w-full max-w-[85%] space-y-2">
            <Textarea rows={4} value={draft} onChange={(e) => setDraft(e.target.value)} />
            <div className="flex justify-end gap-2">
              <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>{t("common.cancel")}</Button>
              <Button size="sm" variant="accent" disabled={busy} onClick={() => { setEditing(false); onEdit(m, draft); }}>{t("chat.sendEdited")}</Button>
            </div>
          </div>
        ) : (
          <div className="max-w-[85%] bg-accent-700 text-white rounded-xl px-4 py-2.5">
            <p className="whitespace-pre-wrap text-sm">{m.content}</p>
          </div>
        )}
        <div className="flex items-center gap-2 opacity-0 group-hover:opacity-100 transition-opacity">
          <BranchSwitcher tree={tree} msg={m} onSwitch={onSwitch} busy={busy} />
          <button className="text-xs text-slate-500 hover:text-slate-200" onClick={() => navigator.clipboard.writeText(m.content)}>{t("chat.copy")}</button>
          <button className="text-xs text-slate-500 hover:text-slate-200" disabled={busy} onClick={() => { setDraft(m.content); setEditing(true); }}>{t("chat.edit")}</button>
        </div>
      </div>
    );
  }

  const results = new Map(turn.messages.filter((m) => m.role === "tool").map((m) => [m.toolCalls?.[0]?.id, m]));
  const finalText = turn.messages.filter((m) => m.role === "assistant" && m.content && m.content !== "(no text)").map((m) => m.content).join("\n\n");
  const reasoning = turn.messages.map((m) => m.reasoning).filter(Boolean).join("\n\n");
  const calls = turn.messages.flatMap((m) => (m.role === "assistant" ? m.toolCalls ?? [] : []));
  const summaries = turn.messages.filter((m) => m.role === "summary");
  const u = turnUsage(turn.messages);
  return (
    <div className="turn-cv flex flex-col items-start gap-1 group">
      <div className="max-w-[90%] w-full bg-ink-900 border border-ink-700 rounded-xl px-4 py-2.5 space-y-2">
        {summaries.map((m) => {
          const meta = m.parts?.find((p) => p.type === "meta");
          return <Compaction key={m.id} before={meta?.beforeTokens} after={meta?.afterTokens} text={m.content} />;
        })}
        {reasoning && <Reasoning text={reasoning} />}
        {calls.map((tc, i) => {
          const r = results.get(tc.id);
          return <ToolCard key={tc.id ?? i} name={tc.name ?? "?"} args={tc.arguments ?? ""} ok={r ? r.toolCalls?.[0]?.status !== "error" : undefined} output={r?.content} />;
        })}
        {finalText && <Markdown text={finalText} />}
      </div>
      <div className="flex items-center gap-2 opacity-0 group-hover:opacity-100 transition-opacity">
        <BranchSwitcher tree={tree} msg={turn.head} onSwitch={onSwitch} busy={busy} />
        {turn.head.model && <span className="text-xs text-slate-600">{turn.head.model}</span>}
        {u.steps > 0 && (u.input > 0 || u.output > 0) && (
          <span className="text-xs text-slate-600">
            {t("chat.turnUsage", { steps: u.steps, input: formatTokens(u.input), output: formatTokens(u.output) })}
            {u.cost > 0 ? ` · $${u.cost.toFixed(u.cost < 0.01 ? 4 : 2)}` : ""}
            {u.contextWindow > 0 ? ` · ${t("chat.contextUse", { used: formatTokens(u.contextTokens), window: formatTokens(u.contextWindow) })} (${Math.round((u.contextTokens / u.contextWindow) * 100)}%)` : ""}
          </span>
        )}
        <button className="text-xs text-slate-500 hover:text-slate-200" onClick={() => navigator.clipboard.writeText(finalText)}>{t("chat.copy")}</button>
        <button className="text-xs text-slate-500 hover:text-slate-200" disabled={busy} onClick={() => onRegenerate(turn)}>{t("chat.regenerate")}</button>
      </div>
    </div>
  );
});

function visibleTurns(turns: Turn[], cutAt: string | null): Turn[] {
  if (!cutAt) return turns;
  const i = turns.findIndex((x) => x.messages.some((m) => m.id === cutAt));
  return i < 0 ? turns : turns.slice(0, i);
}

function LiveTurn({ live }: { live: Live }) {
  return (
    <>
      {live.userText && (
        <div className="flex justify-end">
          <div className="max-w-[85%] bg-accent-700 text-white rounded-xl px-4 py-2.5"><p className="whitespace-pre-wrap text-sm">{live.userText}</p></div>
        </div>
      )}
      <div className="max-w-[90%] bg-ink-900 border border-ink-700 rounded-xl px-4 py-2.5 space-y-2">
        {live.remote && <div className="text-xs text-slate-500">{t("chat.remoteRun")}</div>}
        {live.compactions.map((c, i) => <Compaction key={i} before={c.beforeTokens} after={c.afterTokens} />)}
        {live.reasoning && <Reasoning text={live.reasoning} open />}
        {live.tools.map((tl) => <ToolCard key={tl.id} name={tl.name} args={tl.arguments} ok={tl.ok} output={tl.output} />)}
        {live.interactions.map((it) => <InteractionCard key={it.id} item={it} />)}
        {live.text ? <StreamingMarkdown text={live.text} /> : <span className="text-slate-500 text-sm animate-pulse">{t("chat.thinking")}</span>}
      </div>
    </>
  );
}

/** A context compaction: what it saved, and the summary that replaced the older steps. */
function Compaction({ before, after, text }: { before?: number; after?: number; text?: string }) {
  const [show, setShow] = useState(false);
  return (
    <div className="rounded-lg border border-amber-800/50 bg-amber-950/20 text-xs">
      <button className="w-full flex items-center gap-2 px-2.5 py-1.5 text-left text-amber-300" onClick={() => text && setShow(!show)}>
        <span>🗜</span><span>{t("chat.compacted")}</span>
        {before !== undefined && after !== undefined && <span className="text-amber-400/70">{t("chat.compactedDetail", { before: formatTokens(before), after: formatTokens(after) })}</span>}
        {text && <span className="ml-auto">{show ? "▾" : "▸"}</span>}
      </button>
      {show && text && <div className="border-t border-amber-800/40 px-2.5 py-2 whitespace-pre-wrap text-slate-300 max-h-64 overflow-auto">{text}</div>}
    </div>
  );
}

function Reasoning({ text, open = false }: { text: string; open?: boolean }) {
  const [show, setShow] = useState(open);
  return (
    <div>
      <button className="text-xs text-slate-500" onClick={() => setShow(!show)}>🔍 {t("chat.reasoning")} {show ? "▾" : "▸"}</button>
      {show && <div className="reasoning-box mt-1 p-2 text-xs text-slate-400 font-mono whitespace-pre-wrap max-h-64 overflow-auto">{text}</div>}
    </div>
  );
}

function ToolCard({ name, args, ok, output }: { name: string; args: string; ok?: boolean; output?: string }) {
  const [open, setOpen] = useState(false);
  const status = ok === undefined ? "…" : ok ? "✓" : "✕";
  return (
    <div className={`rounded-lg border text-xs ${ok === false ? "border-red-800/60 bg-red-950/20" : "border-ink-700 bg-ink-800/40"}`}>
      <button className="w-full flex items-center gap-2 px-2.5 py-1.5 text-left" onClick={() => setOpen(!open)}>
        <span>⚙</span><span className="font-mono text-slate-300">{name}</span>
        <span className="flex-1 truncate text-slate-500 font-mono">{args}</span>
        <Badge className={ok === false ? "bg-red-900/50 text-red-300" : ""}>{status}</Badge>
      </button>
      {open && (
        <div className="border-t border-ink-700 px-2.5 py-2 space-y-1">
          <div className="text-slate-500">{t("chat.toolInput")}</div>
          <pre className="whitespace-pre-wrap break-all text-slate-300 max-h-48 overflow-auto">{prettyJson(args)}</pre>
          {output !== undefined && (
            <>
              <div className="text-slate-500">{t("chat.toolOutput")}</div>
              <pre className="whitespace-pre-wrap break-all text-slate-300 max-h-64 overflow-auto">{output}</pre>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function prettyJson(s: string): string {
  try { return JSON.stringify(JSON.parse(s), null, 2); } catch { return s; }
}

/** A finished block: rendered once, never again while the reply grows. */
const MarkdownBlock = memo(function MarkdownBlock({ text }: { text: string }) {
  return <Markdown text={text} />;
});

/** A streaming reply: final blocks render once, the last one every 120 ms. */
function StreamingMarkdown({ text }: { text: string }) {
  const blocks = splitBlocks(text);
  const last = blocks.pop() ?? "";
  return (
    <div className="md-content text-sm space-y-0">
      {blocks.map((b, i) => <MarkdownBlock key={i} text={b} />)}
      <Markdown text={last} streaming />
    </div>
  );
}

/**
 * Sanitized Markdown; while streaming, re-render at most every 120 ms —
 * except the first batch, which renders immediately so the first tokens
 * are not held back by the throttle.
 */
function Markdown({ text, streaming = false }: { text: string; streaming?: boolean }) {
  const [html, setHtml] = useState("");
  const ref = useRef<HTMLDivElement>(null);
  const pending = useRef<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mounted = useRef(true);
  const latest = useRef(0);
  const painted = useRef(false);
  const lastLen = useRef(0);

  useEffect(() => {
    const renderNow = (src: string) => {
      painted.current = true;
      const ticket = ++latest.current;
      renderMarkdown(src).then((h) => { if (mounted.current && ticket === latest.current) setHtml(h); });
    };
    if (!streaming) { renderNow(text); return; }
    // A shorter text means a new trailing block started; paint it at once.
    if (text.length < lastLen.current) painted.current = false;
    lastLen.current = text.length;
    if (!painted.current && text) { renderNow(text); return; }
    pending.current = text;
    if (!timer.current) {
      timer.current = setTimeout(() => {
        timer.current = null;
        if (pending.current !== null) renderNow(pending.current);
      }, 120);
    }
  }, [text, streaming]);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; if (timer.current) clearTimeout(timer.current); };
  }, []);
  useEffect(() => { if (!streaming && ref.current && html) renderMermaidIn(ref.current).catch(() => {}); }, [html, streaming]);

  return <div ref={ref} className="md-content text-sm" dangerouslySetInnerHTML={{ __html: html }} />;
}
