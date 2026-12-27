import { describe, it, expect } from "vitest";
import { loadBranchSql, MSG_ALIASED_COLUMNS } from "../src/agent";

/**
 * Regression test for the post-#5 production bug: the branch CTE exposes its
 * columns under camelCase aliases ("conversationId", ...), but the outer
 * SELECT referenced the raw table column names (conversation_id, ...), so
 * Postgres failed every first turn with
 * `column "conversation_id" does not exist`. The DB integration tests were
 * skipped in CI-less environments, so this guards the SQL shape as a string.
 */
describe("loadBranchSql", () => {
  const sql = loadBranchSql();
  const outer = sql.slice(sql.lastIndexOf("SELECT"));

  it("outer SELECT only references columns the CTE exposes", () => {
    const rawNames = [
      "conversation_id",
      "parent_id",
      "branch_root_id",
      "tool_calls",
      "created_at",
      "author_agent_id",
    ];
    for (const name of rawNames) {
      expect(outer).not.toContain(name);
    }
    for (const alias of [
      '"conversationId"',
      '"parentId"',
      '"branchRootId"',
      '"toolCalls"',
      '"createdAt"',
      '"authorAgentId"',
    ]) {
      expect(outer).toContain(alias);
    }
  });

  it("outer SELECT uses exactly the aliased column list, in order", () => {
    expect(outer).toContain(`SELECT ${MSG_ALIASED_COLUMNS} FROM branch`);
  });

  it("CTE anchor still aliases raw columns and the join uses the alias", () => {
    expect(sql).toContain('conversation_id AS "conversationId"');
    expect(sql).toContain('JOIN branch b ON m.id = b."parentId"');
  });
});
