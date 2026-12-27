import type { ReactNode } from "react";
import { Button } from "./button";

export function Modal({
  open,
  onClose,
  title,
  children,
  wide = false,
}: {
  wide?: boolean;
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
}) {
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div className={`w-full ${wide ? "max-w-5xl max-h-[90vh] flex flex-col" : "max-w-lg"} rounded-xl border border-ink-700 bg-ink-900 p-5 shadow-2xl animate-fade-in`}>
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-base font-semibold text-slate-100">{title}</h3>
          <Button variant="ghost" size="sm" onClick={onClose}>✕</Button>
        </div>
        {children}
      </div>
    </div>
  );
}
