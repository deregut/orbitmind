import { describe, expect, it } from "vitest";
import { withNetworkRetry } from "../src/mcp/oauth";

const netErr = (code: string) => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(`connect ${code}`), { code }) });

describe("MCP OAuth network errors", () => {
  it("retries a connection error, then succeeds", async () => {
    let n = 0;
    const f = withNetworkRetry(async () => { if (n++ < 2) throw netErr("ECONNRESET"); return new Response("{}", { status: 200 }); }, [1, 1]);
    expect((await f("https://mcp.example.com/token")).status).toBe(200);
    expect(n).toBe(3);
  });
  it("names the host, path and socket error instead of a bare 'fetch failed'", async () => {
    const f = withNetworkRetry(async () => { throw netErr("ENOTFOUND"); }, [1]);
    await expect(f("https://mcp.example.com/token")).rejects.toThrow(/mcp\.example\.com\/token: fetch failed \(ENOTFOUND/);
  });
  it("does not retry an unknown failure", async () => {
    let n = 0;
    const f = withNetworkRetry(async () => { n++; throw new TypeError("fetch failed"); }, [1, 1]);
    await expect(f("https://a.example/token")).rejects.toThrow(/Could not reach a\.example\/token/);
    expect(n).toBe(1);
  });
  it("reports a redirect instead of following it", async () => {
    const f = withNetworkRetry(async () => new Response(null, { status: 302, headers: { location: "https://login.example/x" } }), [1]);
    await expect(f("https://a.example/token")).rejects.toThrow(/redirected \(HTTP 302\) to https:\/\/login\.example\/x/);
  });
});
