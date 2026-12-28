import { describe, expect, it } from "vitest";
import { filterProjectMcp } from "../src/agent";

const tools = [
  { name: "mcp_a_x", connectionId: "a" },
  { name: "mcp_a_y", connectionId: "a" },
  { name: "mcp_b_x", connectionId: "b" },
];

describe("project MCP selection", () => {
  it("keeps every server when nothing is unticked", () => {
    expect(filterProjectMcp(tools, [])).toEqual(tools);
    expect(filterProjectMcp(tools, undefined)).toEqual(tools);
    expect(filterProjectMcp(tools, null)).toEqual(tools);
  });
  it("drops the tools of unticked servers only", () => {
    expect(filterProjectMcp(tools, ["a"]).map((t) => t.name)).toEqual(["mcp_b_x"]);
    expect(filterProjectMcp(tools, ["a", "b"])).toEqual([]);
  });
  it("ignores ids of servers that no longer exist", () => {
    expect(filterProjectMcp(tools, ["gone"])).toEqual(tools);
  });
});
