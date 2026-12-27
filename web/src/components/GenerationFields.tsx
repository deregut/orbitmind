import type { GenerationParams } from "@orbitmind/shared";
import { t } from "../lib/i18n";
import { Input } from "./ui/input";
import { Select } from "./ui/select";

/**
 * Sampling / reasoning parameters, the same fields at every level
 * (Settings, project, agent, conversation). An empty field means "not set
 * here": the level above (or the provider default) applies.
 */
export function GenerationFields({ value, onChange, inheritHint }: {
  value: GenerationParams | undefined;
  onChange: (v: GenerationParams) => void;
  /** Placeholder for empty fields, e.g. "inherit" or "provider default". */
  inheritHint?: string;
}) {
  const v = value ?? {};
  const set = (patch: Partial<GenerationParams>) => {
    const next: Record<string, unknown> = { ...v, ...patch };
    for (const k of Object.keys(next)) if (next[k] === undefined || next[k] === "") delete next[k];
    onChange(next as GenerationParams);
  };
  const num = (s: string, min: number, max: number, int = false) => {
    if (s.trim() === "") return undefined;
    const n = Number(s);
    if (!Number.isFinite(n)) return undefined;
    const c = Math.max(min, Math.min(max, n));
    return int ? Math.floor(c) : c;
  };
  const ph = inheritHint ?? t("gen.inherit");
  return (
    <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
      <label className="text-xs text-slate-400 space-y-1">
        <span>{t("gen.temperature")}</span>
        <Input type="number" step="0.1" min={0} max={2} placeholder={ph} value={v.temperature ?? ""}
          onChange={(e) => set({ temperature: num(e.target.value, 0, 2) })} />
      </label>
      <label className="text-xs text-slate-400 space-y-1">
        <span>{t("gen.topP")}</span>
        <Input type="number" step="0.05" min={0} max={1} placeholder={ph} value={v.topP ?? ""}
          onChange={(e) => set({ topP: num(e.target.value, 0, 1) })} />
      </label>
      <label className="text-xs text-slate-400 space-y-1">
        <span>{t("gen.reasoningEffort")}</span>
        <Select className="w-full" value={v.reasoningEffort ?? ""}
          onChange={(e) => set({ reasoningEffort: (e.target.value || undefined) as GenerationParams["reasoningEffort"] })}>
          <option value="">{ph}</option>
          {(["minimal", "low", "medium", "high"] as const).map((x) => <option key={x} value={x}>{t(`gen.effort.${x}`)}</option>)}
        </Select>
      </label>
      <label className="text-xs text-slate-400 space-y-1">
        <span>{t("gen.thinkingBudget")}</span>
        <Input type="number" step="1024" min={0} max={200000} placeholder={ph} value={v.thinkingBudget ?? ""}
          onChange={(e) => set({ thinkingBudget: num(e.target.value, 0, 200000, true) })} />
      </label>
      <p className="col-span-2 md:col-span-4 text-xs text-slate-500">{t("gen.hint")}</p>
    </div>
  );
}
