// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";

vi.mock("katex/dist/katex.min.css", () => ({}));
vi.mock("highlight.js/styles/github-dark.css", () => ({}));

const { renderMarkdown } = await import("../src/lib/markdown-engine");

describe("markdown rendering is XSS-safe", () => {
  const payloads = [
    "| <img src=x onerror=alert(1)> | b |\n|---|---|\n| c | d |",
    '```"><img src=x onerror=alert(1)>\ncode\n```',
    "[click](javascript:alert(1))",
    "[click](JaVaScRiPt:alert(1))",
    "<script>alert(1)</script>",
    '<a href="data:text/html,<script>alert(1)</script>">x</a>',
    "<svg><script>alert(1)</script></svg>",
    '<div onclick="alert(1)">x</div>',
    "<iframe src=//evil.example></iframe>",
  ];
  it.each(payloads)("neutralizes %s", async (md) => {
    const html = await renderMarkdown(md);
    const doc = new DOMParser().parseFromString(`<div>${html}</div>`, "text/html");
    expect(doc.querySelector("script, iframe")).toBeNull();
    for (const el of doc.querySelectorAll("*")) {
      for (const a of el.attributes) {
        expect(a.name.startsWith("on")).toBe(false);
        if (a.name === "href" || a.name === "src") expect(a.value).not.toMatch(/^\s*(javascript|data|vbscript):/i);
      }
    }
  });

  it("still renders normal markdown, tables, code, math and links", async () => {
    const html = await renderMarkdown("### Title\n\n- a\n- b\n\n| x | y |\n|---|---|\n| 1 | 2 |\n\n```ts\nconst a = 1;\n```\n\n$E=mc^2$\n\n[ok](https://example.com)");
    expect(html).toContain("<h3");
    expect(html).toContain("<ul>");
    expect(html).toContain("<table>");
    expect(html).toContain("hljs");
    expect(html).toContain("katex");
    expect(html).toContain('href="https://example.com"');
    expect(html).toContain('rel="noopener noreferrer nofollow"');
  });
});
