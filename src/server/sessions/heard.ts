// The questions of a session whose agent's file is not to be had, from magpie's recordings of its requests: a request
// made for a question ends with it, and those after it, made for the steps of the answer, with a tool's result. The
// recording lacks the words where the agent puts more after them, and then an answer that asked for no tool tells that
// the next request was made for something new, whose words the request archive has while it keeps that request, or a later
// one that sends the conversation again (held.ts). What each request was made for is kept in memory, so that a session
// that goes on is read on from where it was.
import type { SessionPart } from "../../shared/session.ts";
import { type ArchiveSource, callOf } from "../archive.ts";
import type { RawRecord } from "../recorded.ts";
import type { RecordingIndex } from "../recordings.ts";
import { addedTo, messagesOf } from "../requestOutline.ts";
import { maskKeys } from "../util.ts";
import { ASKED_CHARS, type Asked, askedText } from "./asked.ts";
import { type Held, keyOf } from "./held.ts";
import {
  type AgentLines,
  agentLines,
  type HeardSession,
  type JoinCache,
  LineReader,
  refOfTold,
  type Told,
  wordsOfTitle,
} from "./recording.ts";
import { type FirstSent, isAside, newStarts, ownQuestion, Replays } from "./replay.ts";
import type { LedgerTurn } from "./turns.ts";

/** A question heard in a recorded request, and what names its part on the page (SessionPart.ref). */
export interface Heard extends Asked {
  ref: string;
  /** What the model said first after it, for one whose own words are not to be had. */
  reply?: string;
}

/** What is kept of a request: its question, the user's texts it is the first with, and whether its answer ended a turn. */
interface Note {
  told: Told | null;
  starts: string[];
  /** Absent for a request beside the conversation. */
  ends?: boolean;
  /** What the model said first and last in its answer, as held.ts tells texts apart. */
  said?: [first: string, last: string];
  /** Whether the recording may lack words of the user's that this request was the first with. */
  cut?: boolean;
  /** The first words of its answer. */
  reply?: string;
}

/** Characters of an answer kept, to tell a question without words by. */
const REPLY_CHARS = 120;

/** Sessions whose questions are kept. */
const KEPT_SESSIONS = 16;

/** Whether an answer was the last of a turn: words, and no tool to wait for. */
function endsTurn(rec: RawRecord): boolean {
  const output = rec.parts.filter((p) => p.output);
  return output.some((p) => p.kind === "text") && !output.some((p) => p.kind === "tool_use");
}

function saidIn(rec: RawRecord): Note["said"] {
  const said = rec.parts.filter((p) => p.output && (p.kind === "text" || p.kind === "tool_use"));
  return said.length ? [keyOf(said[0].text), keyOf(said[said.length - 1].text)] : undefined;
}

const replyIn = (rec: RawRecord): string =>
  maskKeys(rec.parts.find((p) => p.output && p.kind === "text" && p.text.trim())?.text.trim() ?? "").slice(
    0,
    REPLY_CHARS,
  );

/** What the user asked in the request of `turn`, from the archive; undefined where that does not have it. */
async function archivedWords(source: ArchiveSource, turn: LedgerTurn | null): Promise<string | undefined> {
  const call = turn && (await callOf(source, { route: turn.routeId, time: turn.time }));
  if (!call || "why" in call) return undefined;
  return addedTo(messagesOf(call.json))
    .filter((p) => p.role === "user" && p.kind === "text")
    .map((p) => askedText(p.text))
    .filter(Boolean)
    .join("\n\n");
}

/** The conversation as the newest archived requests among `turns` send it again; null where none is kept. */
type LaterCopy = (id: string, turns: readonly LedgerTurn[]) => Promise<Held | null>;

export class HeardQuestions {
  private readonly index: RecordingIndex;
  private readonly joins: JoinCache;
  private readonly archive: ArchiveSource;
  private readonly later: LaterCopy;
  private readonly kept = new Map<string, Map<string, Note>>();
  /** The read of each session under way, which another waits for. */
  private readonly reading = new Map<string, Promise<unknown>>();

  constructor(index: RecordingIndex, joins: JoinCache, archive: ArchiveSource, later: LaterCopy = async () => null) {
    this.index = index;
    this.joins = joins;
    this.archive = archive;
    this.later = later;
  }

  /** The questions of session `id`, whose ledger rows are `turns`, oldest first. */
  async of(id: string, turns: LedgerTurn[]): Promise<Heard[]> {
    const of = await agentLines(this.index, id, turns, "", this.joins);
    const { told, replies } = await this.session(id, of);
    return told.flatMap((x, at): Heard[] => {
      if (!x) return [];
      const time = Math.min(of.lines[at].time, of.joins[at]?.time ?? Number.POSITIVE_INFINITY);
      const reply = replies?.get(at);
      return [{ time, text: x.text.slice(0, ASKED_CHARS), at, ref: refOfTold(at, x), ...(reply ? { reply } : {}) }];
    });
  }

  /** What each request of session `id`'s main agent was made for. */
  async session(id: string, of: AgentLines): Promise<HeardSession> {
    const run = (this.reading.get(id) ?? Promise.resolve()).catch(() => {}).then(() => this.read(id, of));
    this.reading.set(id, run);
    try {
      return await run;
    } finally {
      if (this.reading.get(id) === run) this.reading.delete(id);
    }
  }

  /** Reads the requests not read before. */
  private async read(id: string, { lines, joins }: AgentLines): Promise<HeardSession> {
    const known = this.kept.get(id) ?? new Map<string, Note>();
    this.kept.delete(id);
    this.kept.set(id, known);
    for (const old of [...this.kept.keys()].slice(0, Math.max(0, this.kept.size - KEPT_SESSIONS)))
      this.kept.delete(old);
    const reader = new LineReader();
    try {
      const first: FirstSent = new Map();
      const replays = new Replays((k) => reader.record(lines[k]), { first, timeOf: (k) => lines[k].time });
      const told: (Told | null)[] = [];
      const again = new Map<number, number>();
      const replies = new Map<number, string>();
      /** The question without words that the model has said nothing after yet. */
      let unanswered = -1;
      let ended = false;
      /** The question the agent is at work on. */
      let open = "";
      /** What the model said last. */
      let before = "";
      let copy: Held | null | undefined;
      for (const [k, line] of lines.entries()) {
        const key = `${line.file}:${line.start}`;
        let note = known.get(key);
        if (!note) {
          note = await this.noteOf(k, lines.length, replays, first, ended ? joins[k] : undefined);
          // The archive may have the words of the newest a moment later.
          if (note.told?.text !== "" || k < lines.length - 1) known.set(key, note);
        }
        if (note.cut && !note.told?.text && note.said) {
          if (copy === undefined)
            copy = await this.later(
              id,
              joins.filter((x) => x !== null),
            );
          // It has what was sent while the model worked too, which begins no turn.
          const words = copy?.asked.get(before, note.said[0]);
          if (words !== undefined) note.told = words ? { index: -1, text: words } : null;
        }
        before = note.said?.[1] ?? before;
        for (const x of note.starts) if (!first.has(x)) first.set(x, line.time);
        const isAgain = Boolean(note.told?.text) && note.told?.text === open;
        if (note.told && isAgain) again.set(k, note.told.index);
        told.push(isAgain ? null : note.told);
        if (note.told && !isAgain) unanswered = note.told.text ? -1 : k;
        if (unanswered >= 0 && note.reply) {
          replies.set(unanswered, note.reply);
          unanswered = -1;
        }
        open = note.told?.text || open;
        if (note.ends !== undefined) ended = note.ends;
        if (note.ends) open = "";
      }
      return { told, again, first, replies };
    } finally {
      await reader.close();
    }
  }

  /** Request `k` of `total`; `began` is its ledger row, if any, where the answer before it ended a turn. */
  private async noteOf(
    k: number,
    total: number,
    replays: Replays,
    first: FirstSent,
    began: LedgerTurn | null | undefined,
  ): Promise<Note> {
    const rec = await replays.record(k);
    if (!rec) return { told: null, starts: [] };
    if (isAside(rec)) {
      const words = await wordsOfTitle(k, rec, total, replays);
      const text = words && askedText(words.text);
      return { told: words && text ? { index: words.index, text } : null, starts: [] };
    }
    const starts = newStarts(rec, first);
    // A subagent's task, or the summing up of the conversation.
    if (rec.kind) return { told: null, starts };
    const ends = endsTurn(rec);
    const more = { said: saidIn(rec), cut: rec.cut, reply: replyIn(rec) };
    const { from } = ownQuestion(rec);
    if (from === Number.POSITIVE_INFINITY) {
      // One recorded whole has what it was made for, a tool's result.
      if (began === undefined || !rec.cut) return { told: null, starts, ends, ...more };
      const text = await archivedWords(this.archive, began);
      return { told: text === "" ? null : { index: -1, text: text ?? "" }, starts, ends, ...more };
    }
    const had = await replays.had(k, rec);
    for (const p of rec.parts) {
      if (p.output || p.index < from || p.role !== "user" || p.kind !== "text" || had.has(p.index)) continue;
      const text = askedText(p.text);
      if (text) return { told: { index: p.index, text }, starts, ends, ...more };
    }
    return { told: null, starts, ends, ...more };
  }
}

/** The questions of a conversation read whole from the request archive, whose times are not known. */
export const heardIn = (parts: readonly Pick<SessionPart, "role" | "kind" | "text">[]): Heard[] =>
  parts.flatMap((p, at) => {
    const text = p.role === "user" && p.kind === "text" ? askedText(p.text).slice(0, ASKED_CHARS) : "";
    return text ? [{ time: 0, text, at, ref: String(at) }] : [];
  });
