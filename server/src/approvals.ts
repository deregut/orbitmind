import { getDb } from "./db/client";
import { approvals } from "./db/schema";
import { and, eq } from "drizzle-orm";

/**
 * Human-in-the-loop interactions, stored in the `approvals` table:
 *  - approval:    a gated tool call waiting for approve / deny
 *  - question:    ask_user — the agent waits for a typed answer / choice
 *  - client_exec: work only the browser can do (Python via Pyodide); the
 *                 open chat page runs it and posts the result back
 *
 * The caller blocks until the row is answered or the timeout elapses
 * (timeout → "expired"; for approvals that counts as denied). New rows are
 * announced through `onCreated` so a streaming chat can show them inline;
 * they also appear in the Console inbox.
 */

export type InteractionKind = "approval" | "question" | "client_exec";
export type ApprovalDecision = "approved" | "denied";

export interface InteractionRow {
  id: string;
  kind: InteractionKind;
  toolName: string;
  input: Record<string, unknown>;
  payload: unknown;
  conversationId: string | null;
}

export interface InteractionRequest {
  kind: InteractionKind;
  toolName: string;
  input?: Record<string, unknown>;
  payload?: unknown;
  conversationId?: string | null;
  agentId?: string | null;
  timeoutMs?: number;
  pollMs?: number;
  signal?: AbortSignal;
  onCreated?: (row: InteractionRow) => void;
}

export interface InteractionResult {
  status: "approved" | "denied" | "answered" | "expired";
  response: unknown;
}

export const DEFAULT_APPROVAL_TIMEOUT_MS = 10 * 60_000;

export async function requestInteraction(req: InteractionRequest): Promise<InteractionResult> {
  const db = getDb();
  const [row] = await db.insert(approvals).values({
    kind: req.kind,
    toolName: req.toolName,
    input: req.input ?? {},
    payload: req.payload ?? null,
    conversationId: req.conversationId ?? null,
    agentId: req.agentId ?? null,
    status: "pending",
  }).returning({ id: approvals.id });
  const id = row!.id;
  req.onCreated?.({
    id, kind: req.kind, toolName: req.toolName, input: req.input ?? {}, payload: req.payload ?? null,
    conversationId: req.conversationId ?? null,
  });

  const deadline = Date.now() + (req.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS);
  const poll = req.pollMs ?? 700;
  while (Date.now() < deadline && !req.signal?.aborted) {
    const [cur] = await db.select({ status: approvals.status, response: approvals.response })
      .from(approvals).where(eq(approvals.id, id));
    if (!cur) return { status: "denied", response: null };
    if (cur.status !== "pending") {
      return { status: cur.status as InteractionResult["status"], response: cur.response };
    }
    await new Promise((r) => setTimeout(r, poll));
  }
  // Expire it so a late click can't act on a call that already gave up.
  await db.update(approvals)
    .set({ status: "expired", resolvedAt: new Date() })
    .where(and(eq(approvals.id, id), eq(approvals.status, "pending")));
  return { status: "expired", response: null };
}

export async function requestApproval(req: Omit<InteractionRequest, "kind">): Promise<ApprovalDecision> {
  const r = await requestInteraction({ ...req, kind: "approval" });
  return r.status === "approved" ? "approved" : "denied";
}

/** Answer a pending approval. Returns false if it was not pending. */
export async function answerApproval(id: string, decision: ApprovalDecision): Promise<boolean> {
  const rows = await getDb().update(approvals)
    .set({ status: decision, resolvedAt: new Date() })
    .where(and(eq(approvals.id, id), eq(approvals.status, "pending"), eq(approvals.kind, "approval")))
    .returning({ id: approvals.id });
  return rows.length > 0;
}

/** Answer a pending question / client job with a response value. */
export async function respondInteraction(id: string, response: unknown): Promise<boolean> {
  const rows = await getDb().update(approvals)
    .set({ status: "answered", response: response as never, resolvedAt: new Date() })
    .where(and(eq(approvals.id, id), eq(approvals.status, "pending")))
    .returning({ id: approvals.id });
  return rows.length > 0;
}
