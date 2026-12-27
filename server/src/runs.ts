/**
 * Live agent runs, keyed by conversation.
 *
 * A chat turn used to live and die with its HTTP stream: closing the tab,
 * a flaky connection or a proxy timeout aborted the agent mid-task. Runs are
 * now owned by the process. Streams only subscribe, so a client can leave and
 * re-attach (GET /api/chat/stream/:id) while the run keeps going, and an
 * explicit stop (POST /api/chat/stop/:id) is what aborts it.
 *
 * In-process by design (single-container deployment). On serverless hosts
 * the platform ends the invocation with the response, so there a run still
 * stops when the request does.
 */

type Listener = (e: unknown) => void;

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

export function getRun(conversationId: string): LiveRun | undefined {
  return runs.get(conversationId);
}

export function activeRuns(): Array<{ conversationId: string; startedAt: number }> {
  return [...runs.values()].map((r) => ({ conversationId: r.conversationId, startedAt: r.startedAt }));
}

type Ev = { type?: string; interaction?: { id?: string; toolName?: string }; name?: string };

/** Start a run unless one is already going for this conversation. */
export function startRun(
  conversationId: string,
  work: (signal: AbortSignal, emit: (e: unknown) => void) => Promise<void>,
): LiveRun | null {
  if (runs.has(conversationId)) return null;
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
  run.done = work(controller.signal, emit)
    .catch((err) => emit({ type: "error", message: (err as Error).message }))
    .finally(() => { runs.delete(conversationId); for (const l of run.listeners) { try { l({ type: "end" }); } catch { /* */ } } });
  return run;
}

/** Events a newly attached client needs to redraw the step in progress. */
export function snapshot(run: LiveRun): unknown[] {
  const replayIds = new Set(run.replay.map((e) => (e as Ev).interaction?.id).filter(Boolean));
  return [...[...run.pending.entries()].filter(([id]) => !replayIds.has(id)).map(([, e]) => e), ...run.replay];
}

export function stopRun(conversationId: string): boolean {
  const run = runs.get(conversationId);
  if (!run) return false;
  run.controller.abort();
  return true;
}

/** For graceful shutdown. */
export async function drainRuns(): Promise<void> {
  await Promise.allSettled([...runs.values()].map((r) => r.done));
}
