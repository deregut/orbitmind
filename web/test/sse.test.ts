import { describe, it, expect, vi, afterEach } from "vitest";
import { streamPost } from "../src/lib/sse";

afterEach(() => vi.unstubAllGlobals());

describe("streamPost", () => {
  it("parses events split across chunks", async () => {
    const enc = new TextEncoder();
    const chunks = ['data: {"type":"text","delta":"He"}\n\nda', 'ta: {"type":"text","delta":"llo"}\n\n: ping\n\n', 'data: {"type":"done"}\n\n'];
    const body = new ReadableStream({ start(c) { chunks.forEach((x) => c.enqueue(enc.encode(x))); c.close(); } });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 200 })));
    const events: Array<{ type: string; delta?: string }> = [];
    await streamPost("/x", {}, (e) => events.push(e as never));
    expect(events.map((e) => e.type)).toEqual(["text", "text", "done"]);
    expect(events.map((e) => e.delta ?? "").join("")).toBe("Hello");
  });
  it("throws the server error message", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "nope" }), { status: 422 })));
    await expect(streamPost("/x", {}, () => {})).rejects.toThrow("nope");
  });
});
