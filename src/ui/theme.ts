import { THEME_TOKENS } from "../shared/constants";
import { accentVars } from "./accent";

/** Applies magpie's light or dark theme and its colour tokens to the page. */
export function applyTheme(dark: boolean | null, tokens?: Record<string, string> | null) {
  const root = document.documentElement;
  if (dark === true || dark === false) {
    root.dataset.theme = dark ? "dark" : "light";
    root.style.colorScheme = dark ? "dark" : "light only";
  }
  if (tokens) {
    for (const k of THEME_TOKENS) {
      const v = String(tokens[k] ?? "").trim();
      if (v) root.style.setProperty(`--magpie-${k}`, v);
    }
    for (const [k, v] of accentVars(tokens, root.dataset.theme === "dark")) {
      if (v) root.style.setProperty(k, v);
      else root.style.removeProperty(k);
    }
  }
}

/** The theme and tokens magpie put in the page's address. */
export function applyThemeFromQuery(q: URLSearchParams) {
  const theme = q.get("theme");
  let tokens: Record<string, string> | null = null;
  try {
    const raw = q.get("tk") || "";
    if (raw) tokens = JSON.parse(decodeURIComponent(escape(atob(raw))));
  } catch {
    /* ignore */
  }
  let dark: boolean | null = null;
  if (theme === "dark") dark = true;
  else if (theme === "light") dark = false;
  applyTheme(dark, tokens);
}
