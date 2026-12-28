import { getDb } from "../db/client";
import { schedules, tasks, agents, conversations } from "../db/schema";
import { and, eq, inArray, isNull, lte, lt } from "drizzle-orm";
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
const STALE_TASK_MS = 60 * 60_000;
const PRIORITY: Record<string, number> = { high: 0, normal: 1, low: 2 };

const running = new Set<Promise<void>>();

export async function schedulerTick(opts: { awaitTasks?: boolean } = {}): Promise<number> {
  const db = getDb();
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
      .where(and(eq(schedules.id, s.id), eq(schedules.nextRun, s.nextRun!)))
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
    const res = await runAgentTurn({
      conversationId: conv!.id,
      userInput: task.prompt,
      agentId: agent.id,
      maxSteps: 12,
      // Unattended: wait at most 10 minutes for a human to answer approvals.
      approvalTimeoutMs: 10 * 60_000,
    });
    await db.update(tasks)
      .set({ status: "done", result: res.text, finishedAt: new Date() })
      .where(and(eq(tasks.id, task.id), eq(tasks.status, "running")));
  } catch (e) {
    await db.update(tasks)
      .set({ status: "failed", result: (e as Error).message, finishedAt: new Date() })
      .where(and(eq(tasks.id, task.id), eq(tasks.status, "running")));
  }
}

/** For graceful shutdown. */
export async function drainTasks(): Promise<void> {
  await Promise.allSettled([...running]);
}
