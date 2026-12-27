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
import { and, eq, gt, inArray, lt, lte, sql, desc } from "drizzle-orm";
import { getDb } from "./db/client";
import { agentRuns, messages, approvals } from "./db/schema";

type Listener = (e: unknown) => void;

export const INSTANCE_ID = `${process.env.HOSTNAME ?? "node"}-${randomBytes(4).toString("hex")}`;
const HEARTBEAT_MS = 5_000;
/** A run whose owner stopped heart-beating this long ago is considered dead. */
export const RUN_STALE_MS = 30_000;
/**
 * Watchdog: a run with no emitted event for this long is aborted. The
 * heartbeat used to renew the claim unconditionally, so a run wedged on a
 * stalled provider/tool lived forever and the conversation stayed 409.
 * 15 min > the 10 min approval/question wait cap, so a run legitimately
 * waiting on the owner is never killed. Override with RUN_WATCHDOG_MS
 * (0 disables).
 */
export function runWatchdogMs(): number {
  const v = Number(process.env.RUN_WATCHDOG_MS);
  return process.env.RUN_WATCHDOG_MS !== undefined && Number.isFinite(v) && v >= 0 ? v : 15 * 60_000;
}
/** How long an aborted-but-never-finished run blocks its conversation
 *  before getRun reclaims the slot. Override with RUN_ABORT_GRACE_MS. */
export function runAbortGraceMs(): number {
  const v = Number(process.env.RUN_ABORT_GRACE_MS);
  return process.env.RUN_ABORT_GRACE_MS !== undefined && Number.isFinite(v) && v >= 0 ? v : 30_000;
}
/** Approval/question waits are capped at 10 min (approvals.ts); a pending
 *  interaction younger than this protects the run from the watchdog. */
const PENDING_PROTECT_MS = 11 * 60_000;

export interface LiveRun {
  conversationId: string;
  startedAt: number;
  /** Last time the run emitted any event (watchdog input). */
  lastProgressAt: number;
  /** When the run's controller aborted, if it has. */
  abortedAt: number | null;
  controller: AbortController;
  /** Events since the last persisted message: enough to redraw the step in
   *  progress; everything before it is already in the database. */
  replay: unknown[];
  /** Interactions (approvals / questions) still waiting for an answer. */
  pending: Map<string, unknown>;
  pendingSince: Map<string, number>;
  listeners: Set<Listener>;
  done: Promise<void>;
}

const runs = new Map<string, LiveRun>();
let beat: ReturnType<typeof setInterval> | null = null;

/**
 * Run of this process, if any. A run that was aborted (stop / watchdog)
 * but whose work never settled is reclaimed after the abort grace period
 * so the conversation is not blocked (409) forever by a dead run.
 */
export function getRun(conversationId: string): LiveRun | undefined {
  const run = runs.get(conversationId);
  if (!run) return undefined;
  if (run.abortedAt !== null && Date.now() - run.abortedAt > runAbortGraceMs()) {
    runs.delete(conversationId);
    // Delete only this run's claim (started before it aborted), never a
    // fresh claim a new run may have inserted in the meantime.
    getDb().delete(agentRuns)
      .where(and(
        eq(agentRuns.conversationId, conversationId),
        eq(agentRuns.instanceId, INSTANCE_ID),
        lte(agentRuns.startedAt, new Date(run.abortedAt)),
      ))
      .catch(() => {});
    return undefined;
  }
  return run;
}

const freshCutoff = () => new Date(Date.now() - RUN_STALE_MS);

/** Runs in progress on any instance. */
export async function activeRuns(): Promise<Array<{ conversationId: string; startedAt: number; local: boolean }>> {
  const rows = await getDb().select().from(agentRuns).where(gt(agentRuns.heartbeatAt, freshCutoff()));
  return rows.map((r) => ({ conversationId: r.conversationId, startedAt: +r.startedAt, local: !!getRun(r.conversationId) }));
}

/** Is a run for this conversation live on another instance? */
export async function remoteRunning(conversationId: string): Promise<boolean> {
  if (getRun(conversationId)) return false;
  const [row] = await getDb().select().from(agentRuns)
    .where(and(eq(agentRuns.conversationId, conversationId), gt(agentRuns.heartbeatAt, freshCutoff())));
  return !!row;
}

/**
 * Abort runs that have emitted nothing for longer than the watchdog
 * threshold (and are not freshly waiting on an approval/question).
 * Returns the conversation ids aborted. Exported for tests.
 */
export function checkRunWatchdogs(now = Date.now()): string[] {
  const limit = runWatchdogMs();
  if (limit <= 0) return [];
  const aborted: string[] = [];
  for (const run of runs.values()) {
    if (run.controller.signal.aborted) continue;
    if (now - run.lastProgressAt <= limit) continue;
    const waiting = [...run.pendingSince.values()].some((at) => now - at < PENDING_PROTECT_MS);
    if (waiting) continue;
    const mins = Math.round(limit / 60_000);
    const message = `Run aborted by watchdog: no progress for over ${mins} minute${mins === 1 ? "" : "s"} (a provider or tool appears stalled).`;
    for (const l of run.listeners) { try { l({ type: "error", message }); } catch { /* listener gone */ } }
    run.controller.abort(new Error(message));
    aborted.push(run.conversationId);
  }
  return aborted;
}

async function heartbeat(): Promise<void> {
  checkRunWatchdogs();
  // Only renew claims for runs that are actually alive: an aborted or
  // watchdog-killed run must let its DB claim go stale so another
  // instance (or a fresh local run) can take the conversation over.
  const ids = [...runs.values()].filter((r) => !r.controller.signal.aborted).map((r) => r.conversationId);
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
  if (getRun(conversationId)) return null;
  const claimed = await getDb().insert(agentRuns)
    .values({ conversationId, instanceId: INSTANCE_ID })
    .onConflictDoUpdate({
      target: agentRuns.conversationId,
      set: { instanceId: INSTANCE_ID, startedAt: new Date(), heartbeatAt: new Date(), stopRequested: false },
      setWhere: lt(agentRuns.heartbeatAt, freshCutoff()),
    })
    .returning({ id: agentRuns.conversationId });
  if (!claimed.length || getRun(conversationId)) return null;

  const controller = new AbortController();
  const run: LiveRun = {
    conversationId, startedAt: Date.now(), lastProgressAt: Date.now(), abortedAt: null, controller,
    replay: [], pending: new Map(), pendingSince: new Map(), listeners: new Set(),
    done: Promise.resolve(),
  };
  controller.signal.addEventListener("abort", () => { run.abortedAt = Date.now(); }, { once: true });
  const emit = (e: unknown) => {
    run.lastProgressAt = Date.now();
    const ev = e as Ev;
    if (ev.type === "message") run.replay = [];
    else run.replay.push(e);
    if (run.replay.length > 5000) run.replay.splice(0, run.replay.length - 5000);
    if (ev.type === "interaction" && ev.interaction?.id) {
      run.pending.set(ev.interaction.id, e);
      run.pendingSince.set(ev.interaction.id, Date.now());
    }
    if (ev.type === "tool_result") for (const [id, p] of run.pending) if ((p as Ev).interaction?.toolName === ev.name) {
      run.pending.delete(id);
      run.pendingSince.delete(id);
    }
    for (const l of run.listeners) { try { l(e); } catch { /* listener gone */ } }
  };
  runs.set(conversationId, run);
  beat ??= setInterval(() => { heartbeat().catch((err) => console.warn("[runs] heartbeat failed:", (err as Error).message)); }, HEARTBEAT_MS);
  beat.unref?.();
  run.done = work(controller.signal, emit)
    .catch((err) => emit({ type: "error", message: (err as Error).message }))
    .finally(async () => {
      // Only remove our own slot/claim: a reclaimed dead run may already
      // have been replaced by a fresh run for this conversation.
      const ours = runs.get(conversationId) === run;
      if (ours) runs.delete(conversationId);
      if (!runs.size && beat) { clearInterval(beat); beat = null; }
      if (ours) await getDb().delete(agentRuns)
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
