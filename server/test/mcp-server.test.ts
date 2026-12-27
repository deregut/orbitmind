import { describe, it, expect } from "vitest";
import { createMCPServer } from "../src/mcp/server";

describe("MCP server (Streamable HTTP)", () => {
  const app = createMCPServer();

  it("handles initialize", async () => {
    const res = await app.request("/", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "test", version: "1.0.0" },
        },
      }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.result.protocolVersion).toBe("2024-11-05");
    expect(body.result.serverInfo.name).toBe("orbitmind");
    expect(body.result.capabilities.tools).toBeDefined();
  });

  it("lists tools", async () => {
    const res = await app.request("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    const body = await res.json();
    const names = body.result.tools.map((t: { name: string }) => t.name);
    expect(names).toContain("web_search");
    expect(names).toContain("file_write");
    expect(names).toContain("memory_search");
  });

  it("calls a safe tool (todo)", async () => {
    const res = await app.request("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "todo",
          arguments: { items: [{ content: "a", status: "pending" }] },
        },
      }),
    });
    const body = await res.json();
    expect(body.result.isError).toBe(false);
    expect(body.result.content[0].text).toContain("a");
  });

  it("reports unknown methods", async () => {
    const res = await app.request("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "bogus", params: {} }),
    });
    const body = await res.json();
    expect(body.error.code).toBe(-32601);
  });

  it("serves SSE endpoint for the sse transport", async () => {
    const res = await app.request("/sse", { method: "GET" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type") ?? "").toMatch(/text\/event-stream/);
    const reader = res.body!.getReader();
    const { value } = await reader.read();
    const text = new TextDecoder().decode(value);
    expect(text).toContain("endpoint");
    expect(text).toContain("/message");
    await reader.cancel();
  });
});
