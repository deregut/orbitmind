import { forwardRef, type SelectHTMLAttributes } from "react";

export const Select = forwardRef<HTMLSelectElement, SelectHTMLAttributes<HTMLSelectElement>>(
  function Select({ className = "", children, ...rest }, ref) {
    return (
      <select
        ref={ref}
        className={`h-9 rounded-lg bg-ink-900 border border-ink-700 px-3 text-sm text-slate-100 focus:outline-none focus:ring-2 focus:ring-accent/50 ${className}`}
        {...rest}
      >
        {children}
      </select>
    );
  },
);
