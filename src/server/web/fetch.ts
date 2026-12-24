// GET of a web page for the assistant, held to the public internet. Each hop's host is resolved once, every address it
// resolves to is checked (address.ts), and the connection goes to the checked address itself, so a name that resolves
// differently a moment later still cannot reach this computer or the local network. Redirects are followed by hand and
// checked the same way; the whole read has one deadline and one size cap.

import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { Readable } from "node:stream";
import zlib from "node:zlib";
import { blockedAddress } from "./address.ts";

/** The addresses a host name resolves to. */
export type Resolver = (host: string) => Promise<string[]>;

export interface FetchOptions {
  /** DNS by default; tests resolve names to the addresses they need. */
  resolve?: Resolver;
  /** Why an address is refused, null when it may be used; blockedAddress by default. */
  blocked?: (ip: string) => string | null;
  timeoutMs?: number;
  /** Bytes of the body kept at most, after decompression. */
  maxBytes?: number;
  maxRedirects?: number;
  /** Ends the read when it aborts. */
  signal?: AbortSignal;
}

export interface Fetched {
  /** The address the body came from, after redirects. */
  url: string;
  status: number;
  contentType: string;
  body: Buffer;
  /** The body went on past maxBytes and was cut there. */
  truncated: boolean;
  /** Each address that redirected, in order. */
  redirects: string[];
}

/** A read the guard refused, or one that failed: its message says which and why, for the model. */
export class FetchError extends Error {}

export const FETCH_TIMEOUT_MS = 15_000;
export const FETCH_MAX_BYTES = 2_000_000;
export const FETCH_MAX_REDIRECTS = 5;

// magpie refuses a request from this computer that carries a browser's User-Agent and names a host not its own, as a
// web page rebound to it: so a name that a fake-IP proxy (address.ts) resolves to this computer still gets no answer
// from magpie. Keep the Mozilla prefix.
const USER_AGENT = "Mozilla/5.0 (compatible; magpie-insights)";

const systemResolver: Resolver = async (host) =>
  (await dns.lookup(host, { all: true, verbatim: true })).map((a) => a.address);

/** The URL to read, when it is one this guard lets out: http or https, with no user name or password in it. */
export function checkedUrl(raw: string, base?: string): URL {
  let u: URL;
  try {
    u = new URL(raw, base);
  } catch {
    throw new FetchError(`Not a URL: ${raw.slice(0, 200)}`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:")
    throw new FetchError(`Only http and https addresses are read, not ${u.protocol}`);
  if (u.username || u.password) throw new FetchError("An address with a user name or password in it is not read");
  return u;
}

/** The checked address a URL's host is connected at; throws when any address it resolves to is refused. */
async function addressOf(u: URL, resolve: Resolver, blocked: (ip: string) => string | null): Promise<string> {
  const host = u.hostname.replace(/^\[|\]$/g, "");
  let addrs: string[];
  if (net.isIP(host)) addrs = [host];
  else {
    try {
      addrs = await resolve(host);
    } catch (e) {
      throw new FetchError(`${host} could not be resolved: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (!addrs.length) throw new FetchError(`${host} resolves to no address`);
  for (const a of addrs) {
    const why = blocked(a);
    if (why)
      throw new FetchError(
        `Refused: ${host} ${net.isIP(host) ? "is" : `resolves to ${a},`} ${why}. Only public internet addresses are read, never this computer, magpie, this plugin or the local network.`,
      );
  }
  return addrs[0];
}

interface Hop {
  status: number;
  headers: http.IncomingHttpHeaders;
  res: http.IncomingMessage;
}

function request(u: URL, ip: string, signal: AbortSignal): Promise<Hop> {
  const secure = u.protocol === "https:";
  const host = u.hostname.replace(/^\[|\]$/g, "");
  return new Promise((resolve, reject) => {
    const req = (secure ? https : http).request(
      {
        host: ip,
        port: u.port || (secure ? 443 : 80),
        path: `${u.pathname}${u.search}`,
        method: "GET",
        agent: false,
        // TLS checks the certificate against the name asked for, not the address connected to.
        ...(secure && !net.isIP(host) ? { servername: host } : {}),
        headers: {
          host: u.host,
          "user-agent": USER_AGENT,
          accept: "text/html,application/xhtml+xml,application/json;q=0.9,text/plain;q=0.8,*/*;q=0.5",
          "accept-encoding": "gzip, deflate",
        },
      },
      (res) => resolve({ status: res.statusCode || 0, headers: res.headers, res }),
    );
    // Destroying the request ends its response too, so a body still coming in stops at the deadline.
    const stop = () => req.destroy(new Error("aborted"));
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
    req.on("close", () => signal.removeEventListener("abort", stop));
    req.on("error", reject);
    req.end();
  });
}

/** `p`, or a rejection with `error()` once `signal` aborts, whichever comes first. */
function beforeAbort<T>(p: Promise<T>, signal: AbortSignal, error: () => Error): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(error());
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

/** The response body, decompressed, up to `max` bytes; the response is dropped once it goes past them. */
async function readBody(hop: Hop, max: number): Promise<{ body: Buffer; truncated: boolean }> {
  const enc = String(hop.headers["content-encoding"] || "")
    .trim()
    .toLowerCase();
  let stream: Readable = hop.res;
  if (enc === "gzip" || enc === "x-gzip" || enc === "deflate") stream = hop.res.pipe(zlib.createUnzip());
  else if (enc === "br") stream = hop.res.pipe(zlib.createBrotliDecompress());
  else if (enc && enc !== "identity") {
    hop.res.destroy();
    throw new FetchError(`The page came encoded as ${enc}, which is not read`);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  let truncated = false;
  try {
    for await (const chunk of stream) {
      const b = chunk as Buffer;
      if (size + b.length > max) {
        chunks.push(b.subarray(0, max - size));
        size = max;
        truncated = true;
        break;
      }
      chunks.push(b);
      size += b.length;
    }
  } finally {
    if (truncated) {
      hop.res.destroy();
      if (stream !== hop.res) stream.destroy();
    }
  }
  return { body: Buffer.concat(chunks, size), truncated };
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/**
 * GETs `raw` from the public internet: refused for a scheme other than http and https, and for any hop whose host is
 * or resolves to an address that is not public. Follows up to maxRedirects redirects, each checked as the first. Throws
 * FetchError with a readable message.
 */
export async function fetchPage(raw: string, opts: FetchOptions = {}): Promise<Fetched> {
  const {
    resolve = systemResolver,
    blocked = blockedAddress,
    timeoutMs = FETCH_TIMEOUT_MS,
    maxBytes = FETCH_MAX_BYTES,
    maxRedirects = FETCH_MAX_REDIRECTS,
    signal,
  } = opts;
  const deadline = new AbortController();
  const end = () => deadline.abort();
  const timer = setTimeout(end, timeoutMs);
  if (signal?.aborted) end();
  signal?.addEventListener("abort", end);
  const timedOut = () => new FetchError(`The page took longer than ${timeoutMs / 1000} s and was dropped`);
  const redirects: string[] = [];
  try {
    let u = checkedUrl(raw);
    for (;;) {
      const ip = await beforeAbort(addressOf(u, resolve, blocked), deadline.signal, timedOut);
      let hop: Hop;
      try {
        hop = await request(u, ip, deadline.signal);
      } catch (e) {
        if (deadline.signal.aborted) throw timedOut();
        throw new FetchError(`${u.host} could not be read: ${e instanceof Error ? e.message : String(e)}`);
      }
      const location = hop.headers.location;
      if (REDIRECTS.has(hop.status) && location) {
        hop.res.resume();
        if (redirects.length >= maxRedirects) throw new FetchError(`More than ${maxRedirects} redirects: not followed`);
        redirects.push(u.href);
        u = checkedUrl(location, u.href);
        continue;
      }
      let read: { body: Buffer; truncated: boolean };
      try {
        read = await readBody(hop, maxBytes);
      } catch (e) {
        if (deadline.signal.aborted) throw timedOut();
        if (e instanceof FetchError) throw e;
        throw new FetchError(`${u.host}'s answer could not be read: ${e instanceof Error ? e.message : String(e)}`);
      }
      return {
        url: u.href,
        status: hop.status,
        contentType: String(hop.headers["content-type"] || ""),
        ...read,
        redirects,
      };
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", end);
  }
}
