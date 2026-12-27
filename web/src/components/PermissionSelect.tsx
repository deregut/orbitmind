import { PERMISSION_MODES, PERMISSION_SETTINGS, type PermissionSetting } from "@orbitmind/shared";
import { t } from "../lib/i18n";
import { Select } from "./ui/select";

/**
 * One permission picker for every level (Settings, project, agent, chat), so
 * each level lists the same modes with the same description of what they do.
 * `inherit` is offered everywhere except the global Settings.
 */
export function PermissionSelect({ value, onChange, inherit = true, className = "w-full", showHint = true }: {
  value: string | undefined;
  onChange: (v: PermissionSetting) => void;
  inherit?: boolean;
  className?: string;
  showHint?: boolean;
}) {
  const options = inherit ? PERMISSION_SETTINGS : PERMISSION_MODES;
  const current = (value && (options as string[]).includes(value) ? value : inherit ? "inherit" : "ask") as PermissionSetting;
  return (
    <div className="space-y-1">
      <Select className={className} value={current} onChange={(e) => onChange(e.target.value as PermissionSetting)}
        title={t(`perm.mode.${current}.desc`)}>
        {options.map((m) => <option key={m} value={m}>{t(`perm.mode.${m}`)}</option>)}
      </Select>
      {showHint && <p className={`text-xs ${current === "root" ? "text-amber-400" : "text-slate-500"}`}>{t(`perm.mode.${current}.desc`)}</p>}
    </div>
  );
}
