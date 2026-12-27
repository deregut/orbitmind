import type { HTMLAttributes } from "react";

export function Badge({ className = "", ...rest }: HTMLAttributes<HTMLSpanElement>) {
  return (
    <span
      className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium bg-ink-800 text-slate-300 border border-ink-700 ${className}`}
      {...rest}
    />
  );
}
