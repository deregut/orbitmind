import { describe, expect, it } from "vitest";
import { isValidSkillName, nameFromUrl, parseSkillMarkdown, rawSkillUrl, slugifySkillName } from "../src/skills";

describe("skill import", () => {
  it("reads name and description from frontmatter", () => {
    const md = "---\nname: pdf\ndescription: Work with PDF files\nlicense: MIT\n---\n\n# PDF\n\nBody";
    const s = parseSkillMarkdown(md);
    expect(s.name).toBe("pdf");
    expect(s.description).toBe("Work with PDF files");
    expect(s.content).toBe(md);
  });

  it("handles quoted and folded descriptions", () => {
    expect(parseSkillMarkdown('---\nname: "x y"\ndescription: "a: b"\n---\n').description).toBe("a: b");
    const folded = parseSkillMarkdown("---\nname: x\ndescription: >\n  line one\n  line two\n---\nbody");
    expect(folded.description).toBe("line one line two");
  });

  it("falls back to the first heading and paragraph", () => {
    const s = parseSkillMarkdown("# PDF Tools\n\nWork with PDFs.\n\n## Usage\n...");
    expect(s.name).toBe("PDF-Tools");
    expect(s.description).toBe("Work with PDFs.");
  });

  it("accepts names in any script", () => {
    expect(slugifySkillName("網頁 摘要")).toBe("網頁-摘要");
    expect(isValidSkillName("網頁-摘要")).toBe(true);
    expect(isValidSkillName("a/b")).toBe(false);
    expect(isValidSkillName("")).toBe(false);
  });

  it("turns GitHub links into raw SKILL.md URLs", () => {
    expect(rawSkillUrl("https://github.com/anthropics/skills/tree/main/skills/pdf"))
      .toBe("https://raw.githubusercontent.com/anthropics/skills/main/skills/pdf/SKILL.md");
    expect(rawSkillUrl("https://github.com/o/r/blob/main/x/SKILL.md"))
      .toBe("https://raw.githubusercontent.com/o/r/main/x/SKILL.md");
    expect(rawSkillUrl("https://example.com/a.md")).toBe("https://example.com/a.md");
    expect(nameFromUrl("https://raw.githubusercontent.com/o/r/main/skills/pdf/SKILL.md")).toBe("pdf");
    expect(nameFromUrl("https://example.com/my-skill.md")).toBe("my-skill");
  });
});
