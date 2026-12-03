// Each request is answered in its own language, including the AI turn it starts, which goes on
// after the response. Work outside any request (ledger sync, startup) uses Chinese.
import { AsyncLocalStorage } from "node:async_hooks";
import type http from "node:http";
import type { Lang } from "../shared/i18n.ts";
import { resolveLang, setLangSource } from "../shared/i18n.ts";

const store = new AsyncLocalStorage<Lang>();
setLangSource(() => store.getStore() ?? "zh");

export function withLang<T>(lang: Lang, fn: () => T): T {
  return store.run(lang, fn);
}

/** The page passes magpie's language as `lang`; a browser opened directly has Accept-Language. */
export function requestLang(req: http.IncomingMessage): Lang {
  let param: string | null = null;
  try {
    param = new URL(req.url || "/", "http://localhost").searchParams.get("lang");
  } catch {
    // The handler answers a malformed URL itself.
  }
  return resolveLang(param || String(req.headers["accept-language"] || ""));
}
