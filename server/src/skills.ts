import { runRaw } from "./db/client";

/**
 * Skill catalogue for the system prompt. The list changes only when a skill
 * is written, so the formatted preamble is cached briefly instead of
 * costing a database round trip on every chat turn. Skill writes in this
 * process invalidate it (app skills routes, the skill_write tool, backup
 * restore); another instance may serve the previous list for up to
 * SKILLS_CACHE_MS.
 */

export const SKILLS_CACHE_MS = 30_000;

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
  return `\n\nAvailable skills (load one with the skill_load tool when it fits the task):\n${lines.join("\n")}${more}`;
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
