// Client for magpie's gateway API: /v1/magpie/usage/requests, /v1/magpie/quotas, the
// /v1/magpie/admin/ endpoints that need an admin key, /v1/models and /v1/chat/completions.
import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";
import { MAGPIE_LOCAL_ADDR } from "../shared/constants.ts";
import type { AccountToCheck } from "../shared/fingerprint.ts";
import { msg, t } from "../shared/i18n.ts";
import { debugFallback } from "./util.ts";

/* ------------------------------ Response shapes ------------------------------ */
// Only the fields this plugin reads are declared; magpie may send more.

/** One row of /v1/magpie/usage/requests. */
export interface RawRequestRow {
  t: string;
  route_id?: number | string;
  /** The id of the answer, as its agent was given it. */
  response_id?: string;
  agent?: string;
  agentName?: string;
  provider?: string;
  providerName?: string;
  providerAccount?: string;
  /** Fingerprint and name of the upstream API key that served the try. */
  providerKeyId?: string;
  providerKeyName?: string;
  access?: string;
  callerKeyId?: string;
  callerKeyName?: string;
  model?: string;
  /** The model the reply named, and whether magpie takes it for another than `model` (usage.Swapped). */
  served?: string;
  swapped?: boolean;
  req?: string;
  effort?: string;
  ep?: string;
  session?: string;
  native_session?: string;
  subagent?: string;
  /** What the agent made the call for when it is not a conversation turn (review, compact …). */
  kind?: string;
  tier_served?: string;
  /** "" for the gateway's own calls; "log" for calls read from agent session files, "reported", "probe" … */
  source?: string;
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
  err_type?: string;
  rejected?: boolean;
  /** The agent canceled the request before it was answered (usage.Record.Canceled); omitted when false. */
  canceled?: boolean;
  /** A failed try that handed its request on to the next try; the request's outcome is a later row. */
  handed_on?: boolean;
  /** Tries made at the request this row ends, when more than one. */
  tries?: number;
  ms?: number;
  ttft_ms?: number;
  /** Its first text and the first sign of its reasoning, and how long its answer's content took to come. */
  first_text_ms?: number;
  first_reasoning_ms?: number;
  flow_ms?: number;
  queued_ms?: number;
}

/**
 * One point of a page's chart. `time` is RFC 3339 in magpie's day zone: its time zone moved back by
 * its day start. `label` is the wall-clock hour ("09") in an hourly series.
 */
export interface SeriesPoint {
  time: string;
  label?: string;
  /**
   * The point's totals (magpie's usage.Totals) over its rows but the rejected ones and magpie's own
   * calls: requests (rows not handed on), of them the canceled and, apart from those, the failed
   * ones, tokens of every try, and the cost of the priced ones.
   */
  calls?: number;
  errors?: number;
  canceled?: number;
  input?: number;
  output?: number;
  cache_read?: number;
  cache_write?: number;
  cost?: number;
}

/** The totals of a page or of a point of its series. */
export type PageTotals = Omit<SeriesPoint, "time" | "label">;

/**
 * A page of /v1/magpie/usage/requests: the period it read, which magpie gives back as asked when it
 * knows it, and up to `limit` of its rows. `series` is by hour for one day or a range with minute
 * ends of up to 48 hours, by day for a range of up to 60 days, and by week beyond.
 */
export interface RequestsResponse {
  period?: string;
  /** How many rows the period has, counted in the totals or not. */
  total?: number;
  rows?: RawRequestRow[];
  series?: SeriesPoint[];
  /** The totals of the whole period, as SeriesPoint's. */
  calls?: number;
  errors?: number;
  canceled?: number;
  input?: number;
  output?: number;
  cache_read?: number;
  cache_write?: number;
  cost?: number;
}

export interface QuotaWindow {
  name?: string;
  used?: number;
  resetsAt?: string;
  /** No cap; `used` means nothing. */
  unlimited?: boolean;
  /** Using it up does not stop the account (extra credits beside the main allowance). */
  aside?: boolean;
  /** The window is its `display` text alone; `used` is no reading. */
  text?: boolean;
  display?: string;
  /** An allowance apart from the account's own, and the shared pool the window draws on. */
  lane?: string;
  pool?: string;
  /** Count used of `limit`, in `unit`, when the vendor counts the window so. */
  amount?: number;
  limit?: number;
  unit?: string;
  /** When the soonest credits batch expires apart from the reset, and how much of it, in `unit`. */
  runsOutAt?: string;
  runsOut?: number;
  /**
   * magpie's reckoning of the whole window, from what it routed over the share used: tokens of input and output, and
   * their cost at API prices. `since` is the window's start; with `prevAt` the figures are the window's before this one.
   */
  holds?: { since?: string; prevAt?: string; tokens?: number; cost?: number; priced?: boolean; used?: number } | null;
  /** Why there is no such reckoning, as one of magpie's codes. */
  holdsWhy?: string;
}

export interface QuotaEntry {
  provider: string;
  /** subscription, plan (bought with a key) or balance (a key's money). */
  kind?: string;
  user?: string;
  alias?: string;
  name?: string;
  plan?: string;
  balance?: string;
  windows?: QuotaWindow[];
  /** When the windows were read; `asOf` is set when the reading is a kept one instead of a new one. */
  readAt?: string;
  asOf?: string;
  /** End of the plan's paid time; `renew` is "auto", "off" or empty when unknown. */
  until?: string;
  renew?: string;
  /** Rate-limit reset credits the account holds, each with its expiry. */
  resets?: { count?: number; until?: string; each?: { until?: string }[] } | null;
  /** The last few resets magpie used on a Codex account: `why` is "hand", "week" or "expiring". */
  resetsUsed?: { at?: string; why?: string }[] | null;
  /** Name of the remote magpie the account belongs to; empty for this computer's own. */
  from?: string;
  lastServedAt?: string;
}

export interface QuotasResponse {
  data?: QuotaEntry[];
}

/** One reading of a window; `start` and `resetsAt` bound the cycle it was read in. */
export interface QuotaHistoryPoint {
  at: string;
  left: number;
  start?: string;
  resetsAt?: string;
}

/** The readings of one quota window. */
export interface QuotaHistoryLine {
  name: string;
  points?: QuotaHistoryPoint[];
}

export interface QuotaHistoryEntry {
  provider: string;
  user?: string;
  lines?: QuotaHistoryLine[];
}

export interface QuotasHistoryResponse {
  data?: QuotaHistoryEntry[];
}

/** One account of /v1/magpie/accounts. */
export interface AccountRecord {
  provider?: string;
  /** "account" for a signed-in account, "key" for an upstream API key. */
  kind?: string;
  /** For a key, the fingerprint request rows carry as providerKeyId. */
  id?: string;
  user?: string;
  label?: string;
  pin?: string;
  on?: boolean;
  plan?: string;
  /** The provider's display name. */
  providerName?: string;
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

/** A limit as magpie stores it on a key; one that caps nothing is not counted among the key's limits. */
export interface GatewayKeyStoredLimit {
  tokens?: number;
  cost?: number;
  usedPct?: number;
}

export interface GatewayKeyRecord {
  id: string;
  name: string;
  limit?: GatewayKeyStoredLimit | null;
  moreLimits?: GatewayKeyStoredLimit[] | null;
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
  /** About how many tokens a reply under way has written, and the time from its first to its last content, ms. */
  estTok?: number;
  liveMs?: number;
  error?: string;
  /** The routing group asked for: `ref` is group/<id>, `members` its models as provider/model. */
  group?: { id?: string; ref?: string; name?: string; routing?: string; members?: string[] } | null;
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

/** A request running now, as /v1/magpie/concurrency lists it. */
export interface ActiveRequest {
  id?: number;
  agent?: string;
  model?: string;
  provider?: string;
  session?: string;
  started?: string;
  /** How long it has run, ms. */
  ms?: number;
  /** Where it is, as magpie names it: "upstream" once it went to the upstream. */
  phase?: string;
  /** Its route id, as the trace's and the usage rows' route ids. */
  route?: number;
}

/** Requests at once of an account or a gateway key, and its cap; a limit of 0 sets none. */
export interface ConcurrencySlot {
  busy?: number;
  waiting?: number;
  limit?: number;
}

export interface ConcurrencyResponse {
  active?: ActiveRequest[] | null;
  /** By `provider#account`, the account named by its id. */
  data?: Record<string, ConcurrencySlot> | null;
  /** By gateway key id. */
  keys?: Record<string, ConcurrencySlot> | null;
  requests?: number;
  waiting?: number;
  tools?: number;
}

/** A session's latest route (/v1/magpie/route?session=). */
export interface SessionRoute {
  id?: number;
  time?: string;
  /** The model or routing group the agent asked for, and the effort. */
  asked?: string;
  asked_effort?: string;
  group?: string;
  model?: string;
  effort?: string;
  tries?: { model?: string; effort?: string; done?: boolean }[];
  done?: boolean;
}

export interface SessionRouteResponse {
  route?: SessionRoute | null;
  session?: string;
}

/** An account, key or provider in a route's record, by `<provider>/<model>` and, for an account, `<provider>/<id>`. */
export interface RouteRecordSeat {
  model?: string;
  /** Its provider's name, and the account's or key's own. */
  name?: string;
  who?: string;
  account?: string;
  used?: number;
  rest?: { until?: string; why?: string } | null;
  /** Of one left out: why. */
  why?: string;
}

/** One request's routing (/v1/magpie/route?id=). */
export interface RouteRecord {
  affinity?: { kept?: boolean; why?: string } | null;
  tries?: (RouteRecordSeat & { done?: boolean; status?: number; fail?: string; error?: string; ms?: number })[];
  order?: RouteRecordSeat[] | null;
  left?: RouteRecordSeat[] | null;
}

/** A running route of /v1/magpie/route-events/snapshot. */
export interface RouteEvent {
  id?: string;
  time?: string;
  agent?: string;
  provider?: string;
  model?: string;
  attempt?: number;
  /** Sent to a fallback of the model asked for. */
  fallback?: boolean;
  phase?: string;
  ttft_ms?: number;
}

export interface RouteEventsSnapshot {
  active?: number;
  routes?: RouteEvent[] | null;
}

/* ------------------------------ Models ------------------------------ */

const DRAW_TIMEOUT_MS = 300_000;

/** A model of /v1/models as the assistant uses it. */
export interface ModelEntry {
  id: string;
  /** Its provider's id; "" when the listing names none. */
  provider: string;
  /** Whether it reads images (readsImages). */
  images: boolean;
  /** Tokens of its window; 0 when the listing names none. */
  window: number;
  /** Tokens a reply may hold at most; 0 when the listing names none. */
  maxOutput: number;
  /** Whether it reasons before it answers. */
  reasoning: boolean;
  /** The reasoning efforts it takes, in the listing's order; empty when it names none. */
  levels: string[];
}

const positive = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);

/**
 * A model of /v1/models as magpie lists it (modelObject in its gateway): the window as `context_window`,
 * `context_length` or `max_input_tokens`, the reply limit as `max_output_tokens` (`max_tokens` in Anthropic's shape),
 * and the efforts as the flat `reasoning_levels` or the objects of `supported_reasoning_levels`. Null without an id.
 */
export function modelEntryOf(raw: unknown): ModelEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const m = raw as Record<string, unknown>;
  const id = typeof m.id === "string" ? m.id : "";
  if (!id) return null;
  const window = positive(m.context_window) || positive(m.context_length) || positive(m.max_input_tokens);
  const maxOutput = positive(m.max_output_tokens) || positive(m.max_tokens);
  const named = (list: unknown): string[] =>
    Array.isArray(list)
      ? list.flatMap((x) => {
          const effort = x && typeof x === "object" && "effort" in x ? x.effort : x;
          return typeof effort === "string" && effort.trim() ? [effort.trim()] : [];
        })
      : [];
  const flat = named(m.reasoning_levels);
  const levels = [...new Set(flat.length ? flat : named(m.supported_reasoning_levels))];
  return {
    id,
    provider: typeof m.owned_by === "string" ? m.owned_by : "",
    images: readsImages(m),
    window,
    maxOutput,
    reasoning: m.reasoning === true || levels.length > 0,
    levels,
  };
}

/**
 * Whether a model of /v1/models reads images: magpie lists what a model takes as `modalities.input`, such as
 * ["text", "image", "pdf"]. A model listed without it, or a magpie that lists none, is taken not to: an image sent to
 * a model that cannot read it is refused upstream or, worse, dropped without a word, while one left unsent is
 * reported to the user, who can pick a model that reads it.
 */
export function readsImages(model: unknown): boolean {
  if (!model || typeof model !== "object" || !("modalities" in model)) return false;
  const { modalities } = model;
  if (!modalities || typeof modalities !== "object" || !("input" in modalities)) return false;
  return Array.isArray(modalities.input) && modalities.input.includes("image");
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

/**
 * A part of a user message as OpenAI's chat API writes it. In a thread's history an image's URL is a reference to the
 * kept image (ai/images.ts), which becomes a data URL only in the request sent.
 */
export type ChatContentPart = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };

export type ChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string | ChatContentPart[] }
  | { role: "assistant"; content: string; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

/** The service tier that fast mode is asked for by. */
export const FAST_TIER = "priority";

export interface ChatStreamOptions {
  model: string;
  messages: ChatMessage[];
  tools?: ToolDefinition[] | null;
  maxTokens?: number;
  /**
   * The reasoning effort asked for, one of the levels the model's listing names; magpie reads a chat request's from
   * `reasoning_effort`. Empty leaves the model at its default.
   */
  effort?: string;
  /** The conversation the request is of: magpie records it, and keeps to one account for it, whose cache it can use. */
  session?: string;
  /** The one account or upstream key to send it to, as its `<provider>/<id>` pin; magpie then tries no other. */
  account?: string;
  /** Left to the model's default when absent. */
  temperature?: number;
  /** The service tier; the account's usual one when absent. */
  tier?: string;
  signal?: AbortSignal | null;
  onDelta?: (text: string) => void;
  /** Hears what the model thinks, where its provider shows that; the reply's text does not hold it. */
  onThinking?: (text: string) => void;
}

export interface ChatResult {
  text: string;
  toolCalls: ToolCall[];
  finishReason: string;
  model: string;
  usage: ChatUsage | null;
}

/** One server-sent event payload of a streamed chat completion. */
/** Tokens of a request, in OpenAI's names whatever its provider calls them. */
interface ChatUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number } | null;
}

interface ChatChunk {
  /** Why the reply failed after it had begun. */
  error?: unknown;
  model?: string;
  usage?: ChatUsage;
  choices?: {
    finish_reason?: string | null;
    delta?: {
      content?: string | null;
      /** magpie's name for a model's thinking, whatever its provider calls it. */
      reasoning_content?: string | null;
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
export type HttpPost = (
  url: string,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number,
) => Promise<HttpResult>;

const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 16 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 16 });

/**
 * A GET, or with `body` a JSON POST. Uses node:http instead of fetch: Node's fetch adds Sec-Fetch-Mode,
 * and magpie's admin endpoints reject requests carrying Origin or Sec-Fetch-* headers as coming from a
 * web page.
 */
function httpRequest(
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
  body?: string,
): Promise<HttpResult> {
  // Socket callbacks may run in another request's language context, so the error is made here.
  const timedOut = new TextError(msg("{url} timed out"), { url });
  return new Promise((resolve, reject) => {
    const isHttps = url.startsWith("https:");
    const req = (isHttps ? https : http).request(
      url,
      {
        method: body === undefined ? "GET" : "POST",
        headers:
          body === undefined
            ? headers
            : { ...headers, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
        timeout: timeoutMs,
        agent: isHttps ? httpsAgent : httpAgent,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(timedOut));
    req.on("error", reject);
    req.end(body);
  });
}

export class ApiError extends Error {
  status: number;
  /** The code magpie gives the error, such as context_length_exceeded; empty when it gives none. */
  code: string;
  /** Seconds until magpie takes the request again; 0 when it does not say. */
  retryAfter = 0;

  constructor(status: number, message: string, code = "") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const OVERFLOW = "context_length_exceeded";

/**
 * Whether a chat request failed because the conversation is longer than the model's window. magpie gives every
 * provider's wording of that this one code, which inside a stream stands in the message.
 */
export const isOverflow = (e: unknown): boolean =>
  e instanceof ApiError && (e.code === OVERFLOW || e.message.includes(OVERFLOW));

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

/** A chat request magpie never answered: refused, or cut off before an answer began. */
export class NoAnswerError extends TextError {
  constructor(e: Error) {
    super(msg("magpie did not answer: {error}"), { error: e.message });
  }
}

/**
 * magpie's error message and code: `{error: {message, code}}` from its API, `{error: "..."}` from its management API's
 * own checks.
 */
function errorOf(body: unknown): { message: string; code: string } {
  const err = body && typeof body === "object" && "error" in body ? body.error : null;
  if (!err || typeof err !== "object") return { message: typeof err === "string" ? err : "", code: "" };
  const { message, code } = err as { message?: unknown; code?: unknown };
  return { message: typeof message === "string" ? message : "", code: typeof code === "string" ? code : "" };
}

/** The error of a call magpie answered with `status` outside 2xx: its message, else the answer's start. */
function apiErrorOf(status: number, text: string): ApiError {
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    /* not JSON: the text is the message */
  }
  const { message, code } = errorOf(body);
  return new ApiError(status, message || text.slice(0, 200) || `HTTP ${status}`, code);
}

/** The JSON answer of a call to `path`; throws magpie's error, or when a 2xx answer is not JSON. */
function answerOf<T>(status: number, text: string, path: string): T {
  if (status < 200 || status >= 300) throw apiErrorOf(status, text);
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    /* reported below */
  }
  if (body === null) throw new TextError(msg("{path} did not return JSON"), { path }, 502);
  return body as T;
}

/** A cached path that views read besides the ledger. */
export type MagpieSource =
  | "quotas"
  | "quotas/history"
  | "accounts"
  | "trace"
  | "admin/gateway-keys"
  | "admin/account-groups";

/** How long an answer of each source is fresh, and whether it needs the admin key. */
const SOURCES: Record<MagpieSource, { admin?: boolean; ttlMs: number }> = {
  quotas: { ttlMs: 60000 },
  "quotas/history": { ttlMs: 120000 },
  accounts: { ttlMs: 60000 },
  trace: { ttlMs: 2000 },
  "admin/gateway-keys": { admin: true, ttlMs: 30000 },
  "admin/account-groups": { admin: true, ttlMs: 300000 },
};

/**
 * The providers that switch-only stops serving requests, and the agent whose own sign-in their accounts are then for.
 * Codex's switch-only is another matter: it only keeps magpie from failing Codex over between accounts.
 */
export const SWITCH_ONLY_AGENT: Readonly<Record<string, string>> = { claude: "Claude Code", "agy-cli": "agy" };

interface CacheEntry {
  at: number;
  value: Promise<unknown>;
  ok: boolean;
  /** What `value` settled to, once it is `ok`. */
  data?: unknown;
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
  post?: HttpPost;
}

export class Magpie {
  localAddr: string;
  remote: boolean;
  base: string;
  key: string;
  httpGet: HttpGet;
  httpPost: HttpPost;
  cache = new Map<string, CacheEntry>();
  /** Counts the answers of cached paths that differed from the one before; see changedAt. */
  version = 0;
  /** For each cached path, the version at which its answer last changed, and a digest of that answer. */
  changedAt = new Map<string, { version: number; digest: string }>();
  /**
   * Told each answer magpie gives a read, by its path and the address it was sent to; the configuration history keeps
   * what it describes.
   */
  onAnswer: ((path: string, body: unknown, from: string) => void) | null = null;

  constructor({
    url = "",
    key = "",
    localAddr = MAGPIE_LOCAL_ADDR,
    get = httpRequest,
    post = (url, headers, body, timeoutMs) => httpRequest(url, headers, timeoutMs, body),
  }: MagpieOptions = {}) {
    this.localAddr = localAddr;
    this.remote = Boolean(url);
    this.base = (url || `http://${localAddr}`).replace(/\/+$/, "");
    this.key = key;
    this.httpGet = get;
    this.httpPost = post;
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

  /** The key as an Authorization header where it is sent (see MagpieOptions.key); none elsewhere. */
  private authHeader(admin: boolean): Record<string, string> {
    return this.key && (admin || this.remote) ? { Authorization: `Bearer ${this.key}` } : {};
  }

  /**
   * The answer `read` gives, kept under `key` for `ttlMs`. After the TTL expires the stale value is
   * returned while a refresh runs in the background, so switching views and pages never waits for magpie.
   */
  private cached<T>(key: string, ttlMs: number, read: () => Promise<T>): Promise<T> {
    const hit = this.cache.get(key);
    if (hit && (!hit.ok || hit.refreshing || Date.now() - hit.at < ttlMs)) return hit.value as Promise<T>;
    const value = read();
    const entry: CacheEntry = { at: Date.now(), value, ok: false, refreshing: false };
    // A first read is registered before it settles so concurrent callers share one request; a
    // background refresh replaces the stale value only once it succeeds.
    if (hit) hit.refreshing = true;
    else this.cache.set(key, entry);
    value.then(
      (data) => {
        entry.ok = true;
        entry.data = data;
        entry.at = Date.now();
        this.cache.set(key, entry);
        this.prune();
      },
      () => {
        if (this.cache.get(key) === entry) this.cache.delete(key);
        if (hit) hit.refreshing = false;
      },
    );
    return (hit?.value ?? value) as Promise<T>;
  }

  /** GET /v1/magpie/<path>, cached for `ttlMs`; an answer that differs from the one before moves the version on. */
  get<T>(path: string, { admin = false, ttlMs = 30000 }: { admin?: boolean; ttlMs?: number } = {}): Promise<T> {
    return this.cached(path, ttlMs, async () => {
      const { body, text } = await this.fetchBody<T>(path, admin);
      this.noteAnswer(path, text);
      return body;
    });
  }

  /**
   * A source's answer as last read, without waiting for magpie: undefined until it first answers. Asks again once the
   * TTL is over, as get() does, so a later call has the new answer.
   */
  latest<T>(source: MagpieSource): T | undefined {
    const { admin = false, ttlMs } = SOURCES[source];
    if (admin && !this.hasAdmin) return undefined;
    this.get<T>(source, { admin, ttlMs }).catch(debugFallback(`read magpie's ${source}`));
    const entry = this.cache.get(source);
    return entry?.ok ? (entry.data as T) : undefined;
  }

  async fetchJson<T>(path: string, admin: boolean): Promise<T> {
    return (await this.fetchBody<T>(path, admin)).body;
  }

  private async fetchBody<T>(path: string, admin: boolean): Promise<{ body: T; text: string }> {
    const headers = { Accept: "application/json", ...this.authHeader(admin) };
    const base = this.base;
    const { status, text } = await this.httpGet(`${base}/v1/magpie/${path}`, headers, 60000);
    const body = answerOf<T>(status, text, path);
    try {
      this.onAnswer?.(path, body, base);
    } catch {
      // Keeping a history never fails a read.
    }
    return { body, text };
  }

  /**
   * One call of magpie's management API (POST /v1/magpie/admin/<call>) with the admin key, and its JSON answer.
   * Not cached; the cache is cleared after it, so views show the change.
   */
  async admin<T = unknown>(call: string, body: Record<string, unknown>): Promise<T> {
    return this.postJson<T>(`${this.base}/v1/magpie/admin/${call}`, true, body, call);
  }

  /** A management API read (GET /v1/magpie/admin/<path>), not cached. */
  adminRead<T = unknown>(path: string): Promise<T> {
    return this.fetchJson<T>(`admin/${path}`, true);
  }

  /**
   * A short-lived key (POST /v1/magpie/keys). magpie issues one to a request from its own computer that sends no
   * key, as its CLI does; a remote magpie takes the request only with a key allowed to issue them.
   */
  issueKey(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.postJson(`${this.base}/v1/magpie/keys`, false, body, "keys");
  }

  /**
   * Lifts an account's rest (POST /v1/magpie/unrest), `key` naming it as the trace's cooldowns do. magpie takes it only
   * from its own computer, over loopback, and with no key held to a budget, models or accounts, so it is sent without one.
   */
  unrest(body: { key: string }): Promise<unknown> {
    return this.postJson(`${this.base}/v1/magpie/unrest`, false, body, "unrest");
  }

  private async postJson<T>(url: string, admin: boolean, body: Record<string, unknown>, path: string): Promise<T> {
    const headers = { Accept: "application/json", ...this.authHeader(admin) };
    const { status, text } = await this.httpPost(url, headers, JSON.stringify(body), 60000);
    return answerOf<T>(status, text, path);
  }

  /** One page of request rows, newest first, at most 500 per page. Not cached; used by the ledger. */
  page(period: string, offset = 0, limit = 500): Promise<RequestsResponse> {
    return this.fetchJson<RequestsResponse>(
      `usage/requests?period=${encodeURIComponent(period)}&limit=${limit}&offset=${offset}`,
      false,
    );
  }

  /**
   * Notes an answer of `path`: one that differs from the one before moves the version on. The first
   * answer does not, as nothing read an earlier one; answers are kept apart from the cache, which
   * clear() empties.
   */
  private noteAnswer(path: string, text: string): void {
    const digest = crypto.createHash("sha1").update(text).digest("base64");
    const known = this.changedAt.get(path);
    if (known?.digest === digest) return;
    this.changedAt.set(path, { version: known ? ++this.version : this.version, digest });
  }

  /**
   * The version at which the answer of any of `paths` (as cached by get) last changed. With
   * `refresh`, asks again for those whose TTL is over, so that a change shows at a later call.
   */
  changedVersion(paths: readonly MagpieSource[], refresh = false): number {
    let v = 0;
    for (const p of paths) {
      const { admin = false, ttlMs } = SOURCES[p];
      if (admin && !this.hasAdmin) continue;
      if (refresh) this.get(p, { admin, ttlMs }).catch(debugFallback(`read magpie's ${p}`));
      v = Math.max(v, this.changedAt.get(p)?.version ?? 0);
    }
    return v;
  }

  prune(): void {
    if (this.cache.size <= 400) return;
    const old = Date.now() - 30 * 60000;
    for (const [k, v] of this.cache) if (v.ok && v.at < old) this.cache.delete(k);
  }

  clear(): void {
    this.cache.clear();
  }

  quotas(): Promise<QuotasResponse> {
    return this.get("quotas", SOURCES.quotas);
  }

  quotasHistory(): Promise<QuotasHistoryResponse> {
    return this.get("quotas/history", SOURCES["quotas/history"]);
  }

  accounts(): Promise<AccountsResponse> {
    return this.get("accounts", SOURCES.accounts);
  }

  /** The accounts and upstream keys with every model each can be asked for, offered to agents or not. */
  async accountModels(): Promise<(AccountToCheck & { models: { id: string; levels: string[]; fast?: boolean }[] })[]> {
    const list = (models: "full" | "1") =>
      this.get<{ data?: (AccountRecord & { models?: unknown[] | null })[] | null }>(
        `accounts?models=${models}`,
        SOURCES.accounts,
      );
    const [full, offered] = await Promise.all([list("full"), this.modelList().catch(() => null)]);
    // An older magpie knows no `full` and answers without models; `1` gives their ids alone.
    const { data } = full.data?.some((a) => a.models?.length) ? full : await list("1");
    // The models' list also leaves out a provider kept for routing groups, which still takes its models by their ids. An
    // account that is on tells that its provider is, but not whether switch-only has magpie refuse it.
    const listed = new Set(offered?.map((m) => m.provider || m.id.split("/")[0]));
    const on = new Set(data?.flatMap((a) => (a.on && a.provider ? [a.provider] : [])));
    const unlisted = [...on].filter((id) => !listed.has(id));
    const refused = offered ? await this.keptToAgent(unlisted.filter((id) => SWITCH_ONLY_AGENT[id])) : [];
    const served = (provider: string) =>
      !offered || listed.has(provider) || (on.has(provider) && !refused.includes(provider));
    return (data ?? []).flatMap(({ pin, provider, providerName, kind, id, user, label, on, models }) => {
      if (!pin || !provider || !models?.length) return [];
      const own = (kind === "key" ? id : user) || id || "";
      const name = (kind === "key" && label) || own;
      const account = `${provider}/${own}`;
      const shown = { pin, provider: providerName || provider, account, name, asks: provider };
      const prefix = `${provider}/`;
      const each = models.flatMap((m) => {
        if (typeof m === "string") return [{ id: m, levels: [] }];
        const entry = modelEntryOf(m);
        if (!entry) return [];
        const { service_tiers: tiers } = m as { service_tiers?: { id?: string }[] | null };
        const fast = Array.isArray(tiers) && tiers.some((x) => x?.id === FAST_TIER);
        const id = entry.id.startsWith(prefix) ? entry.id.slice(prefix.length) : entry.id;
        return [{ id, levels: entry.levels, ...(fast ? { fast } : {}) }];
      });
      const subscription = kind === "key" ? {} : { subscription: true as const };
      return [{ ...shown, ...subscription, on: on !== false, served: served(provider), models: each }];
    });
  }

  /** Those of `ids` whose accounts are kept to their agent's own sign-in; all of them where magpie can't be asked. */
  private async keptToAgent(ids: string[]): Promise<string[]> {
    if (!ids.length || !this.hasAdmin) return ids;
    try {
      const { providers = [] } = await this.adminRead<{ providers?: { id: string; keptTo?: string }[] }>("providers");
      const serving = new Set(providers.filter((p) => !p.keptTo).map((p) => p.id));
      return ids.filter((id) => !serving.has(id));
    } catch {
      return ids;
    }
  }

  trace(): Promise<TraceResponse> {
    return this.get("trace", SOURCES.trace);
  }

  gatewayKeys(): Promise<GatewayKeysResponse> {
    return this.get("admin/gateway-keys", SOURCES["admin/gateway-keys"]);
  }

  accountGroups(): Promise<AccountGroupsResponse> {
    return this.get("admin/account-groups", SOURCES["admin/account-groups"]);
  }

  /** Requests running now and each account's and key's requests at once (GET /v1/magpie/concurrency); not cached. */
  concurrency(): Promise<ConcurrencyResponse> {
    return this.fetchJson("concurrency", false);
  }

  /** A session's latest route (GET /v1/magpie/route?session=); not cached. */
  sessionRoute(session: string): Promise<SessionRouteResponse> {
    return this.fetchJson(`route?session=${encodeURIComponent(session)}`, false);
  }

  /** The routing of the request `id` made at `at` ms (GET /v1/magpie/route?id=), a 404 once it is gone; not cached. */
  routeRecord(id: number, at: number): Promise<{ route?: RouteRecord | null }> {
    return this.fetchJson(`route?id=${id}&at=${Math.floor(at / 1000)}`, false);
  }

  /** Whether this magpie tells a request's routing by its id (routeRecord); older ones tell only a session's latest. */
  tellsRoutes(): Promise<boolean> {
    return this.cached("__tells_routes__", 600000, async () => {
      try {
        await this.fetchJson("route?id=0", false);
        return true;
      } catch (e) {
        if (!(e instanceof ApiError)) throw e;
        // Every magpie refuses the id 0: one that reads ids asks for a valid one, an older one for a session.
        return e.status === 400 && !e.message.includes("?session=");
      }
    });
  }

  /** The routes running now, each try's attempt and phase (GET /v1/magpie/route-events/snapshot); not cached. */
  routeEvents(): Promise<RouteEventsSnapshot> {
    return this.fetchJson("route-events/snapshot", false);
  }

  /** Models currently offered by the gateway (/v1/models), stale-while-revalidate with 5-minute TTL. */
  private modelList(): Promise<ModelEntry[]> {
    return this.cached("__v1_models__", 300000, async () => {
      const headers = { Accept: "application/json", ...this.authHeader(false) };
      const { status, text } = await this.httpGet(`${this.base}/v1/models`, headers, 15000);
      const body = answerOf<{ data?: unknown }>(status, text, "/v1/models");
      return (Array.isArray(body.data) ? body.data : []).flatMap((m) => modelEntryOf(m) ?? []);
    });
  }

  async models(): Promise<string[]> {
    return (await this.modelList()).map((m) => m.id);
  }

  /** The offered models with what their listing says of them. */
  modelEntries(): Promise<ModelEntry[]> {
    return this.modelList();
  }

  /** The offered models that read images, by readsImages. */
  async imageModels(): Promise<string[]> {
    return (await this.modelList()).filter((m) => m.images).map((m) => m.id);
  }

  /** The offered models that draw; none from a magpie whose listing does not tell them apart. */
  drawers(): Promise<string[]> {
    return this.cached("__v1_models_image__", 300000, async () => {
      const headers = { Accept: "application/json", ...this.authHeader(false) };
      const { status, text } = await this.httpGet(`${this.base}/v1/models?kind=image`, headers, 15000);
      const body = answerOf<{ data?: unknown }>(status, text, "/v1/models");
      const list = (Array.isArray(body.data) ? body.data : []) as { id?: unknown; kind?: unknown }[];
      return list.flatMap((m) => (m?.kind === "image" && typeof m.id === "string" ? [m.id] : []));
    });
  }

  /**
   * Draws one portrait picture of `prompt` with the model magpie's settings pick for images, as a data URL. magpie
   * answers once it is drawn, which takes from seconds to minutes.
   */
  async draw(prompt: string, session: string): Promise<{ image: string; model: string }> {
    const path = "/v1/images/generations";
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-Magpie-Session": session,
      ...this.authHeader(false),
    };
    const body = { prompt, n: 1, size: "1024x1536", quality: "medium", response_format: "b64_json" };
    const { status, text } = await this.httpPost(`${this.base}${path}`, headers, JSON.stringify(body), DRAW_TIMEOUT_MS);
    const answer = answerOf<{ model?: unknown; data?: { b64_json?: unknown; mime_type?: unknown }[] }>(
      status,
      text,
      path,
    );
    const picture = answer.data?.[0];
    if (typeof picture?.b64_json !== "string" || !picture.b64_json)
      throw new TextError(msg("The model sent no picture"));
    const type = String(picture.mime_type ?? "image/png");
    if (!/^image\/(?:png|jpeg|webp)$/.test(type)) throw new TextError(msg("The model sent no picture"));
    return { image: `data:${type};base64,${picture.b64_json}`, model: String(answer.model ?? "") };
  }

  /** Pre-populates frequently read upstream caches in the background so first view switches never block. */
  warm(): void {
    const tasks: [string, Promise<unknown>][] = [
      ["quotas", this.quotas()],
      ["quota history", this.quotasHistory()],
      ["accounts", this.accounts()],
      ["model list", this.models()],
    ];
    if (this.hasAdmin) {
      tasks.push(["gateway keys", this.gatewayKeys()], ["account groups", this.accountGroups()]);
    }
    for (const [what, p] of tasks) p.catch(debugFallback(`read magpie's ${what} at start`));
  }

  /**
   * Streams a completion through magpie's /v1/chat/completions (never with the restricted local
   * admin key), with OpenAI tools / tool_calls. Calls `onDelta` for each text fragment. magpie says that a reply
   * broke off in an error event of the 200 stream, which fails the call; a stream that ends without one is whole,
   * though it may name no finish reason, as some vendors send none.
   */
  chatStream({
    model,
    messages,
    tools = null,
    maxTokens = 4096,
    effort = "",
    session = "",
    account = "",
    temperature,
    tier = "",
    signal = null,
    onDelta = () => {},
    onThinking = () => {},
  }: ChatStreamOptions): Promise<ChatResult> {
    // Socket and abort callbacks may run in another request's language context.
    const timedOut = new TextError(msg("AI response timed out"));
    const stopped = new TextError(msg("Stopped"));
    const brokeOff = new TextError(msg("The connection to magpie broke off in the middle of the reply"));
    return new Promise((resolve, reject) => {
      const reqBody: Record<string, unknown> = {
        model,
        stream: true,
        stream_options: { include_usage: true },
        max_tokens: maxTokens,
        messages,
      };
      if (tools?.length) reqBody.tools = tools;
      if (effort) reqBody.reasoning_effort = effort;
      if (temperature !== undefined) reqBody.temperature = temperature;
      if (tier) reqBody.service_tier = tier;
      const payload = JSON.stringify(reqBody);
      const headers: Record<string, string | number> = {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload),
        Accept: "text/event-stream",
        "User-Agent": "magpie-insights",
        ...(session ? { "X-Magpie-Session": session } : {}),
        ...(account ? { "X-Magpie-Account": encodeURIComponent(account) } : {}),
        ...this.authHeader(false),
      };
      const target = `${this.base}/v1/chat/completions`;
      const mod = target.startsWith("https:") ? https : http;
      let done = false;
      const onAbort = () => fail(stopped);
      const finish = (err: Error | null, val?: ChatResult) => {
        if (done) return;
        done = true;
        // A turn's signal outlives its requests, and would keep each one's body.
        signal?.removeEventListener("abort", onAbort);
        if (err) reject(err);
        else resolve(val as ChatResult);
      };
      /** Fails the call with `err`, whatever the socket reports as the request closes. */
      const fail = (err: Error) => {
        finish(err);
        req.destroy();
      };
      let answered = false;
      const req = mod.request(target, { method: "POST", headers, timeout: 180000 }, (res) => {
        answered = true;
        res.on("error", () => finish(brokeOff));
        const code = res.statusCode ?? 0;
        if (code < 200 || code >= 300) {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            const refused = apiErrorOf(code, Buffer.concat(chunks).toString("utf8"));
            refused.retryAfter = Number(res.headers["retry-after"]) || 0;
            finish(refused);
          });
          return;
        }
        let buf = "";
        let text = "";
        let usedModel = model;
        let usage: ChatUsage | null = null;
        let finishReason = "";
        const tcMap = new Map<number, ToolCall>();
        const processLine = (rawLine: string) => {
          const line = rawLine.trim();
          if (done || !line.startsWith("data:")) return;
          const data = line.slice(5).trim();
          if (!data || data === "[DONE]") return;
          try {
            const ev = JSON.parse(data) as ChatChunk;
            if (ev.error) {
              const { message, code } = errorOf(ev);
              fail(new ApiError(502, message || data.slice(0, 200), code));
            } else applyChunk(ev);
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
          if (delta?.reasoning_content) onThinking(delta.reasoning_content);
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
      });
      req.on("timeout", () => fail(timedOut));
      req.on("error", (e) => finish(answered ? brokeOff : new NoAnswerError(e)));
      if (signal?.aborted) {
        fail(stopped);
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      req.end(payload);
    });
  }
}
