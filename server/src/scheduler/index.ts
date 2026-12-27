import { getDb } from "../db/client";
import { schedules, tasks, agents, conversations } from "../db/schema";
import { and, eq, inArray, isNull, lte, lt, sql } from "drizzle-orm";
import { computeNextRun } from "./cron";

export { computeNextRun } from "./cron";
export type ScheduledTask = typeof schedules.$inferSelect;

/**
 * Scheduler + task runner.
 *
 * Exactly-once without session locks (which the Neon HTTP driver can't
 * hold): a due schedule is claimed with a conditional UPDATE that moves
 * next_run forward only if it still holds the value we read. Exactly one
 * replica's UPDATE matches; the others see 0 rows and skip.
 *
 * Queued tasks (from schedules or the console) are claimed the same way
 * (status queued → running) once their dependencies are done, and executed
 * through the agent loop with a global concurrency limit.
 */

const MAX_CONCURRENT_TASKS = Number(process.env.MAX_CONCURRENT_TASKS ?? 2);
/** A task still "running" this long after it started is treated as lost
 *  (crash, restart, serverless timeout). Long tasks need a generous value. */
const STALE_TASK_MS = Number(process.env.STALE_TASK_MINUTES ?? 360) * 60_000;
const PRIORITY: Record<string, number> = { high: 0, normal: 1, low: 2 };

const running = new Set<Promise<void>>();
/** Abort handles of tasks running in this process, by task id. */
const controllers = new Map<string, AbortController>();

/** Abort a task running in this process. */
export function abortTask(taskId: string): boolean {
  const ac = controllers.get(taskId);
  if (!ac) return false;
  ac.abort();
  return true;
}

export async function schedulerTick(opts: { awaitTasks?: boolean } = {}): Promise<number> {
  const db = getDb();
  // Empty the trash of files past their retention (at most hourly).
  await import("../file-trash").then((m) => m.purgeExpiredHourly()).catch((e) => console.warn("[files] trash purge failed:", (e as Error).message));
  const now = new Date();
  let ran = 0;

  // Initialise schedules created without a next_run (older rows).
  const uninit = await db.select().from(schedules).where(and(eq(schedules.enabled, true), isNull(schedules.nextRun)));
  for (const s of uninit) {
    let next: Date | null = null;
    try { next = computeNextRun(s, now); } catch (e) { console.error(`[scheduler] '${s.name}':`, (e as Error).message); }
    await db.update(schedules)
      .set(next ? { nextRun: next } : { enabled: false })
      .where(and(eq(schedules.id, s.id), isNull(schedules.nextRun)));
  }

  const due = await db.select().from(schedules)
    .where(and(eq(schedules.enabled, true), lte(schedules.nextRun, now)));
  for (const s of due) {
    let next: Date | null;
    try {
      next = computeNextRun({ ...s, lastRun: now }, now);
    } catch (e) {
      console.error(`[scheduler] disabling '${s.name}':`, (e as Error).message);
      next = null;
    }
    const claimed = await db.update(schedules)
      .set({ lastRun: now, nextRun: next, enabled: next !== null })
      // JS dates carry milliseconds, Postgres microseconds: compare at ms
      // precision or a value written by SQL (now() …) never matches.
      .where(and(eq(schedules.id, s.id), sql`date_trunc('milliseconds', ${schedules.nextRun}) = ${s.nextRun!.toISOString()}::timestamptz`))
      .returning({ id: schedules.id });
    if (claimed.length === 0) continue; // another replica got it

    const t = s.task as { agentId?: string; prompt?: string } | null;
    if (t?.agentId && t.prompt) {
      await db.insert(tasks).values({
        agentId: t.agentId,
        title: s.name,
        prompt: t.prompt,
        status: "queued",
        priority: "normal",
      });
    }
    ran++;
  }

  await dispatchTasks();
  if (opts.awaitTasks) await Promise.allSettled([...running]);
  return ran;
}

/** Claim runnable tasks and start them, respecting concurrency limits. */
export async function dispatchTasks(): Promise<number> {
  const db = getDb();

  // Recover tasks orphaned by a crash/restart.
  await db.update(tasks)
    .set({ status: "failed", result: "Interrupted (server restarted or timed out).", finishedAt: new Date() })
    .where(and(eq(tasks.status, "running"), lt(tasks.startedAt, new Date(Date.now() - STALE_TASK_MS))));

  const slots = MAX_CONCURRENT_TASKS - running.size;
  if (slots <= 0) return 0;

  const queued = await db.select().from(tasks).where(eq(tasks.status, "queued"));
  if (!queued.length) return 0;
  const runningRows = await db.select({ agentId: tasks.agentId }).from(tasks).where(eq(tasks.status, "running"));
  const runningByAgent = new Map<string, number>();
  for (const r of runningRows) runningByAgent.set(r.agentId, (runningByAgent.get(r.agentId) ?? 0) + 1);

  const depIds = [...new Set(queued.flatMap((t) => (t.dependsOn as string[]) ?? []))];
  const depRows = depIds.length
    ? await db.select({ id: tasks.id, status: tasks.status }).from(tasks).where(inArray(tasks.id, depIds))
    : [];
  const depStatus = new Map(depRows.map((d) => [d.id, d.status]));

  queued.sort((a, b) => (PRIORITY[a.priority] ?? 1) - (PRIORITY[b.priority] ?? 1) || +a.createdAt - +b.createdAt);
  let started = 0;
  for (const t of queued) {
    if (started >= slots) break;
    const deps = (t.dependsOn as string[]) ?? [];
    if (deps.some((d) => depStatus.get(d) === "failed" || depStatus.get(d) === "cancelled" || !depStatus.has(d))) {
      await db.update(tasks)
        .set({ status: "cancelled", result: "A dependency failed, was cancelled, or does not exist.", finishedAt: new Date() })
        .where(and(eq(tasks.id, t.id), eq(tasks.status, "queued")));
      continue;
    }
    if (deps.some((d) => depStatus.get(d) !== "done")) continue;
    if (t.maxConcurrency && (runningByAgent.get(t.agentId) ?? 0) >= t.maxConcurrency) continue;

    const claimed = await db.update(tasks)
      .set({ status: "running", startedAt: new Date() })
      .where(and(eq(tasks.id, t.id), eq(tasks.status, "queued")))
      .returning();
    if (!claimed.length) continue;
    runningByAgent.set(t.agentId, (runningByAgent.get(t.agentId) ?? 0) + 1);
    started++;
    const p: Promise<void> = executeTask(claimed[0]!).finally(() => running.delete(p));
    running.add(p);
  }
  return started;
}

async function executeTask(task: typeof tasks.$inferSelect): Promise<void> {
  const db = getDb();
  try {
    const [agent] = await db.select().from(agents).where(eq(agents.id, task.agentId));
    if (!agent) throw new Error("Agent not found");
    const [conv] = await db.insert(conversations).values({
      title: `Task: ${task.title}`.slice(0, 120),
      projectId: agent.projectId,
      agentId: agent.id,
      model: agent.model,
      permissionMode: "inherit",
    }).returning({ id: conversations.id });
    await db.update(tasks).set({ conversationId: conv!.id }).where(eq(tasks.id, task.id));
    const { runAgentTurn } = await import("../agent");
    const ac = new AbortController();
    controllers.set(task.id, ac);
    const res = await runAgentTurn({
      conversationId: conv!.id,
      userInput: task.prompt,
      agentId: agent.id,
      // Agent's own step budget, else Settings → agent.taskMaxSteps.
      kind: "task",
      signal: ac.signal,
      // Nobody may be watching: wait at most 10 minutes for an approval
      // (root mode never asks at all).
      approvalTimeoutMs: 10 * 60_000,
    });
    const note = res.stoppedReason === "max_steps" ? `\n\n(Stopped at the step limit of ${res.turns}; raise the agent's max steps or Settings → task steps.)` : "";
    await db.update(tasks)
      .set({ status: "done", result: res.text + note, finishedAt: new Date() })
      .where(and(eq(tasks.id, task.id), eq(tasks.status, "running")));
  } catch (e) {
    const msg = (e as Error).message;
    await db.update(tasks)
      .set({ status: msg === "Agent run aborted" ? "cancelled" : "failed", result: msg, finishedAt: new Date() })
      .where(and(eq(tasks.id, task.id), eq(tasks.status, "running")));
  } finally {
    controllers.delete(task.id);
  }
}

/** For graceful shutdown. */
export async function drainTasks(): Promise<void> {
  await Promise.allSettled([...running]);
}
