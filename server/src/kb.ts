import { getDb, runRaw } from "./db/client";
import { kbDocuments, kbChunks } from "./db/schema";
import { eq, inArray } from "drizzle-orm";
import { toPgVector } from "./llm/embeddings";
import { embed } from "./providers/embedding";
import { loadSettings } from "./llm/config";
import { tokenizeBigrams, hybridSearch } from "./db/hybrid";
import { effectiveRerank, rerankDocuments } from "./llm/rerank";
import type { ModelProviderConfig, Settings, KBSearchResult, KBConfig } from "@orbitmind/shared";

/**
 * Knowledge-base ingestion pipeline:
 *  1. split raw text into overlapping, paragraph-aware chunks
 *  2. embed every chunk (configured provider, or deterministic hash fallback)
 *  3. insert the document and its chunks; on any failure the document row
 *     is removed again so no half-ingested document is left behind
 */

export interface Chunk {
  content: string;
  embedding?: number[];
  usedHashFallback?: boolean;
}

export const MAX_INGEST_CHARS = 10_000_000;
const INSERT_BATCH = 500; // 6 params/row → 3000 params/statement (PG limit 65535)

export function chunkText(text: string, chunkSize = 800, overlap = 120): string[] {
  const step = Math.max(1, chunkSize - Math.min(overlap, chunkSize - 1));
  const paras = text.replace(/\r\n/g, "\n").split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const chunks: string[] = [];
  let buf = "";
  for (const para of paras) {
    if ((buf ? buf.length + 2 : 0) + para.length <= chunkSize) {
      buf = buf ? buf + "\n\n" + para : para;
      continue;
    }
    if (buf) { chunks.push(buf); buf = ""; }
    if (para.length > chunkSize) {
      for (let i = 0; i < para.length; i += step) {
        chunks.push(para.slice(i, i + chunkSize));
        if (i + chunkSize >= para.length) break;
      }
      continue;
    }
    buf = para;
  }
  if (buf) chunks.push(buf);
  return chunks;
}

export interface IngestInput {
  filename: string;
  text: string;
  mime?: string;
  projectId?: string | null;
  provider?: ModelProviderConfig | null;
  apiKey?: string;
}

export async function ingestDocument(input: IngestInput): Promise<{ documentId: string; chunkCount: number }> {
  if (input.text.length > MAX_INGEST_CHARS) throw new Error("Document too large to ingest");
  const db = getDb();

  // Chunk + embed before touching the DB, so provider errors leave nothing behind.
  const settings = await loadSettings().catch(() => null);
  const size = Math.max(200, Math.min(settings?.kb?.chunkSize ?? 800, 8000));
  const overlap = Math.max(0, Math.min(settings?.kb?.chunkOverlap ?? 120, Math.floor(size / 2)));
  const chunks = chunkText(input.text, size, overlap);
  if (chunks.length === 0) throw new Error("Document has no text");
  const { vectors } = await embed(chunks, "document", settings);
  if (vectors.length !== chunks.length) throw new Error("Embedding count mismatch");
  const embedded = vectors.map((embedding) => ({ embedding }));

  const inserted = await db.insert(kbDocuments).values({
    projectId: input.projectId ?? null,
    filename: input.filename,
    mime: input.mime ?? "text/plain",
    size: Buffer.byteLength(input.text, "utf8"),
    chunkCount: chunks.length,
  }).returning({ id: kbDocuments.id });
  const documentId = inserted[0]!.id;

  try {
    const cols = ["document_id", "project_id", "content", "bigrams", "embedding", "embedding_vector", "embedding_dim"];
    for (let start = 0; start < chunks.length; start += INSERT_BATCH) {
      const params: unknown[] = [];
      const tuples: string[] = [];
      const end = Math.min(chunks.length, start + INSERT_BATCH);
      for (let i = start; i < end; i++) {
        const emb = embedded[i]!.embedding;
        const vec = toPgVector(emb);
        params.push(documentId, input.projectId ?? null, chunks[i], tokenizeBigrams(chunks[i]!), vec, vec, emb.length);
        const b = (i - start) * cols.length;
        tuples.push(`($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}::text[], $${b + 5}, $${b + 6}::vector, $${b + 7})`);
      }
      await runRaw(`INSERT INTO kb_chunks (${cols.join(", ")}) VALUES ${tuples.join(", ")}`, params);
    }
  } catch (e) {
    await deleteDocument(documentId).catch(() => {});
    throw e;
  }
  return { documentId, chunkCount: chunks.length };
}

export async function deleteDocument(documentId: string): Promise<void> {
  const db = getDb();
  await db.delete(kbChunks).where(eq(kbChunks.documentId, documentId));
  await db.delete(kbDocuments).where(eq(kbDocuments.id, documentId));
}

export async function listDocuments(projectId?: string | null): Promise<Array<{ id: string; filename: string; mime: string; size: number; chunkCount: number }>> {
  const db = getDb();
  const rows = projectId
    ? await db.select().from(kbDocuments).where(eq(kbDocuments.projectId, projectId))
    : await db.select().from(kbDocuments);
  return rows.map((r) => ({ id: r.id, filename: r.filename, mime: r.mime, size: r.size, chunkCount: r.chunkCount }));
}

/** Re-embed every KB chunk and memory with the current embedding settings
 *  (run after changing the embedding provider, model or dimensions). */
export async function reembedAll(onProgress?: (done: number, total: number) => void): Promise<{ chunks: number; memories: number }> {
  const settings = await loadSettings().catch(() => null);
  const db = getDb();
  const chunkRows = await db.select({ id: kbChunks.id, content: kbChunks.content }).from(kbChunks);
  const memRows = await runRaw(`SELECT id, content FROM memories`) as unknown as { rows?: Array<{ id: string; content: string }> } | Array<{ id: string; content: string }>;
  const mems = Array.isArray(memRows) ? memRows : memRows.rows ?? [];
  const total = chunkRows.length + mems.length;
  let done = 0;
  const BATCH = 64;
  const apply = async (table: "kb_chunks" | "memories", rows: Array<{ id: string; content: string }>) => {
    for (let i = 0; i < rows.length; i += BATCH) {
      const slice = rows.slice(i, i + BATCH);
      const { vectors } = await embed(slice.map((r) => r.content), "document", settings);
      for (let j = 0; j < slice.length; j++) {
        const vec = toPgVector(vectors[j]!);
        await runRaw(
          `UPDATE ${table} SET embedding = $2, embedding_vector = $3::vector, embedding_dim = $4 WHERE id = $1`,
          [slice[j]!.id, vec, vec, vectors[j]!.length],
        );
      }
      done += slice.length;
      onProgress?.(done, total);
    }
  };
  await apply("kb_chunks", chunkRows);
  await apply("memories", mems);
  return { chunks: chunkRows.length, memories: mems.length };
}


export interface EffectiveKbConfig {
  enabled: boolean;
  /** Include global (project-less) chunks. False = project chunks only. */
  includeGlobal: boolean;
  topK: number;
}

/**
 * Resolve KB behaviour: a project's own kbConfig overrides the global
 * Settings → Knowledge base values field by field (enabled, global, topK).
 * `global: false` means project-only search: global chunks are excluded.
 */
export function effectiveKbConfig(
  settingsKb: Partial<KBConfig> | null | undefined,
  projectKb: Partial<KBConfig> | null | undefined,
  requestedTopK: number,
): EffectiveKbConfig {
  const topK = projectKb?.topK && projectKb.topK > 0 ? projectKb.topK : requestedTopK;
  return {
    enabled: projectKb?.enabled ?? settingsKb?.enabled ?? true,
    includeGlobal: projectKb?.global ?? settingsKb?.global ?? true,
    topK: Math.max(1, Math.min(Math.floor(topK) || 6, 50)),
  };
}

export interface SearchKnowledgeOptions {
  /** The current project's kbConfig, when searching inside a project. */
  projectKbConfig?: Partial<KBConfig> | null;
}

/**
 * Hybrid search over the knowledge base (global + the project's own, or
 * project-only when kb.global is false), with optional reranking. Used by
 * the kb_search tool and by automatic retrieval.
 */
export async function searchKnowledge(
  query: string,
  projectId: string | null,
  topK: number,
  settings: Settings | null,
  opts: SearchKnowledgeOptions = {},
): Promise<Array<KBSearchResult & { filename: string }>> {
  const eff = effectiveKbConfig(settings?.kb, opts.projectKbConfig, topK);
  if (!eff.enabled) return [];
  // Project-only search outside a project has nothing it may return.
  if (!eff.includeGlobal && !projectId) return [];
  // Nothing to search: skip the embedding (and rerank) round-trips.
  const any = (await runRaw(
    !eff.includeGlobal
      ? `SELECT 1 FROM kb_chunks WHERE project_id = $1 LIMIT 1`
      : projectId
        ? `SELECT 1 FROM kb_chunks WHERE project_id IS NULL OR project_id = $1 LIMIT 1`
        : `SELECT 1 FROM kb_chunks WHERE project_id IS NULL LIMIT 1`,
    projectId ? [projectId] : [],
  )) as unknown[];
  if (!any.length) return [];
  const q = await embed([query], "query", settings).catch((e) => {
    console.warn("[kb] query embedding failed, keyword search only:", (e as Error).message);
    return { vectors: [] as number[][] };
  });
  const rerank = effectiveRerank(settings);
  const want = rerank ? eff.topK * 3 : eff.topK;
  let res = await hybridSearch({ query, embedding: q.vectors[0] ?? [], bigrams: tokenizeBigrams(query), projectId, topK: want });
  if (!eff.includeGlobal) {
    // hybridSearch always mixes global + project chunks, so over-fetch and
    // drop the global ones (project_id IS NULL) here. Repeat with a larger
    // window until enough project chunks survive or candidates run out.
    let fetchK = want;
    for (;;) {
      const ids = res.map((r) => r.chunkId);
      const owners = ids.length
        ? await getDb().select({ id: kbChunks.id, projectId: kbChunks.projectId }).from(kbChunks).where(inArray(kbChunks.id, ids))
        : [];
      const projectOf = new Map(owners.map((o) => [o.id, o.projectId]));
      const filtered = res.filter((r) => projectOf.get(r.chunkId) === projectId);
      if (filtered.length >= want || res.length < fetchK || fetchK >= 50) {
        res = filtered.slice(0, want);
        break;
      }
      fetchK = Math.min(50, Math.max(fetchK * 2, fetchK + 1));
      res = await hybridSearch({ query, embedding: q.vectors[0] ?? [], bigrams: tokenizeBigrams(query), projectId, topK: fetchK });
    }
  }
  let ranked = res;
  if (rerank && res.length) {
    try {
      const rr = await rerankDocuments({ query, documents: res.map((r) => r.content), config: rerank });
      ranked = rr.map((r) => ({ ...res[r.index]!, rerankScore: r.score, score: r.score }));
    } catch (e) {
      console.warn("[kb] rerank failed, using RRF order:", (e as Error).message);
    }
  }
  ranked = ranked.slice(0, eff.topK);
  const ids = [...new Set(ranked.map((r) => r.documentId))];
  const names = new Map<string, string>();
  if (ids.length) {
    const docs = await getDb().select({ id: kbDocuments.id, filename: kbDocuments.filename }).from(kbDocuments).where(inArray(kbDocuments.id, ids));
    for (const d of docs) names.set(d.id, d.filename);
  }
  return ranked.map((r) => ({ ...r, filename: names.get(r.documentId) ?? "document" }));
}
