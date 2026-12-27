import { getDb } from "./db/client";
import { usageRecords } from "./db/schema";
import { and, gte, lte, sql } from "drizzle-orm";
import type { ModelProviderConfig, Settings, SpendCap } from "@orbitmind/shared";
import { loadSettings } from "./llm/config";

/**
 * Usage tracking: tokens/cost by date, model, conversation, project, kind.
 * Daily/monthly spend caps with an 80% warning.
 */

export interface UsageLine {
  date: string;
  inputTokens: number;
  outputTokens: number;
  cost: number;
}

export interface UsageSummary {
  totalCost: number;
  totalTokens: number;
  byDate: UsageLine[];
  byModel: Array<{ model: string; cost: number; tokens: number }>;
  byConversation: Array<{ conversationId: string; cost: number; tokens: number }>;
  byProject: Array<{ projectId: string | null; cost: number; tokens: number }>;
  byKind: Array<{ kind: string; cost: number; tokens: number }>;
}

/** Today's date (YYYY-MM-DD) in UTC — the single basis for daily caps. */
export function usageDate(d = new Date()): string {
  return d.toISOString().slice(0, 10);
}

/** Cost in USD from per-1M-token pricing on the provider config (0 when unpriced). */
export function computeCost(provider: ModelProviderConfig | null | undefined, inputTokens: number, outputTokens: number): number {
  const p = provider?.pricing;
  if (!p) return 0;
  return (inputTokens * (p.input ?? 0) + outputTokens * (p.output ?? 0)) / 1_000_000;
}

export async function recordUsage(rec: {
  date: string;
  conversationId?: string | null;
  projectId?: string | null;
  kind: string;
  provider?: string;
  model?: string;
  inputTokens: number;
  outputTokens: number;
  cost: number;
  /** Record even an all-zero row (an audit trail entry for a call that
   *  reported no usage). Default: all-zero rows are skipped as noise. */
  force?: boolean;
}): Promise<void> {
  if (!rec.force && rec.inputTokens === 0 && rec.outputTokens === 0 && rec.cost === 0) return;
  await getDb().insert(usageRecords).values({
    date: rec.date,
    conversationId: rec.conversationId ?? null,
    projectId: rec.projectId ?? null,
    kind: rec.kind,
    provider: rec.provider ?? null,
    model: rec.model ?? null,
    inputTokens: Math.max(0, Math.round(rec.inputTokens)),
    outputTokens: Math.max(0, Math.round(rec.outputTokens)),
    cost: rec.cost,
  });
}

/** Thrown before an LLM call when a daily or monthly cap is exhausted. */
export class SpendCapError extends Error {
  constructor() {
    super("Spend cap reached. Raise the cap in Settings to continue.");
    this.name = "SpendCapError";
  }
}

export async function assertWithinSpendCap(settings?: Settings | null): Promise<void> {
  const caps = await checkSpendCaps(settings);
  if (caps.exhausted) throw new SpendCapError();
}

export async function getUsageSummary(month?: string): Promise<UsageSummary> {
  const db = getDb();
  const m = month && /^\d{4}-\d{2}$/.test(month) ? month : new Date().toISOString().slice(0, 7);
  const all = await db
    .select()
    .from(usageRecords)
    .where(and(gte(usageRecords.date, `${m}-01`), lte(usageRecords.date, `${m}-31`)));
  const byDate = new Map<string, UsageLine>();
  const byModel = new Map<string, { model: string; cost: number; tokens: number }>();
  const byConversation = new Map<string, { conversationId: string; cost: number; tokens: number }>();
  const byProject = new Map<string, { projectId: string | null; cost: number; tokens: number }>();
  const byKind = new Map<string, { kind: string; cost: number; tokens: number }>();
  let totalCost = 0;
  let totalTokens = 0;
  for (const r of all) {
    const tokens = r.inputTokens + r.outputTokens;
    totalCost += r.cost;
    totalTokens += tokens;
    const d = byDate.get(r.date) ?? { date: r.date, inputTokens: 0, outputTokens: 0, cost: 0 };
    d.inputTokens += r.inputTokens; d.outputTokens += r.outputTokens; d.cost += r.cost;
    byDate.set(r.date, d);
    const m = byModel.get(r.model ?? "") ?? { model: r.model ?? "unknown", cost: 0, tokens: 0 };
    m.cost += r.cost; m.tokens += tokens; byModel.set(r.model ?? "", m);
    const c = byConversation.get(r.conversationId ?? "") ?? { conversationId: r.conversationId ?? "none", cost: 0, tokens: 0 };
    c.cost += r.cost; c.tokens += tokens; byConversation.set(r.conversationId ?? "", c);
    const p = byProject.get(r.projectId ?? "") ?? { projectId: r.projectId ?? null, cost: 0, tokens: 0 };
    p.cost += r.cost; p.tokens += tokens; byProject.set(r.projectId ?? "", p);
    const k = byKind.get(r.kind) ?? { kind: r.kind, cost: 0, tokens: 0 };
    k.cost += r.cost; k.tokens += tokens; byKind.set(r.kind, k);
  }
  return {
    totalCost,
    totalTokens,
    byDate: [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date)),
    byModel: [...byModel.values()].sort((a, b) => b.cost - a.cost),
    byConversation: [...byConversation.values()].sort((a, b) => b.cost - a.cost),
    byProject: [...byProject.values()].sort((a, b) => b.cost - a.cost),
    byKind: [...byKind.values()].sort((a, b) => b.cost - a.cost),
  };
}

/** Pure cap arithmetic (exported for tests): exhausted at/over a cap,
 *  warning at warningPct (default 80%) of either cap. */
export function spendCapState(
  cap: SpendCap,
  todayCost: number,
  monthCost: number,
): { exhausted: boolean; warning: boolean } {
  const exhausted = (cap.daily > 0 && todayCost >= cap.daily) || (cap.monthly > 0 && monthCost >= cap.monthly);
  const warningPct = cap.warningPct ?? 80;
  const dailyPct = cap.daily > 0 ? todayCost / cap.daily : 0;
  const monthlyPct = cap.monthly > 0 ? monthCost / cap.monthly : 0;
  const warning = (cap.daily > 0 && dailyPct >= warningPct / 100) || (cap.monthly > 0 && monthlyPct >= warningPct / 100);
  return { exhausted, warning };
}

/**
 * Spend-cap state. Pass the settings the caller already loaded to avoid a
 * settings re-read before every LLM/embedding call; when omitted they are
 * loaded through the short settings cache. `null` means "no settings row"
 * (no caps), matching the previous empty-table behaviour.
 */
export async function checkSpendCaps(settings?: Settings | null): Promise<{ exhausted: boolean; warning: boolean }> {
  const db = getDb();
  const s = settings === undefined ? await loadSettings() : settings;
  if (!s) return { exhausted: false, warning: false };
  const cap: SpendCap = { daily: Number(s.spendCap?.daily) || 0, monthly: Number(s.spendCap?.monthly) || 0, warningPct: s.spendCap?.warningPct };
  if (cap.daily <= 0 && cap.monthly <= 0) return { exhausted: false, warning: false };
  const today = usageDate();
  const month = today.slice(0, 7);
  // One aggregate query (this runs before every LLM call): the month total,
  // with today's share picked out by FILTER. Cast to float8 so both drivers
  // hand back a JS number, and coalesce the empty-month NULL to 0.
  const [totals] = await db.select({
    todayCost: sql<number>`coalesce(sum(${usageRecords.cost}) filter (where ${usageRecords.date} = ${today}), 0)::float8`,
    monthCost: sql<number>`coalesce(sum(${usageRecords.cost}), 0)::float8`,
  }).from(usageRecords)
    .where(and(gte(usageRecords.date, `${month}-01`), lte(usageRecords.date, `${month}-31`)));
  return spendCapState(cap, Number(totals?.todayCost ?? 0), Number(totals?.monthCost ?? 0));
}
