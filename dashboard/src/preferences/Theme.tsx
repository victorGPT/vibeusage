import { setLocale, useLocale } from "./locale";
import { createContext, useContext, useState, type ReactNode } from "react";
import { copy } from "../lib/copy";
import { safeGetItem, safeSetItem } from "../lib/safe-browser";

export function usePreference<T extends string>(name: string, choices: readonly T[]) {
  const key = "vibeusage.ui." + name;
  const [value, set] = useState<T>(() => {
    if (import.meta.env.DEV && name === "theme") {
      const preview = new URLSearchParams(location.search).get("theme");
      const choice = choices.find(value => value === preview);
      if (choice) return choice;
    }
    try {
      const saved = safeGetItem(key);
      if (choices.includes(saved)) return saved;
    } catch { /* Storage may be disabled. */ }
    return choices[0];
  });
  return [value, (next: T) => {
    set(next);
    try { safeSetItem(key, next); } catch { /* Keep in memory. */ }
  }] as const;
}

const Theme = createContext({ green: false, toggle: () => {} });
export const useTheme = () => useContext(Theme);

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, set] = usePreference("theme", ["vu1", "matrix-green"] as const);
  const green = theme === "matrix-green" && location.pathname !== "/__vu1";
  return <Theme.Provider value={{ green, toggle: () => set(green ? "vu1" : "matrix-green") }}>
    {children}
  </Theme.Provider>;
}

export function Preferences() {
  const { green, toggle } = useTheme();
  const locale = useLocale();
  return <>
    <button type="button" data-kit="button" title={copy("shared.language.target")}
      aria-label={copy("shared.language.target")} onClick={() => setLocale(locale === "en" ? "zh-CN" : "en")}>
      {copy("shared.language.switch")}
    </button>
    <button type="button" data-kit="button" onClick={toggle} title={copy("matrix.theme")}>
    {green ? copy("matrix.hardware") : copy("matrix.name")}
  </button></>;
}
