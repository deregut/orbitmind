import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { serve, type ServerType } from "@hono/node-server";
import { Hono } from "hono";
import { createMCPServer } from "../src/mcp/server";
import { createMCPClient } from "../src/mcp/client";

// This e2e test loops back to a local server; opt into loopback for it.
process.env.ALLOW_PRIVATE_NETWORK = "true";

// Real HTTP round trips between the MCP client and server, for both
// transports, including the initialize handshake.
describe("MCP client ↔ server e2e", () => {
  let server: ServerType;
  let base = "";

  beforeAll(async () => {
    const root = new Hono().route("/mcp", createMCPServer());
    await new Promise<void>((resolve) => {
      server = serve({ fetch: root.fetch, port: 0, hostname: "127.0.0.1" }, (info) => {
        base = `http://127.0.0.1:${info.port}/mcp`;
        resolve();
      });
    });
  });

  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  for (const transport of ["http", "sse"] as const) {
    it(`lists and calls tools over ${transport}`, async () => {
      const client = createMCPClient({ id: "t", name: "t", transport, url: base, enabled: true, tools: [] });
      const tools = await client.listTools();
      expect(tools.some((t) => t.name === "web_search")).toBe(true);
      const out = await client.callTool("todo", { items: [{ content: "hi", status: "pending" }] });
      expect(out).toContain("hi");
      await client.close();
    });
  }

  it("refuses gated tools when no approver is configured", async () => {
    const client = createMCPClient({ id: "t", name: "t", transport: "http", url: base, enabled: true, tools: [] });
    const out = await client.callTool("file_write", { path: "x.txt", content: "nope" });
    expect(out).toMatch(/Approval required/);
    await client.close();
  });
});
