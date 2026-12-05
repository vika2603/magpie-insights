// Interface text is written in English in the source and looked up by that text, so a string the
// Chinese dictionary lacks still shows (in English) instead of a key name. Keys must be string
// literals passed to t() or msg(): tests/i18n.test.mjs collects them to check the dictionary.
import { ZH } from "./i18n-zh.ts";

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
  return text.replace(/\{(\w+)(?::([^{}|]+)\|([^{}|]+))?\}/g, (whole, name: string, one?: string, other?: string) => {
    if (!Object.hasOwn(params, name)) return whole;
    const value = String(params[name]);
    if (other === undefined) return value;
    return value === "1" ? (one as string) : other;
  });
}

/** Text in the current language; `{name}` placeholders are filled from `params`. A count's English forms are
 * written `{name:one|other}`, as in "{n} {n:request|requests}": the first shows when `params[name]` is 1 (or a
 * formatted "1"), the second otherwise; a Chinese entry has one form and no such selector. English text that needs a
 * second translation is keyed with a context after "@@", such as "Analysis@@short view name"; the context is never
 * shown. */
export function t(text: string, params?: Params): string {
  const out = currentLang() === "zh" && Object.hasOwn(ZH, text) ? ZH[text] : withoutContext(text);
  return fill(out, params);
}

function withoutContext(text: string): string {
  const at = text.indexOf("@@");
  return at < 0 ? text : text.slice(0, at);
}

/** Marks text kept in a table built at load time; pass it through t() where it is shown. */
export function msg(text: string): string {
  return text;
}
