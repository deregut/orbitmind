import { useState } from "react";
import { api } from "../lib/client";
import { t } from "../lib/i18n";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

export interface Interaction {
  id: string;
  kind: "approval" | "question" | "client_exec";
  toolName: string;
  input: Record<string, unknown>;
  payload?: unknown;
  conversationId?: string | null;
}

/** Inline card for a pending approval / question / browser job. */
export function InteractionCard({ item, onDone }: { item: Interaction; onDone?: () => void }) {
  const [answer, setAnswer] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    try { await fn(); onDone?.(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };

  if (item.kind === "approval") {
    return (
      <div className="rounded-lg border border-amber-700/60 bg-amber-950/30 p-3 text-sm">
        <div className="font-medium text-amber-200">⚠ {t("interaction.approve", { tool: item.toolName })}</div>
        <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-all text-xs text-slate-400">{JSON.stringify(item.input, null, 2)}</pre>
        <div className="mt-2 flex gap-2">
          <Button size="sm" variant="accent" loading={busy} onClick={() => act(() => api.post(`/api/approvals/${item.id}/answer`, { decision: "approved" }))}>{t("console.approve")}</Button>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => act(() => api.post(`/api/approvals/${item.id}/answer`, { decision: "denied" }))}>{t("console.deny")}</Button>
        </div>
        {error && <div className="mt-1 text-xs text-red-400">{error}</div>}
      </div>
    );
  }

  if (item.kind === "question") {
    const p = (item.payload ?? item.input) as { question?: string; choices?: string[] };
    const send = (value: string) => act(() => api.post(`/api/approvals/${item.id}/respond`, { response: { answer: value } }));
    return (
      <div className="rounded-lg border border-accent-700/60 bg-ink-900 p-3 text-sm">
        <div className="font-medium text-slate-100">❓ {p.question}</div>
        {!!p.choices?.length && (
          <div className="mt-2 flex flex-wrap gap-2">
            {p.choices.map((c) => <Button key={c} size="sm" variant="outline" disabled={busy} onClick={() => send(c)}>{c}</Button>)}
          </div>
        )}
        <div className="mt-2 flex gap-2">
          <Input value={answer} placeholder={t("interaction.answerPlaceholder")} onChange={(e) => setAnswer(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && answer.trim() && !e.nativeEvent.isComposing) send(answer.trim()); }} />
          <Button size="sm" variant="accent" disabled={busy || !answer.trim()} onClick={() => send(answer.trim())}>{t("interaction.send")}</Button>
        </div>
        {error && <div className="mt-1 text-xs text-red-400">{error}</div>}
      </div>
    );
  }

  return (
    <div className="rounded-lg border border-ink-700 bg-ink-900 p-3 text-xs text-slate-400">
      🐍 {t("interaction.pythonRunning")}
    </div>
  );
}
