/**
 * Live agent runs, keyed by conversation.
 *
 * A run belongs to the server process that started it, not to an HTTP
 * stream: a stream only subscribes, so a client can leave and re-attach
 * (GET /api/chat/stream/:id) while the run keeps going, and an explicit stop
 * (POST /api/chat/stop/:id) is what aborts it.
 *
 * With several instances behind a load balancer, the `agent_runs` table is
 * the shared truth: it keeps one run per conversation across all instances,
 * lists live runs (heartbeat), and carries a stop request to whichever
 * instance owns the run. A client that lands on another instance follows the
 * run by polling the database (see followRemote) instead of the in-memory
 * event stream.
 */
import { randomBytes } from "node:crypto";
import { and, eq, gt, inArray, lt, sql, desc } from "drizzle-orm";
import { getDb } from "./db/client";
import { agentRuns, messages, approvals } from "./db/schema";

type Listener = (e: unknown) => void;

export const INSTANCE_ID = `${process.env.HOSTNAME ?? "node"}-${randomBytes(4).toString("hex")}`;
const HEARTBEAT_MS = 5_000;
/** A run whose owner stopped heart-beating this long ago is considered dead. */
export const RUN_STALE_MS = 30_000;

export interface LiveRun {
  conversationId: string;
  startedAt: number;
  controller: AbortController;
  /** Events since the last persisted message: enough to redraw the step in
   *  progress; everything before it is already in the database. */
  replay: unknown[];
  /** Interactions (approvals / questions) still waiting for an answer. */
  pending: Map<string, unknown>;
  listeners: Set<Listener>;
  done: Promise<void>;
}

const runs = new Map<string, LiveRun>();
let beat: ReturnType<typeof setInterval> | null = null;

/** Run of this process, if any. */
export function getRun(conversationId: string): LiveRun | undefined {
  return runs.get(conversationId);
}

const freshCutoff = () => new Date(Date.now() - RUN_STALE_MS);

/** Runs in progress on any instance. */
export async function activeRuns(): Promise<Array<{ conversationId: string; startedAt: number; local: boolean }>> {
  const rows = await getDb().select().from(agentRuns).where(gt(agentRuns.heartbeatAt, freshCutoff()));
  return rows.map((r) => ({ conversationId: r.conversationId, startedAt: +r.startedAt, local: runs.has(r.conversationId) }));
}

/** Is a run for this conversation live on another instance? */
export async function remoteRunning(conversationId: string): Promise<boolean> {
  if (runs.has(conversationId)) return false;
  const [row] = await getDb().select().from(agentRuns)
    .where(and(eq(agentRuns.conversationId, conversationId), gt(agentRuns.heartbeatAt, freshCutoff())));
  return !!row;
}

async function heartbeat(): Promise<void> {
  const ids = [...runs.keys()];
  if (!ids.length) return;
  const rows = await getDb().update(agentRuns).set({ heartbeatAt: new Date() })
    .where(and(inArray(agentRuns.conversationId, ids), eq(agentRuns.instanceId, INSTANCE_ID)))
    .returning({ id: agentRuns.conversationId, stop: agentRuns.stopRequested });
  for (const r of rows) if (r.stop) runs.get(r.id)?.controller.abort();
}

type Ev = { type?: string; interaction?: { id?: string; toolName?: string }; name?: string };

/** Start a run unless one is already going for this conversation on any
 *  instance (a dead instance's claim is taken over after RUN_STALE_MS). */
export async function startRun(
  conversationId: string,
  work: (signal: AbortSignal, emit: (e: unknown) => void) => Promise<void>,
): Promise<LiveRun | null> {
  if (runs.has(conversationId)) return null;
  const claimed = await getDb().insert(agentRuns)
    .values({ conversationId, instanceId: INSTANCE_ID })
    .onConflictDoUpdate({
      target: agentRuns.conversationId,
      set: { instanceId: INSTANCE_ID, startedAt: new Date(), heartbeatAt: new Date(), stopRequested: false },
      setWhere: lt(agentRuns.heartbeatAt, freshCutoff()),
    })
    .returning({ id: agentRuns.conversationId });
  if (!claimed.length || runs.has(conversationId)) return null;

  const controller = new AbortController();
  const run: LiveRun = {
    conversationId, startedAt: Date.now(), controller,
    replay: [], pending: new Map(), listeners: new Set(),
    done: Promise.resolve(),
  };
  const emit = (e: unknown) => {
    const ev = e as Ev;
    if (ev.type === "message") run.replay = [];
    else run.replay.push(e);
    if (run.replay.length > 5000) run.replay.splice(0, run.replay.length - 5000);
    if (ev.type === "interaction" && ev.interaction?.id) run.pending.set(ev.interaction.id, e);
    if (ev.type === "tool_result") for (const [id, p] of run.pending) if ((p as Ev).interaction?.toolName === ev.name) run.pending.delete(id);
    for (const l of run.listeners) { try { l(e); } catch { /* listener gone */ } }
  };
  runs.set(conversationId, run);
  beat ??= setInterval(() => { heartbeat().catch((err) => console.warn("[runs] heartbeat failed:", (err as Error).message)); }, HEARTBEAT_MS);
  beat.unref?.();
  run.done = work(controller.signal, emit)
    .catch((err) => emit({ type: "error", message: (err as Error).message }))
    .finally(async () => {
      runs.delete(conversationId);
      if (!runs.size && beat) { clearInterval(beat); beat = null; }
      await getDb().delete(agentRuns)
        .where(and(eq(agentRuns.conversationId, conversationId), eq(agentRuns.instanceId, INSTANCE_ID)))
        .catch(() => {});
      for (const l of run.listeners) { try { l({ type: "end" }); } catch { /* */ } }
    });
  return run;
}

/** Events a newly attached client needs to redraw the step in progress. */
export function snapshot(run: LiveRun): unknown[] {
  const replayIds = new Set(run.replay.map((e) => (e as Ev).interaction?.id).filter(Boolean));
  return [...[...run.pending.entries()].filter(([id]) => !replayIds.has(id)).map(([, e]) => e), ...run.replay];
}

/** Stop a run here, or ask the instance that owns it to stop it. */
export async function stopRun(conversationId: string): Promise<boolean> {
  const run = runs.get(conversationId);
  if (run) { run.controller.abort(); return true; }
  const rows = await getDb().update(agentRuns).set({ stopRequested: true })
    .where(and(eq(agentRuns.conversationId, conversationId), gt(agentRuns.heartbeatAt, freshCutoff())))
    .returning({ id: agentRuns.conversationId });
  return rows.length > 0;
}

/**
 * Follow a run owned by another instance: every `pollMs` send "refresh" when
 * new messages were saved (the client reloads them), any new pending
 * approval / question, and stop once the run is gone.
 */
export async function followRemote(
  conversationId: string,
  send: (e: unknown) => Promise<void>,
  signal: AbortSignal,
  pollMs = 2_000,
): Promise<void> {
  const db = getDb();
  let lastMessage = "";
  const seen = new Set<string>();
  while (!signal.aborted) {
    const [latest] = await db.select({ id: messages.id }).from(messages)
      .where(eq(messages.conversationId, conversationId)).orderBy(desc(messages.createdAt)).limit(1);
    if (latest && latest.id !== lastMessage) {
      if (lastMessage) await send({ type: "refresh" });
      lastMessage = latest.id;
    }
    const pending = await db.select().from(approvals)
      .where(and(eq(approvals.conversationId, conversationId), eq(approvals.status, "pending")));
    for (const p of pending) if (!seen.has(p.id)) { seen.add(p.id); await send({ type: "interaction", interaction: p }); }
    if (!(await remoteRunning(conversationId))) break;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  await send({ type: "refresh" });
}

/** For graceful shutdown. */
export async function drainRuns(): Promise<void> {
  await Promise.allSettled([...runs.values()].map((r) => r.done));
}

/** Tests: forget claims left by dead test processes. */
export async function clearStaleRuns(): Promise<void> {
  await getDb().delete(agentRuns).where(lt(agentRuns.heartbeatAt, sql`now() - interval '1 hour'`));
}
