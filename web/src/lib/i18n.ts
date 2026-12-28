import { setLocale } from "@orbitmind/shared";

export { t, availableLocales, getLocale, resolveLocale, registerLocale, DEFAULT_LOCALE } from "@orbitmind/shared";
export type { Locale } from "@orbitmind/shared";

/** Fired on window after applyLocale() so the app shell re-renders strings. */
export const LOCALE_CHANGE_EVENT = "orbitmind:locale-change";

/**
 * Apply a persisted/requested locale (settings.locale) to the UI. Unknown
 * or unshipped codes resolve to English; only "en" exists today, but this
 * is the single wiring point future languages plug into.
 */
export function applyLocale(locale?: string | null): string {
  const resolved = setLocale(locale);
  if (typeof document !== "undefined") document.documentElement.lang = resolved;
  if (typeof window !== "undefined") window.dispatchEvent(new Event(LOCALE_CHANGE_EVENT));
  return resolved;
}
