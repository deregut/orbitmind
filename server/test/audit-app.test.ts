import { describe, it, expect } from "vitest";
import {
  collectSettingsKeyRefs,
  orphanedSettingsKeyRefs,
  toolAllowedForAgent,
  parsePageParams,
} from "../src/app";
import { groupBackingTitlePrefix } from "../src/groupchat";
import { PENDING_APPROVAL_TTL_MS, RESOLVED_APPROVAL_RETENTION_MS } from "../src/approvals";

/**
 * Pure helpers behind the 2026-12-28 audit fixes (no database needed):
 * settings secret cleanup, the agent tool whitelist on direct tool calls,
 * conversation-list paging, and the group-chat backing-conversation title.
 */

describe("collectSettingsKeyRefs", () => {
  it("collects provider, service and legacy reranker refs", () => {
    const refs = collectSettingsKeyRefs({
      models: [{ id: "a", keyRef: "provider-a" }, { id: "b" }, { id: "c", keyRef: "  " }],
      search: { provider: "tavily", keyRef: "svc-search" },
      embedding: { provider: "openai", keyRef: "svc-embedding" },
      rerank: { provider: "jina", keyRef: "svc-rerank" },
      image: { provider: "openai", keyRef: "svc-image" },
      kb: { rerankerKeyRef: "svc-kb-rerank" },
    });
    expect([...refs].sort()).toEqual([
      "provider-a", "svc-embedding", "svc-image", "svc-kb-rerank", "svc-rerank", "svc-search",
    ]);
  });

  it("tolerates missing or malformed settings", () => {
    expect(collectSettingsKeyRefs(null).size).toBe(0);
    expect(collectSettingsKeyRefs(undefined).size).toBe(0);
    expect(collectSettingsKeyRefs("nope").size).toBe(0);
    expect(collectSettingsKeyRefs({ models: "nope", search: 42, kb: null }).size).toBe(0);
  });
});

describe("orphanedSettingsKeyRefs", () => {
  const before = {
    models: [{ id: "a", keyRef: "provider-a" }, { id: "b", keyRef: "provider-b" }],
    search: { provider: "tavily", keyRef: "svc-search" },
    embedding: { provider: "openai", keyRef: "my-own-vault-name" },
  };

  it("reports settings-owned refs the new settings dropped", () => {
    const after = { models: [{ id: "a", keyRef: "provider-a" }], search: { provider: "duckduckgo" } };
    expect(orphanedSettingsKeyRefs(before, after)).toEqual(["provider-b", "svc-search"]);
  });

  it("never reports hand-named vault secrets, even when dropped", () => {
    expect(orphanedSettingsKeyRefs(before, { models: [], search: {}, embedding: {} }))
      .toEqual(["provider-a", "provider-b", "svc-search"]);
  });

  it("reports nothing when refs move but stay referenced", () => {
    // Same ref now used by a different slot: still referenced, keep it.
    const after = { models: [{ id: "b", keyRef: "provider-b" }], rerank: { provider: "jina", keyRef: "svc-search" } };
    expect(orphanedSettingsKeyRefs(before, after)).toEqual(["provider-a"]);
  });

  it("reports nothing for an unchanged save", () => {
    expect(orphanedSettingsKeyRefs(before, before)).toEqual([]);
    expect(orphanedSettingsKeyRefs(null, before)).toEqual([]);
  });
});

describe("toolAllowedForAgent", () => {
  it("empty or absent whitelist allows every tool", () => {
    expect(toolAllowedForAgent([], "file_write")).toBe(true);
    expect(toolAllowedForAgent(undefined, "file_write")).toBe(true);
    expect(toolAllowedForAgent(null, "mcp_call")).toBe(true);
    expect(toolAllowedForAgent("file_write", "file_write")).toBe(true);
  });

  it("non-empty whitelist allows only listed builtins", () => {
    expect(toolAllowedForAgent(["file_read"], "file_read")).toBe(true);
    expect(toolAllowedForAgent(["file_read"], "file_write")).toBe(false);
    expect(toolAllowedForAgent(["file_read"], "mcp_call")).toBe(false);
  });

  it('"mcp" in the whitelist allows the MCP gateway and exposed MCP tools', () => {
    expect(toolAllowedForAgent(["mcp"], "mcp_call")).toBe(true);
    expect(toolAllowedForAgent(["mcp"], "mcp_github_search")).toBe(true);
    expect(toolAllowedForAgent(["mcp"], "file_write")).toBe(false);
  });

  it("an MCP tool listed by name is allowed without the blanket entry", () => {
    expect(toolAllowedForAgent(["mcp_github_search"], "mcp_github_search")).toBe(true);
    expect(toolAllowedForAgent(["mcp_github_search"], "mcp_call")).toBe(false);
    expect(toolAllowedForAgent(["mcp_call"], "mcp_call")).toBe(true);
  });
});

describe("parsePageParams", () => {
  it("defaults to limit 200, offset 0", () => {
    expect(parsePageParams()).toEqual({ limit: 200, offset: 0 });
    expect(parsePageParams("abc", "-5")).toEqual({ limit: 200, offset: 0 });
    expect(parsePageParams("0", "0")).toEqual({ limit: 200, offset: 0 });
  });

  it("caps limit at 500 and floors fractions", () => {
    expect(parsePageParams("50", "100")).toEqual({ limit: 50, offset: 100 });
    expect(parsePageParams("9999", "0")).toEqual({ limit: 500, offset: 0 });
    expect(parsePageParams("10.9", "3.7")).toEqual({ limit: 10, offset: 3 });
  });
});

describe("group backing conversations", () => {
  it("prefix identifies exactly one chat's backing conversations", () => {
    const chatId = "123e4567-e89b-12d3-a456-426614174000";
    expect(groupBackingTitlePrefix(chatId)).toBe(`group:${chatId}:`);
    // The list filter hides every backing conversation.
    expect(`${groupBackingTitlePrefix(chatId)}some-agent`.startsWith("group:")).toBe(true);
  });
});

describe("approval retention constants", () => {
  it("pending rows expire after 1 h, resolved rows are kept 30 days", () => {
    expect(PENDING_APPROVAL_TTL_MS).toBe(60 * 60_000);
    expect(RESOLVED_APPROVAL_RETENTION_MS).toBe(30 * 24 * 60 * 60_000);
  });
});
