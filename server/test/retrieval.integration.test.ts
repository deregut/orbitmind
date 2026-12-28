import { it, expect } from "vitest";
import http from "node:http";
import { eq } from "drizzle-orm";
import { runMigrations } from "../src/db/migrate";
import { getDb } from "../src/db/client";
import * as schema from "../src/db/schema";
import { registerAdapter } from "../src/llm";
import { runAgentTurn } from "../src/agent";

// Measures the time from runAgentTurn() to the first model call with an
// embedding API that answers in 300 ms (memory and knowledge base on, KB
// empty, then with one memory and one document).
it.skipIf(!process.env.DATABASE_URL)("retrieval before the first model call: skipped when empty, one shared embedding otherwise", async () => {
let embedCalls = 0;
const srv = http.createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    embedCalls++;
    const n = (JSON.parse(body).input as string[]).length;
    setTimeout(() => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data: Array.from({ length: n }, (_, i) => ({ index: i, embedding: Array.from({ length: 8 }, (_, k) => (k + 1) / 10) })) }));
    }, 300);
  });
}).listen(0);
await new Promise((r) => srv.once("listening", r));
const port = (srv.address() as { port: number }).port;
await runMigrations();
const db = getDb();
const [row] = await db.select().from(schema.settingsTable).limit(1);
const data = {
  ...((row?.data as object) ?? {}),
  memory: { enabled: true, topK: 5, autoExtract: false, autoSummarize: true },
  kb: { enabled: true, global: true, topK: 5 },
  embedding: { provider: "openai", baseUrl: `http://127.0.0.1:${port}/v1`, model: "stub" },
  agent: {},
};
if (row) await db.update(schema.settingsTable).set({ data }).where(eq(schema.settingsTable.id, "singleton"));
else await db.insert(schema.settingsTable).values({ id: "singleton", data, updatedAt: new Date() });
(await import("../src/llm/config")).invalidateSettingsCache();
await db.delete(schema.kbChunks);
await db.delete(schema.kbDocuments);
await db.delete(schema.mcpConnections);

let t0 = 0; let first = 0;
registerAdapter("bench", () => ({ id: "bench", async chat(_r, emit) {
  if (!first) first = performance.now();
  emit({ type: "text", text: "ok" } as never); emit({ type: "usage", usage: { inputTokens: 10, outputTokens: 1 } }); emit({ type: "done", finishReason: "stop" });
} }));
const measure = async (label: string) => {
const runs: number[] = [];
const calls: number[] = [];
for (let i = 0; i < 5; i++) {
  const [conv] = await db.insert(schema.conversations).values({ title: "bench", model: "bench:m", permissionMode: "auto" }).returning();
  embedCalls = 0; first = 0; t0 = performance.now();
  await runAgentTurn({ conversationId: conv!.id, userInput: `what did we decide about the deploy (${label}) ${i}?` });
  runs.push(Math.round(first - t0)); calls.push(embedCalls);
}
console.log(label, JSON.stringify({ firstModelCallMs: runs, embedRequests: calls }));
return { runs, calls };
};
await db.delete(schema.memories);
const empty = await measure("empty memory + empty KB");
expect(empty.calls).toEqual([0, 0, 0, 0, 0]);
expect(Math.max(...empty.runs)).toBeLessThan(250);
await db.delete(schema.memories);
const { saveMemory } = await import("../src/memory");
const { ingestDocument } = await import("../src/kb");
await saveMemory({ content: "We deploy with Docker on the VPS", scope: "global" });
await ingestDocument({ filename: "deploy.md", text: "Deploy notes: docker compose up -d on the VPS.", provider: null });
const full = await measure("1 memory + 1 KB document");
// Memory and KB share one query embedding and run in parallel (was 2 in a row).
expect(full.calls).toEqual([1, 1, 1, 1, 1]);
expect(Math.max(...full.runs)).toBeLessThan(550);
await db.delete(schema.memories);
await db.delete(schema.kbChunks);
await db.delete(schema.kbDocuments);
srv.close();
// Leave settings as they were for the other test files.
if (row) await db.update(schema.settingsTable).set({ data: row.data }).where(eq(schema.settingsTable.id, "singleton"));
else await db.delete(schema.settingsTable);
(await import("../src/llm/config")).invalidateSettingsCache();
}, 60_000);
