import { describe, it, expect, beforeAll } from "vitest";
import { spendCapState, checkSpendCaps, usageDate } from "../src/usage";
import { PERSIST_MESSAGE_SQL } from "../src/agent";
import type { Settings } from "@orbitmind/shared";

/**
 * Chat-latency fixes: spend-cap arithmetic, the single-statement persist,
 * and (with a database) the settings/skills/MCP caches and their
 * invalidation, plus checkSpendCaps taking pre-loaded settings.
 */

describe("spendCapState", () => {
  it("no caps means never exhausted or warning", () => {
    expect(spendCapState({ daily: 0, monthly: 0 }, 999, 9999)).toEqual({ exhausted: false, warning: false });
  });
  it("exhausted at or over the daily cap", () => {
    expect(spendCapState({ daily: 10, monthly: 0 }, 10, 10).exhausted).toBe(true);
    expect(spendCapState({ daily: 10, monthly: 0 }, 9.99, 9.99).exhausted).toBe(false);
  });
  it("exhausted at or over the monthly cap even when today is small", () => {
    expect(spendCapState({ daily: 0, monthly: 100 }, 1, 100).exhausted).toBe(true);
  });
  it("warning at 80% by default, configurable", () => {
    expect(spendCapState({ daily: 10, monthly: 0 }, 8, 8).warning).toBe(true);
    expect(spendCapState({ daily: 10, monthly: 0 }, 7.9, 7.9).warning).toBe(false);
    expect(spendCapState({ daily: 10, monthly: 0, warningPct: 50 }, 5, 5).warning).toBe(true);
  });
});

describe("PERSIST_MESSAGE_SQL", () => {
  it("is one statement inserting the message and moving the active leaf", () => {
    const sql = PERSIST_MESSAGE_SQL.trim();
    expect(sql.startsWith("WITH ins AS")).toBe(true);
    expect(sql).toContain("INSERT INTO messages");
    expect(sql).toContain("UPDATE conversations SET active_leaf_id = (SELECT id FROM ins)");
    // No statement separator: it must stay a single round trip.
    expect(sql.replace(/;\s*$/, "")).not.toContain(";");
  });
});

const hasDb = !!process.env.DATABASE_URL;

describe.skipIf(!hasDb)("latency caches (database)", () => {
  beforeAll(async () => {
    const { runMigrations } = await import("../src/db/migrate");
    await runMigrations();
  });

  it("loadSettings caches within the TTL and invalidateSettingsCache forces a re-read", async () => {
    const { getDb } = await import("../src/db/client");
    const { settingsTable } = await import("../src/db/schema");
    const { loadSettings, invalidateSettingsCache } = await import("../src/llm/config");
    const { eq } = await import("drizzle-orm");
    const db = getDb();
    const [row] = await db.select().from(settingsTable).limit(1);
    if (!row) return; // no owner setup in this database; nothing to cache
    const original = row.data as Record<string, unknown>;
    try {
      invalidateSettingsCache();
      const first = await loadSettings();
      expect(first?.locale).toBe(original.locale);
      // Write behind the cache's back: still the cached value...
      await db.update(settingsTable)
        .set({ data: { ...original, locale: "zz-cache-test" }, updatedAt: new Date() })
        .where(eq(settingsTable.id, "singleton"));
      expect((await loadSettings())?.locale).toBe(original.locale);
      // ...until invalidated, which is what every settings write does.
      invalidateSettingsCache();
      expect((await loadSettings())?.locale).toBe("zz-cache-test");
      // Mutating a returned copy must not poison the cache.
      const copy = await loadSettings();
      if (copy) copy.locale = "mutated";
      expect((await loadSettings())?.locale).toBe("zz-cache-test");
    } finally {
      await db.update(settingsTable)
        .set({ data: original, updatedAt: new Date() })
        .where(eq(settingsTable.id, "singleton"));
      invalidateSettingsCache();
    }
  });

  it("checkSpendCaps uses pre-loaded settings and one aggregate over usage", async () => {
    const { getDb } = await import("../src/db/client");
    const { usageRecords } = await import("../src/db/schema");
    const { eq, and } = await import("drizzle-orm");
    const db = getDb();
    const today = usageDate();
    const marker = `latency-test-${Date.now()}`;
    await db.insert(usageRecords).values({
      date: today, kind: marker, inputTokens: 1, outputTokens: 1, cost: 5,
    });
    try {
      const capped = { spendCap: { daily: 0.0001, monthly: 0 } } as Settings;
      // Today's seeded row alone busts a near-zero daily cap. If the
      // function re-read settings from the DB instead of using the
      // argument, this would depend on the stored cap.
      expect((await checkSpendCaps(capped)).exhausted).toBe(true);
      const uncapped = { spendCap: { daily: 0, monthly: 0 } } as Settings;
      expect(await checkSpendCaps(uncapped)).toEqual({ exhausted: false, warning: false });
      // null = no settings row = no caps.
      expect(await checkSpendCaps(null)).toEqual({ exhausted: false, warning: false });
    } finally {
      await db.delete(usageRecords).where(and(eq(usageRecords.kind, marker), eq(usageRecords.date, today)));
    }
  });

  it("skillsPreamble caches and invalidateSkillsCache picks up a new skill", async () => {
    const { getDb } = await import("../src/db/client");
    const { skillsTable } = await import("../src/db/schema");
    const { skillsPreamble, invalidateSkillsCache } = await import("../src/skills");
    const { eq } = await import("drizzle-orm");
    const db = getDb();
    const name = `latency-test-${Date.now()}`;
    invalidateSkillsCache();
    const before = await skillsPreamble();
    expect(before).not.toContain(name);
    try {
      await db.insert(skillsTable).values({
        name, data: { name, description: "latency test skill", content: "", files: [] }, updatedAt: new Date(),
      });
      // Cached: not visible yet.
      expect(await skillsPreamble()).not.toContain(name);
      invalidateSkillsCache();
      expect(await skillsPreamble()).toContain(name);
    } finally {
      await db.delete(skillsTable).where(eq(skillsTable.name, name));
      invalidateSkillsCache();
    }
  });

  it("MCP connection rows cache until clearMCPToolCache", async () => {
    const { getDb } = await import("../src/db/client");
    const { mcpConnections } = await import("../src/db/schema");
    const { loadExposedMCPTools, clearMCPToolCache } = await import("../src/mcp/registry");
    const { eq } = await import("drizzle-orm");
    const { vi } = await import("vitest");
    const db = getDb();
    const name = `latency-test-${Date.now()}`;
    clearMCPToolCache();
    await loadExposedMCPTools(); // prime the rows cache
    // Enabled row pointing at a dead URL, inserted behind the cache: a
    // load from cached rows never attempts it (no failure logged); after
    // invalidation the row is read and the attempt fails loudly.
    const [row] = await db.insert(mcpConnections).values({
      name, transport: "http",
      url: "http://127.0.0.1:9/mcp", headers: {}, oauth: { enabled: false },
      enabled: true, tools: [],
    }).returning();
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await loadExposedMCPTools();
      expect(spy.mock.calls.flat().join(" ")).not.toContain(name);
      clearMCPToolCache();
      await loadExposedMCPTools();
      expect(spy.mock.calls.flat().join(" ")).toContain(name);
    } finally {
      spy.mockRestore();
      await db.delete(mcpConnections).where(eq(mcpConnections.id, row!.id));
      clearMCPToolCache();
    }
  });
});
