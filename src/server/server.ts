// The local service the plugin page navigates to. Every operation lives in ops.ts; two adapters
// expose them:
// - fetch: `?format=…` answers JSON, or SSE while an AI turn runs, guarded by the page's token.
//   Used from the desktop window and wherever the sandboxed page (origin "null") can fetch. An
//   operation that changes the configuration is a POST with the token in its body (WRITE_FORMATS).
// - navigation: plain page loads with the operation in the query (`run=1&ask=…`, `stop=1`, `sync`…),
//   answered with a 303 redirect to the page. Behind an authenticating proxy such as Cloudflare
//   Access the sandboxed page's fetches carry no cookie, so the page navigates instead, and a page
//   whose AI turn is running gets the turn streamed into its HTML.
// The navigation parameter names are kept as they are, so a page from an earlier build still works
// after the host restarts the service.
import crypto from "node:crypto";
import type http from "node:http";
import { createServer as createHttpServer } from "node:http";
import { promisify } from "node:util";
import zlib from "node:zlib";
import { AI_IMAGE_MAX_BYTES, AI_IMAGE_MAX_COUNT } from "../shared/aiImages.ts";
import { CARD_MUSIC, DIAGRAMS, TOKEN_FIELD, WRITE_FORMATS } from "../shared/constants.ts";
import { localeTag, t } from "../shared/i18n.ts";
import { resolveView } from "../shared/params.ts";
import type { ConfigValues } from "../shared/types.ts";
import { AiStore, MAX_THREADS } from "./ai/index.ts";
import type { AnalysisTabStore } from "./analysisTabs.ts";
import type { ConfigStore } from "./config.ts";
import type { FingerprintChecks } from "./fingerprint/checks.ts";
import { followTurn, scriptWriter, sseWriter } from "./follow.ts";
import { requestLang, withLang } from "./lang.ts";
import type { LastSeen } from "./lastSeen.ts";
import type { Ledger } from "./ledger.ts";
import type { Magpie } from "./magpie.ts";
import type { OpName, Ops, UrlChangeResult } from "./ops.ts";
import { createOps } from "./ops.ts";
import type { Encoding } from "./page.ts";
import { builtFile, pageScript, pageScriptBytes, policyFor, renderPageFor } from "./page.ts";
import type { Review } from "./review.ts";
import type { SessionSources } from "./sessions.ts";
import { findMagpieBin } from "./tools/index.ts";
import { safeErrorMessage } from "./util.ts";

export { baseCss, renderPage, tokenCss } from "./page.ts";

/** Compares digests: timingSafeEqual needs inputs of one byte length, which a query value need not have. */
export function sameToken(a: string, b: string): boolean {
  if (!a || !b) return false;
  const digest = (s: string): Buffer => crypto.createHash("sha256").update(s).digest();
  return crypto.timingSafeEqual(digest(a), digest(b));
}

/** The encoding of an answer to a request that takes `acceptEncoding`: brotli, else gzip, else none. */
export function pickEncoding(acceptEncoding: string): Encoding {
  const taken = new Set<string>();
  for (const item of acceptEncoding.toLowerCase().split(",")) {
    const [name, ...params] = item.split(";").map((s) => s.trim());
    const q = params.find((p) => p.startsWith("q="));
    if (!q || Number(q.slice(2)) > 0) taken.add(name);
  }
  if (taken.has("br")) return "br";
  return taken.has("gzip") ? "gzip" : "";
}

function compress(body: string, enc: Encoding, done: (err: Error | null, out: Buffer) => void): void {
  if (enc === "br") {
    // Quality 5 takes about as long as gzip's level 4 on a page and comes out a tenth smaller.
    const params = { [zlib.constants.BROTLI_PARAM_QUALITY]: 5, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: body.length };
    zlib.brotliCompress(body, { params }, done);
  } else {
    zlib.gzip(body, { level: 4 }, done);
  }
}

/** The bundle that draws diagrams, packed once. */
let diagramsZipped: Promise<Buffer> | null = null;

const SCRIPT_PATH = /^\/ui\.[0-9a-f]+\.js$/;

/** An AI message's body: its images in base64 (AI_IMAGE_MAX_COUNT of AI_IMAGE_MAX_BYTES at most), text and snapshot. */
const AI_CHAT_BODY_MAX = AI_IMAGE_MAX_COUNT * Math.ceil(AI_IMAGE_MAX_BYTES / 3) * 4 + 256 * 1024;

function readJsonBody(req: http.IncomingMessage, limitBytes = 65536): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    // Stream events run outside the request's language context, so the messages are made here.
    const tooLarge = t("Request body too large");
    const badJson = t("Invalid JSON request body");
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

/** `format` of a fetch request → operation. A POST to `settings` saves, or tests with `action: "test"`. */
const FETCH_OPS: Record<string, OpName> = {
  json: "view",
  "ai-chat": "ask",
  "ai-image": "image",
  "ai-stop": "stop",
  "ai-continue": "continue",
  "ai-compact": "compact",
  "ai-delete": "delete",
  "ai-restore": "restore",
  "ai-action": "action",
  "ai-batch-action": "batch",
  "ai-undo": "undo",
  "ai-key": "key",
  "ai-spend": "spend",
  "ai-outcome": "outcome",
  "ai-packet": "packet",
  "export-table": "export",
  session: "session",
  "session-questions": "questions",
  "session-agents": "agents",
  "session-overview": "overview",
  "session-mark": "mark",
  "sessions-live": "live",
  "filter-values": "values",
  "cache-loss": "losses",
  "local-picture": "picture",
  "session-picture": "sessionPicture",
  "report-card": "card",
  "card-words": "words",
  "card-art": "art",
  "request-content": "content",
  "request-route": "route",
  "ai-dashboard": "dashboard",
  settings: "settings",
  resolve: "resolve",
  review: "review",
  "analysis-tab": "tab",
  "model-checks": "checks",
  "model-check": "check",
  ping: "ping",
  version: "version",
};
const POST_FORMATS = new Set(["ai-chat", ...WRITE_FORMATS]);

interface NavOp {
  /** AI operations apply only on the AI view or with the dock open (`coai=1`): `stop` is also a filter. */
  ai: boolean;
  /** Without a valid token the operation is skipped instead of refused. */
  harmless?: boolean;
  /** Query parameters that make up the operation; the redirect leaves them out. */
  params: string[];
  when(q: URLSearchParams): boolean;
  /** Runs the operation; may change other parameters of the page the redirect loads. */
  run(ops: Ops, q: URLSearchParams): Promise<void>;
}

const NAV_OPS: NavOp[] = [
  {
    ai: true,
    params: ["run", "ask", "ae", "shareVision"],
    when: (q) => q.get("run") === "1" && Boolean((q.get("ask") || "").trim()),
    run: async (ops, q) => {
      const result = await ops.table.ask({ q, body: { coView: resolveView(q) } });
      if ("follow" in result) q.set("thread", result.follow.id);
    },
  },
  {
    ai: true,
    params: ["stop"],
    when: (q) => q.get("stop") === "1",
    run: async (ops, q) => {
      await ops.table.stop({ q });
    },
  },
  {
    ai: true,
    params: ["continue", "ae"],
    when: (q) => q.get("continue") === "1",
    // A refusal leaves the thread as it was on the page the redirect loads.
    run: async (ops, q) => {
      await ops.table.continue({ q });
    },
  },
  {
    ai: true,
    params: ["compact"],
    when: (q) => q.get("compact") === "1",
    // A refusal leaves the thread as it was on the page the redirect loads.
    run: async (ops, q) => {
      await ops.table.compact({ q });
    },
  },
  {
    ai: true,
    params: ["delThread"],
    when: (q) => Boolean(q.get("delThread")),
    run: async (ops, q) => {
      const id = q.get("delThread");
      await ops.table.delete({ q, body: { thread: id } });
      if (q.get("thread") === id) q.delete("thread");
    },
  },
  {
    ai: true,
    params: ["doAction", "approve"],
    when: (q) => Boolean(q.get("doAction")),
    // A failed action shows its state on the page the redirect loads.
    run: async (ops, q) => {
      await ops.table.action({ q, body: { actionId: q.get("doAction") } });
    },
  },
  {
    ai: true,
    params: ["batchAction"],
    when: (q) => Boolean(q.get("batchAction")),
    run: async (ops, q) => {
      await ops.table.batch({ q, body: { approve: q.get("batchAction") === "approve" ? "1" : "0" } });
    },
  },
  {
    ai: true,
    params: ["undoAction"],
    when: (q) => Boolean(q.get("undoAction")),
    // A refusal shows as the card's state on the page the redirect loads.
    run: async (ops, q) => {
      await ops.table.undo({ q, body: { actionId: q.get("undoAction") } });
    },
  },
  {
    ai: false,
    params: ["resolve", "sig", "undo"],
    when: (q) => Boolean(q.get("resolve")),
    run: async (ops, q) => {
      await ops.table.resolve({ q, body: { id: q.get("resolve") } });
    },
  },
  {
    ai: false,
    params: ["tabId", "tabName", "tabQ", "tabDrop"],
    when: (q) => q.has("tabName") || q.has("tabDrop"),
    run: async (ops, q) => {
      await ops.table.tab({ q });
    },
  },
  {
    ai: false,
    params: ["review"],
    when: (q) => q.get("review") === "now",
    run: async (ops, q) => {
      await ops.table.review({ q });
    },
  },
  {
    ai: false,
    params: [
      "checkAct",
      "checkId",
      "checkRun",
      "checkBy",
      "checkTargets",
      "checkEfforts",
      "checkSpeeds",
      "checkRounds",
      "checkParallel",
      "checkVia",
      "checkClient",
      "checkPath",
    ],
    when: (q) => q.has("checkAct"),
    run: async (ops, q) => {
      await ops.table.check({ q });
    },
  },
  {
    ai: false,
    harmless: true,
    params: ["sync"],
    when: (q) => q.has("sync"),
    run: async (ops, q) => {
      await ops.table.sync({ q });
    },
  },
];

/** Answer to a navigation operation with a token this service did not issue. */
function staleSessionPage(q: URLSearchParams): string {
  const back = new URLSearchParams(q);
  for (const k of ["token", ...NAV_OPS.flatMap((n) => n.params)]) back.delete(k);
  const isDark = q.get("theme") === "dark";
  const bg = isDark ? "#161619" : "#f7f7f9";
  const fg = isDark ? "#f4f4f5" : "#18181b";
  const href = `?${back.toString()}`.replace(/"/g, "&quot;").replace(/</g, "&lt;");
  return `<!doctype html><html lang="${localeTag()}"><head><meta charset="utf-8"><title>${t("Session updated")}</title></head><body style="margin:0;padding:36px 24px;background:${bg};color:${fg};font:14px/1.6 system-ui,sans-serif"><p style="margin:0 0 12px">${t("The plugin service was updated and the current page session token has expired.")}</p><a href="${href}" style="color:#3b82f6;text-decoration:none">${t("Return and refresh Insights")}</a></body></html>`;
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
  /** Token the page sends with API calls; random per server when absent. */
  apiToken?: string;
  /** Where sessions' conversations are read from, when not magpie's own places. */
  sessions?: Partial<SessionSources>;
  lastSeen?: LastSeen;
  tabs?: AnalysisTabStore;
  review?: Review;
  checks?: FingerprintChecks;
}

export function createServer({
  review,
  checks,
  magpie,
  ledger,
  port,
  source,
  aiModel = "",
  magpieBin = findMagpieBin(),
  aiStore = null,
  aiFile = null,
  configStore = null,
  onUrlChanged = null,
  apiToken = crypto.randomBytes(16).toString("hex"),
  sessions,
  lastSeen,
  tabs,
}: ServerOptions): http.Server {
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  // The page runs in magpie's sandboxed frame (origin "null") or on this service's own address.
  // Other sites are refused, so a page open in the user's browser cannot call the service.
  const allowedOrigins = new Set(["null", `http://127.0.0.1:${port}`, `http://localhost:${port}`]);
  // Headers of every document the service answers with; spread into each response's own headers.
  const documentHeaders = Object.freeze({
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": policyFor(port),
  });
  const ops = createOps({
    magpie,
    ledger,
    source,
    aiModel,
    magpieBin,
    aiStore: aiStore || new AiStore(MAX_THREADS, aiFile),
    configStore,
    onUrlChanged,
    sessions,
    lastSeen,
    tabs,
    review,
    checks,
  });

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const send = (status: number, type: string, body: string, extra: http.OutgoingHttpHeaders = {}): void => {
      if (res.headersSent || res.writableEnded) return;
      const headers: http.OutgoingHttpHeaders = { "Content-Type": type, ...documentHeaders, ...extra };
      const enc = pickEncoding(String(req.headers["accept-encoding"] || ""));
      if (req.method !== "HEAD" && body.length >= 1024 && enc) {
        const prevVary = headers.Vary ? `${headers.Vary}, ` : "";
        headers.Vary = prevVary.toLowerCase().includes("accept-encoding") ? headers.Vary : `${prevVary}Accept-Encoding`;
        headers["Content-Encoding"] = enc;
        compress(body, enc, (err, compressed) => {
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
    const TEXT = "text/plain; charset=utf-8";
    // Without CORS headers the sandboxed page cannot read any answer, so it would take an error
    // status for a request that never arrived.
    let cors: http.OutgoingHttpHeaders = {};

    const fetchAdapter = async (q: URLSearchParams, format: string): Promise<void> => {
      const sendJson = (status: number, body: unknown): void =>
        send(status, "application/json; charset=utf-8", req.method === "HEAD" ? "" : JSON.stringify(body), cors);
      let op = FETCH_OPS[format];
      if (!op) return sendJson(404, { error: "unknown format" });
      // The plugin host's liveness check comes without a token; 503 has it restart the service.
      if (op === "ping" && !q.has("token")) {
        const health = ops.health();
        return sendJson(health.ok ? 200 : 503, health);
      }
      const write = WRITE_FORMATS.includes(format) && (req.method === "POST" || op !== "settings");
      // A page of an earlier build sends its actions as GET; the message asks the reader to reload it.
      if (write && req.method !== "POST") {
        return send(
          405,
          "application/json; charset=utf-8",
          JSON.stringify({ error: t("Page session updated. Refresh the page and try again.") }),
          { ...cors, Allow: "POST" },
        );
      }
      let body: Record<string, unknown> = {};
      if (req.method === "POST") {
        // Only a page that holds the token may send a message with images.
        const images = format === "ai-chat" && sameToken(q.get("token") || "", apiToken);
        try {
          body = await readJsonBody(req, images ? AI_CHAT_BODY_MAX : undefined);
        } catch (e) {
          return sendJson(400, { error: safeErrorMessage(e) });
        }
      }
      const { [TOKEN_FIELD]: bodyToken, ...fields } = body;
      const given = write ? String(bodyToken || "") : q.get("token") || "";
      if (!sameToken(given, apiToken)) {
        return sendJson(403, {
          error: t("Page session updated. Refresh the page and try again."),
          code: "token_expired",
        });
      }
      ops.active();
      body = fields;
      if (op === "settings" && req.method === "POST") op = body.action === "test" ? "test-settings" : "save-settings";
      if (op === "view" && q.has("sync")) await ops.table.sync({ q });
      const result = await ops.table[op]({ q, body });
      if (!("follow" in result)) return sendJson(result.status, result.body);
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        ...documentHeaders,
        Connection: "keep-alive",
        ...cors,
      });
      followTurn(res, ops.store(), result.follow, sseWriter(res), { greet: true });
    };

    const navigationAdapter = async (q: URLSearchParams): Promise<void> => {
      ops.active();
      const aiOpen = q.get("view") === "ai" || q.get("coai") === "1";
      const nav = NAV_OPS.find((n) => (!n.ai || aiOpen) && n.when(q));
      if (nav) {
        if (sameToken(q.get("token") || "", apiToken)) await nav.run(ops, q);
        else if (!nav.harmless) return send(403, "text/html; charset=utf-8", staleSessionPage(q));
        for (const k of ["token", ...nav.params]) q.delete(k);
        return send(303, "text/plain; charset=utf-8", "", { Location: `?${q}` });
      }

      const { body: state, status } = await ops.pageState(q, apiToken);
      const thread = req.method === "GET" ? ops.streamedThread(state, q) : null;
      if (!thread) {
        return send(status, "text/html; charset=utf-8", req.method === "HEAD" ? "" : renderPageFor(state, q));
      }
      state.aiStreaming = true;
      const html = renderPageFor(state, q);
      const splitAt = html.lastIndexOf("</body>");
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        ...documentHeaders,
        "Cache-Control": "no-store, no-transform",
        "X-Accel-Buffering": "no",
      });
      // The 2 KB padding comment makes reverse proxies flush the first screen at once.
      res.write(`${splitAt >= 0 ? html.slice(0, splitAt) : html}\n<!-- ${" ".repeat(2048)} -->\n`);
      const tail = splitAt >= 0 ? html.slice(splitAt) : "</body></html>";
      followTurn(res, ops.store(), thread, scriptWriter(res, tail), { greet: false });
    };

    try {
      const origin = req.headers.origin;
      if (!allowedHosts.has(String(req.headers.host || "").toLowerCase())) return send(421, TEXT, "wrong host");
      if (origin && !allowedOrigins.has(origin)) return send(403, TEXT, "origin not allowed");
      if (origin) {
        cors = {
          "Access-Control-Allow-Origin": origin,
          "Access-Control-Allow-Credentials": "true",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type",
          "Access-Control-Max-Age": "600",
          Vary: "Origin",
        };
      }
      if (req.method === "OPTIONS") return send(204, TEXT, "", cors);
      let url: URL;
      try {
        url = new URL(req.url || "/", "http://localhost");
      } catch {
        return send(400, TEXT, "bad request", cors);
      }
      if (SCRIPT_PATH.test(url.pathname) && (req.method === "GET" || req.method === "HEAD")) {
        // A name of an earlier build is not found: that page then loads with the bundle inline.
        const script = pageScript();
        if (url.pathname !== `/${script.name}`) return send(404, TEXT, "not found", cors);
        const enc = pickEncoding(String(req.headers["accept-encoding"] || ""));
        const etag = `W/"${script.hash}"`;
        const headers: http.OutgoingHttpHeaders = {
          "Content-Type": "text/javascript; charset=utf-8",
          "Cache-Control": "public, max-age=31536000, immutable",
          ETag: etag,
          "X-Content-Type-Options": "nosniff",
          Vary: "Accept-Encoding",
        };
        if (String(req.headers["if-none-match"] || "").includes(etag)) {
          res.writeHead(304, headers);
          res.end();
          return;
        }
        const bytes = pageScriptBytes(enc);
        if (enc) headers["Content-Encoding"] = enc;
        headers["Content-Length"] = bytes.length;
        res.writeHead(200, headers);
        res.end(req.method === "HEAD" ? undefined : bytes);
        return;
      }
      if (url.pathname === `/${CARD_MUSIC}` && (req.method === "GET" || req.method === "HEAD")) {
        const bytes = await builtFile(CARD_MUSIC);
        res.writeHead(200, {
          ...cors,
          "Content-Type": "audio/mpeg",
          "Cache-Control": "public, max-age=31536000, immutable",
          "Content-Length": bytes.length,
          "X-Content-Type-Options": "nosniff",
        });
        res.end(req.method === "HEAD" ? undefined : bytes);
        return;
      }
      if (url.pathname === `/${DIAGRAMS}` && (req.method === "GET" || req.method === "HEAD")) {
        const zipped = pickEncoding(String(req.headers["accept-encoding"] || "")) !== "";
        diagramsZipped ??= builtFile(DIAGRAMS).then((b) => promisify(zlib.gzip)(b));
        const bytes = zipped ? await diagramsZipped : await builtFile(DIAGRAMS);
        res.writeHead(200, {
          ...cors,
          "Content-Type": "text/javascript; charset=utf-8",
          // Its address names the build.
          "Cache-Control": "public, max-age=31536000, immutable",
          ...(zipped ? { "Content-Encoding": "gzip" } : {}),
          "Content-Length": bytes.length,
          "X-Content-Type-Options": "nosniff",
          Vary: "Accept-Encoding",
        });
        res.end(req.method === "HEAD" ? undefined : bytes);
        return;
      }
      if (url.pathname !== "/") return send(404, TEXT, "not found", cors);
      const q = url.searchParams;
      const format = q.get("format");
      if (req.method === "POST" && !(format && POST_FORMATS.has(format)))
        return send(405, TEXT, `POST only for ${[...POST_FORMATS].join(", ")}`, cors);
      if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "POST")
        return send(405, TEXT, "GET/POST only", cors);
      if (format) return await fetchAdapter(q, format);
      return await navigationAdapter(q);
    } catch (err) {
      console.error(`[magpie-insights] request error: ${safeErrorMessage(err, String(err))}`);
      send(500, TEXT, "internal error", cors);
    }
  };
  return createHttpServer((req, res) => {
    void withLang(requestLang(req), () => handle(req, res));
  });
}
