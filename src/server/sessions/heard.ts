// The questions of a session whose agent's file is not to be had, from magpie's recordings of its requests: a request
// that was made for a question ends with it, and those after it, made for the steps of the answer, with a tool's result.
// Which recorded request asked what is kept in memory, so that a session that goes on is read on from where it was.
import type { SessionPart } from "../../shared/session.ts";
import type { RawRecord } from "../recorded.ts";
import type { LineRef, RecordingIndex } from "../recordings.ts";
import { ASKED_CHARS, type Asked } from "./asked.ts";
import { askedText } from "./names.ts";
import { agentLines, type JoinCache, LineReader, wordsOfTitle } from "./recording.ts";
import { isAside, isReplayed, Replays } from "./replay.ts";
import type { LedgerTurn } from "./turns.ts";

/** A question heard in a recorded request, and what names its part on the page (SessionPart.ref). */
export interface Heard extends Asked {
  ref: string;
}

/** The part of a request that is the question it was made for, and the question's first words. */
type Told = { index: number; text: string } | null;

/** Sessions whose questions are kept. */
const KEPT_SESSIONS = 16;

/** The user's words a request ends with, those before the model's last answer left out; none for a tool's result. */
function lastWords(rec: RawRecord): { index: number; text: string }[] {
  const input = rec.parts.filter((p) => !p.output && p.ok);
  const said = input.findLastIndex((p) => p.role === "assistant");
  return input
    .slice(said + 1)
    .filter((p) => p.role === "user" && p.kind === "text")
    .map((p) => ({ index: p.index, text: askedText(p.text) }))
    .filter((p) => p.text);
}

/** The question request `k` of `total` was made for, or for one that asks for a title, the one it alone tells of. */
async function toldIn(k: number, total: number, replays: Replays): Promise<Told> {
  const rec = await replays.record(k);
  if (!rec) return null;
  if (isAside(rec)) {
    const words = await wordsOfTitle(k, rec, total, replays);
    const text = words && askedText(words.text);
    return words && text ? { index: words.index, text } : null;
  }
  const words = lastWords(rec);
  if (!words.length) return null;
  const to = await replays.to(k, rec);
  return words.find((x) => rec.parts.some((p) => p.index === x.index && !isReplayed(p, to))) ?? null;
}

export class HeardQuestions {
  private readonly index: RecordingIndex;
  private readonly joins: JoinCache;
  private readonly kept = new Map<string, Map<string, Told>>();
  /** The read of each session under way, which another waits for. */
  private readonly reading = new Map<string, Promise<unknown>>();

  constructor(index: RecordingIndex, joins: JoinCache) {
    this.index = index;
    this.joins = joins;
  }

  /** The questions of session `id`, whose ledger rows are `turns`, oldest first. */
  async of(id: string, turns: LedgerTurn[]): Promise<Heard[]> {
    const { lines, joins } = await agentLines(this.index, id, turns, "", this.joins);
    const run = (this.reading.get(id) ?? Promise.resolve()).catch(() => {}).then(() => this.toldBy(id, lines));
    this.reading.set(id, run);
    try {
      const told = await run;
      return told.flatMap((x, at): Heard[] =>
        x
          ? [
              {
                time: Math.min(lines[at].time, joins[at]?.time ?? Number.POSITIVE_INFINITY),
                text: x.text.slice(0, ASKED_CHARS),
                at,
                ref: `${at}.${x.index}`,
              },
            ]
          : [],
      );
    } finally {
      if (this.reading.get(id) === run) this.reading.delete(id);
    }
  }

  /** What each of `lines` was made for; only those not read before are read. */
  private async toldBy(id: string, lines: readonly LineRef[]): Promise<Told[]> {
    const known = this.kept.get(id) ?? new Map<string, Told>();
    this.kept.delete(id);
    this.kept.set(id, known);
    for (const old of [...this.kept.keys()].slice(0, Math.max(0, this.kept.size - KEPT_SESSIONS)))
      this.kept.delete(old);
    const reader = new LineReader();
    try {
      const replays = new Replays((k) => reader.record(lines[k]));
      const out: Told[] = [];
      for (const [k, line] of lines.entries()) {
        const key = `${line.file}:${line.start}`;
        let told = known.get(key);
        if (told === undefined) {
          told = await toldIn(k, lines.length, replays);
          known.set(key, told);
        }
        out.push(told);
      }
      return out;
    } finally {
      await reader.close();
    }
  }
}

/** The questions of a conversation read whole from the request archive, whose times are not known. */
export const heardIn = (parts: readonly Pick<SessionPart, "role" | "kind" | "text">[]): Heard[] =>
  parts.flatMap((p, at) => {
    const text = p.role === "user" && p.kind === "text" ? askedText(p.text).slice(0, ASKED_CHARS) : "";
    return text ? [{ time: 0, text, at, ref: String(at) }] : [];
  });
