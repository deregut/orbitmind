/* Conversation tree helpers: branches, siblings, export. Pure functions. */

export interface ChatMessage {
  id: string;
  parentId: string | null;
  role: "user" | "assistant" | "tool" | "system";
  content: string;
  reasoning?: string | null;
  toolCalls?: Array<{ id?: string; name?: string; arguments?: string; status?: string }> | null;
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
