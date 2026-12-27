import { getDb, runRaw } from "./db/client";
import { memories } from "./db/schema";
import { toPgVector } from "./llm/embeddings";
import { embed, type EmbedPurpose } from "./providers/embedding";

/**
 * Memory store with scoped semantic recall. Every entry is embedded on save
 * (configured embed provider, or the deterministic hash fallback) and recall
 * ranks by cosine similarity among entries of the same dimension, falling
 * back to keyword matching when nothing has a vector.
 */

export type Scope = "global" | "project" | "conversation";
export const SCOPES: Scope[] = ["global", "project", "conversation"];

async function embedOne(text: string, purpose: EmbedPurpose = "document", signal?: AbortSignal): Promise<number[]> {
  const { vectors } = await embed([text], purpose, undefined, signal);
  return vectors[0]!;
}

export async function saveMemory(input: {
  content: string;
  scope: Scope;
  projectId?: string | null;
  conversationId?: string | null;
}): Promise<string> {
  const content = input.content.trim().slice(0, 8000);
  if (!content) throw new Error("No content provided.");
  if (input.scope === "project" && !input.projectId) throw new Error("Project-scoped memory needs a project.");
  if (input.scope === "conversation" && !input.conversationId) throw new Error("Conversation-scoped memory needs a conversation.");
  const [row] = await getDb().insert(memories).values({
    scope: input.scope,
    projectId: input.scope === "project" ? input.projectId ?? null : null,
    conversationId: input.scope === "conversation" ? input.conversationId ?? null : null,
    content,
    embedding: "[]",
  }).returning({ id: memories.id });
  await reembedMemory(row!.id, content).catch((e) => console.warn("[memory] embed failed:", (e as Error).message));
  return row!.id;
}

export async function reembedMemory(id: string, content: string): Promise<void> {
  const emb = await embedOne(content);
  const vec = toPgVector(emb);
  await runRaw(
    `UPDATE memories SET embedding = $2, embedding_vector = $3::vector, embedding_dim = $4, updated_at = now() WHERE id = $1`,
    [id, vec, vec, emb.length],
  );
}

export interface MemoryHit {
  id: string;
  scope: string;
  content: string;
  score: number;
}

export interface MemoryScopeRow {
  scope: string;
  projectId?: string | null;
  conversationId?: string | null;
}

/**
 * Visibility rule shared by recall and by memory_update/memory_delete:
 * global memories are visible everywhere; project memories only inside that
 * project; conversation memories only inside that conversation. Anything
 * else (including unknown scopes) is not visible, so a chat in one project
 * can never read, edit or delete another project's memories by id.
 */
export function memoryVisibleTo(
  mem: MemoryScopeRow,
  ctx: { projectId?: string | null; conversationId?: string | null },
): boolean {
  if (mem.scope === "global") return true;
  if (mem.scope === "project") return !!ctx.projectId && mem.projectId === ctx.projectId;
  if (mem.scope === "conversation") return !!ctx.conversationId && mem.conversationId === ctx.conversationId;
  return false;
}

/** Entries visible from this context: global + this project + this conversation. */
export async function searchMemories(query: string, ctx: { projectId?: string | null; conversationId?: string | null }, limit = 6, signal?: AbortSignal): Promise<MemoryHit[]> {
  const params: unknown[] = [];
  const scopeSql: string[] = [`scope = 'global'`];
  if (ctx.projectId) { params.push(ctx.projectId); scopeSql.push(`(scope = 'project' AND project_id = $${params.length})`); }
  if (ctx.conversationId) { params.push(ctx.conversationId); scopeSql.push(`(scope = 'conversation' AND conversation_id = $${params.length})`); }
  const where = `(${scopeSql.join(" OR ")})`;
  const lim = Math.max(1, Math.min(limit, 20));

  const q = query.trim();
  if (!q) {
    return (await runRaw(
      `SELECT id, scope, content, 0 AS score FROM memories WHERE ${where} ORDER BY updated_at DESC LIMIT ${lim}`,
      params,
    )) as MemoryHit[];
  }

  // No memories in scope: skip the embedding round-trip.
  const any = (await runRaw(`SELECT 1 FROM memories WHERE ${where} LIMIT 1`, params)) as unknown[];
  if (!any.length) return [];
  const emb = await embedOne(q, "query", signal).catch((e) => {
    if ((e as Error).name === "AbortError" || signal?.aborted) throw e;
    return null;
  });
  if (emb) {
    const vec = toPgVector(emb);
    params.push(vec, emb.length);
    const rows = (await runRaw(
      `SELECT id, scope, content, 1 - (embedding_vector <=> $${params.length - 1}::vector) AS score
       FROM memories
       WHERE ${where} AND embedding_dim = $${params.length} AND embedding_vector IS NOT NULL
       ORDER BY embedding_vector <=> $${params.length - 1}::vector
       LIMIT ${lim}`,
      params,
    )) as MemoryHit[];
    params.splice(-2, 2);
    if (rows.length) return rows.map((r) => ({ ...r, score: Number(r.score) }));
  }
  params.push(`%${q.replace(/[%_\\]/g, "\\$&")}%`);
  return (await runRaw(
    `SELECT id, scope, content, 0 AS score FROM memories WHERE ${where} AND content ILIKE $${params.length} ORDER BY updated_at DESC LIMIT ${lim}`,
    params,
  )) as MemoryHit[];
}
