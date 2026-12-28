import { getDb, runRaw } from "./db/client";
import { skillsTable } from "./db/schema";

/**
 * Skill catalogue for the system prompt. The list changes only when a skill
 * is written, so the formatted preamble is cached briefly instead of
 * costing a database round trip on every chat turn. Skill writes in this
 * process invalidate it (app skills routes, the skill_write tool, backup
 * restore); another instance may serve the previous list for up to
 * SKILLS_CACHE_MS.
 */

export const SKILLS_CACHE_MS = 30_000;

/**
 * Placed right above the catalogue, so the model reads the rule together
 * with the list. Listing names alone left loading to the model's judgment,
 * and weaker models skipped skills that plainly applied.
 */
export const SKILLS_RULE = `Skills are mandatory, not optional. Before you respond to a request or take any action, including asking a clarifying question:
1. Check the skills listed below.
2. If a skill's name or description could apply to the task, even partly, call skill_load for it first. When unsure, load it: an irrelevant skill costs little, a missed one costs a lot.
3. Load every skill that matches a part of the task, not only the first.
4. Follow a loaded skill's instructions exactly; work through its checklist or process in order without skipping steps.
5. Check the list again whenever the task changes direction (planning to coding, coding to debugging).
Never talk yourself out of a skill ("this is simple", "I already know how", "I'll just do it quickly first"). If no skill applies, proceed normally.`;

/** Format the skill catalogue for the system prompt, capped so a large
 *  skill library cannot crowd out the conversation. */
export function formatSkillsList(
  skills: Array<{ name: string; description?: string }>,
  maxSkills = 50,
  maxChars = 4000,
  total = skills.length,
): string {
  const lines: string[] = [];
  let chars = 0;
  for (const sk of skills.slice(0, maxSkills)) {
    const desc = (sk.description ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
    const line = desc ? `- ${sk.name}: ${desc}` : `- ${sk.name}`;
    if (chars + line.length > maxChars) break;
    lines.push(line);
    chars += line.length + 1;
  }
  if (!lines.length) return "";
  const more = total > lines.length ? `\n(and ${total - lines.length} more)` : "";
  return `\n\n${SKILLS_RULE}\n\nAvailable skills:\n${lines.join("\n")}${more}`;
}

let cache: { at: number; value: string } | null = null;
let generation = 0;

export function invalidateSkillsCache(): void {
  cache = null;
  generation++;
}

export async function skillsPreamble(): Promise<string> {
  if (cache && Date.now() - cache.at < SKILLS_CACHE_MS) return cache.value;
  const gen = generation;
  try {
    // Name + description only (not the full SKILL.md bodies), capped rows.
    const rows = (await runRaw(
      `SELECT name, data->>'description' AS description, count(*) OVER () AS total
       FROM skills ORDER BY name LIMIT 51`,
    )) as Array<{ name: string; description: string | null; total: number | string }>;
    const value = formatSkillsList(
      rows.map((r) => ({ name: r.name, description: r.description ?? undefined })),
      50,
      4000,
      Number(rows[0]?.total ?? rows.length),
    );
    if (gen === generation) cache = { at: Date.now(), value };
    return value;
  } catch {
    return "";
  }
}

// ---------- adding skills from a pasted SKILL.md or a URL ----------

/** Skill names: 1-64 letters (any script), digits, _ . - */
export const SKILL_NAME_RE = /^[\p{L}\p{N}_.-]{1,64}$/u;

export function isValidSkillName(name: string): boolean {
  return SKILL_NAME_RE.test(name);
}

/** Turn a title such as "PDF Tools" or "網頁 摘要" into a valid name. */
export function slugifySkillName(raw: string): string {
  return raw
    .normalize("NFKC")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/[^\p{L}\p{N}_.-]+/gu, "")
    .replace(/-{2,}/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 64);
}

function unquote(v: string): string {
  const t = v.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) return t.slice(1, -1);
  return t;
}

/**
 * Parse a SKILL.md: YAML frontmatter `name` / `description` (single-line,
 * quoted, or a `>`/`|` block), else the first heading and paragraph.
 * The whole file, frontmatter included, is kept as the skill's content.
 */
export function parseSkillMarkdown(markdown: string, fallbackName = ""): { name: string; description: string; content: string } {
  const content = markdown.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  let body = content;
  const fm: Record<string, string> = {};
  const m = content.match(/^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/);
  if (m) {
    body = content.slice(m[0].length);
    const lines = m[1]!.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const kv = lines[i]!.match(/^([A-Za-z_][\w-]*)\s*:\s*(.*)$/);
      if (!kv) continue;
      const key = kv[1]!.toLowerCase();
      let value = kv[2]!;
      if (/^[>|][+-]?\s*$/.test(value)) {
        const block: string[] = [];
        while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]!) || lines[i + 1]!.trim() === "")) block.push(lines[++i]!.trim());
        value = value.startsWith(">") ? block.filter(Boolean).join(" ") : block.join("\n").trim();
      }
      fm[key] = unquote(value);
    }
  }
  const heading = body.match(/^\s*#{1,6}\s+(.+?)\s*#*\s*$/m)?.[1] ?? "";
  const firstPara = body
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .find((p) => p && !p.startsWith("#") && !p.startsWith("```")) ?? "";
  const name = slugifySkillName(fm.name || heading || fallbackName);
  const description = (fm.description || firstPara || heading).replace(/\s+/g, " ").trim().slice(0, 2000);
  return { name, description, content };
}

/** github.com blob/tree links → raw file URLs (a folder means its SKILL.md). */
export function rawSkillUrl(input: string): string {
  const u = new URL(input.trim());
  if (u.hostname === "github.com") {
    const p = u.pathname.split("/").filter(Boolean);
    // owner/repo/(blob|tree)/ref/path…
    if (p.length >= 4 && (p[2] === "blob" || p[2] === "tree")) {
      const [owner, repo, kind, ref, ...rest] = p;
      let path = rest.join("/");
      if (kind === "tree" || !/\.[A-Za-z0-9]+$/.test(path)) path = path ? `${path}/SKILL.md` : "SKILL.md";
      return `https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${path}`;
    }
    if (p.length === 2) return `https://raw.githubusercontent.com/${p[0]}/${p[1]}/HEAD/SKILL.md`;
  }
  if (u.hostname === "gist.github.com" && !u.pathname.endsWith("/raw")) {
    return `https://gist.githubusercontent.com${u.pathname.replace(/\/+$/, "")}/raw`;
  }
  return u.href;
}

/** Name to fall back on for a URL: its folder (for SKILL.md) or file stem. */
export function nameFromUrl(url: string): string {
  try {
    const parts = new URL(url).pathname.split("/").filter(Boolean);
    const last = parts[parts.length - 1] ?? "";
    if (/^skill\.md$/i.test(last)) return parts[parts.length - 2] ?? "";
    return last.replace(/\.[A-Za-z0-9]+$/, "");
  } catch {
    return "";
  }
}

/** Insert or replace a skill and drop the cached catalogue. */
export async function saveSkill(name: string, description: string, content: string, files: string[]): Promise<void> {
  const data = { name, description, content, files };
  await getDb().insert(skillsTable).values({ name, data, updatedAt: new Date() })
    .onConflictDoUpdate({ target: skillsTable.name, set: { data, updatedAt: new Date() } });
  invalidateSkillsCache();
}
