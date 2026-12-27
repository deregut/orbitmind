import { describe, it, expect } from "vitest";
import { tokenizeBigrams } from "../src/db/hybrid";

describe("tokenizeBigrams", () => {
  it("splits CJK text into bigrams", () => {
    const tokens = tokenizeBigrams("知識庫搜尋");
    expect(tokens).toContain("知識");
    expect(tokens).toContain("識庫");
    expect(tokens).toContain("庫搜");
    expect(tokens).toContain("搜尋");
  });

  it("keeps latin words", () => {
    const tokens = tokenizeBigrams("Hello world OrbitMind");
    expect(tokens).toContain("hello");
    expect(tokens).toContain("world");
  });
});
