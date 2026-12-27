import { describe, it, expect } from "vitest";
import { chunkText } from "../src/kb";
import { hashEmbedding } from "../src/llm/embeddings";
import { rerankDocuments } from "../src/llm/rerank";

describe("KB chunker", () => {
  it("splits long text into overlapping chunks", () => {
    const text = "A".repeat(3000);
    const chunks = chunkText(text, 800, 120);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((c) => c.length <= 800)).toBe(true);
  });

  it("merges small paragraphs into one chunk", () => {
    const text = "Para one.\n\nPara two.\n\nPara three.";
    const chunks = chunkText(text, 800, 120);
    expect(chunks).toHaveLength(1);
  });

  it("handles empty input", () => {
    expect(chunkText("")).toEqual([]);
  });
});

describe("hash embedding fallback", () => {
  it("produces normalized fixed-dim vectors", () => {
    const e = hashEmbedding("hello world", 384);
    expect(e).toHaveLength(384);
    const norm = Math.sqrt(e.reduce((a, b) => a + b * b, 0));
    expect(norm).toBeCloseTo(1, 5);
  });

  it("is deterministic", () => {
    const a = hashEmbedding("same text");
    const b = hashEmbedding("same text");
    expect(a).toEqual(b);
  });
});

describe("rerank (no-op fallback)", () => {
  it("returns original order when no reranker configured", async () => {
    const res = await rerankDocuments({
      query: "q",
      documents: ["a", "b", "c"],
      config: { strategy: "none" },
    });
    expect(res.map((r) => r.index)).toEqual([0, 1, 2]);
  });
});
