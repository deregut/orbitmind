import { useEffect, useState } from "react";
import { api } from "../lib/client";
import { t } from "../lib/i18n";
import { Card, CardHeader } from "../components/ui/card";
import { Badge } from "../components/ui/badge";

interface UsageSummary {
  totalCost: number;
  totalTokens: number;
  byModel: Array<{ model: string; cost: number; tokens: number }>;
  byKind: Array<{ kind: string; cost: number; tokens: number }>;
  byDate: Array<{ date: string; cost: number; inputTokens: number; outputTokens: number }>;
}

interface Caps { exhausted: boolean; warning: boolean; }

export function UsagePage() {
  const [summary, setSummary] = useState<UsageSummary | null>(null);
  const [caps, setCaps] = useState<Caps>({ exhausted: false, warning: false });

  useEffect(() => {
    api.get<{ summary: UsageSummary; caps: Caps }>("/api/usage")
      .then(({ summary, caps }) => { setSummary(summary); setCaps(caps); })
      .catch(() => {});
  }, []);

  if (!summary) return <div className="p-6 text-slate-500">{t("common.loading")}</div>;

  return (
    <div className="p-6 max-w-4xl mx-auto">
      <div className="flex items-center justify-between mb-5">
        <h1 className="text-xl font-semibold">{t("usage.title")}</h1>
        {caps.warning && <Badge className="bg-amber-900/40 text-amber-300">⚠ {t("usage.warning")}</Badge>}
        {caps.exhausted && <Badge className="bg-red-900/40 text-red-300">{t("usage.limitReached")}</Badge>}
      </div>

      <div className="grid gap-3 md:grid-cols-2 mb-6">
        <Card>
          <CardHeader>{t("usage.cost")}</CardHeader>
          <div className="text-2xl font-semibold">${summary.totalCost.toFixed(4)}</div>
        </Card>
        <Card>
          <CardHeader>{t("usage.tokens")}</CardHeader>
          <div className="text-2xl font-semibold">{(summary.totalTokens / 1000).toFixed(1)}k</div>
        </Card>
      </div>

      <Card className="mb-4">
        <CardHeader>{t("usage.byModel")}</CardHeader>
        <div className="space-y-2">
          {summary.byModel.map((m) => (
            <div key={m.model} className="flex items-center gap-3 text-sm">
              <span className="font-mono w-40 truncate">{m.model}</span>
              <div className="flex-1 h-1.5 bg-ink-800 rounded-full overflow-hidden">
                <div className="h-full bg-accent rounded-full" style={{ width: `${Math.min(100, (m.tokens / (summary.totalTokens || 1)) * 100)}%` }} />
              </div>
              <span className="text-slate-400 text-xs">${m.cost.toFixed(4)}</span>
            </div>
          ))}
          {summary.byModel.length === 0 && <p className="text-xs text-slate-500">{t("common.none")}</p>}
        </div>
      </Card>

      <Card>
        <CardHeader>{t("usage.byDate")}</CardHeader>
        <div className="space-y-1.5">
          {summary.byDate.slice(-14).reverse().map((d) => (
            <div key={d.date} className="flex items-center gap-3 text-sm">
              <span className="font-mono text-slate-400 w-24">{d.date.slice(5)}</span>
              <div className="flex-1 h-1.5 bg-ink-800 rounded-full overflow-hidden">
                <div className="h-full bg-accent-300 rounded-full" style={{ width: `${Math.min(100, (d.cost / (summary.totalCost || 1)) * 100)}%` }} />
              </div>
              <span className="text-slate-400 text-xs">{d.inputTokens + d.outputTokens}t</span>
            </div>
          ))}
        </div>
      </Card>
    </div>
  );
}
