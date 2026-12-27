import { useEffect, useState } from "react";
import { api } from "../lib/client";
import { t } from "../lib/i18n";
import { Select } from "./ui/select";

interface ProviderRow { id: string; label: string; enabled: boolean; models?: string[]; defaultModel?: string }
let cache: Promise<Array<{ value: string; label: string }>> | null = null;

/** Enabled models from Settings, as "provider:model" values. */
export function loadModelChoices(fresh = false) {
  if (!cache || fresh) {
    cache = api.get<{ models?: ProviderRow[] }>("/api/settings")
      .then((s) => (s?.models ?? []).filter((p) => p.enabled).flatMap((p) =>
        (p.models?.length ? p.models : p.defaultModel ? [p.defaultModel] : []).map((m) => ({ value: `${p.id}:${m}`, label: `${p.label || p.id} · ${m}` }))))
      .catch(() => []);
  }
  return cache;
}

/** Dropdown of enabled models; empty value means "use the default model". */
export function ModelSelect({ value, onChange, className }: { value: string; onChange: (v: string) => void; className?: string }) {
  const [choices, setChoices] = useState<Array<{ value: string; label: string }>>([]);
  useEffect(() => { loadModelChoices(true).then(setChoices); }, []);
  return (
    <Select className={className} value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">{t("chat.defaultModel")}</option>
      {value && !choices.some((c) => c.value === value) && <option value={value}>{value}</option>}
      {choices.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
    </Select>
  );
}
