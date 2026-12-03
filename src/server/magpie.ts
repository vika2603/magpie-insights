// Client for magpie's gateway API: /v1/magpie/usage/requests, /v1/magpie/quotas, the
// /v1/magpie/admin/ endpoints that need an admin key, /v1/models and /v1/chat/completions.
import http from "node:http";
import https from "node:https";
import { msg, t } from "../shared/i18n.ts";
import type { AiUsage } from "../shared/types.ts";

export { localDate } from "./util.ts";

/* ------------------------------ Response shapes ------------------------------ */
// Only the fields this plugin reads are declared; magpie may send more.

/** One row of /v1/magpie/usage/requests. */
export interface RawRequestRow {
  t: string;
  route_id?: number | string;
  agent?: string;
  agentName?: string;
  provider?: string;
  providerName?: string;
  providerAccount?: string;
  access?: string;
  callerKeyId?: string;
  callerKeyName?: string;
  model?: string;
  req?: string;
  effort?: string;
  ep?: string;
  session?: string;
  native_session?: string;
  stop?: string;
  in?: number;
  out?: number;
  cache_read?: number;
  cache_write?: number;
  reasoning?: number;
  up_bytes?: number;
  up_parts?: { system?: number; tools?: number } | null;
  cost?: number;
  priced?: boolean;
  status?: number;
  err?: string;
  rejected?: boolean;
  ms?: number;
  ttft_ms?: number;
}

export interface RequestsResponse {
  rows?: RawRequestRow[];
  series?: { time: string }[];
  calls?: number;
  errors?: number;
  canceled?: number;
  retried?: number;
  unpriced?: number;
  /** Number of matching requests; with `retried=1`, the number of retried requests. */
  total?: number;
}

export interface QuotaWindow {
  name?: string;
  used?: number;
  startsAt?: string;
  resetsAt?: string;
  holds?: { since?: string } | null;
}

export interface QuotaEntry {
  provider: string;
  user?: string;
  alias?: string;
  name?: string;
  plan?: string;
  balance?: string;
  windows?: QuotaWindow[];
}

export interface QuotasResponse {
  data?: QuotaEntry[];
}

export interface QuotaHistoryPoint {
  at: string;
  left: number;
  resetsAt?: string;
}

export interface QuotaHistoryEntry {
  provider: string;
  user?: string;
  lines?: { name: string; points?: QuotaHistoryPoint[] }[];
}

export interface QuotasHistoryResponse {
  data?: QuotaHistoryEntry[];
}

/** One account of /v1/magpie/accounts. */
export interface AccountRecord {
  provider?: string;
  id?: string;
  user?: string;
  label?: string;
  pin?: string;
  on?: boolean;
  plan?: string;
}

export interface AccountsResponse {
  data?: AccountRecord[] | null;
}

export interface GatewayKeyLimit {
  period: string;
  cost?: number;
  costLimit?: number | null;
  tokens?: number;
  tokenLimit?: number | null;
  reset?: string | null;
  spent?: boolean;
}

export interface GatewayKeyRecord {
  id: string;
  name: string;
  masked?: string;
  off?: boolean;
  admin?: string;
  models?: string[] | null;
  accounts?: string[] | null;
  maxConcurrency?: number | null;
  spend?: Record<string, { cost?: number } | undefined>;
  used?: GatewayKeyLimit | null;
  usedAll?: GatewayKeyLimit[] | null;
}

export interface GatewayKeysResponse {
  keys?: GatewayKeyRecord[];
  /** Account pin → display name. */
  accountNames?: Record<string, string>;
}

export interface AccountGroup {
  id: string;
  name: string;
  /** Account references of the group's members. */
  accounts?: string[];
}

export interface AccountGroupsResponse {
  groups?: AccountGroup[];
}

/** An account considered by a routing decision. */
export interface TraceCandidate {
  provider?: string;
  id?: string;
  who?: string;
  used?: number | null;
  pace?: number | null;
  usedWindow?: string;
  usedRenews?: string | null;
  held?: boolean;
  heldBy?: string;
}

export interface TracePromptPart {
  kind?: string;
  tokens?: number;
  items?: { name?: string; tokens?: number }[];
}

export interface TraceRoute {
  id?: number;
  time?: string;
  done?: boolean;
  status?: number;
  canceled?: boolean;
  ms?: number;
  callerKey?: string;
  callerKeyName?: string;
  agent?: string;
  model?: string;
  moved?: { to?: string } | null;
  provider?: string;
  folder?: string;
  session?: string;
  estTok?: number;
  error?: string;
  group?: { name?: string } | null;
  order?: TraceCandidate[];
  left?: TraceCandidate[];
  tries?: { id?: string }[];
  prompt?: { tokens?: number; window?: number; turns?: number; parts?: TracePromptPart[] } | null;
}

export interface TraceResponse {
  now?: string;
  /** Account (`provider@user`) → end of its cooldown, ISO time. */
  lifted?: Record<string, string>;
  routes?: TraceRoute[];
}

/* ------------------------------ Chat completions ------------------------------ */

export interface ToolCall {
  id: string;
  type: string;
  function: { name: string; arguments: string };
}

export interface ToolDefinition {
  type: "function";
  function: { name: string; description?: string; parameters?: Record<string, unknown> };
}

export type ChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | { role: "assistant"; content: string; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

export interface ChatStreamOptions {
  model: string;
  messages: ChatMessage[];
  tools?: ToolDefinition[] | null;
  maxTokens?: number;
  signal?: AbortSignal | null;
  onDelta?: (text: string) => void;
}

export interface ChatResult {
  text: string;
  toolCalls: ToolCall[];
  finishReason: string;
  model: string;
  usage: AiUsage | null;
}

/** One server-sent event payload of a streamed chat completion. */
interface ChatChunk {
  model?: string;
  usage?: AiUsage;
  choices?: {
    finish_reason?: string | null;
    delta?: {
      content?: string | null;
      tool_calls?: { index?: number; id?: string; type?: string; function?: { name?: string; arguments?: string } }[];
    };
  }[];
}

/* ------------------------------ Client ------------------------------ */

export interface HttpResult {
  status: number;
  text: string;
}

export type HttpGet = (url: string, headers: Record<string, string>, timeoutMs: number) => Promise<HttpResult>;

const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 16 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 16 });

/**
 * Uses node:http instead of fetch: Node's fetch adds Sec-Fetch-Mode, and magpie's admin endpoints
 * reject requests carrying Origin or Sec-Fetch-* headers as coming from a web page.
 */
function httpGet(url: string, headers: Record<string, string>, timeoutMs: number): Promise<HttpResult> {
  // Socket callbacks may run in another request's language context, so the error is made here.
  const timedOut = new TextError(msg("{url} 超时"), { url });
  return new Promise((resolve, reject) => {
    const isHttps = url.startsWith("https:");
    const req = (isHttps ? https : http).get(
      url,
      { headers, timeout: timeoutMs, agent: isHttps ? httpsAgent : httpAgent },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(timedOut));
    req.on("error", reject);
  });
}

export class ApiError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

type TextParams = Record<string, string | number>;

/**
 * An error whose message is this plugin's interface text in the current language. `text` (marked
 * with msg() where the error is made) and `params` are kept so the ledger, which syncs outside any
 * request, can show the message in the language of the page that reads it.
 */
export class TextError extends Error {
  text: string;
  params: TextParams;
  status: number;

  constructor(text: string, params: TextParams = {}, status = 0) {
    super(t(text, params));
    this.text = text;
    this.params = params;
    this.status = status;
  }
}

function errorMessageOf(body: unknown): string {
  if (!body || typeof body !== "object" || !("error" in body)) return "";
  const err = body.error;
  return err && typeof err === "object" && "message" in err && typeof err.message === "string" ? err.message : "";
}

function ttlFor(path: string): number {
  if (path.startsWith("admin/")) return 30000;
  if (/period=(30d|all)\b/.test(path)) return 300000;
  if (/period=7d/.test(path)) return 120000;
  return 30000;
}

interface CacheEntry {
  at: number;
  value: Promise<unknown>;
  ok: boolean;
  refreshing: boolean;
}

export interface MagpieOptions {
  /** Gateway address; empty for the local gateway (MAGPIE_ADDR of the plugin host). */
  url?: string;
  /**
   * Gateway key. The local usage API needs no key, so it is only sent to admin endpoints: a key
   * restricted to some models or accounts would only see its own requests. A remote magpie needs
   * the key on every endpoint.
   */
  key?: string;
  localAddr?: string;
  get?: HttpGet;
}

export type QueryValue = string | number | boolean | null | undefined;

export class Magpie {
  localAddr: string;
  remote: boolean;
  base: string;
  key: string;
  httpGet: HttpGet;
  cache = new Map<string, CacheEntry>();

  constructor({ url = "", key = "", localAddr = "127.0.0.1:3425", get = httpGet }: MagpieOptions = {}) {
    this.localAddr = localAddr;
    this.remote = Boolean(url);
    this.base = (url || `http://${localAddr}`).replace(/\/+$/, "");
    this.key = key;
    this.httpGet = get;
  }

  /** Changes the gateway address or admin key; clears the cache so the change applies at once. */
  configure({ url, key }: { url?: string; key?: string } = {}): void {
    if (url !== undefined) {
      const clean = String(url || "")
        .trim()
        .replace(/\/+$/, "");
      this.remote = Boolean(clean);
      this.base = clean || `http://${this.localAddr}`;
    }
    if (key !== undefined) {
      this.key = String(key || "").trim();
    }
    this.cache.clear();
  }

  get hasAdmin(): boolean {
    return Boolean(this.key);
  }

  /**
   * After the TTL expires the stale value is returned while a refresh runs in the background, so
   * switching views and pages never waits for magpie. Longer periods get longer TTLs: 30-day totals
   * barely move within minutes.
   */
  get<T>(path: string, { admin = false, ttlMs = ttlFor(path) }: { admin?: boolean; ttlMs?: number } = {}): Promise<T> {
    const hit = this.cache.get(path);
    if (hit) {
      if (!hit.ok || Date.now() - hit.at < ttlMs) return hit.value as Promise<T>;
      if (!hit.refreshing) {
        hit.refreshing = true;
        this.load(path, admin).catch(() => {
          hit.refreshing = false;
        });
      }
      return hit.value as Promise<T>;
    }
    return this.load<T>(path, admin);
  }

  async fetchJson<T>(path: string, admin: boolean): Promise<T> {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (this.key && (admin || this.remote)) headers.Authorization = `Bearer ${this.key}`;
    const { status, text } = await this.httpGet(`${this.base}/v1/magpie/${path}`, headers, 60000);
    let body: unknown = null;
    try {
      body = JSON.parse(text);
    } catch {
      /* reported by status below */
    }
    if (status < 200 || status >= 300)
      throw new ApiError(status, errorMessageOf(body) || text.slice(0, 200) || `HTTP ${status}`);
    if (body === null) throw new TextError(msg("{path} 返回的不是 JSON"), { path }, 502);
    return body as T;
  }

  /** One page of request rows, newest first, at most 500 per page. Not cached; used by the ledger. */
  page(period: string, offset = 0): Promise<RequestsResponse> {
    return this.fetchJson<RequestsResponse>(
      `usage/requests?period=${encodeURIComponent(period)}&limit=500&offset=${offset}`,
      false,
    );
  }

  load<T>(path: string, admin: boolean): Promise<T> {
    const value = this.fetchJson<T>(path, admin);
    const entry: CacheEntry = { at: Date.now(), value, ok: false, refreshing: false };
    // Registered before it settles so concurrent callers share one request; a background refresh
    // replaces the old value only once it succeeds.
    if (!this.cache.get(path)?.ok) this.cache.set(path, entry);
    value.then(
      () => {
        entry.ok = true;
        entry.at = Date.now();
        this.cache.set(path, entry);
        this.prune();
      },
      () => {
        if (this.cache.get(path) === entry) this.cache.delete(path);
      },
    );
    return value;
  }

  prune(): void {
    if (this.cache.size <= 400) return;
    const old = Date.now() - 30 * 60000;
    for (const [k, v] of this.cache) if (v.ok && v.at < old) this.cache.delete(k);
  }

  clear(): void {
    this.cache.clear();
  }

  requests(filter: Record<string, QueryValue>, extra: Record<string, QueryValue> = {}): Promise<RequestsResponse> {
    const q = new URLSearchParams();
    const params: Record<string, QueryValue> = { limit: 0, ...filter, ...extra };
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== "") q.set(k, String(v));
    }
    return this.get<RequestsResponse>(`usage/requests?${q}`);
  }

  quotas(): Promise<QuotasResponse> {
    return this.get("quotas", { ttlMs: 60000 });
  }

  quotasHistory(): Promise<QuotasHistoryResponse> {
    return this.get("quotas/history", { ttlMs: 120000 });
  }

  accounts(): Promise<AccountsResponse> {
    return this.get("accounts", { ttlMs: 60000 });
  }

  trace(): Promise<TraceResponse> {
    return this.get("trace", { ttlMs: 5000 });
  }

  gatewayKeys(): Promise<GatewayKeysResponse> {
    return this.get("admin/gateway-keys", { admin: true });
  }

  accountGroups(): Promise<AccountGroupsResponse> {
    return this.get("admin/account-groups", { admin: true, ttlMs: 300000 });
  }

  /** Models currently offered by the gateway (/v1/models), stale-while-revalidate with 5-minute TTL. */
  models(): Promise<string[]> {
    const key = "__v1_models__";
    const hit = this.cache.get(key);
    if (hit) {
      if (!hit.ok || Date.now() - hit.at < 300000) return hit.value as Promise<string[]>;
      if (!hit.refreshing) {
        hit.refreshing = true;
        this.loadModels(key).catch(() => {
          hit.refreshing = false;
        });
      }
      return hit.value as Promise<string[]>;
    }
    return this.loadModels(key);
  }

  private loadModels(key: string): Promise<string[]> {
    const value = (async (): Promise<string[]> => {
      const headers: Record<string, string> = { Accept: "application/json" };
      if (this.key && this.remote) headers.Authorization = `Bearer ${this.key}`;
      const { status, text } = await this.httpGet(`${this.base}/v1/models`, headers, 15000);
      let body: { data?: { id?: string }[] } | null = null;
      try {
        body = JSON.parse(text);
      } catch {
        /* reported by status below */
      }
      if (status < 200 || status >= 300)
        throw new ApiError(status, errorMessageOf(body) || text.slice(0, 200) || `HTTP ${status}`);
      return (body?.data || []).map((m) => m.id).filter((id): id is string => Boolean(id));
    })();
    const entry: CacheEntry = { at: Date.now(), value, ok: false, refreshing: false };
    if (!this.cache.get(key)?.ok) this.cache.set(key, entry);
    value.then(
      () => {
        entry.ok = true;
        entry.at = Date.now();
        this.cache.set(key, entry);
        this.prune();
      },
      () => {
        if (this.cache.get(key) === entry) this.cache.delete(key);
      },
    );
    return value;
  }

  /** Pre-populates frequently read upstream caches in the background so first view switches never block. */
  warm(): void {
    const tasks: Promise<unknown>[] = [
      this.quotas(),
      this.quotasHistory(),
      this.accounts(),
      this.models(),
      this.requests({ period: "today" }),
    ];
    if (this.hasAdmin) {
      tasks.push(this.gatewayKeys(), this.accountGroups());
    }
    for (const p of tasks) p.catch(() => {});
  }

  /**
   * Streams a completion through magpie's /v1/chat/completions (never with the restricted local
   * admin key), with OpenAI tools / tool_calls. Calls `onDelta` for each text fragment.
   */
  chatStream({
    model,
    messages,
    tools = null,
    maxTokens = 4096,
    signal = null,
    onDelta = () => {},
  }: ChatStreamOptions): Promise<ChatResult> {
    // Socket and abort callbacks may run in another request's language context.
    const timedOut = new Error(t("AI 响应超时"));
    const stoppedText = t("已停止");
    return new Promise((resolve, reject) => {
      const reqBody: Record<string, unknown> = {
        model,
        stream: true,
        stream_options: { include_usage: true },
        max_tokens: maxTokens,
        messages,
      };
      if (tools?.length) reqBody.tools = tools;
      const payload = JSON.stringify(reqBody);
      const headers: Record<string, string | number> = {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload),
        Accept: "text/event-stream",
        "User-Agent": "magpie-stats-plugin",
      };
      if (this.key && this.remote) headers.Authorization = `Bearer ${this.key}`;
      const target = `${this.base}/v1/chat/completions`;
      const mod = target.startsWith("https:") ? https : http;
      let done = false;
      const finish = (err: Error | null, val?: ChatResult) => {
        if (done) return;
        done = true;
        if (err) reject(err);
        else resolve(val as ChatResult);
      };
      const req = mod.request(target, { method: "POST", headers, timeout: 180000 }, (res) => {
        const code = res.statusCode ?? 0;
        if (code < 200 || code >= 300) {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            let detail = raw.slice(0, 240);
            try {
              detail = errorMessageOf(JSON.parse(raw)) || detail;
            } catch {
              /* keep the raw text */
            }
            finish(new ApiError(code, detail || `HTTP ${code}`));
          });
          return;
        }
        let buf = "";
        let text = "";
        let usedModel = model;
        let usage: AiUsage | null = null;
        let finishReason = "";
        const tcMap = new Map<number, ToolCall>();
        const processLine = (rawLine: string) => {
          const line = rawLine.trim();
          if (!line.startsWith("data:")) return;
          const data = line.slice(5).trim();
          if (!data || data === "[DONE]") return;
          try {
            applyChunk(JSON.parse(data));
          } catch {
            /* heartbeat or other non-JSON line */
          }
        };
        const applyChunk = (ev: ChatChunk) => {
          if (ev.model) usedModel = ev.model;
          if (ev.usage) usage = ev.usage;
          const ch = ev.choices?.[0];
          if (ch?.finish_reason) finishReason = ch.finish_reason;
          const delta = ch?.delta;
          if (delta?.content) {
            text += delta.content;
            onDelta(delta.content);
          }
          if (Array.isArray(delta?.tool_calls)) {
            for (const tc of delta.tool_calls) {
              const i = tc.index ?? 0;
              let cur = tcMap.get(i);
              if (!cur) {
                cur = { id: "", type: "function", function: { name: "", arguments: "" } };
                tcMap.set(i, cur);
              }
              if (tc.id) cur.id = tc.id;
              if (tc.type) cur.type = tc.type;
              const name = tc.function?.name;
              // Some providers resend the full name in later chunks instead of an increment.
              if (name) {
                if (!cur.function.name) cur.function.name = name;
                else if (name.startsWith(cur.function.name)) cur.function.name = name;
                else if (cur.function.name !== name) cur.function.name += name;
              }
              if (tc.function?.arguments) cur.function.arguments += tc.function.arguments;
            }
          }
        };
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          buf += chunk;
          let idx: number;
          while ((idx = buf.indexOf("\n")) >= 0) {
            processLine(buf.slice(0, idx));
            buf = buf.slice(idx + 1);
          }
        });
        res.on("end", () => {
          // The last event may arrive without a trailing newline.
          if (buf.trim()) processLine(buf);
          buf = "";
          const toolCalls = [...tcMap.entries()]
            .sort((a, b) => a[0] - b[0])
            .map(([, v]) => v)
            .filter((v) => v.function.name);
          finish(null, { text, toolCalls, finishReason, model: usedModel, usage });
        });
        res.on("error", (e) => finish(e));
      });
      req.on("timeout", () => req.destroy(timedOut));
      req.on("error", (e) => finish(e));
      if (signal) {
        if (signal.aborted) {
          req.destroy(new Error(stoppedText));
          return;
        }
        signal.addEventListener("abort", () => req.destroy(new Error(stoppedText)), { once: true });
      }
      req.end(payload);
    });
  }
}
