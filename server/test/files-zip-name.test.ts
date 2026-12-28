import { describe, expect, it } from "vitest";
import { zipBaseName, zipContentDisposition } from "../src/app";

describe("project zip file name", () => {
  it("keeps the project name, minus characters a file name cannot hold", () => {
    expect(zipBaseName("Q4 Report")).toBe("Q4 Report");
    expect(zipBaseName("a/b\\c:d*e?\"f\"<g>|h")).toBe("a b c d e f g h");
    expect(zipBaseName("  ..hidden..  ")).toBe("hidden");
    expect(zipBaseName("///")).toBe("");
    expect(zipBaseName("x".repeat(300))).toHaveLength(100);
  });
  it("sends an ASCII fallback and the UTF-8 name", () => {
    expect(zipContentDisposition("Q4 Report")).toBe(`attachment; filename="Q4 Report.zip"; filename*=UTF-8''Q4%20Report.zip`);
    const zh = zipContentDisposition("正體中文專案");
    expect(zh).toContain(`filename="project.zip"`);
    expect(zh).toContain(`filename*=UTF-8''${encodeURIComponent("正體中文專案.zip")}`);
    expect(zipContentDisposition("it's (v2)")).toContain("filename*=UTF-8''it%27s%20%28v2%29.zip");
  });
});
