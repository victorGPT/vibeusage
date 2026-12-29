import { useSyncExternalStore } from "react";
import { safeGetItem, safeSetItem } from "../lib/safe-browser";

export type Locale = "en" | "zh-CN";
const key = "vibeusage.ui.locale";

export function detectLocale(saved: unknown, languages: readonly string[]): Locale {
  if (saved === "zh-CN" || saved === "en") return saved;
  for (const tag of languages) {
    if (/^zh(?:$|-(?:CN|SG|Hans)(?:-|$))/i.test(tag)) return "zh-CN";
    if (/^en(?:-|$)/i.test(tag)) return "en";
  }
  return "en";
}

function initial(): Locale {
  if (typeof window === "undefined") return "en";
  if (import.meta.env.DEV) {
    const preview = new URLSearchParams(window.location.search).get("lang");
    if (preview === "en" || preview === "zh-CN") return preview;
  }
  let saved;
  try { saved = safeGetItem(key); } catch { /* private browsing */ }
  return detectLocale(saved, navigator.languages?.length ? navigator.languages : [navigator.language]);
}

let current = initial();
const listeners = new Set<() => void>();
export const getLocale = () => current;
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function useLocale() {
  return useSyncExternalStore(subscribe, getLocale, getLocale);
}
export function setLocale(locale: Locale) {
  current = locale;
  try { safeSetItem(key, locale); } catch { /* memory only */ }
  listeners.forEach(listener => listener());
}
export const intlLocale = () => current === "en" ? "en-US" : "zh-CN";
