import { and, asc, eq, inArray, like } from "drizzle-orm";
import { getDb, withTransaction } from "./db/client";
import { agents, agentRuns, approvals, conversations, groupChatMessages, groupChats, memories, tasks, todos } from "./db/schema";
import { recordAuxUsage, runAgentTurn, type AgentEvent } from "./agent";
import { assertWithinSpendCap } from "./usage";
import { createAdapter, type LLMChunk } from "./llm";
import { loadSettings, resolveModel, providerApiType } from "./llm/config";

/**
 * Multi-agent group chats.
 *
 * Every participating agent answers through its own hidden backing
 * conversation (so it keeps its tools, permissions and memory of what it
 * already said), fed with the group messages it has not seen yet.
 *
 * Modes
 *  - round-robin: each agent replies once, in order
 *  - moderator:   the first agent picks who speaks next (or ends) for up to
 *                 `maxTurns` turns
 *  - debate:      every agent speaks for `rounds` rounds, then the first
 *                 agent writes a conclusion
 * An @Name mention in the user's message limits the reply to those agents.
 */

export type GroupMode = "round-robin" | "moderator" | "debate";
export const GROUP_MODES: GroupMode[] = ["round-robin", "moderator", "debate"];

export type GroupEvent =
  | { type: "group_message"; message: typeof groupChatMessages.$inferSelect }
  | { type: "speaker"; agentId: string; name: string }
  | { type: "agent_event"; agentId: string; event: AgentEvent }
  | { type: "done" }
  | { type: "error"; message: string };

type AgentRow = typeof agents.$inferSelect;
type GroupMsg = typeof groupChatMessages.$inferSelect;

function mentioned(text: string, list: AgentRow[]): AgentRow[] {
  const lower = text.toLowerCase();
  return list.filter((a) => lower.includes(`@${a.name.toLowerCase()}`));
}

/** Title prefix shared by a group chat's hidden backing conversations
 *  (one per participating agent: `group:<chatId>:<agentId>`). */
export function groupBackingTitlePrefix(chatId: string): string {
  return `group:${chatId}:`;
}

async function backingConversation(chatId: string, agent: AgentRow): Promise<string> {
  const db = getDb();
  const title = `${groupBackingTitlePrefix(chatId)}${agent.id}`;
  const [existing] = await db.select({ id: conversations.id }).from(conversations)
    .where(and(eq(conversations.title, title), eq(conversations.agentId, agent.id)));
  if (existing) return existing.id;
  const [row] = await db.insert(conversations).values({
    title, agentId: agent.id, projectId: agent.projectId, model: "", permissionMode: "inherit",
  }).returning({ id: conversations.id });
  return row!.id;
}

/** Group messages after this agent's last message, formatted for it. */
function unseenFor(agent: AgentRow, all: GroupMsg[], participants: AgentRow[]): string {
  let lastOwn = -1;
  all.forEach((m, i) => { if (m.authorId === agent.id) lastOwn = i; });
  const fresh = all.slice(lastOwn + 1).slice(-30);
  const others = participants.filter((p) => p.id !== agent.id).map((p) => p.name).join(", ") || "none";
  const lines = fresh.map((m) => `${m.authorName ?? (m.authorId ? "Agent" : "User")}: ${m.content}`).join("\n\n");
  return `[Group chat — you are ${agent.name}. Other agents: ${others}. Reply with your own next message only, concisely; address others with @Name.]\n\n${lines || "(no new messages)"}`;
}

async function quickPick(moderator: AgentRow, transcript: string, names: string[]): Promise<string | null> {
  const settings = await loadSettings();
  const { providerId, model, resolved } = await resolveModel([moderator.model], settings);
  const adapter = createAdapter(resolved ? providerApiType(resolved.provider) : providerId, { baseUrl: resolved?.provider.baseUrl ?? "", apiKey: resolved?.apiKey ?? "" });
  const system = `You moderate a group discussion between: ${names.join(", ")}. Decide who should speak next, or DONE if the user's request is fully handled. Reply with exactly one name from the list or DONE.`;
  const prompt = transcript.slice(-12_000);
  // A real LLM call like any other: respect the spend cap before it and
  // record its usage after, or moderator mode spends invisibly.
  await assertWithinSpendCap(settings);
  let out = "";
  const chunks: LLMChunk[] = [];
  await adapter.chat({
    model,
    system,
    messages: [{ role: "user", content: prompt }],
    maxTokens: 20,
  }, (c) => { chunks.push(c); if (c.type === "text") out += c.text ?? ""; });
  await recordAuxUsage("moderator", {
    providerId,
    provider: resolved?.provider ?? null,
    model,
    conversationId: null,
    projectId: moderator.projectId,
  }, chunks, `${system}\n\n${prompt}`, out);
  const answer = out.trim().replace(/[^\w\s-]/g, "").toLowerCase();
  if (!answer || answer.startsWith("done")) return null;
  return names.find((n) => answer.includes(n.toLowerCase())) ?? null;
}

export async function postGroupMessage(
  chatId: string,
  content: string,
  opts: { onEvent?: (e: GroupEvent) => void; signal?: AbortSignal; maxTurns?: number; rounds?: number } = {},
): Promise<GroupMsg[]> {
  const db = getDb();
  const emit = (e: GroupEvent) => { try { opts.onEvent?.(e); } catch { /* client gone */ } };
  const [chat] = await db.select().from(groupChats).where(eq(groupChats.id, chatId));
  if (!chat) throw new Error("Group chat not found");
  const ids = ((chat.agentIds as string[]) ?? []).filter(Boolean);
  const rows = ids.length ? await db.select().from(agents).where(inArray(agents.id, ids)) : [];
  const participants = ids.map((id) => rows.find((r) => r.id === id)).filter((a): a is AgentRow => !!a && a.enabled);
  if (!participants.length) throw new Error("This group chat has no enabled agents");

  const created: GroupMsg[] = [];
  const [userMsg] = await db.insert(groupChatMessages).values({ chatId, authorId: null, authorName: "User", content }).returning();
  created.push(userMsg!);
  emit({ type: "group_message", message: userMsg! });

  const history = async () => db.select().from(groupChatMessages).where(eq(groupChatMessages.chatId, chatId)).orderBy(asc(groupChatMessages.createdAt));

  const speak = async (agent: AgentRow, extra = "") => {
    if (opts.signal?.aborted) throw new Error("Aborted");
    emit({ type: "speaker", agentId: agent.id, name: agent.name });
    const conversationId = await backingConversation(chatId, agent);
    const input = unseenFor(agent, await history(), participants) + (extra ? `\n\n${extra}` : "");
    const res = await runAgentTurn({
      // kind "chat" for the chat step budget, but the input is a
      // synthesized transcript, not the user speaking: never extract
      // memories from it.
      conversationId, agentId: agent.id, userInput: input, kind: "chat", extractMemories: false, signal: opts.signal,
      onEvent: (event) => emit({ type: "agent_event", agentId: agent.id, event }),
    });
    const [msg] = await db.insert(groupChatMessages).values({
      chatId, authorId: agent.id, authorName: agent.name, content: res.text || "(no reply)",
    }).returning();
    created.push(msg!);
    emit({ type: "group_message", message: msg! });
  };

  const targets = mentioned(content, participants);
  const mode = (GROUP_MODES.includes(chat.mode as GroupMode) ? chat.mode : "round-robin") as GroupMode;

  if (targets.length) {
    for (const a of targets) await speak(a);
  } else if (mode === "round-robin") {
    for (const a of participants) await speak(a);
  } else if (mode === "debate") {
    const rounds = Math.max(1, Math.min(opts.rounds ?? 2, 5));
    for (let r = 0; r < rounds; r++) {
      for (const a of participants) await speak(a, r > 0 ? "Respond to the other agents' latest points." : "");
    }
    await speak(participants[0]!, "Write the conclusion of the debate: where you agree, where you disagree, and the recommendation.");
  } else {
    const moderator = participants[0]!;
    const maxTurns = Math.max(1, Math.min(opts.maxTurns ?? 6, 12));
    const names = participants.map((p) => p.name);
    for (let turn = 0; turn < maxTurns; turn++) {
      const transcript = (await history()).slice(-30).map((m) => `${m.authorName ?? "User"}: ${m.content}`).join("\n\n");
      const next = turn === 0 && participants.length === 1 ? moderator.name : await quickPick(moderator, transcript, names);
      if (!next) break;
      await speak(participants.find((p) => p.name === next)!);
    }
  }
  emit({ type: "done" });
  return created;
}

/**
 * Delete a group chat together with its hidden backing conversations
 * (their messages cascade via FK). The group messages themselves cascade
 * from the group_chats row. The chat id is a uuid, so it contains no LIKE
 * wildcards and the title prefix match is exact.
 */
export async function deleteGroupChat(chatId: string): Promise<void> {
  await withTransaction(async (db) => {
    // Conversation-scoped rows have no FK (restore safety); clear the
    // backing conversations' todos, memories, approvals and run claims,
    // and unpoint tasks (their history/schedules survive).
    const backingIds = (await db.select({ id: conversations.id }).from(conversations)
      .where(like(conversations.title, `${groupBackingTitlePrefix(chatId)}%`))).map((r) => r.id);
    if (backingIds.length) {
      await db.delete(todos).where(inArray(todos.conversationId, backingIds));
      await db.delete(memories)
        .where(and(eq(memories.scope, "conversation"), inArray(memories.conversationId, backingIds)));
      await db.delete(approvals).where(inArray(approvals.conversationId, backingIds));
      await db.delete(agentRuns).where(inArray(agentRuns.conversationId, backingIds));
      await db.update(tasks).set({ conversationId: null }).where(inArray(tasks.conversationId, backingIds));
    }
    await db.delete(conversations).where(like(conversations.title, `${groupBackingTitlePrefix(chatId)}%`));
    await db.delete(groupChats).where(eq(groupChats.id, chatId));
  });
}
