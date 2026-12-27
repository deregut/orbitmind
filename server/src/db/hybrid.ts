import { getDb } from "./client";
import { VECTOR_INDEX_DIMS } from "./migrate";
import type { KBSearchResult } from "@orbitmind/shared";

const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]+/g;

/**
 * Tokenize text for the keyword arm. Latin words are kept whole (lowercased);
 * CJK runs are split into overlapping bigrams app-side so Neon needs no
 * extra extension. Used identically at ingest and at query time.
 */
export function tokenizeBigrams(text: string): string[] {
  const tokens: string[] = [];
  for (const m of text.matchAll(/[\p{L}\p{N}_]+/gu)) {
    const w = m[0].replace(CJK_RE, " ").trim().toLowerCase();
    for (const part of w.split(/\s+/)) if (part.length >= 2) tokens.push(part);
  }
  for (const m of text.matchAll(CJK_RE)) {
    const run = m[0];
    if (run.length === 1) tokens.push(run);
    for (let i = 0; i < run.length - 1; i++) tokens.push(run.slice(i, i + 2));
  }
  return [...new Set(tokens)].slice(0, 512);
}

export interface HybridSearchParams {
  query: string;
  embedding: number[]; // may be empty for keyword-only
  bigrams: string[];
  projectId?: string | null;
  /** Project chunks only (exclude global). Filtered in SQL, in both arms,
   *  so global chunks can never crowd project chunks out of the
   *  candidate window. Without a projectId this matches nothing. */
  projectOnly?: boolean;
  topK: number;
  /** Candidates per arm before fusion. */
  limit?: number;
}

const RRF_K = 60;

/**
 * Hybrid search with reciprocal rank fusion:
 *   vector arm  — pgvector cosine on chunks with the same embedding dim
 *                 (uses the per-dimension partial HNSW index)
 *   keyword arm — token overlap (bigrams &&) ranked by tsvector rank and
 *                 trigram similarity
 * A chunk found by either arm is a candidate; score = Σ 1/(k + rank).
 * Scope: global chunks plus the project's own when a project is given,
 * or the project's own only with `projectOnly`.
 */
/**
 * Build the hybrid-search SQL and its positional params. Split out of
 * hybridSearch so the query shape is unit-testable without a database.
 *
 * The vector arm selects candidates in an inner query ordered directly by
 * the cosine distance with a LIMIT — that is the only shape the
 * per-dimension partial HNSW index can serve. Ranking with row_number()
 * happens over that limited set. (Ranking first and limiting after, as
 * before, forced a window over every chunk and never used the index.)
 * The scope filter stays inside the inner query, so scope semantics are
 * unchanged; note HNSW applies it as a post-filter, so a narrow scope can
 * return fewer than `limit` vector candidates.
 */
export function buildHybridQuery(p: HybridSearchParams): { sql: string; params: unknown[] } {
  const topK = Math.max(1, Math.min(p.topK, 50));
  const limit = Math.max(topK, Math.min(p.limit ?? topK * 4, 200));
  const dim = p.embedding.length;
  const hasVector = dim > 0 && p.embedding.every(Number.isFinite);
  const castDim = (VECTOR_INDEX_DIMS as readonly number[]).includes(dim) ? `::vector(${dim})` : "";

  const params: unknown[] = [p.query, p.bigrams, limit];
  const scope = p.projectOnly
    ? (p.projectId ? (params.push(p.projectId), `c.project_id = $${params.length}`) : `false`)
    : p.projectId
      ? (params.push(p.projectId), `(c.project_id IS NULL OR c.project_id = $${params.length})`)
      : `c.project_id IS NULL`;

  let vectorCte = `vec AS (SELECT NULL::uuid AS id, NULL::bigint AS r WHERE false)`;
  if (hasVector) {
    params.push(`[${p.embedding.join(",")}]`);
    const v = `$${params.length}`;
    params.push(dim);
    const d = `$${params.length}`;
    const distance = `c.embedding_vector${castDim} <=> ${v}${castDim || "::vector"}`;
    vectorCte = `vec AS (
      SELECT nearest.id,
             row_number() OVER (ORDER BY nearest.dist) AS r
      FROM (
        SELECT c.id, ${distance} AS dist
        FROM kb_chunks c
        WHERE c.embedding_dim = ${d} AND c.embedding_vector IS NOT NULL AND ${scope}
        ORDER BY ${distance}
        LIMIT $3
      ) nearest
    )`;
  }

  const sql = `
    WITH ${vectorCte},
    txt AS (
      SELECT c.id, row_number() OVER (
        ORDER BY ts_rank(c.fts, plainto_tsquery('simple', $1)) DESC,
                 similarity(c.content, $1) DESC
      ) AS r
      FROM kb_chunks c
      WHERE (c.bigrams && $2::text[] OR c.fts @@ plainto_tsquery('simple', $1)) AND ${scope}
      ORDER BY r
      LIMIT $3
    ),
    fused AS (
      SELECT COALESCE(vec.id, txt.id) AS id,
             COALESCE(1.0 / (${RRF_K} + vec.r), 0) AS vs,
             COALESCE(1.0 / (${RRF_K} + txt.r), 0) AS ts
      FROM vec FULL OUTER JOIN txt ON vec.id = txt.id
    )
    SELECT c.id AS "chunkId", c.document_id AS "documentId", c.content,
           f.vs AS "rrfVector", f.ts AS "rrfText"
    FROM fused f JOIN kb_chunks c ON c.id = f.id
    ORDER BY (f.vs + f.ts) DESC
    LIMIT ${topK}
  `;
  return { sql, params };
}

export async function hybridSearch(p: HybridSearchParams): Promise<KBSearchResult[]> {
  const db = getDb();
  const { sql, params } = buildHybridQuery(p);

  const rows = (await db.$client(sql, params)) as Array<{
    chunkId: string; documentId: string; content: string; rrfVector: number | string; rrfText: number | string;
  }>;
  return rows.map((r) => {
    const vs = Number(r.rrfVector) || 0;
    const ts = Number(r.rrfText) || 0;
    return {
      chunkId: String(r.chunkId),
      documentId: String(r.documentId),
      content: r.content,
      score: vs + ts,
      vectorScore: vs,
      textScore: ts,
    };
  });
}
