import { describe, it, expect } from "vitest";
import { buildTree, pathTo, siblingsOf, toTurns, deepestLeaf, toMarkdown, type ChatMessage } from "../src/lib/chat-tree";

const m = (id: string, parentId: string | null, role: ChatMessage["role"], content: string, at: number, extra: Partial<ChatMessage> = {}): ChatMessage =>
  ({ id, parentId, role, content, createdAt: new Date(2026, 0, 1, 0, 0, at).toISOString(), ...extra });

// u1 → a1 → u2 → a2 ; regenerate a2' ; edit u1' → a1'
const msgs = [
  m("u1", null, "user", "hi", 1),
  m("a1", "u1", "assistant", "", 2, { toolCalls: [{ id: "c1", name: "todo" }] }),
  m("t1", "a1", "tool", "ok", 3, { toolCalls: [{ id: "c1", name: "todo", status: "done" }] }),
  m("a1b", "t1", "assistant", "hello", 4),
  m("u2", "a1b", "user", "more", 5),
  m("a2", "u2", "assistant", "first", 6),
  m("a2r", "u2", "assistant", "second", 7),
  m("u1e", null, "user", "edited", 8),
  m("a1e", "u1e", "assistant", "edited answer", 9),
];

describe("chat tree", () => {
  const tree = buildTree(msgs);
  it("defaults to the newest branch", () => {
    expect(pathTo(tree, null).map((x) => x.id)).toEqual(["u1e", "a1e"]);
  });
  it("follows the active leaf", () => {
    expect(pathTo(tree, "a2").map((x) => x.id)).toEqual(["u1", "a1", "t1", "a1b", "u2", "a2"]);
  });
  it("finds siblings and the newest leaf of a branch", () => {
    expect(siblingsOf(tree, msgs[5]!).map((x) => x.id)).toEqual(["a2", "a2r"]);
    expect(siblingsOf(tree, msgs[0]!).map((x) => x.id)).toEqual(["u1", "u1e"]);
    expect(deepestLeaf(tree, "u1")).toBe("a2r");
  });
  it("groups assistant steps and tool results into one turn", () => {
    const turns = toTurns(pathTo(tree, "a2r"));
    expect(turns.map((t) => `${t.kind}:${t.messages.length}`)).toEqual(["user:1", "assistant:3", "user:1", "assistant:1"]);
  });
  it("exports markdown", () => {
    const md = toMarkdown("T", pathTo(tree, "a2"));
    expect(md).toContain("## User");
    expect(md).toContain("Tool call: `todo`");
  });
});
