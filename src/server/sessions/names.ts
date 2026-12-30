// What sessions and subagents are called, for the views that rank them by cost: an id tells a reader nothing. A session
// goes by magpie's title of it or the assistant's chat it is, a subagent by the task Claude Code noted of it, and either
// by the first thing it was asked where magpie records the gateway's conversations, as a magpie that serves other
// computers has none of their agents' files. Names are read when a view shows an id without one, in the background, and
// kept over a restart: by then the first thing asked may be gone from where it was read.
import fs from "node:fs";
import path from "node:path";
import { DAY } from "../../shared/constants.ts";
import { formatFilterValue } from "../../shared/filters.ts";
import type { Ledger, Titles } from "../ledger.ts";
import type { RawRecord } from "../recorded.ts";
import { type RecordingIndex, recordingOn } from "../recordings.ts";
import { DIMENSIONS, EVERY, select } from "../stats.ts";
import { debugLog, maskKeys } from "../util.ts";
import { askedText } from "./asked.ts";
import type { MagpieSession, MagpieSessions } from "./magpie.ts";
import { readFirst } from "./recording.ts";
import { isCheck } from "./replay.ts";
import { readTasks } from "./subagents.ts";
import { sessionTurns } from "./turns.ts";

/** Characters of a name in a list, and of one shown on its own. */
const NAME_CHARS = 80;
const WHOLE_CHARS = 600;
/** Names kept of each kind, the oldest dropped first. */
const MAX_NAMES = 5000;
/** Characters of a name a list is sure to show: names that begin alike for so long look the same in it. */
const SHOWN_CHARS = 28;
/** Subagents whose tasks are kept, to tell apart those that begin alike. */
const MAX_TASKS = 500;
/** Subagents read before their names are given out: a session may have had hundreds. */
const READ_AT_ONCE = 40;
/** How long an id no name was found for is left alone. */
const RETRY_MS = 10 * 60_000;
/** Age at which the index of the recordings is good enough for many ids read one after another. */
const INDEX_AGE_MS = 5000;
/** How long before and after an agent's first request its recording is looked for among the session's. */
const NEAR_MS = 60_000;
/** Requests of a session read for its title, and for any words of its user's where the first have none. */
const TITLE_READS = 8;
const WORDS_READS = 60;

/** Claude Code's request for a line on where a session stands, for a user who was away. */
const RECAP_ASK = /^The user stepped away and is coming back/;
/** A link as Markdown writes it, of which a name has the words. */
const LINK = /\[([^\]\n]+)\]\([^)\s]*\)/g;
/** Claude Code's own request for a title of the session, around what the user said. */
const TITLE_ASK = /^<session>([\s\S]*?)<\/session>/;

/** A line that is only a tag around what follows. */
const TAG = /^<\/?[a-z][\w-]*>$/i;
/** A line that only says where the work is, as `Repository: /path` does. */
const PLACE = /^[\p{L}\d ]{1,30}[:：]\s*[`"']?(?:~?\/|[A-Z]:\\)/u;

const cutTo = (name: string, max: number): string => (name.length > max ? `${name.slice(0, max - 1)}…` : name);

/**
 * The first line of a text that says something, without its marks, cut to a name's length; one that only says where the
 * work is only where no other does; "" when none does.
 */
export function nameOf(text: string, max = NAME_CHARS): string {
  let place = "";
  for (const line of text.split("\n")) {
    const words = line
      .replace(LINK, "$1")
      .replace(/^[\s#>*-]+/, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!/[\p{L}\p{N}]/u.test(words) || TAG.test(words)) continue;
    const name = cutTo(words, max);
    if (!PLACE.test(words)) return name;
    place ||= name;
  }
  return place;
}

/** The title the model gave to Claude Code's request for one, in JSON or plain. */
function titleIn(rec: RawRecord): string {
  const said = rec.parts
    .filter((p) => p.output && p.kind === "text")
    .map((p) => p.text)
    .join("")
    .trim();
  try {
    const { title } = JSON.parse(said);
    return typeof title === "string" ? nameOf(maskKeys(title), WHOLE_CHARS) : "";
  } catch {
    return nameOf(maskKeys(said), WHOLE_CHARS);
  }
}

/** The model's words in a request's answer. */
const answerIn = (rec: RawRecord): string => rec.parts.find((p) => p.output && p.kind === "text")?.text ?? "";

/** The recap a recorded request gives of its session, for one whose user is not heard in the recordings. */
const recapIn = (rec: RawRecord): string =>
  rec.parts.some((p) => !p.output && p.role === "user" && RECAP_ASK.test(p.text)) ? maskKeys(answerIn(rec)) : "";

/** What a recorded request says of its session: the title it was given, else what the user asked in it. */
export function saidIn(rec: RawRecord): { title: string; text: string } {
  if (isCheck(rec)) return { title: "", text: "" };
  for (const p of rec.parts) {
    const text = !p.output && p.role === "user" && p.kind === "text" ? askedText(p.text) : "";
    if (!text) continue;
    const ask = TITLE_ASK.exec(text);
    return ask ? { title: titleIn(rec), text: askedText(ask[1]) } : { title: "", text };
  }
  return { title: "", text: "" };
}

/** How many characters all of `texts` begin with. */
function sharedStart(texts: readonly string[]): number {
  let n = 0;
  while (texts.every((x) => n < x.length && x[n] === texts[0][n])) n++;
  return n;
}

/**
 * Names of the subagents of a session by their tasks. Those that begin alike, as tasks written by one template do, go
 * by what follows where they part; tasks the same to the end are numbered.
 */
export function namesOf(tasks: ReadonlyMap<string, string>): Map<string, string> {
  const named = [...tasks].map(([id, text]) => ({ id, name: nameOf(text), text })).filter((x) => x.name);
  const alike = Map.groupBy(named, (x) => x.name.slice(0, SHOWN_CHARS));
  const names = new Map<string, string>();
  const used = new Map<string, number>();
  for (const group of alike.values()) {
    const shared = group.length > 1 ? sharedStart(group.map((x) => x.text)) : 0;
    const before = group[0].text.slice(0, shared);
    // From the start of the word they part in, or of its line where that is near.
    const line = before.lastIndexOf("\n") + 1;
    const word = shared - (/[\p{L}\p{N}_-]*$/u.exec(before)?.[0].length ?? 0);
    const from = line > 0 && shared - line < SHOWN_CHARS ? line : word;
    const parted = from > 0 && new Set(group.map((x) => x.text)).size > 1;
    for (const { id, name, text } of group) {
      const rest = parted ? nameOf(text.slice(from)) : "";
      const own = rest ? `…${rest}` : name;
      const n = (used.get(own) ?? 0) + 1;
      used.set(own, n);
      names.set(id, n > 1 ? `#${n} ${own}` : own);
    }
  }
  return names;
}

interface NamerOptions {
  ledger: () => Ledger;
  magpie: { remote: boolean };
  sessions: MagpieSessions;
  showText: () => boolean;
  chatTitle?: (id: string) => string;
  index: RecordingIndex;
  /** magpie's settings, which turn its recordings on. */
  settingsFile: string;
  /** The first thing asked in a session as other copies of its conversation have it; "" without one. */
  opened?: (id: string) => Promise<string>;
  /** Where the names are kept over a restart; in memory alone without it. */
  file?: string;
}

/** Ids of sessions and subagents to name. */
export interface Ids {
  sessions: Iterable<string>;
  subagents: Iterable<string>;
}

interface Namer {
  /** Has the ids without a name read; whether any of them is still being read, so that a name may follow shortly. */
  want(ids: Ids): boolean;
  /** Drops every name, as the setting that hides conversations hides what they began with. */
  forget(): void;
  /** Resolves when nothing is being read. */
  idle(): Promise<void>;
}

/** Characters of a first question in which files are looked for. */
const ASKED_CHARS = 4000;

const TEMPORARY =
  /\/(?:tmp|var\/folders)\/[^\s"'`\\()<>,;:|]*?([^\s"'`\\()<>,;:|/]+\.[A-Za-z][A-Za-z0-9]{0,5})(?![\w/])/g;
const PICTURE = /\.(?:png|jpe?g|gif|webp|heic|svg)$/i;

/** The names of the temporary files a text names, in the order it does; pictures are what a user pastes. */
export const taskFiles = (text: string): string[] => [
  ...new Set([...text.slice(0, ASKED_CHARS).matchAll(TEMPORARY)].map((m) => m[1]).filter((x) => !PICTURE.test(x))),
];

/** Paths of a text cut to the names of their files, which a name has no room for. */
const PATH = /@?(?:(?:~|\/[\w.@-]+)(?:\/[^\s"'`()<>,;:|/]+)+|\b[A-Za-z]:(?:\\+[^\s"'`()<>,;:|\\]+)+)\\*/g;

/**
 * What to call a session by what it was asked first: one given its task in a file by the last of the files, where it was
 * given more than one, as the others are what every session of its kind is given.
 */
export function askedName(text: string, max = NAME_CHARS): string {
  const files = taskFiles(text.split("\n", 1)[0]);
  if (files.length > 1) return files[files.length - 1].replace(/\.\w+$/, "");
  return nameOf(
    text.replace(PATH, (p) => p.split(/[\\/]/).findLast(Boolean) ?? p),
    max,
  );
}

/** Of sessions that were asked `texts`, those that begin like others, by what follows where they part. */
const partedNames = (texts: ReadonlyMap<string, string>): Map<string, string> =>
  new Map([...namesOf(texts)].filter(([, name]) => name.startsWith("…")));

/** Where an id's first row is: its time and its session, with the session's agent and gateway key. */
export interface Start {
  t: number;
  /** The time of the last row, or of a rollup entry that holds it. */
  last: number;
  session: string;
  agent: string;
  key: string;
}

/** The first and last row of each value of `dim` in the ledger. */
export function startsOf(ledger: Ledger, dim: "session" | "subagent", ids: readonly string[]): Map<string, Start> {
  const out = new Map<string, Start>();
  if (!ids.length) return out;
  const { tb, idx } = select(ledger.rowsFor([]), EVERY, { [dim]: formatFilterValue([...ids], false) });
  for (let k = 0; k < idx.length; k++) {
    const i = idx[k];
    const id = tb[dim].at(i);
    const known = out.get(id);
    if (known) known.last = tb.t[i];
    else {
      const key = DIMENSIONS.callerKey.id(tb, i);
      out.set(id, { t: tb.t[i], last: tb.t[i], session: tb.session.at(i), agent: tb.agent.at(i), key });
    }
  }
  return out;
}

const KEEP_MS = 2000;

interface KeptNames {
  titles: Titles;
  /** What the sessions named by their first question were asked, by id. */
  asked: Map<string, string>;
}

function keptIn(file: string): KeptNames | null {
  try {
    const { sessions, subagents, whole, asked } = JSON.parse(fs.readFileSync(file, "utf8"));
    return {
      titles: { sessions: new Map(sessions), subagents: new Map(subagents), whole: new Map(whole) },
      asked: new Map(asked),
    };
  } catch {
    return null;
  }
}

function keepIn(file: string, { titles, asked }: KeptNames): void {
  const { sessions, subagents, whole = new Map() } = titles;
  const lists = { sessions: [...sessions], subagents: [...subagents], whole: [...whole], asked: [...asked] };
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(lists), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function createNamer(o: NamerOptions): Namer {
  const { file = "" } = o;
  const kept = file && o.showText() ? keptIn(file) : null;
  if (file && !o.showText()) fs.rmSync(file, { force: true });
  let titles: Titles = kept?.titles ?? { sessions: new Map(), subagents: new Map() };
  let keeping: NodeJS.Timeout | null = null;
  const keep = (): void => {
    keeping ??= setTimeout(() => {
      keeping = null;
      try {
        keepIn(file, { titles, asked });
      } catch (e) {
        debugLog("keep the names of sessions", e);
      }
    }, KEEP_MS).unref();
  };
  const tried = { sessions: new Map<string, number>(), subagents: new Map<string, number>() };
  const queued = { sessions: new Set<string>(), subagents: new Set<string>() };
  let reading: { sessions: Set<string>; subagents: Set<string> } | null = null;
  let run: Promise<void> = Promise.resolve();
  /** What the subagents named by a recording were asked, by id. */
  const tasks = new Map<string, { session: string; text: string }>();
  const asked = kept?.asked ?? new Map<string, string>();

  /**
   * Notes names, those of sessions whole; a list has those that begin alike by where they part. An id keeps the name it
   * was given, whatever comes to begin like it.
   */
  const publish = (sessions: ReadonlyMap<string, string>, subagents: ReadonlyMap<string, string>): void => {
    if ((!sessions.size && !subagents.size) || !o.showText()) return;
    const merged = (known: ReadonlyMap<string, string>, more: ReadonlyMap<string, string>) =>
      new Map([...known, ...more].slice(-MAX_NAMES));
    const parted = new Map([...partedNames(asked)].filter(([id]) => !titles.sessions.has(id)));
    const listed = new Map([...sessions, ...parted].map(([id, name]) => [id, cutTo(name, NAME_CHARS)]));
    const cut = new Map([...sessions].filter(([, name]) => name.length > NAME_CHARS));
    for (const id of parted.keys()) cut.set(id, askedName(asked.get(id) ?? "", WHOLE_CHARS));
    titles = {
      sessions: merged(titles.sessions, listed),
      subagents: merged(titles.subagents, new Map([...subagents].filter(([id]) => !titles.subagents.has(id)))),
      whole: merged(titles.whole ?? new Map(), cut),
    };
    o.ledger().noteTitles(titles);
    if (file) keep();
  };

  /** What to call session `id` by what it was asked first, which is kept to tell it from others that begin alike. */
  const byQuestion = (id: string, text: string): string => {
    if (text && taskFiles(text.split("\n", 1)[0]).length < 2) asked.set(id, text.slice(0, ASKED_CHARS));
    for (const old of [...asked.keys()].slice(0, Math.max(0, asked.size - MAX_TASKS))) asked.delete(old);
    return askedName(text, WHOLE_CHARS);
  };

  /** What magpie lists of sessions on this machine, by id; none where it cannot be asked. */
  const listed = async (): Promise<Map<string, MagpieSession>> => {
    const r = await o.sessions.list();
    return new Map(r.ok ? r.value.map((s) => [s.id, s]) : []);
  };

  /** Names by magpie's list and the notes agents keep, of all the ids at once. */
  const byFiles = async (sessions: ReadonlySet<string>, starts: ReadonlyMap<string, Start>): Promise<void> => {
    const known = await listed();
    const names = new Map<string, string>();
    for (const id of sessions) {
      const name = nameOf(known.get(id)?.title || o.chatTitle?.(id) || "", WHOLE_CHARS);
      if (name) names.set(id, name);
    }
    const bySession = new Map<string, Set<string>>();
    for (const [id, { session }] of starts) bySession.set(session, (bySession.get(session) ?? new Set()).add(id));
    const notes = new Map<string, string>();
    for (const [session, ids] of bySession) {
      const s = known.get(session);
      if (!s) continue;
      for (const [id, { task }] of await readTasks(s.agent, s.file, ids)) {
        const name = nameOf(task);
        if (name) notes.set(id, name);
      }
    }
    publish(names, notes);
  };

  /** What the agent whose first request is at `start` was asked first, from magpie's recordings of its session. */
  const recorded = async (
    { t, last, session }: Start,
    subagent: string,
  ): Promise<{ title: string; text: string; recap: string }> => {
    const found = { title: "", text: "", recap: "" };
    // Recordings begin later than the session where they were turned on, or old days of them dropped, meanwhile.
    for (const at of new Set([t, last])) {
      const near = { start: at - NEAR_MS, end: (subagent ? at : at + DAY) + NEAR_MS };
      // One that began before the recordings is read from where its last day of them starts.
      if (!subagent && at !== t) near.start = at - DAY;
      const lines = (await o.index.linesOf(session, [at], INDEX_AGE_MS)).filter(
        (x) => x.time >= near.start && x.time < near.end,
      );
      if (!lines.length) continue;
      const turns = sessionTurns(o.ledger(), session, near);
      await readFirst(lines, turns, subagent, WORDS_READS, (rec, k) => {
        const { title, text } = saidIn(rec);
        found.title ||= title;
        found.text ||= text;
        found.recap ||= recapIn(rec);
        return Boolean(found.title || ((subagent || k >= TITLE_READS - 1) && (found.text || found.recap)));
      });
      if (found.title || found.text || found.recap) break;
    }
    return found;
  };

  const byRecordings = async (sessions: ReadonlySet<string>, starts: ReadonlyMap<string, Start>): Promise<void> => {
    const left = [...starts].filter(([id]) => !titles.subagents.has(id));
    const own = [
      ...startsOf(
        o.ledger(),
        "session",
        [...sessions].filter((id) => !titles.sessions.has(id)),
      ),
    ];
    if ((!left.length && !own.length) || o.magpie.remote || !(await recordingOn(o.settingsFile))) return;
    const names = new Map<string, string>();
    for (const [id, start] of own) {
      const { title, text, recap } = await recorded(start, "");
      const name = title || byQuestion(id, text) || nameOf(recap, WHOLE_CHARS);
      if (name) names.set(id, name);
    }
    const touched = new Set<string>();
    for (const [id, start] of left) {
      const { text } = await recorded(start, id);
      if (!text || !o.showText()) continue;
      tasks.set(id, { session: start.session, text });
      touched.add(start.session);
    }
    for (const id of [...tasks.keys()].slice(0, Math.max(0, tasks.size - MAX_TASKS))) tasks.delete(id);
    const named = [...touched].flatMap((session) => [
      ...namesOf(new Map([...tasks].flatMap(([id, x]) => (x.session === session ? [[id, x.text]] : [])))),
    ]);
    publish(names, new Map(named));
  };

  /** Names of the sessions still without one, whose recordings lack what was asked. */
  const byCopies = async (sessions: ReadonlySet<string>): Promise<void> => {
    for (const id of sessions) {
      if (titles.sessions.has(id) || !o.opened) continue;
      const name = byQuestion(id, await o.opened(id));
      if (name) publish(new Map([[id, name]]), new Map());
    }
  };

  const readQueued = async (): Promise<void> => {
    while (queued.sessions.size || queued.subagents.size) {
      const now = {
        sessions: new Set(queued.sessions),
        subagents: new Set([...queued.subagents].slice(0, READ_AT_ONCE)),
      };
      reading = now;
      queued.sessions.clear();
      for (const id of now.subagents) queued.subagents.delete(id);
      try {
        const starts = startsOf(o.ledger(), "subagent", [...now.subagents]);
        // A subagent shows with the session it is of.
        const sessions = new Set(now.sessions);
        for (const { session } of starts.values()) if (session && !titles.sessions.has(session)) sessions.add(session);
        await byFiles(sessions, starts);
        await byRecordings(sessions, starts);
        await byCopies(sessions);
      } catch (e) {
        debugLog("name sessions", e);
      }
      if (!o.showText()) continue;
      const at = Date.now();
      for (const id of now.sessions) tried.sessions.set(id, at);
      for (const id of now.subagents) tried.subagents.set(id, at);
    }
    reading = null;
  };

  const unnamed = (kind: "sessions" | "subagents", ids: Iterable<string>): string[] =>
    [...ids].filter((id) => id && !titles[kind].has(id) && !(Date.now() - (tried[kind].get(id) ?? 0) < RETRY_MS));

  return {
    want({ sessions, subagents }) {
      const ledger = o.ledger();
      if (!o.showText() || !ledger.ready) return false;
      if (ledger.titles !== titles && (titles.sessions.size || titles.subagents.size)) ledger.noteTitles(titles);
      const more = { sessions: unnamed("sessions", sessions), subagents: unnamed("subagents", subagents) };
      for (const kind of ["sessions", "subagents"] as const)
        for (const id of more[kind]) if (!reading?.[kind].has(id)) queued[kind].add(id);
      if (!reading && (queued.sessions.size || queued.subagents.size)) {
        reading = { sessions: new Set(), subagents: new Set() };
        run = readQueued();
      }
      return more.sessions.length > 0 || more.subagents.length > 0;
    },
    forget() {
      titles = { sessions: new Map(), subagents: new Map() };
      tasks.clear();
      asked.clear();
      if (keeping) clearTimeout(keeping);
      keeping = null;
      if (file) fs.rmSync(file, { force: true });
      for (const kind of ["sessions", "subagents"] as const) {
        tried[kind].clear();
        queued[kind].clear();
      }
      o.ledger().noteTitles(titles);
    },
    idle: () => run,
  };
}
