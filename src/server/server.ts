// The local service the plugin page navigates to.
// - The first screen carries styles and data in one HTML document.
// - Connected directly from the desktop window (127.0.0.1:4311), later interactions use JSON and SSE
//   endpoints guarded by a per-process random token (ai-chat also accepts POST for long questions).
// - Through magpie web behind an authenticating proxy such as Cloudflare Access, fetches from the
//   sandboxed iframe (origin null) cannot carry the auth cookie, so view changes and every AI action
//   also work as plain navigations (303 redirects, a running turn streamed into the HTML response).
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import type { ViewId } from "../shared/constants.ts";
import { VIEW_IDS } from "../shared/constants.ts";
import { currentLang, localeTag, t } from "../shared/i18n.ts";
import type { ConfigPublicView, ConfigValues, FilterState } from "../shared/types.ts";
import { buildViewportContext } from "../shared/viewport.ts";
import type { AiListener, AiThread, AiViewData } from "./ai/index.ts";
import { AiStore, pickDefaultModel, resolveAction, resolveBatchActions, startAgentTurn } from "./ai/index.ts";
import { build } from "./build.ts";
import type { ConfigStore } from "./config.ts";
import { normalizeUrl } from "./config.ts";
import { requestLang, withLang } from "./lang.ts";
import type { Ledger } from "./ledger.ts";
import { Magpie } from "./magpie.ts";
import { windowOf } from "./stats.ts";
import { findMagpieBin } from "./tools/index.ts";
import { safeErrorMessage } from "./util.ts";
import { buildCopyPacket, filterOptions, parseFilter } from "./views/index.ts";

/**
 * Directory of the built page (index.html, ui.js, ui.css, magpie.css). Bundled as dist/server.mjs
 * the files sit next to this module; run from src/server/ (tests) they are in ../../dist.
 */
const DIST_DIR = (() => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return fs.existsSync(path.join(here, "index.html")) ? here : fileURLToPath(new URL("../../dist", import.meta.url));
})();

const uiCache = new Map<string, { mt: number; text: string }>();

/** Rereads a build output only when its mtime changed, so a rebuild applies without a restart. */
function readFileCached(name: string): string {
  const full = path.join(DIST_DIR, name);
  const mt = fs.statSync(full).mtimeMs;
  const hit = uiCache.get(full);
  if (hit && hit.mt === mt) return hit.text;
  const text = fs.readFileSync(full, "utf8");
  uiCache.set(full, { mt, text });
  return text;
}

/** Allowed magpie theme token names injected into SSR <head> so first paint matches the host immediately. */
const THEME_TOKENS = new Set([
  "bg",
  "card",
  "fg",
  "fg-2",
  "muted",
  "faint",
  "line",
  "accent",
  "accent-soft",
  "accent-fg",
  "green",
  "red",
  "amber",
  "font",
  "code",
]);

/** Decodes the `tk` base64 JSON query param into safe CSS custom properties on `:root`. */
export function tokenCss(param: string | null | undefined): string {
  if (!param || param.length > 8000) return "";
  try {
    const raw = JSON.parse(Buffer.from(param, "base64").toString("utf8"));
    if (!raw || typeof raw !== "object") return "";
    const decls: string[] = [];
    for (const [k, val] of Object.entries(raw as Record<string, unknown>)) {
      if (!THEME_TOKENS.has(k)) continue;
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

export function renderPage(state: unknown, base = "", theme = "", tokens = ""): string {
  let htmlAttrs = ` lang="${localeTag()}"`;
  if (theme === "dark") htmlAttrs += ' data-theme="dark" style="color-scheme:dark"';
  else if (theme === "light") htmlAttrs += ' data-theme="light" style="color-scheme:light only"';
  try {
    const parts: Record<string, string> = {
      "/*HTML_ATTRS*/": htmlAttrs,
      "/*BASE*/": `${tokens}${base}`,
      "/*MAGPIE*/": readFileCached("magpie.css"),
      "/*STYLE*/": readFileCached("ui.css"),
      "/*SCRIPT*/": readFileCached("ui.js"),
      "/*DATA*/": JSON.stringify(state).replace(/</g, "\\u003c"),
    };
    const html = readFileCached("index.html");
    // Split on the placeholders once, so placeholder text inside the data is never replaced.
    return html
      .split(/(\/\*(?:HTML_ATTRS|BASE|MAGPIE|STYLE|SCRIPT|DATA)\*\/)/)
      .map((x) => (Object.hasOwn(parts, x) ? parts[x] : x))
      .join("");
  } catch (e) {
    const hint = t("请先在插件目录执行 {command} 后刷新页面。（{error}）", {
      command: "<code>npm run build</code>",
      error: safeErrorMessage(e).replace(/</g, "&lt;"),
    });
    return `<!doctype html><html${htmlAttrs}><head><meta charset="utf-8"><title>${t("洞察")}</title></head><body style="font:14px/1.6 system-ui;padding:24px"><h3>${t("前端构建产物缺失")}</h3><p>${hint}</p></body></html>`;
  }
}

function policyFor(port: number): string {
  return [
    "default-src 'none'",
    // Allow Cloudflare Web Analytics beacon auto-injected on proxied remote domains so it doesn't spam CSP errors.
    "script-src 'unsafe-inline' https://static.cloudflareinsights.com",
    "style-src 'unsafe-inline'",
    "img-src data:",
    `connect-src 'self' http://127.0.0.1:${port} http://localhost:${port} https:`,
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
}

export function sameToken(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

const RANGE_ONLY_KEYS = new Set(["range", "from", "to", "fromAt", "toAt", "hours", "start", "split"]);

function hasScopeFilter(q: URLSearchParams, ui: FilterState): boolean {
  return q.has("scoped") || Object.keys(ui).some((k) => !RANGE_ONLY_KEYS.has(k));
}

function scopeText(ui: FilterState): string {
  const names: Record<string, string> = {
    tonight: "今晚",
    today: "今日",
    "24h": "24 小时",
    yesterday: "昨天",
    "7d": "7 天",
    "30d": "30 天",
    all: "全部",
  };
  let span: string;
  if (ui.range === "hours") span = `最近 ${ui.hours} 小时`;
  else if (ui.range === "custom") span = `${ui.from} 至 ${ui.to}`;
  else span = names[ui.range] || "今日";
  const extras = Object.entries(ui)
    .filter(([k, v]) => v && !RANGE_ONLY_KEYS.has(k))
    .map(([k, v]) => `${k}=${v}`);
  return extras.length ? `${span}（${extras.join(" · ")}）` : span;
}

export function readJsonBody(req: http.IncomingMessage, limitBytes = 65536): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    // Stream events run outside the request's language context, so the messages are made here.
    const tooLarge = t("请求体过大");
    const badJson = t("无效 JSON 请求体");
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limitBytes) {
        reject(new Error(tooLarge));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      const ct = String(req.headers["content-type"] || "").toLowerCase();
      if (ct.includes("application/x-www-form-urlencoded")) {
        const out: Record<string, unknown> = {};
        for (const [k, v] of new URLSearchParams(raw)) out[k] = v;
        return resolve(out);
      }
      try {
        const v: unknown = JSON.parse(raw);
        resolve(v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
      } catch {
        reject(new Error(badJson));
      }
    });
    req.on("error", reject);
  });
}

const str = (v: unknown): string => (v === undefined || v === null ? "" : String(v));

/** Optional magpie calls may be missing on test stubs. */
async function listModels(magpie: Magpie): Promise<string[]> {
  return typeof magpie.models === "function" ? magpie.models().catch((): string[] => []) : [];
}

/** What replaces the ledger and AI threads after the settings point to another magpie. */
export interface UrlChangeResult {
  ledger?: Ledger;
  aiStore?: AiStore;
}

export interface ServerOptions {
  magpie: Magpie;
  ledger: Ledger;
  port: number;
  /** magpie address shown on the page as the data source; empty for the local magpie. */
  source: string;
  aiModel?: string;
  /** magpie CLI; empty disables write actions. */
  magpieBin?: string;
  /** AI threads; created from `aiFile` (or in memory only) when absent. */
  aiStore?: AiStore | null;
  aiFile?: string | null;
  configStore?: ConfigStore | null;
  /** Called after a settings save changed the magpie address. */
  onUrlChanged?: ((eff: ConfigValues) => UrlChangeResult | undefined) | null;
}

export function createServer({
  magpie,
  ledger,
  port,
  source,
  aiModel = "",
  magpieBin = findMagpieBin(),
  aiStore: initialAiStore = null,
  aiFile = null,
  configStore = null,
  onUrlChanged = null,
}: ServerOptions): http.Server {
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  // The page runs in magpie's sandboxed frame (origin "null") or on this service's own address.
  // Other sites are refused, so a page open in the user's browser cannot call the service.
  const allowedOrigins = new Set(["null", `http://127.0.0.1:${port}`, `http://localhost:${port}`]);
  const apiToken = crypto.randomBytes(16).toString("hex");
  const policy = policyFor(port);
  let activeLedger = ledger;
  let aiStore = initialAiStore || new AiStore(20, aiFile);
  let currentSource = source;
  const sourceLabel = (): string => currentSource || t("本机 magpie");
  let currentAiModel = aiModel;
  const canWrite = (): boolean => !magpie.remote && Boolean(magpieBin);
  interface CachedView {
    at: number;
    ledger: Ledger;
    version: number;
    built: Awaited<ReturnType<typeof build>>;
  }
  const viewCache = new Map<string, CachedView>();
  const VIEW_CACHE_MAX = 24;
  const VIEW_CACHE_TTL_MS = 15000;
  const viewCacheKey = (view: ViewId, q: URLSearchParams): string => {
    const entries: [string, string][] = [];
    for (const [k, v] of q.entries()) {
      if (
        k === "format" ||
        k === "token" ||
        k === "lv" ||
        k === "bc" ||
        k === "tk" ||
        k === "theme" ||
        k === "m" ||
        k === "y" ||
        k === "tab" ||
        k === "nf" ||
        k === "coai" ||
        k === "thread" ||
        k === "am"
      )
        continue;
      entries.push([k, v]);
    }
    entries.sort((a, b) => {
      if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
      if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
      return 0;
    });
    return `${currentLang()}|${view}|${canWrite() ? 1 : 0}|${entries.map(([k, v]) => `${k}=${v}`).join("&")}`;
  };
  const setViewCache = (key: string, entry: CachedView): void => {
    viewCache.delete(key);
    viewCache.set(key, entry);
    if (viewCache.size > VIEW_CACHE_MAX) {
      const oldest = viewCache.keys().next().value;
      if (oldest !== undefined) viewCache.delete(oldest);
    }
  };
  const settingsView = (): ConfigPublicView =>
    configStore
      ? configStore.publicView()
      : {
          url: magpie.remote ? magpie.base : "",
          aiModel: currentAiModel,
          hasKey: magpie.hasAdmin,
          keyMasked: magpie.hasAdmin ? "••••" : "",
          source: { url: "none", key: "none", aiModel: "none" },
          configPath: "",
        };

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const send = (status: number, type: string, body: string, extra: http.OutgoingHttpHeaders = {}): void => {
      if (res.headersSent || res.writableEnded) return;
      const headers: http.OutgoingHttpHeaders = {
        "Content-Type": type,
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": policy,
        ...extra,
      };
      const acceptEnc = String(req.headers["accept-encoding"] || "");
      const canGzip = req.method !== "HEAD" && body.length >= 1024 && /\bgzip\b/i.test(acceptEnc);
      if (canGzip) {
        const prevVary = headers.Vary ? `${headers.Vary}, ` : "";
        headers.Vary = prevVary.toLowerCase().includes("accept-encoding") ? headers.Vary : `${prevVary}Accept-Encoding`;
        headers["Content-Encoding"] = "gzip";
        zlib.gzip(body, { level: 4 }, (err, compressed) => {
          if (res.headersSent || res.writableEnded) return;
          if (err) {
            delete headers["Content-Encoding"];
            res.writeHead(status, headers);
            res.end(body);
            return;
          }
          res.writeHead(status, headers);
          res.end(compressed);
        });
        return;
      }
      res.writeHead(status, headers);
      res.end(body);
    };
    const sendJson = (status: number, body: unknown, extra: http.OutgoingHttpHeaders = {}): void =>
      send(status, "application/json; charset=utf-8", JSON.stringify(body), extra);
    const redirect = (q: URLSearchParams): void => send(303, "text/plain; charset=utf-8", "", { Location: `?${q}` });
    try {
      const origin = req.headers.origin;
      const cors: http.OutgoingHttpHeaders = origin
        ? {
            "Access-Control-Allow-Origin": origin,
            "Access-Control-Allow-Credentials": "true",
            "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type",
            Vary: "Origin",
          }
        : {};
      if (!allowedHosts.has(String(req.headers.host || "").toLowerCase()))
        return send(421, "text/plain; charset=utf-8", "wrong host");
      if (origin && !allowedOrigins.has(origin)) return send(403, "text/plain; charset=utf-8", "origin not allowed");
      if (req.method === "OPTIONS") return send(204, "text/plain; charset=utf-8", "", cors);
      let url: URL;
      try {
        url = new URL(req.url || "/", "http://localhost");
      } catch {
        return send(400, "text/plain; charset=utf-8", "bad request");
      }
      if (url.pathname !== "/") return send(404, "text/plain; charset=utf-8", "not found");
      const q = url.searchParams;
      const fmt = q.get("format") || "";
      if (req.method === "POST") {
        if (fmt !== "ai-chat" && fmt !== "settings")
          return send(405, "text/plain; charset=utf-8", "POST only for ai-chat or settings");
      } else if (req.method !== "GET" && req.method !== "HEAD") {
        return send(405, "text/plain; charset=utf-8", "GET/POST only");
      }
      const isApi = [
        "json",
        "settings",
        "ai-chat",
        "ai-action",
        "ai-batch-action",
        "ai-stop",
        "ai-delete",
        "ai-packet",
      ].includes(fmt);
      if (isApi && !sameToken(q.get("token") || "", apiToken)) {
        return sendJson(403, { error: t("页面会话已更新，请刷新页面后重试"), code: "token_expired" });
      }

      // Settings form (instead of editing JSON on magpie's plugin page).
      if (fmt === "settings") {
        if (req.method === "GET") {
          return sendJson(
            200,
            {
              config: settingsView(),
              models: await listModels(magpie),
              localAddr: magpie.localAddr || "127.0.0.1:3425",
              canWrite: canWrite(),
            },
            cors,
          );
        }
        let body: Record<string, unknown>;
        try {
          body = await readJsonBody(req);
        } catch (e) {
          return sendJson(400, { error: safeErrorMessage(e) }, cors);
        }
        if (body.action === "test") {
          try {
            const eff = configStore
              ? configStore.effective()
              : { url: magpie.remote ? magpie.base : "", key: magpie.key || "" };
            const testUrl = body.url !== undefined ? normalizeUrl(body.url) : eff.url;
            // The stored key belongs to the stored address; never send it to a different one.
            const sameTarget = testUrl === eff.url;
            const explicitKey = typeof body.key === "string" ? body.key.trim() : "";
            const testKey = body.clearKey ? "" : explicitKey || (sameTarget ? eff.key : "");
            const probe = new Magpie({
              url: testUrl,
              key: testKey,
              localAddr: magpie.localAddr || "127.0.0.1:3425",
              get: magpie.httpGet,
            });
            const checks = {
              reachable: false,
              adminOk: false,
              modelCount: 0,
              target: testUrl || t("本机 ({addr})", { addr: probe.localAddr }),
              error: "",
              adminError: "",
            };
            try {
              await probe.fetchJson("usage/requests?period=today&limit=1", false);
              checks.reachable = true;
            } catch (e) {
              checks.error = safeErrorMessage(e);
            }
            if (checks.reachable && testKey) {
              try {
                const gk = await probe.fetchJson<{ keys?: unknown }>("admin/gateway-keys", true);
                checks.adminOk = Array.isArray(gk?.keys);
              } catch (e) {
                checks.adminError = safeErrorMessage(e);
              }
            }
            if (checks.reachable) checks.modelCount = (await probe.models().catch((): string[] => [])).length;
            return sendJson(200, { ok: checks.reachable, checks }, cors);
          } catch (e) {
            return sendJson(400, { ok: false, error: safeErrorMessage(e) }, cors);
          }
        }
        try {
          if (!configStore) throw new Error(t("当前运行模式未启用配置持久化"));
          const prevUrl = configStore.effective().url;
          const eff = configStore.save({
            url: body.url === undefined ? undefined : str(body.url),
            key: typeof body.key === "string" ? body.key : undefined,
            clearKey: body.clearKey === true,
            aiModel: body.aiModel === undefined ? undefined : str(body.aiModel),
          });
          if (typeof magpie.configure === "function") magpie.configure({ url: eff.url, key: eff.key });
          else magpie.clear?.();
          viewCache.clear();
          magpie.warm?.();
          currentAiModel = eff.aiModel;
          currentSource = eff.url;
          if (eff.url !== prevUrl) {
            if (typeof onUrlChanged === "function") {
              const swapped = onUrlChanged(eff);
              if (swapped?.ledger) activeLedger = swapped.ledger;
              if (swapped?.aiStore) aiStore = swapped.aiStore;
            } else {
              activeLedger.poll().catch(() => {});
            }
          }
          return sendJson(
            200,
            {
              ok: true,
              config: settingsView(),
              hasAdmin: magpie.hasAdmin,
              source: sourceLabel(),
              canWrite: canWrite(),
              models: await listModels(magpie),
            },
            cors,
          );
        } catch (e) {
          return sendJson(400, { ok: false, error: safeErrorMessage(e) }, cors);
        }
      }

      // Diagnostic packet for the copy button; calls no model.
      if (fmt === "ai-packet") {
        if (!activeLedger.ready) return sendJson(503, { error: t("账本尚未就绪") }, cors);
        try {
          const { api, ui } = parseFilter(q);
          const prompt = await buildCopyPacket({ magpie, ledger: activeLedger, api, ui, win: windowOf(ui) });
          return sendJson(200, { prompt }, cors);
        } catch (e) {
          return sendJson(500, { error: safeErrorMessage(e) }, cors);
        }
      }

      if (fmt === "ai-stop") {
        const thread = aiStore.get(q.get("thread"));
        if (thread?.running) thread.ac?.abort();
        return sendJson(200, { ok: true }, cors);
      }

      if (fmt === "ai-delete") {
        const removed = aiStore.remove(q.get("thread"));
        return sendJson(200, { ok: removed, threads: aiStore.list() }, cors);
      }

      if (fmt === "ai-action") {
        try {
          const result = await resolveAction({
            magpie,
            store: aiStore,
            threadId: q.get("thread") || "",
            actionId: q.get("actionId") || "",
            approve: q.get("approve") === "1",
            bin: magpieBin,
          });
          return sendJson(200, { ...result, threads: aiStore.list() }, cors);
        } catch (e) {
          return sendJson(400, { error: safeErrorMessage(e) }, cors);
        }
      }
      if (fmt === "ai-batch-action") {
        try {
          const result = await resolveBatchActions({
            magpie,
            store: aiStore,
            threadId: q.get("thread") || "",
            approve: q.get("approve") === "1",
            bin: magpieBin,
          });
          return sendJson(200, { ...result, threads: aiStore.list() }, cors);
        } catch (e) {
          return sendJson(400, { error: safeErrorMessage(e) }, cors);
        }
      }

      const buildServerViewport = async (v: ViewId, params: URLSearchParams): Promise<string> => {
        if (v === "ai") return "";
        try {
          const built = await build(magpie, activeLedger, v, params, aiStore, {
            canWrite: canWrite(),
            aiModel: currentAiModel,
          });
          return buildViewportContext({ view: v, ...built }).summary;
        } catch {
          return "";
        }
      };

      // AI turn streamed as SSE; GET or POST with a JSON body, 15 s heartbeat.
      if (fmt === "ai-chat") {
        let body: Record<string, unknown> = {};
        if (req.method === "POST") {
          try {
            body = await readJsonBody(req);
          } catch (e) {
            return sendJson(400, { error: safeErrorMessage(e) }, cors);
          }
        }
        const { ui } = parseFilter(q);
        const ask = str(body.ask ?? q.get("ask")).trim();
        const model = str(body.am ?? q.get("am")).trim() || currentAiModel;
        const threadId = str(body.thread ?? q.get("thread")).trim();
        const hasScope = hasScopeFilter(q, ui);
        let viewport = str(body.viewport).trim();
        const coViewRaw = str(body.coView ?? q.get("coView")).trim();
        const shareVision = body.shareVision !== false && q.get("shareVision") !== "0";
        if (
          !viewport &&
          shareVision &&
          coViewRaw &&
          coViewRaw !== "ai" &&
          (VIEW_IDS as readonly string[]).includes(coViewRaw)
        ) {
          viewport = await buildServerViewport(coViewRaw as ViewId, q);
        }
        const store = aiStore;
        const thread = startAgentTurn({
          magpie,
          ledger: activeLedger,
          store,
          threadId,
          userText: ask,
          model,
          scope: hasScope ? ui : null,
          scopeLabel: hasScope ? scopeText(ui) : "",
          canWrite: canWrite(),
          bin: magpieBin,
          viewport,
        });
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-store",
          Connection: "keep-alive",
          "Referrer-Policy": "no-referrer",
          "Content-Security-Policy": policy,
          ...cors,
        });
        const emit = (event: string, data: unknown): void => {
          if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        };
        const ping = setInterval(() => {
          if (!res.writableEnded) res.write(": ping\n\n");
        }, 15000);
        ping.unref?.();
        const cleanup = (): void => {
          clearInterval(ping);
          thread.listeners.delete(onEvent);
        };
        const onEvent: AiListener = (event, data) => {
          emit(event, data);
          if (event === "done") {
            cleanup();
            if (!res.writableEnded) res.end();
          }
        };
        emit("thread", { thread: store.serialize(thread) });
        thread.listeners.add(onEvent);
        res.on("close", cleanup);
        if (!thread.running) {
          emit("done", { thread: store.serialize(thread), threads: store.list() });
          cleanup();
          if (!res.writableEnded) res.end();
        }
        return;
      }

      const isJson = fmt === "json";

      // AI actions as plain navigations with 303 redirects (Cloudflare Access / magpie Web sandboxed iframe).
      // Supported both on view=ai and in-place on any data view with coai=1 so floating co-viewing never jumps away.
      if (!isJson && (q.get("view") === "ai" || q.get("coai") === "1")) {
        const runAsk = q.get("run") === "1" && (q.get("ask") || "").trim();
        const hasNavMutation =
          runAsk ||
          q.get("stop") === "1" ||
          Boolean(q.get("delThread")) ||
          Boolean(q.get("doAction")) ||
          Boolean(q.get("batchAction"));
        if (hasNavMutation && !sameToken(q.get("token") || "", apiToken)) {
          const back = new URLSearchParams(q);
          for (const k of [
            "run",
            "ask",
            "stop",
            "delThread",
            "doAction",
            "batchAction",
            "approve",
            "token",
            "shareVision",
          ]) {
            back.delete(k);
          }
          const isDark = q.get("theme") === "dark";
          const bg = isDark ? "#161619" : "#f7f7f9";
          const fg = isDark ? "#f4f4f5" : "#18181b";
          const href = `?${back.toString()}`.replace(/"/g, "&quot;").replace(/</g, "&lt;");
          return send(
            403,
            "text/html; charset=utf-8",
            `<!doctype html><html lang="${localeTag()}"><head><meta charset="utf-8"><title>${t("会话已更新")}</title></head><body style="margin:0;padding:36px 24px;background:${bg};color:${fg};font:14px/1.6 system-ui,sans-serif"><p style="margin:0 0 12px">${t("插件服务已更新，当前页面会话令牌已过期。")}</p><a href="${href}" style="color:#3b82f6;text-decoration:none">${t("返回并刷新洞察")}</a></body></html>`,
          );
        }
        if (runAsk) {
          const { ui } = parseFilter(q);
          const hasScope = hasScopeFilter(q, ui);
          const navReqView = q.get("view") || "";
          const navView: ViewId = (VIEW_IDS as readonly string[]).includes(navReqView)
            ? (navReqView as ViewId)
            : "overview";
          const viewport =
            navView !== "ai" && q.get("shareVision") !== "0" ? await buildServerViewport(navView, q) : "";
          const thread = startAgentTurn({
            magpie,
            ledger: activeLedger,
            store: aiStore,
            threadId: q.get("thread") || "",
            userText: q.get("ask") || "",
            model: (q.get("am") || "").trim() || currentAiModel,
            scope: hasScope ? ui : null,
            scopeLabel: hasScope ? scopeText(ui) : "",
            canWrite: canWrite(),
            bin: magpieBin,
            viewport,
          });
          q.delete("run");
          q.delete("ask");
          q.delete("token");
          q.delete("shareVision");
          q.set("thread", thread.id);
          return redirect(q);
        }
        if (q.get("stop") === "1") {
          const thread = aiStore.get(q.get("thread"));
          if (thread?.running) thread.ac?.abort();
          q.delete("stop");
          q.delete("token");
          return redirect(q);
        }
        const delId = q.get("delThread");
        if (delId) {
          aiStore.remove(delId);
          if (q.get("thread") === delId) q.delete("thread");
          q.delete("delThread");
          q.delete("token");
          return redirect(q);
        }
        if (q.get("doAction")) {
          try {
            await resolveAction({
              magpie,
              store: aiStore,
              threadId: q.get("thread") || "",
              actionId: q.get("doAction") || "",
              approve: q.get("approve") === "1",
              bin: magpieBin,
            });
          } catch {
            /* the page shows the action's state on the next load */
          }
          q.delete("doAction");
          q.delete("approve");
          q.delete("token");
          return redirect(q);
        }
        if (q.get("batchAction")) {
          try {
            await resolveBatchActions({
              magpie,
              store: aiStore,
              threadId: q.get("thread") || "",
              approve: q.get("batchAction") === "approve",
              bin: magpieBin,
            });
          } catch {
            /* the page shows the actions' state on the next load */
          }
          q.delete("batchAction");
          q.delete("token");
          return redirect(q);
        }
      }

      // Refresh: drop magpie's response cache and read the ledger's increment now. A page load is
      // redirected without `sync`; JSON returns the new data directly. Only honored with the token,
      // so cross-site requests cannot keep clearing the cache.
      if (q.has("sync")) {
        if (sameToken(q.get("token") || "", apiToken)) {
          magpie.clear();
          viewCache.clear();
          await Promise.race([activeLedger.poll(), new Promise((r) => setTimeout(r, 5000))]);
        }
        if (!isJson) {
          q.delete("sync");
          q.delete("token");
          return redirect(q);
        }
      }
      const requested = q.get("view") || "";
      const view: ViewId = (VIEW_IDS as readonly string[]).includes(requested) ? (requested as ViewId) : "overview";
      const base: Record<string, unknown> = {
        view,
        source: sourceLabel(),
        hasAdmin: magpie.hasAdmin,
        settings: settingsView(),
        at: new Date().toLocaleTimeString(localeTag(), { hour12: false }),
      };
      if (!isJson) base.token = apiToken;
      const omitLists = isJson && activeLedger.ready && q.get("lv") === String(activeLedger.version);
      const cacheable = view !== "ai" && !(view === "requests" && q.get("mode") === "live") && !q.has("sync");
      const cacheKey = cacheable ? viewCacheKey(view, q) : "";
      const loadBuilt = async (): Promise<Awaited<ReturnType<typeof build>>> => {
        if (cacheable) {
          const hit = viewCache.get(cacheKey);
          if (
            hit &&
            hit.ledger === activeLedger &&
            hit.version === activeLedger.version &&
            Date.now() - hit.at < VIEW_CACHE_TTL_MS
          ) {
            if (omitLists) {
              const { lists: _ignored, ...rest } = hit.built;
              return rest;
            }
            return hit.built.lists ? hit.built : { ...hit.built, lists: filterOptions(activeLedger) };
          }
        }
        const fresh = await build(magpie, activeLedger, view, q, aiStore, {
          omitLists,
          canWrite: canWrite(),
          aiModel: currentAiModel,
        });
        if (cacheable && activeLedger.ready) {
          setViewCache(cacheKey, {
            at: Date.now(),
            ledger: activeLedger,
            version: activeLedger.version,
            built: fresh,
          });
        }
        return fresh;
      };
      let state: Record<string, unknown>;
      try {
        const [built, models] = await Promise.all([
          loadBuilt(),
          magpie.models ? magpie.models().catch(() => [] as string[]) : Promise.resolve([] as string[]),
        ]);
        const threads = aiStore.list();
        const aiMeta = {
          model: pickDefaultModel(models, currentAiModel),
          models,
          threads,
        };
        const runningMeta = view !== "ai" ? threads.find((x) => x.running) : null;
        const coAi =
          view !== "ai"
            ? (q.get("coai") === "1" ? aiStore.get(q.get("thread")) : null) ||
              (runningMeta ? aiStore.get(runningMeta.id) : null)
            : null;
        state = {
          ...base,
          aiMeta,
          ...(coAi ? { coAiThread: aiStore.serialize(coAi) } : {}),
          ...built,
        };
      } catch (e) {
        const status = e && typeof e === "object" && "status" in e && typeof e.status === "number" ? e.status : 0;
        state = { ...base, error: safeErrorMessage(e), status };
      }
      if (isJson) {
        return send(200, "application/json; charset=utf-8", req.method === "HEAD" ? "" : JSON.stringify(state), cors);
      }
      const store = aiStore;
      // Stream running turns only on the full AI page or when the floating dock is explicitly open (coai=1);
      // normal data views always flush a complete closed HTML document immediately (avoids Cloudflare HTML Rewriter buffering).
      let activeThread: { id: string; running?: boolean } | null | undefined = null;
      if (view === "ai") activeThread = (state.data as AiViewData | undefined)?.activeThread;
      else if (q.get("coai") === "1") {
        activeThread = (state.coAiThread as { id: string; running: boolean } | undefined) || null;
      }
      const runningThread: AiThread | null =
        req.method === "GET" && activeThread?.running ? store.get(activeThread.id) : null;
      if (runningThread?.running) {
        state.aiStreaming = true;
        const html = renderPage(state, baseCss(q.get("bc")), q.get("theme") || "", tokenCss(q.get("tk")));
        const splitAt = html.lastIndexOf("</body>");
        const headHtml = splitAt >= 0 ? html.slice(0, splitAt) : html;
        const tailHtml = splitAt >= 0 ? html.slice(splitAt) : "</body></html>";
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store, no-transform",
          "X-Accel-Buffering": "no",
          "Referrer-Policy": "no-referrer",
          "Content-Security-Policy": policy,
        });
        // The 2 KB padding comment makes reverse proxies flush the first screen at once; events then
        // follow on the same response as <script> chunks.
        res.write(`${headHtml}\n<!-- ${" ".repeat(2048)} -->\n`);
        const safeJson = (v: unknown): string => JSON.stringify(v).replace(/</g, "\\u003c");
        const pushEv = (event: string, data: unknown): void => {
          if (!res.writableEnded)
            res.write(`<script>window.__aiEv&&window.__aiEv(${safeJson(event)},${safeJson(data)});</script>\n`);
        };
        const ping = setInterval(() => {
          if (!res.writableEnded) res.write("<!-- ping -->\n");
        }, 15000);
        ping.unref?.();
        const finish = (): void => {
          clearInterval(ping);
          runningThread.listeners.delete(onEvent);
          if (!res.writableEnded) res.end(tailHtml);
        };
        const onEvent: AiListener = (event, data) => {
          pushEv(event, data);
          if (event === "done") finish();
        };
        runningThread.listeners.add(onEvent);
        res.on("close", () => {
          clearInterval(ping);
          runningThread.listeners.delete(onEvent);
        });
        if (!runningThread.running) {
          pushEv("done", { thread: store.serialize(runningThread), threads: store.list() });
          finish();
        }
        return;
      }
      send(
        200,
        "text/html; charset=utf-8",
        req.method === "HEAD"
          ? ""
          : renderPage(state, baseCss(q.get("bc")), q.get("theme") || "", tokenCss(q.get("tk"))),
      );
    } catch (err) {
      console.error(`[magpie-stats] request error: ${safeErrorMessage(err, String(err))}`);
      send(500, "text/plain; charset=utf-8", "internal error");
    }
  };
  return http.createServer((req, res) => {
    void withLang(requestLang(req), () => handle(req, res));
  });
}
