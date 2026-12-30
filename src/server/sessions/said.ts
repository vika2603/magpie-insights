// Finds words in what was said: every place of one conversation that has them, and the sessions among magpie's
// recordings that do, which magpie's own search knows nothing of.
import fsp from "node:fs/promises";
import { type SessionHit, type SessionPart, says } from "../../shared/session.ts";
import type { SessionPassage } from "../../shared/views.ts";
import { recordOf } from "../recorded.ts";
import type { LineRef, RecordedFile, RecordingIndex } from "../recordings.ts";
import { isPutThere } from "../requestOutline.ts";
import { maskKeys } from "../util.ts";
import { passageOf } from "./magpie.ts";
import { isAside, isReminder, isSummingUp } from "./replay.ts";

/** The parts with every one of `terms`; what an agent puts among the messages is not looked through. */
export const hitsIn = (parts: readonly SessionPart[], terms: readonly string[]): SessionHit[] =>
  parts
    .filter((p) => p.kind !== "context" && p.role !== "system" && p.text && says(p.text, terms))
    .map(({ at, ref, question, midTurn, kind }) => ({
      at,
      ...(ref === undefined ? {} : { ref }),
      ...(midTurn ? { question } : {}),
      ...(kind === "text" ? {} : { step: true as const }),
    }));

/** Sessions a search gives at most, as many as magpie's own. */
const MOST = 100;
const FILES_AT_ONCE = 4;
const CHUNK_BYTES = 4 << 20;
/** A longer line is not looked through, as it would have to be held whole. */
const MOST_LINE_BYTES = 64 << 20;

const INPUT = Buffer.from('"input":[');
/** Where the user's words begin in a recorded line, else the model's: the rules before them are most of the line. */
const SAID_FROM = [
  { mark: Buffer.from('{"role":"user"'), input: "" },
  { mark: Buffer.from('"output":['), input: "]," },
];

/** What JSON may write otherwise than it is, the space between words, and letters whose bytes tell no case. */
const REWRITTEN = /[\s"\\<>&\p{Cc}]+|(?![a-z])\p{LC}/u;
/** The longest piece of a term that stands in a line of JSON as it is. */
const pieceOf = (term: string): string =>
  term.split(REWRITTEN).reduce((most, x) => (x.length > most.length ? x : most), "");
/** Bytes compare as characters do once both are put in lower case the same way. */
const bytesOf = (b: Buffer): string => b.toString("latin1").toLowerCase();

/** What was said in the request on `line`; none for one the agent made for itself. */
function textsOf(line: Buffer, from: number, input: string): string[] {
  const head = line.toString("utf8", 0, line.indexOf(INPUT) + INPUT.length);
  let rec: ReturnType<typeof recordOf> = null;
  try {
    rec = recordOf(JSON.parse(head + input + line.toString("utf8", from)));
  } catch {}
  if (!rec || isAside(rec) || isSummingUp(rec)) return [];
  return rec.parts
    .filter((p) => p.ok && p.kind === "text" && p.role !== "system" && !isReminder(p))
    .filter((p) => p.output || p.role !== "user" || !isPutThere(p.text))
    .map((p) => maskKeys(p.text));
}

/** The words around the first of `terms` in a text. */
export function passageIn(said: string, terms: readonly string[]): SessionPassage {
  const text = said.replace(/\s+/g, " ").trim();
  const at = text.toLowerCase().indexOf(terms[0]);
  const end = at + terms[0].length;
  return passageOf({ before: text.slice(0, at), match: text.slice(at, end), after: text.slice(end) });
}

interface Spoken {
  time: number;
  passage: SessionPassage;
}

/** The subagent that sent each recorded request of a session, by the request's place in its file; null without any. */
type SubagentsOf = (session: string) => Promise<ReadonlyMap<string, string> | null>;
export const placeOf = ({ file, start }: Pick<LineRef, "file" | "start">): string => `${file}:${start}`;

/** The newest passage of each session in `file` that has `terms`: the main agent's, else a subagent's. */
async function searchFile(
  { file, lines }: RecordedFile,
  terms: readonly string[],
  subagentsOf: SubagentsOf,
): Promise<Map<string, Spoken>> {
  const found = new Map<string, Spoken>();
  const pieces = terms.map((x) => bytesOf(Buffer.from(pieceOf(x))));
  // Words without cases, such as Chinese ones, tell of many lines at once that none has them.
  const caseless = terms.map(pieceOf).filter((x) => x && x === x.toUpperCase());
  await using fh = await fsp.open(file, "r").catch(() => null);
  if (!fh) return found;
  let buf = Buffer.allocUnsafe(CHUNK_BYTES);
  for (let k = lines.length - 1; k >= 0; k--) {
    const { end } = lines[k];
    let first = k;
    while (first > 0 && end - lines[first - 1].start <= CHUNK_BYTES) first--;
    const { start } = lines[first];
    if (end - start > MOST_LINE_BYTES) continue;
    if (end - start > buf.length) buf = Buffer.allocUnsafe(end - start);
    const { bytesRead } = await fh.read(buf, 0, end - start, start);
    const read = buf.subarray(0, bytesRead);
    if (!caseless.every((x) => read.includes(x))) {
      k = first;
      continue;
    }
    for (; k >= first; k--) {
      const x = lines[k];
      const known = found.get(x.session);
      if ((known && !known.passage.agent) || x.end - start > bytesRead) continue;
      const line = buf.subarray(x.start - start, x.end - start);
      const at = SAID_FROM.map((s) => ({ ...s, from: line.indexOf(s.mark) })).find((s) => s.from >= 0);
      if (!at) continue;
      const raw = bytesOf(line.subarray(at.from));
      if (!pieces.every((p) => raw.includes(p))) continue;
      const said = textsOf(line, at.from, at.input).findLast((text) => says(text, terms));
      const agent = said === undefined ? "" : (await subagentsOf(x.session))?.get(placeOf({ file, start: x.start }));
      if (said === undefined || (agent && known)) continue;
      found.set(x.session, { time: x.time, passage: { ...passageIn(said, terms), ...(agent ? { agent } : {}) } });
    }
    k++;
  }
  return found;
}

export interface SaidInRecords {
  hits: Map<string, SessionPassage>;
  /** There are more than these. */
  more: boolean;
}

/** The sessions among the recordings in which all of `terms` were said, the newest first, each with a passage. */
export async function searchRecorded(
  index: RecordingIndex,
  terms: readonly string[],
  subagentsOf: SubagentsOf,
): Promise<SaidInRecords> {
  const newest = new Map<string, Spoken>();
  const files = terms.length ? await index.recorded() : [];
  const next = async (): Promise<void> => {
    for (let x = files.pop(); x; x = files.pop())
      for (const [session, hit] of await searchFile(x, terms, subagentsOf)) {
        const known = newest.get(session);
        const [own, knownOwn] = [!hit.passage.agent, !known?.passage.agent];
        if (!known || (own === knownOwn ? hit.time > known.time : own)) newest.set(session, hit);
      }
  };
  await Promise.all(Array.from({ length: FILES_AT_ONCE }, next));
  const all = [...newest].sort(([, a], [, b]) => b.time - a.time);
  return { hits: new Map(all.slice(0, MOST).map(([id, x]) => [id, x.passage])), more: all.length > MOST };
}
