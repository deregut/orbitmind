/* Conversation tree helpers: branches, siblings, export. Pure functions. */

export interface ChatMessage {
  id: string;
  parentId: string | null;
  /** "summary": a context compaction the agent wrote mid-run. */
  role: "user" | "assistant" | "tool" | "system" | "summary";
  content: string;
  reasoning?: string | null;
  toolCalls?: Array<{ id?: string; name?: string; arguments?: string; status?: string }> | null;
  usage?: { inputTokens?: number; outputTokens?: number; cost?: number; contextTokens?: number; contextWindow?: number } | null;
  parts?: Array<{ type?: string; beforeTokens?: number; afterTokens?: number; reason?: string }> | null;
  model?: string | null;
  createdAt: string;
}

export interface Tree {
  byId: Map<string, ChatMessage>;
  children: Map<string | null, ChatMessage[]>;
}

export function buildTree(messages: ChatMessage[]): Tree {
  const byId = new Map(messages.map((m) => [m.id, m]));
  const children = new Map<string | null, ChatMessage[]>();
  for (const m of messages) {
    const p = m.parentId && byId.has(m.parentId) ? m.parentId : null;
    children.set(p, [...(children.get(p) ?? []), m]);
  }
  for (const list of children.values()) list.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return { byId, children };
}

/** Newest leaf under `id`. */
export function deepestLeaf(tree: Tree, id: string): string {
  let cur = id;
  for (let guard = 0; guard < 100_000; guard++) {
    const kids = tree.children.get(cur);
    if (!kids?.length) return cur;
    cur = kids[kids.length - 1]!.id;
  }
  return cur;
}

/** Root-first path to `leafId` (or to the newest leaf when none is set). */
export function pathTo(tree: Tree, leafId: string | null | undefined): ChatMessage[] {
  let leaf = leafId && tree.byId.has(leafId) ? leafId : null;
  if (!leaf) {
    const roots = tree.children.get(null) ?? [];
    if (!roots.length) return [];
    leaf = deepestLeaf(tree, roots[roots.length - 1]!.id);
  }
  const out: ChatMessage[] = [];
  const seen = new Set<string>();
  for (let m = tree.byId.get(leaf); m && !seen.has(m.id); m = m.parentId ? tree.byId.get(m.parentId) : undefined) {
    seen.add(m.id);
    out.push(m);
  }
  return out.reverse();
}

export function siblingsOf(tree: Tree, m: ChatMessage): ChatMessage[] {
  const p = m.parentId && tree.byId.has(m.parentId) ? m.parentId : null;
  return (tree.children.get(p) ?? []).filter((s) => s.role === m.role);
}

/** A "turn" is a user message, or the run of assistant/tool messages after it. */
export interface Turn {
  kind: "user" | "assistant";
  messages: ChatMessage[];
  /** First message of the turn: where branch switching happens. */
  head: ChatMessage;
}

export function toTurns(path: ChatMessage[]): Turn[] {
  const turns: Turn[] = [];
  for (const m of path) {
    if (m.role === "system") continue;
    if (m.role === "user") {
      turns.push({ kind: "user", messages: [m], head: m });
      continue;
    }
    const last = turns[turns.length - 1];
    if (last && last.kind === "assistant") last.messages.push(m);
    else turns.push({ kind: "assistant", messages: [m], head: m });
  }
  return turns;
}

export function toMarkdown(title: string, path: ChatMessage[]): string {
  const lines = [`# ${title}`, ""];
  for (const m of path) {
    if (m.role === "user") lines.push("## User", "", m.content, "");
    else if (m.role === "assistant") {
      if (m.content) lines.push("## Assistant", "", m.content, "");
      for (const tc of m.toolCalls ?? []) lines.push(`> Tool call: \`${tc.name}\` ${tc.arguments ?? ""}`, "");
    } else if (m.role === "summary") {
      lines.push("<details><summary>Context summary</summary>", "", m.content, "", "</details>", "");
    } else if (m.role === "tool") {
      lines.push("<details><summary>Tool result</summary>", "", "```", m.content.slice(0, 4000), "```", "", "</details>", "");
    }
  }
  return lines.join("\n");
}

export function download(filename: string, content: string, mime: string): void {
  const url = URL.createObjectURL(new Blob([content], { type: mime }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Totals for one assistant turn: steps, tokens, cost and how full the
 *  context was on its last model call. */
export function turnUsage(messages: ChatMessage[]): { steps: number; input: number; output: number; cost: number; contextTokens: number; contextWindow: number } {
  let input = 0, output = 0, cost = 0, steps = 0, contextTokens = 0, contextWindow = 0;
  for (const m of messages) {
    if (m.role !== "assistant" && m.role !== "summary") continue;
    const u = m.usage ?? {};
    input += u.inputTokens ?? 0;
    output += u.outputTokens ?? 0;
    cost += u.cost ?? 0;
    if (m.role === "assistant") {
      steps++;
      if (u.contextWindow) { contextTokens = u.contextTokens ?? u.inputTokens ?? 0; contextWindow = u.contextWindow; }
    }
  }
  return { steps, input, output, cost, contextTokens, contextWindow };
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}K`;
  return String(n);
}

/**
 * Split Markdown into top-level blocks at blank lines outside code fences.
 * While a reply streams, every block but the last is final and is rendered
 * once; only the growing last block is re-rendered.
 */
export function splitBlocks(text: string): string[] {
  const out: string[] = [];
  let cur: string[] = [];
  let fence: string | null = null;
  for (const line of text.split("\n")) {
    const m = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (m) fence = fence === null ? m[1]![0]! : (m[1]![0] === fence ? null : fence);
    if (fence === null && line.trim() === "" && cur.length && cur.some((l) => l.trim())) {
      out.push(cur.join("\n"));
      cur = [];
      continue;
    }
    cur.push(line);
  }
  out.push(cur.join("\n"));
  return out;
}

