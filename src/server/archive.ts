// What a request carried, from magpie's request archive on this computer. With its setting on, magpie keeps each call as
// `request-archive/<UTC day>/<HHMMSS>-<id>.json` beside its settings, secrets taken out. The usage records do not name
// the file, so a request's is looked for among those begun about when it was, by the routing number at a file's start.
import fsp from "node:fs/promises";
import path from "node:path";
import type { ContentPart, NoContentReason, RequestContent } from "../shared/requestContent.ts";
import { isRecord, maskDeep, maskKeys, safeErrorMessage } from "./util.ts";

const DAY = 86_400_000;
/** A request may wait in magpie's queues this long before the try its record is of. */
const WAIT_MS = 10 * 60_000;
const LATE_MS = 5_000;
/** The archived call begins with its id, its number and its route. */
const HEAD_BYTES = 1024;
const MAX_FILE_BYTES = 64 << 20;
/** Characters of a body sent to the page. */
const BODY_CHARS = 300_000;

export interface ArchivedRequest {
  /** magpie's routing number, which all tries of a request share. */
  route: number;
  /** The record's time and duration, ms. */
  time: number;
  ms: number;
}

const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** Files of calls begun from `from` to `to`, those nearest to `near` first. */
async function filesOf(dir: string, from: number, to: number, near: number): Promise<string[]> {
  const found: { file: string; off: number }[] = [];
  for (let day = Date.parse(utcDay(from)); day <= to; day += DAY) {
    const folder = path.join(dir, utcDay(day));
    for (const name of await fsp.readdir(folder).catch(() => [])) {
      const m = /^(\d\d)(\d\d)(\d\d)-[0-9a-z]+\.json$/.exec(name);
      if (!m) continue;
      const at = day + (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000;
      if (at + 999 >= from && at <= to) found.push({ file: path.join(folder, name), off: Math.abs(at - near) });
    }
  }
  return found.sort((a, b) => a.off - b.off).map((x) => x.file);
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

async function findCall(dir: string, { route, time, ms }: ArchivedRequest): Promise<string | null> {
  const begun = time - ms;
  for (const file of await filesOf(dir, begun - WAIT_MS, time + LATE_MS, begun))
    if ((await routeOf(file)) === route) return file;
  return null;
}

/** An event of a streamed reply, in any of the providers' shapes. */
interface StreamEvent {
  type?: string;
  delta?: string | { text?: string };
  choices?: { delta?: { content?: string | null } }[];
  candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] } }[];
}

/** The words of a streamed reply, from the pieces its events carry in OpenAI's, Anthropic's or Gemini's names. */
export function streamedText(body: string): string {
  let out = "";
  for (const line of body.split("\n")) {
    if (!line.startsWith("data:")) continue;
    let ev: unknown;
    try {
      ev = JSON.parse(line.slice(5));
    } catch {
      continue;
    }
    if (!isRecord(ev)) continue;
    const { type, delta, choices, candidates } = ev as StreamEvent;
    if (typeof delta === "string") out += type?.endsWith("output_text.delta") ? delta : "";
    else out += delta?.text ?? choices?.[0]?.delta?.content ?? "";
    for (const part of candidates?.[0]?.content?.parts ?? []) if (!part.thought) out += part.text ?? "";
  }
  return out;
}

function partOf(raw: unknown, head: string): ContentPart {
  const p = isRecord(raw) ? raw : {};
  const text = typeof p.body === "string" ? p.body : "";
  let body: string;
  let words = "";
  try {
    body = JSON.stringify(maskDeep(JSON.parse(text)), null, 2);
  } catch {
    body = maskKeys(text);
    words = maskKeys(streamedText(text)).slice(0, BODY_CHARS);
  }
  return {
    head,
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

/** What request `r` carried both ways, from the archive in `dir`, or why it cannot be shown. */
export async function requestContent(dir: string, settingsFile: string, r: ArchivedRequest): Promise<RequestContent> {
  const file = r.route > 0 ? await findCall(dir, r) : null;
  if (!file) return { why: await whyNone(settingsFile) };
  try {
    if ((await fsp.stat(file)).size > MAX_FILE_BYTES) return { why: "large" };
    const { request, response } = JSON.parse(await fsp.readFile(file, "utf8"));
    return {
      request: partOf(request, [request?.method, request?.path].filter(Boolean).join(" ")),
      response: partOf(response, String(response?.status || "")),
    };
  } catch (e) {
    return { why: "unread", error: safeErrorMessage(e) };
  }
}
