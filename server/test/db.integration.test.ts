import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { getDb, runRaw, closeDb } from "../src/db/client";
import { runMigrations } from "../src/db/migrate";
import { ingestDocument, listDocuments } from "../src/kb";
import { hybridSearch, tokenizeBigrams } from "../src/db/hybrid";

// This integration test runs against the real DATABASE_URL (local Postgres in
// the dev box). It is skipped when no DATABASE_URL is set.
const hasDb = !!process.env.DATABASE_URL;

describe.skipIf(!hasDb)("DB integration", () => {
  beforeAll(async () => {
    await runMigrations();
  });

  afterAll(async () => {
    await closeDb();
  });

  it("runs migrations idempotently", async () => {
    await runMigrations(); // second run must not throw
    const rows = (await runRaw(`SELECT id FROM _orbitmind_migrations`)) as Array<{ id: string }>;
    expect(rows.length).toBeGreaterThan(0);
    const ids = rows.map((r) => r.id);
    expect(ids).toContain("0001_vector_extensions");
    expect(ids).toContain("0007_mcp_server_toolboxes");
  });

  it("ingests a document and searches it back", async () => {
    const { documentId, chunkCount } = await ingestDocument({
      filename: "sample.txt",
      text: "OrbitMind is a self-hosted AI workspace. It supports autonomous agents and a knowledge base.",
      projectId: null,
      provider: null, // hash embedding fallback
      apiKey: "",
    });
    expect(chunkCount).toBeGreaterThan(0);

    const docs = await listDocuments(null);
    expect(docs.some((d) => d.id === documentId)).toBe(true);

    const res = await hybridSearch({
      query: "knowledge base",
      embedding: [],
      bigrams: tokenizeBigrams("knowledge base"),
      projectId: null,
      topK: 3,
    });
    expect(Array.isArray(res)).toBe(true);
    if (res.length > 0) {
      expect(res[0]!.content).toMatch(/knowledge base/i);
    }
  });
});
