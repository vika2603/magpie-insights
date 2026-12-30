// What a request carried, from magpie's request archive on this computer. With its setting on, magpie keeps each call as
// `request-archive/<UTC day>/<HHMMSS>-<id>.json` beside its settings, secrets taken out. The usage records do not name
// the file, so a request's is looked for among those begun about when it was, by the routing number at a file's start.
import fsp from "node:fs/promises";
import path from "node:path";
import type { ContentPart, NoContentReason, RequestContent } from "../shared/requestContent.ts";
import { answerOf, wordsOf } from "./requestAnswer.ts";
import { addedTo, messagesOf, outlineOf } from "./requestOutline.ts";
import type { Said } from "./sessions/exchange.ts";
import { partsOf } from "./sessions/exchangeReader.ts";
import type { SessionSources } from "./sessions.ts";
import { maskDeep, maskKeys, safeErrorMessage } from "./util.ts";

const DAY = 86_400_000;
/** A request may wait in magpie's queues this long before the try its record is of. */
const WAIT_MS = 10 * 60_000;
const LATE_MS = 5_000;
/** The archived call begins with its id, its number and its route. */
const HEAD_BYTES = 1024;
const MAX_FILE_BYTES = 64 << 20;
/** Characters of a body sent to the page. */
const BODY_CHARS = 300_000;

/** Where the archive is, and magpie's settings, which turn it on. */
export type ArchiveSource = Pick<SessionSources, "archive" | "settingsFile">;

export interface ArchivedRequest {
  /** magpie's routing number, which all tries of a request share. */
  route: number;
  /** When the try its record is of began, ms. */
  time: number;
}

const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** Files of calls begun from `from` to `to`, those nearest to `near` first. */
async function filesOf(dir: string, from: number, to: number, near: number): Promise<{ file: string; at: number }[]> {
  const found: { file: string; at: number }[] = [];
  for (let day = Date.parse(utcDay(from)); day <= to; day += DAY) {
    const folder = path.join(dir, utcDay(day));
    for (const name of await fsp.readdir(folder).catch(() => [])) {
      const m = /^(\d\d)(\d\d)(\d\d)-[0-9a-z]+\.json$/.exec(name);
      if (!m) continue;
      const at = day + (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000;
      if (at + 999 >= from && at <= to) found.push({ file: path.join(folder, name), at });
    }
  }
  return found.sort((a, b) => Math.abs(a.at - near) - Math.abs(b.at - near));
}

async function routeOf(file: string): Promise<number> {
  const fh = await fsp.open(file).catch(() => null);
  if (!fh) return 0;
  try {
    const { buffer, bytesRead } = await fh.read(Buffer.alloc(HEAD_BYTES), 0, HEAD_BYTES, 0);
    return Number(/"route":\s*(\d+)/.exec(buffer.toString("utf8", 0, bytesRead))?.[1] ?? 0);
  } finally {
    await fh.close();
  }
}

/** Files whose starts are read for one map of the archive, the newest first, and routes remembered of files read. */
const MAPPED_FILES = 5000;
const KNOWN_ROUTES = 20_000;
/** A file keeps its route: magpie writes it once. */
const knownRoutes = new Map<string, number>();

/** The archived calls begun from `from` to `to`, a later try's file before an earlier one's, and when the oldest began. */
export async function archivedCalls(
  dir: string,
  from: number,
  to: number,
): Promise<{ files: Map<number, string>; oldest: number }> {
  const found = (await filesOf(dir, from, to + LATE_MS, to)).slice(0, MAPPED_FILES);
  const files = new Map<number, string>();
  for (const { file } of found) {
    let route = knownRoutes.get(file);
    if (route === undefined) {
      route = await routeOf(file);
      if (knownRoutes.size >= KNOWN_ROUTES) knownRoutes.clear();
      knownRoutes.set(file, route);
    }
    if (route > 0 && !files.has(route)) files.set(route, file);
  }
  return { files, oldest: Math.min(...found.map((x) => x.at)) };
}

async function findCall(dir: string, { route, time }: ArchivedRequest): Promise<string | null> {
  for (const { file } of await filesOf(dir, time - WAIT_MS, time + LATE_MS, time))
    if ((await routeOf(file)) === route) return file;
  return null;
}

interface Archived {
  method?: string;
  path?: string;
  status?: number;
  headers?: Record<string, string[]>;
  body?: string;
  size?: number;
  truncated?: boolean;
}

const bodyOf = (p: Archived): string => (typeof p.body === "string" ? p.body : "");

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function partOf(p: Archived, json: unknown, head: string, said = ""): ContentPart {
  const text = bodyOf(p);
  const words = json === undefined ? maskKeys(said).slice(0, BODY_CHARS) : "";
  const body = json === undefined ? maskKeys(text) : JSON.stringify(maskDeep(json), null, 2);
  return {
    head,
    headers: Object.entries(p.headers ?? {}).map(([name, values]) => [name, maskKeys([values].flat().join(", "))]),
    ...(words ? { words } : {}),
    body: body.slice(0, BODY_CHARS),
    bytes: Number(p.size) || Buffer.byteLength(text),
    cut: p.truncated === true || body.length > BODY_CHARS,
  };
}

/** Why the archive on this computer has nothing of a request, by magpie's settings. */
async function whyNone(settingsFile: string): Promise<NoContentReason> {
  try {
    const s = JSON.parse(await fsp.readFile(settingsFile, "utf8"));
    if (s?.requestArchiveLocal === true) return "missing";
    return s?.requestArchive === true ? "bucket" : "off";
  } catch {
    return "off";
  }
}

/** Whether magpie keeps the archive on this computer. */
export const archiveOn = async (settingsFile: string): Promise<boolean> => (await whyNone(settingsFile)) === "missing";

/** An archived call: what was sent, as it is and parsed, and what came back. */
export interface ArchivedCall {
  request: Archived;
  response: Archived;
  /** The request's body; undefined when it is not JSON, as when magpie kept only its start. */
  json: unknown;
}

export type NoCall = { why: NoContentReason; error?: string };

export async function readCall(file: string): Promise<ArchivedCall | NoCall> {
  try {
    if ((await fsp.stat(file)).size > MAX_FILE_BYTES) return { why: "large" };
    const { request = {}, response = {} } = JSON.parse(await fsp.readFile(file, "utf8"));
    return { request, response, json: parsed(bodyOf(request)) };
  } catch (e) {
    return { why: "unread", error: safeErrorMessage(e) };
  }
}

/** The archived call of request `r`, or why there is none. */
export async function callOf(
  { archive, settingsFile }: ArchiveSource,
  r: ArchivedRequest,
): Promise<ArchivedCall | NoCall> {
  const file = r.route > 0 ? await findCall(archive, r) : null;
  return file ? readCall(file) : { why: await whyNone(settingsFile) };
}

/** What the model answered in an archived call, not masked. */
export const answerIn = (c: ArchivedCall): Said[] => answerOf(bodyOf(c.response));

/**
 * What request `r` carried both ways, from the archive, or why it cannot be shown. With `message`, only that message of
 * the request, whole.
 */
export async function requestContent(
  source: ArchiveSource,
  r: ArchivedRequest,
  message?: number,
): Promise<RequestContent> {
  const c = await callOf(source, r);
  if ("why" in c) return c;
  const { request, response, json } = c;
  const outline = outlineOf(json, message);
  if (message !== undefined)
    return { request: { head: "", headers: [], body: "", bytes: 0, cut: false, ...(outline ? { outline } : {}) } };
  const answer = answerIn(c);
  return {
    ...(outline
      ? { exchange: { from: "archive", added: partsOf(addedTo(messagesOf(json))), answer: partsOf(answer) } }
      : {}),
    request: {
      ...partOf(request, json, [request.method, request.path].filter(Boolean).join(" ")),
      ...(outline ? { outline } : {}),
    },
    response: partOf(response, parsed(bodyOf(response)), String(response.status || ""), wordsOf(answer)),
  };
}
