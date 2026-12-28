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

import { splitBlocks, turnUsage } from "../src/lib/chat-tree";

describe("streaming blocks", () => {
  it("splits at blank lines but never inside a code fence", () => {
    const md = "# Title\n\npara one\nline two\n\n```js\nconst a = 1;\n\nconst b = 2;\n```\n\nlast";
    expect(splitBlocks(md)).toEqual(["# Title", "para one\nline two", "```js\nconst a = 1;\n\nconst b = 2;\n```", "last"]);
  });
  it("keeps an unfinished fence in the last block", () => {
    const parts = splitBlocks("intro\n\n```py\nprint(1)\n\nprint(2)");
    expect(parts).toEqual(["intro", "```py\nprint(1)\n\nprint(2)"]);
  });
  it("joined blocks render the same text", () => {
    const md = "a\n\nb\n\n\nc";
    expect(splitBlocks(md).join("\n\n").replace(/\n{3,}/g, "\n\n")).toBe("a\n\nb\n\nc");
  });
});

describe("turn usage", () => {
  it("sums steps and reads the context fill from the last step", () => {
    const u = turnUsage([
      { id: "1", parentId: null, role: "assistant", content: "", createdAt: "", usage: { inputTokens: 100, outputTokens: 10, cost: 0.01, contextTokens: 100, contextWindow: 1000 } },
      { id: "2", parentId: "1", role: "tool", content: "", createdAt: "" },
      { id: "3", parentId: "2", role: "assistant", content: "x", createdAt: "", usage: { inputTokens: 200, outputTokens: 20, cost: 0.02, contextTokens: 200, contextWindow: 1000 } },
    ]);
    expect(u).toMatchObject({ steps: 2, input: 300, output: 30, contextTokens: 200, contextWindow: 1000 });
  });
});
