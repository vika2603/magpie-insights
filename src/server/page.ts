// The page document: the built template with magpie's theme, the styles, the script and the state inlined.
// A page that the desktop window loads straight from 127.0.0.1 (`ext=1`, set by page/boot.js) loads
// the script from the service instead, under a name of its content, so WebKit keeps it between page
// loads. Under magpie web the script stays inline: a proxy that signs readers in by cookie, such as
// Cloudflare Access, gets no cookie with a sandboxed frame's script request and turns it away, and
// Chromium keeps nothing a sandboxed frame loads in its cache anyway.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { THEME_TOKENS } from "../shared/constants.ts";
import { currentLang, localeTag, t } from "../shared/i18n.ts";
import { ZH } from "../shared/i18n-zh.ts";
import { ENTER_PARAM } from "../shared/params.ts";
import type { PageState } from "../shared/types.ts";
import { safeErrorMessage } from "./util.ts";

/**
 * Directory of the built page (index.html, ui.js, ui.css, magpie.css). Bundled as dist/server.mjs
 * the files sit next to this module; run from src/server/ (tests) they are in ../../dist.
 */
const DIST_DIR = (() => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return fs.existsSync(path.join(here, "index.html")) ? here : fileURLToPath(new URL("../../dist", import.meta.url));
})();

const fileCache = new Map<string, { mt: number; text: string }>();

/** Rereads a build output only when its mtime changed, so a rebuild applies without a restart. */
function readFileCached(name: string): string {
  const full = path.join(DIST_DIR, name);
  const mt = fs.statSync(full).mtimeMs;
  const hit = fileCache.get(full);
  if (hit && hit.mt === mt) return hit.text;
  const text = fs.readFileSync(full, "utf8");
  fileCache.set(full, { mt, text });
  return text;
}

/** Allowed magpie theme token names injected into SSR <head> so first paint matches the host immediately. */
const THEME_TOKEN_SET = new Set<string>(THEME_TOKENS);

/** Decodes the `tk` base64 JSON query param into safe CSS custom properties on `:root`. */
export function tokenCss(param: string | null | undefined): string {
  if (!param || param.length > 8000) return "";
  try {
    const raw = JSON.parse(Buffer.from(param, "base64").toString("utf8"));
    if (!raw || typeof raw !== "object") return "";
    const decls: string[] = [];
    for (const [k, val] of Object.entries(raw as Record<string, unknown>)) {
      if (!THEME_TOKEN_SET.has(k)) continue;
      const v = String(val ?? "").trim();
      if (!v || v.length > 200 || /[<>{};\r\n]|url\s*\(/i.test(v)) continue;
      decls.push(`--magpie-${k}:${v}`);
    }
    return decls.length ? `:root{${decls.join(";")}}\n` : "";
  } catch {
    return "";
  }
}

/** The bridge's base styles passed by the boot page. "<" is escaped so "</style>" cannot end the style block. */
export function baseCss(param: string | null | undefined): string {
  if (!param || param.length > 24000) return "";
  try {
    return Buffer.from(param, "base64").toString("utf8").replace(/</g, "\\3c ");
  } catch {
    return "";
  }
}

let zhJson = "";

/** The page bundle carries no dictionary; a Chinese page gets it inlined (scripts/build.mjs). */
function pageDictionary(): string {
  if (currentLang() !== "zh") return "{}";
  zhJson ||= JSON.stringify(ZH).replace(/</g, "\\u003c");
  return zhJson;
}

export type Encoding = "br" | "gzip" | "";

interface PageScript {
  /** File name the page asks for, `ui.<hash>.js`. */
  name: string;
  /**
   * The bundle's build id, a hash of its content that scripts/build.mjs writes into it; also the response's ETag, so a
   * reload is answered with 304, and the build the service tells the page it serves (uiBuild).
   */
  hash: string;
  text: string;
  encoded: Partial<Record<Encoding, Buffer>>;
}

let script: (PageScript & { built: string }) | null = null;

/** The build id scripts/build.mjs writes into the bundle, after this mark. */
const BUILD_ID = /insights-build:([0-9a-f]{16})/;

/** The page bundle as served beside the page; follows a rebuild like readFileCached. */
export function pageScript(): PageScript {
  const built = readFileCached("ui.js");
  if (script?.built !== built) {
    // Marks the element once the bundle ran, for the page's check in scriptTag.
    const text = `${built}\ndocument.currentScript&&(document.currentScript.dataset.ran="1");\n`;
    // A bundle built before ids were written is named by a hash of its content alone.
    const hash = BUILD_ID.exec(built)?.[1] || crypto.createHash("sha256").update(text).digest("hex").slice(0, 16);
    script = { built, name: `ui.${hash}.js`, hash, text, encoded: {} };
  }
  return script;
}

/** The build of the page the service serves, which every page state and version answer names; empty without one. */
export function uiBuild(): string {
  try {
    return pageScript().hash;
  } catch {
    return "";
  }
}

/** The bundle in `enc`, compressed once per build at a level too slow for each page. */
export function pageScriptBytes(enc: Encoding): Buffer {
  const s = pageScript();
  let bytes = s.encoded[enc];
  if (!bytes) {
    if (enc === "br") bytes = zlib.brotliCompressSync(s.text, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9 } });
    else if (enc === "gzip") bytes = zlib.gzipSync(s.text, { level: 9 });
    else bytes = Buffer.from(s.text);
    s.encoded[enc] = bytes;
  }
  return bytes;
}

/** A file of the build as it is, without a cache of its own: a page asks for it once. */
export const builtFile = (name: string): Promise<Buffer> => fs.promises.readFile(path.join(DIST_DIR, name));

/**
 * The page's script element when it loads the bundle from the service. A request that fails, or is
 * answered with something other than the bundle (a sign-in page), loads the page once more without
 * `ext`, with the bundle inline.
 */
function scriptTag(name: string): string {
  const inline = "var q=new URLSearchParams(location.search);q.delete('ext');location.replace('?'+q)";
  return `<script src="${name}" onload="this.dataset.ran||this.onerror()" onerror="${inline}"></script>`;
}

/** Over the page's own styles, which come after it: the boot page's drawing where it was, and finished. */
const OPENING_CSS = `
#app main { position: fixed; inset: 0; align-content: center; font: 13px/1.5 var(--magpie-font, system-ui, sans-serif); color: var(--magpie-muted, GrayText); }
#app p { margin: 0; }
#app :is(.line, p) { animation: none; }
@media (prefers-reduced-motion: no-preference) { #app .star { animation: twinkle 2.6s ease-in-out infinite; } }
`;

/**
 * What the boot page shows (page/index.html), for the page that follows it to go on with until its script has arrived,
 * which takes seconds over a slow link. The first render of the page takes it away, styles and all.
 */
function openingMark(): string {
  const boot = readFileCached("../page/index.html");
  const [css, drawn] = [/<style>([\s\S]*?)<\/style>/, /<main>[\s\S]*?<\/main>/].map((x) => x.exec(boot));
  if (!css || !drawn) return "";
  const said = drawn[0].replace(/(<p\b[^>]*>)[^<]*/, (_, p: string) => p + t("Opening Insights…"));
  return `<style>${css[1]}${OPENING_CSS}</style>${said}`;
}

export function renderPage(
  state: unknown,
  base = "",
  theme = "",
  tokens = "",
  external = false,
  opening = false,
): string {
  let htmlAttrs = ` lang="${localeTag()}"`;
  if (theme === "dark") htmlAttrs += ' data-theme="dark" style="color-scheme:dark"';
  else if (theme === "light") htmlAttrs += ' data-theme="light" style="color-scheme:light only"';
  try {
    const parts: Record<string, string> = {
      "/*HTML_ATTRS*/": htmlAttrs,
      "/*BASE*/": `${tokens}${base}`,
      "/*OPENING*/": opening ? openingMark() : "",
      "/*MAGPIE*/": readFileCached("magpie.css"),
      "/*STYLE*/": readFileCached("ui.css"),
      "/*SCRIPT*/": external ? scriptTag(pageScript().name) : `<script>${readFileCached("ui.js")}</script>`,
      "/*DATA*/": JSON.stringify(state).replace(/</g, "\\u003c"),
      "/*I18N*/": pageDictionary(),
    };
    const html = readFileCached("index.html");
    // Split on the placeholders once, so placeholder text inside the data is never replaced.
    return html
      .split(/(\/\*(?:HTML_ATTRS|BASE|OPENING|MAGPIE|STYLE|SCRIPT|DATA|I18N)\*\/)/)
      .map((x) => (Object.hasOwn(parts, x) ? parts[x] : x))
      .join("");
  } catch (e) {
    const hint = t("Run {command} in the plugin directory first, then refresh the page. ({error})", {
      command: "<code>pnpm run build</code>",
      error: safeErrorMessage(e).replace(/</g, "&lt;"),
    });
    return `<!doctype html><html${htmlAttrs}><head><meta charset="utf-8"><title>${t("Insights")}</title></head><body style="font:14px/1.6 system-ui;padding:24px"><h3>${t("Frontend build artifacts missing")}</h3><p>${hint}</p></body></html>`;
  }
}

/** The page's own query parameters for the theme and the script, as renderPage takes them. */
export function renderPageFor(state: PageState, q: URLSearchParams): string {
  return renderPage(
    state,
    baseCss(q.get("bc")),
    q.get("theme") || "",
    tokenCss(q.get("tk")),
    q.get("ext") === "1",
    q.has(ENTER_PARAM),
  );
}

export function policyFor(port: number): string {
  return [
    "default-src 'none'",
    // The bundle is on the service's own origin, named as connect-src names it.
    `script-src 'unsafe-inline' 'self' http://127.0.0.1:${port} http://localhost:${port}`,
    "style-src 'unsafe-inline'",
    "img-src data:",
    `connect-src 'self' http://127.0.0.1:${port} http://localhost:${port}`,
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
}
