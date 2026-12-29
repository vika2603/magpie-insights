// Which session launched another. An agent that runs others in terminals of its own, rather than as its subagents, leaves
// no mark of it in their requests. It gives each its task in a file, though: what the launched one is asked first names a
// temporary file that a command of the other's named just before. Read from magpie's recordings in the background, and
// kept in memory alone.
import type { Ledger } from "../ledger.ts";
import { type RecordingIndex, recordingOn } from "../recordings.ts";
import { debugLog } from "../util.ts";
import { type Start, saidIn, startsOf, taskFiles } from "./names.ts";
import { LineReader, readFirst } from "./recording.ts";
import { sessionTurns } from "./turns.ts";

/** How long before a session began its launch is looked for, and how much its clock may be ahead. */
const BEFORE_MS = 10 * 60_000;
const AHEAD_MS = 5000;
/** How long after its first request what a session was asked first is looked for. */
const FIRST_MS = 10 * 60_000;
const FIRST_READS = 8;
/** A session this young may not have its first question recorded yet, and is looked at again. */
const YOUNG_MS = 10 * 60_000;
const RETRY_MS = 60_000;
/** Age at which the index of the recordings is good enough for many sessions looked at one after another. */
const INDEX_AGE_MS = 5000;
export interface Launches {
  /** Has the sessions that launched these looked for; whether any still is. */
  want(ids: Iterable<string>): boolean;
  /** The first of those that launched `id`, one another; "" when none is known to have. */
  topOf(id: string): string;
  /** The sessions `id` launched, and those they did. */
  under(id: string): string[];
  /** Drops what was found, as the setting that hides conversations hides what they tell. */
  forget(): void;
  /** Resolves when nothing is being read. */
  idle(): Promise<void>;
}

export interface LaunchesOptions {
  ledger: () => Ledger;
  magpie: { remote: boolean };
  showText: () => boolean;
  index: RecordingIndex;
  settingsFile: string;
}

export function createLaunches(o: LaunchesOptions): Launches {
  /** By session, the one that launched it; "" for one that none did. */
  const found = new Map<string, string>();
  const tried = new Map<string, number>();
  const queued = new Set<string>();
  const files = new Map<string, readonly string[]>();
  let reading: ReadonlySet<string> = new Set();
  let run: Promise<void> | null = null;

  /** The task files the first question of a session names. */
  const filesOf = async (id: string, start: Start | undefined): Promise<readonly string[]> => {
    const known = files.get(id);
    if (known) return known;
    if (!start) return [];
    const lines = (await o.index.linesOf(id, [start.t], INDEX_AGE_MS)).filter((x) => x.time < start.t + FIRST_MS);
    let text = "";
    await readFirst(
      lines,
      sessionTurns(o.ledger(), id, { start: start.t, end: start.t + FIRST_MS }),
      "",
      FIRST_READS,
      (rec) => {
        text ||= saidIn(rec).text;
        return text !== "";
      },
    );
    const named = taskFiles(text);
    if (text) files.set(id, named);
    return named;
  };

  /** The session whose command named one of the files last before `id` began, unless it was given that file as well. */
  const parentOf = async (id: string, start: Start): Promise<string> => {
    const named = await filesOf(id, start);
    if (!named.length) return "";
    const lines = await o.index.linesIn(start.t - BEFORE_MS, start.t + AHEAD_MS, INDEX_AGE_MS);
    const reader = new LineReader();
    try {
      for (const line of lines.reverse()) {
        if (line.session === id) continue;
        const rec = await reader.record(line);
        const called = (rec?.parts ?? []).filter((p) => p.output && p.kind === "tool_use").map((p) => p.text);
        const shared = named.filter((f) => called.some((c) => c.includes(f)));
        if (!shared.length) continue;
        const other = startsOf(o.ledger(), "session", [line.session]).get(line.session);
        if (other?.key !== start.key) continue;
        const its = await filesOf(line.session, other);
        if (!shared.every((f) => its.includes(f))) return line.session;
        const parent = found.get(line.session);
        if (parent) return parent;
      }
    } finally {
      await reader.close();
    }
    return "";
  };

  const readQueued = async (): Promise<void> => {
    while (queued.size) {
      const ids = [...queued];
      reading = new Set(ids);
      queued.clear();
      try {
        if (await recordingOn(o.settingsFile)) {
          const starts = [...startsOf(o.ledger(), "session", ids)].sort((a, b) => a[1].t - b[1].t);
          for (const [id, start] of starts) {
            const parent = await parentOf(id, start);
            if (!o.showText()) break;
            if (parent || Date.now() - start.t > YOUNG_MS) found.set(id, parent);
          }
        }
      } catch (e) {
        debugLog("look for launched sessions", e);
      }
      for (const id of ids) tried.set(id, Date.now());
    }
    reading = new Set();
  };

  const topOf = (id: string): string => {
    if (!o.showText()) return "";
    const seen = new Set([id]);
    let top = id;
    for (let p = found.get(top); p && !seen.has(p); p = found.get(top)) seen.add((top = p));
    return top === id ? "" : top;
  };

  return {
    want(ids) {
      if (o.magpie.remote || !o.showText() || !o.ledger().ready) return false;
      const more = [...ids].filter((id) => !found.has(id) && !(Date.now() - (tried.get(id) ?? 0) < RETRY_MS));
      for (const id of more) if (!reading.has(id)) queued.add(id);
      if (queued.size)
        run ??= readQueued().finally(() => {
          run = null;
        });
      return more.length > 0;
    },
    topOf,
    forget() {
      for (const known of [found, tried, files]) known.clear();
      queued.clear();
    },
    under: (id) => [...found.keys()].filter((x) => topOf(x) === id),
    idle: () => run ?? Promise.resolve(),
  };
}
