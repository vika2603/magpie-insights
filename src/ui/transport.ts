// How the page reaches its service, decided once per page load:
// - In magpie's desktop window the page comes straight from 127.0.0.1 and fetches.
// - Under magpie web the page comes through magpie's /_magpie/service/ proxy, sometimes behind an
//   authenticating proxy such as Cloudflare Access that keeps its cookie from the sandboxed page's
//   fetches (origin "null"). A ping at startup tells: if it is refused, every operation is a
//   page load instead (see the navigation adapter in src/server/server.ts).
// A failed request later on is reported, never taken as a reason to change mode: a service that is
// restarting refuses requests for a moment and then answers again.

import { TOKEN_FIELD, WRITE_FORMATS } from "../shared/constants";
import { t } from "../shared/i18n";

export type Mode = "fetch" | "navigate";

/** The service answered with an error status. */
export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  /** The JSON answer, if any. */
  readonly body: unknown;
  constructor(status: number, message: string, code = "", body: unknown = null) {
    super(message || `HTTP ${status}`);
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

/** The request got no answer: the service is down or restarting, or a proxy refused it. */
export class NetworkError extends Error {}

export function failureMessage(e: unknown): string {
  if ((e as { name?: string } | null)?.name === "AbortError") return "";
  if (e instanceof HttpError) return e.code === "token_expired" ? "" : e.message;
  if (e instanceof NetworkError || (e as { name?: string } | null)?.name === "TimeoutError")
    return t("Could not reach the Insights service. Try again in a moment.");
  return e instanceof Error ? e.message : String(e);
}

type Params = Record<string, string | number | null | undefined>;

let token = "";
let lang = "";
let pageHref: () => string = () => window.location.href;
let decided: Mode | null = null;
let modeReady: Promise<Mode> = Promise.resolve("navigate");
let reloading = false;
let lost = false;

function urlFor(format: string, params: Params | URLSearchParams, withToken = true): string {
  const q = new URLSearchParams();
  const entries = params instanceof URLSearchParams ? params.entries() : Object.entries(params);
  for (const [k, v] of entries) if (v !== null && v !== undefined && v !== "") q.set(k, String(v));
  q.set("format", format);
  if (withToken) q.set("token", token);
  if (lang) q.set("lang", lang);
  return `${window.location.pathname}?${q}`;
}

/** A proxy refuses a fetch at once; one that fails later than this lost its connection, and is sent again. */
const REFUSED_MS = 2000;
const PINGS = 3;

/** Any answer, even one of an error, proves that fetch reaches the service. */
async function ping(): Promise<Mode> {
  for (let n = 1; ; n++) {
    const sent = performance.now();
    try {
      await fetch(urlFor("ping", {}), { credentials: "include", cache: "no-store" });
      return "fetch";
    } catch {
      lost = performance.now() - sent >= REFUSED_MS;
      if (n === PINGS || !lost) return "navigate";
    }
  }
}

/** Called once before the first render. `href` gives the page's current address for a reload. */
export function initTransport(pageToken: string, pageLang: string, href: () => string): void {
  token = pageToken;
  lang = pageLang;
  pageHref = href;
  if (!token || !/^https?:$/.test(window.location.protocol)) {
    decided = "navigate";
  } else if (!window.location.pathname.includes("/_magpie/service/")) {
    decided = "fetch";
  }
  if (decided) {
    modeReady = Promise.resolve(decided);
    return;
  }
  modeReady = ping();
  void modeReady.then((m) => {
    decided = m;
  });
}

export function pageToken(): string {
  return token;
}

/** Whether the page loads documents as its connection was lost while it opened, which another try may mend. */
export const lostLink = (): boolean => decided === "navigate" && lost;

export const reloadPage = (): void => window.location.replace(pageHref());

/** The mode once known; operations started earlier wait for it. */
export function mode(): Promise<Mode> {
  return modeReady;
}

/** The mode if already known, else null (only while the startup ping is pending). */
export function knownMode(): Mode | null {
  return decided;
}

/** Loads the page again for a fresh token, once per document. */
function reloadForToken(): void {
  if (reloading) return;
  reloading = true;
  reloadPage();
}

interface CallInit {
  body?: unknown;
  signal?: AbortSignal;
}

async function request(
  format: string,
  params: Params | URLSearchParams,
  { body, signal }: CallInit,
): Promise<Response> {
  let res: Response;
  // A write's token goes in its body (see WRITE_FORMATS).
  const write = body !== undefined && WRITE_FORMATS.includes(format);
  try {
    res = await fetch(urlFor(format, params, !write), {
      method: body === undefined ? "GET" : "POST",
      credentials: "include",
      cache: "no-store",
      signal,
      // text/plain keeps the request simple, so no preflight has to pass an authenticating proxy.
      ...(body === undefined
        ? {}
        : {
            headers: { "Content-Type": "text/plain;charset=UTF-8" },
            body: JSON.stringify(write ? { ...(body as object), [TOKEN_FIELD]: token } : body),
          }),
    });
  } catch (e) {
    if (signal?.aborted) throw e;
    throw new NetworkError(e instanceof Error ? e.message : String(e));
  }
  if (res.ok) return res;
  const data = await res.json().catch(() => null);
  const code = typeof data?.code === "string" ? data.code : "";
  // The service restarted with another token; a new document gets the current one.
  if (res.status === 403 && code === "token_expired") reloadForToken();
  throw new HttpError(res.status, typeof data?.error === "string" ? data.error : "", code, data);
}

/**
 * One operation over fetch; the JSON answer, or HttpError / NetworkError. A view that failed to
 * build comes with an error status and its state, which is returned to be shown like a page load's.
 */
export async function call<T = unknown>(
  format: string,
  params: Params | URLSearchParams = {},
  init: CallInit = {},
): Promise<T> {
  try {
    const res = await request(format, params, init);
    return (await res.json()) as T;
  } catch (e) {
    if (format === "json" && e instanceof HttpError && isViewState(e.body)) return e.body as T;
    throw e;
  }
}

/** A file the service has beside the page. */
export async function readFile(name: string): Promise<ArrayBuffer> {
  const res = await fetch(name, { credentials: "include" });
  if (!res.ok) throw new HttpError(res.status, "");
  return res.arrayBuffer();
}

const isViewState = (body: unknown): boolean =>
  Boolean(body) &&
  typeof body === "object" &&
  typeof (body as { view?: unknown }).view === "string" &&
  typeof (body as { error?: unknown }).error === "string";

/**
 * An operation answered with SSE; events go to `onEvent` as they arrive. Resolves true when the
 * stream ended with `done`, false when it was cut first. The first request failing throws like call().
 */
export async function stream(
  format: string,
  params: Params | URLSearchParams,
  init: { body?: unknown; signal?: AbortSignal },
  onEvent: (name: string, data: unknown) => void,
): Promise<boolean> {
  const res = await request(format, params, init);
  if (!res.body) return false;
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  let name = "message";
  let sawDone = false;
  const line = (raw: string): void => {
    const text = raw.replace(/\r$/, "");
    if (!text) {
      name = "message";
      return;
    }
    if (text.startsWith(":")) return;
    if (text.startsWith("event:")) {
      name = text.slice(6).trim();
      return;
    }
    if (!text.startsWith("data:")) return;
    let data: unknown;
    try {
      data = JSON.parse(text.slice(5).trim());
    } catch {
      return;
    }
    if (name === "done") sawDone = true;
    onEvent(name, data);
  };
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let at: number;
      while ((at = buf.indexOf("\n")) >= 0) {
        line(buf.slice(0, at));
        buf = buf.slice(at + 1);
      }
    }
    buf += dec.decode();
    if (buf.trim()) line(buf);
  } catch (e) {
    if (init.signal?.aborted) throw e;
    return sawDone;
  }
  return sawDone;
}
