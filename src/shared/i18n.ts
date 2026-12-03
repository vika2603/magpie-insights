// Interface text is written in Chinese in the source and looked up by that text, so a string the
// English dictionary lacks still shows (in Chinese) instead of a key name. Keys must be string
// literals passed to t() or msg(): tests/i18n.test.mjs collects them to check the dictionary.
import { EN } from "./i18n-en.ts";

export type Lang = "zh" | "en";

type Params = Record<string, string | number>;

let langSource: () => Lang = () => "zh";

/** The server answers each request in its own language; the page has one language for its life. */
export function setLangSource(source: () => Lang): void {
  langSource = source;
}

export function currentLang(): Lang {
  return langSource();
}

/** magpie's `lang` (en, zh, zh-TW, ja…) or an Accept-Language header, as a supported language. */
export function resolveLang(raw: string | null | undefined, fallback: Lang = "zh"): Lang {
  const first = String(raw || "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  if (!first) return fallback;
  return first.startsWith("zh") ? "zh" : "en";
}

/** BCP 47 tag for Intl and toLocale*String in the current language. */
export function localeTag(lang: Lang = currentLang()): string {
  return lang === "en" ? "en-US" : "zh-CN";
}

function fill(text: string, params?: Params): string {
  if (!params) return text;
  return text.replace(/\{(\w+)\}/g, (whole, name: string) =>
    Object.hasOwn(params, name) ? String(params[name]) : whole,
  );
}

/** Text in the current language; `{name}` placeholders are filled from `params`. */
export function t(text: string, params?: Params): string {
  const out = currentLang() === "en" && Object.hasOwn(EN, text) ? EN[text] : text;
  return fill(out, params);
}

/** Marks text kept in a table built at load time; pass it through t() where it is shown. */
export function msg(text: string): string {
  return text;
}
