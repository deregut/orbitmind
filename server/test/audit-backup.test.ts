import { describe, it, expect } from "vitest";
import {
  backupObjectsPrefix,
  planBackupObjects,
  parseBackupManifest,
  selectBackupsToPrune,
  chunkArray,
  BACKUP_FORMAT_VERSION,
} from "../src/backup";
import { buildHybridQuery } from "../src/db/hybrid";

const PREFIX = "backups/orbitmind-2026-12-28-abc123/objects/";
const DUMP_KEY = "backups/orbitmind-2026-12-28-abc123.json";

describe("backupObjectsPrefix", () => {
  it("derives the objects prefix from a dump key", () => {
    expect(backupObjectsPrefix(DUMP_KEY)).toBe(PREFIX);
    expect(backupObjectsPrefix("backups/orbitmind-2026-01-01T00-00-00-000Z.json")).toBe(
      "backups/orbitmind-2026-01-01T00-00-00-000Z/objects/",
    );
  });

  it("returns null for keys that are not backup dumps", () => {
    expect(backupObjectsPrefix("files/photo.png")).toBeNull();
    expect(backupObjectsPrefix("backups/nested/dump.json")).toBeNull();
    expect(backupObjectsPrefix("backups/dump.txt")).toBeNull();
  });
});

describe("planBackupObjects", () => {
  const files = [
    { id: "f1", storageKey: "files/photo.png", source: "object", projectId: null },
    { id: "f2", storageKey: "notes/todo.md", source: "local", projectId: "p1" },
    // Same relative path in another project is a different body.
    { id: "f3", storageKey: "notes/todo.md", source: "local", projectId: "p2" },
    { id: "f4", storageKey: "readme.md", source: "local", projectId: null },
  ];
  const versions = [
    { fileId: "f2", storageKey: ".versions/notes/todo.md.v1" },
    // Duplicate reference to an already-planned body.
    { fileId: "f1", storageKey: "files/photo.png" },
    // Orphan version (parent row gone): planned as an object best-effort.
    { fileId: "gone", storageKey: "files/orphan.bin" },
  ];

  it("plans files and versions, deduplicated, with index backup keys", () => {
    const plan = planBackupObjects(files, versions, PREFIX);
    expect(plan).toEqual([
      { kind: "object", storageKey: "files/photo.png", projectId: null, backupKey: `${PREFIX}000000` },
      { kind: "local", storageKey: "notes/todo.md", projectId: "p1", backupKey: `${PREFIX}000001` },
      { kind: "local", storageKey: "notes/todo.md", projectId: "p2", backupKey: `${PREFIX}000002` },
      { kind: "local", storageKey: "readme.md", projectId: null, backupKey: `${PREFIX}000003` },
      { kind: "local", storageKey: ".versions/notes/todo.md.v1", projectId: "p1", backupKey: `${PREFIX}000004` },
      { kind: "object", storageKey: "files/orphan.bin", projectId: null, backupKey: `${PREFIX}000005` },
    ]);
  });

  it("plans nothing when there are no files", () => {
    expect(planBackupObjects([], [], PREFIX)).toEqual([]);
  });
});

describe("parseBackupManifest", () => {
  it("returns [] for v<=2 dumps (no bodies were copied)", () => {
    expect(parseBackupManifest({ version: 2 }, DUMP_KEY)).toEqual([]);
    expect(parseBackupManifest({}, DUMP_KEY)).toEqual([]);
  });

  it("accepts a well-formed v3 manifest, including explicit missing entries", () => {
    const dump = {
      version: BACKUP_FORMAT_VERSION,
      objects: [
        { kind: "object", storageKey: "files/a.png", projectId: null, backupKey: `${PREFIX}000000`, size: 3, sha256: "abc", status: "stored" },
        { kind: "local", storageKey: "gone.md", projectId: "p1", backupKey: null, size: null, sha256: null, status: "missing", error: "ENOENT" },
      ],
    };
    const manifest = parseBackupManifest(dump, DUMP_KEY);
    expect(manifest).toHaveLength(2);
    expect(manifest[0]).toMatchObject({ status: "stored", backupKey: `${PREFIX}000000` });
    expect(manifest[1]).toMatchObject({ status: "missing", error: "ENOENT" });
  });

  it("rejects a v3 dump without a manifest", () => {
    expect(() => parseBackupManifest({ version: 3 }, DUMP_KEY)).toThrow(/no objects manifest/);
  });

  it("rejects stored entries pointing outside this backup's objects prefix", () => {
    const dump = {
      version: 3,
      objects: [
        { kind: "object", storageKey: "files/a.png", projectId: null, backupKey: "secrets/elsewhere", size: 1, sha256: null, status: "stored" },
      ],
    };
    expect(() => parseBackupManifest(dump, DUMP_KEY)).toThrow(/outside this backup/);
  });

  it("rejects malformed entries", () => {
    expect(() => parseBackupManifest({ version: 3, objects: [{ kind: "weird", storageKey: "x", status: "stored" }] }, DUMP_KEY)).toThrow(/unknown kind/);
    expect(() => parseBackupManifest({ version: 3, objects: [{ kind: "object", storageKey: "../escape", status: "stored", backupKey: `${PREFIX}000000` }] }, DUMP_KEY)).toThrow(/invalid object key/);
    expect(() => parseBackupManifest({ version: 3, objects: [{ kind: "local", storageKey: "../escape.md", status: "stored", backupKey: `${PREFIX}000000` }] }, DUMP_KEY)).toThrow(/invalid local path/);
    expect(() => parseBackupManifest({ version: 3, objects: [{ kind: "local", storageKey: "/etc/passwd", status: "stored", backupKey: `${PREFIX}000000` }] }, DUMP_KEY)).toThrow(/invalid local path/);
  });
});

describe("selectBackupsToPrune", () => {
  const rows = Array.from({ length: 12 }, (_, i) => ({
    storageKey: `backups/b${i}.json`,
    createdAt: new Date(Date.UTC(2026, 0, i + 1)),
  }));

  it("keeps the newest N and returns the rest, newest-first input or not", () => {
    const shuffled = [...rows].reverse();
    const excess = selectBackupsToPrune(shuffled, 10);
    expect(excess.map((r) => r.storageKey)).toEqual(["backups/b1.json", "backups/b0.json"]);
  });

  it("returns nothing when at or under the keep count", () => {
    expect(selectBackupsToPrune(rows.slice(0, 3), 10)).toEqual([]);
  });
});

describe("chunkArray", () => {
  it("chunks insert rows at 200", () => {
    const chunks = chunkArray(Array.from({ length: 450 }, (_, i) => i), 200);
    expect(chunks.map((c) => c.length)).toEqual([200, 200, 50]);
    expect(chunkArray([], 200)).toEqual([]);
  });
});

describe("buildHybridQuery vector arm", () => {
  const embedding = Array.from({ length: 384 }, () => 0.1);

  it("limits by distance inside the inner query (HNSW shape), ranks after", () => {
    const { sql, params } = buildHybridQuery({ query: "hello", embedding, bigrams: ["hello"], topK: 5 });
    const inner = sql.slice(sql.indexOf("FROM ("), sql.indexOf(") nearest"));
    // Candidate selection: ORDER BY the indexed distance expression + LIMIT.
    expect(inner).toContain("ORDER BY c.embedding_vector::vector(384) <=> $4::vector(384)");
    expect(inner).toContain("LIMIT $3");
    expect(inner).toContain("c.embedding_dim = $5");
    expect(inner).toContain("c.project_id IS NULL");
    // Ranking happens over the limited set, not over every chunk.
    expect(sql).toContain("row_number() OVER (ORDER BY nearest.dist)");
    expect(sql).not.toContain("row_number() OVER (ORDER BY c.embedding_vector");
    expect(params).toEqual(["hello", ["hello"], 20, `[${embedding.join(",")}]`, 384]);
  });

  it("keeps project scope inside the inner query", () => {
    const { sql, params } = buildHybridQuery({
      query: "hello", embedding, bigrams: ["hello"], topK: 5, projectId: "11111111-1111-1111-1111-111111111111",
    });
    const inner = sql.slice(sql.indexOf("FROM ("), sql.indexOf(") nearest"));
    expect(inner).toContain("(c.project_id IS NULL OR c.project_id = $4)");
    expect(params[3]).toBe("11111111-1111-1111-1111-111111111111");
  });

  it("omits the vector arm for keyword-only search", () => {
    const { sql, params } = buildHybridQuery({ query: "hello", embedding: [], bigrams: ["hello"], topK: 5 });
    expect(sql).toContain("WHERE false");
    expect(params).toEqual(["hello", ["hello"], 20]);
  });
});
