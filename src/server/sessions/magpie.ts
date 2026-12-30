// What magpie knows of the agents' sessions on this machine, whether they went through its gateway or not: their list,
// a search of what was said in them, and one session's conversation. magpie has no HTTP endpoint for them, so this
// module, and no other, runs `magpie sessions …`; nothing of the command shows in what it gives. It runs when it is
// asked and at no other time, and once for one question however many ask it at the same time. magpie answers only for
// the agents the user allowed it to read, so nothing else may be read of a session it does not give.
import os from "node:os";
import { t } from "../../shared/i18n.ts";
import type { NoTextReason, SessionPart } from "../../shared/session.ts";
import type { IndexProgress, SessionPassage } from "../../shared/views.ts";
import { runMagpieCli } from "../tools/cli.ts";
import { debugFallback, maskKeys } from "../util.ts";
import { FULL_CHARS, PART_CHARS, partOf, str } from "./parts.ts";

/** A session as magpie lists it, from the transcript its agent keeps. Its title and folder have keys masked. */
export interface MagpieSession {
  id: string;
  /** The agent's id as the ledger names it: Claude Desktop's sessions are its own there. */
  agent: string;
  title: string;
  /** The folder it ran in, whole. */
  cwd: string;
  first: number;
  last: number;
  /** The costliest first. */
  models: string[];
  /** Tokens of its own requests, and their cost at list prices; its subagents' own sessions are not in them. */
  tokens: number;
  cost: number;
  /** The command that resumes it. */
  resume: string;
  /** The agent's file of it; for the service alone, never sent. */
  file: string;
}

/** Sessions in which every word was said, each with a passage. */
export interface SaidResult {
  hits: Map<string, SessionPassage>;
  /** Whether more sessions have the words than were given. */
  more: boolean;
  /** magpie is still indexing what was said, which it does once: how many sessions, the newest first, were searched. */
  indexing?: IndexProgress;
}

/** Some of a session's conversation, in the order it was said. */
export interface SessionText {
  session: MagpieSession;
  parts: SessionPart[];
  /** The position it starts at, and where the parts after it do; null at the end. */
  from: number;
  next: number | null;
  /** For a find: magpie says that no part has the words, and these are the first. */
  missed?: true;
}

/**
 * What to read: the parts from a position on or before one, as many as a page holds; the last ones, `last` being how
 * many there are as far as is known, 0 where it is not; the page words are found on, those in quotes side by side; or
 * one part whole.
 */
export type ReadWhat = { from: number } | { before: number } | { last: number } | { find: string } | { part: number };

export type Answer<T> = { ok: true; value: T } | { ok: false; why: NoTextReason; error: string };

export interface MagpieSessions {
  /** Every session, newest first, at most LIST_MS old. */
  list(): Promise<Answer<MagpieSession[]>>;
  /** The list there is, `older` than that while the next one is on its way; the first is waited for. */
  latest(): Promise<{ answer: Answer<MagpieSession[]>; older: boolean }>;
  /** The sessions last listed, however long ago, without asking magpie; none before the first list. */
  kept(): readonly MagpieSession[];
  /** Whether a session at work since `since` is missing from a list made well after, so that magpie has nothing of it. */
  lacks(id: string, since: number): boolean;
  /** Searches what was said, waiting up to `waitMs` for magpie to index what is new in it. */
  search(words: string, waitMs?: number): Promise<Answer<SaidResult>>;
  /** Reads session `id`; `agent` as the ledger has it, when it does. */
  read(id: string, agent: string, what: ReadWhat): Promise<Answer<SessionText>>;
  /** Has the next list and search come from magpie. */
  refresh(): void;
}

/** How long a list is given again before magpie is asked anew, and the last search, for the pages of its results. */
const LIST_MS = 10_000;
/** An agent may write its session's file this long after the session's first request. */
const WRITTEN_MS = 60_000;
const SEARCH_MS = 60_000;
/** Sessions of one list at most, far more than an agent keeps. */
const LIST_LIMIT = 100_000;
/** Sessions one search gives at most, the most magpie allows. */
const SEARCH_LIMIT = 100;
/**
 * How long a search of the page's waits for magpie's index. The first index of a long history takes a minute: the page
 * shows what is found so far and searches again, and magpie goes on from the sessions it has read.
 */
const INDEX_WAIT_MS = 4000;
const INDEX_WAIT_MAX_MS = 60_000;
/** Time a search takes besides: to list the sessions, and to read those that have the words. */
const SEARCH_MARGIN_MS = 15_000;
/** Parts read back from a place, about as many as one page of magpie's holds. */
const BACK_PARTS = 120;

const AGENT_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const text = (v: unknown): string => (typeof v === "string" ? v : "");
const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" ? (v as Record<string, unknown>) : {};

function sessionOf(raw: unknown): MagpieSession {
  const s = record(raw);
  return {
    id: text(s.id),
    agent: text(s.app) || text(s.agent),
    title: str(s.title),
    cwd: str(s.cwd, 400),
    first: Date.parse(text(s.start)) || 0,
    last: Date.parse(text(s.last)) || 0,
    models: (Array.isArray(s.models) ? s.models.map(record) : [])
      .sort((a, b) => num(b.cost) - num(a.cost))
      .map((m) => text(m.model))
      .filter(Boolean),
    tokens: num(s.input) + num(s.output) + num(s.cache_read) + num(s.cache_write),
    cost: num(s.cost),
    resume: text(s.resume),
    file: text(s.path).replace(/^~(?=\/)/, os.homedir()),
  };
}

/** Characters of a passage kept on each side of its match. */
const PASSAGE_SIDE = 120;
/** A run of a credential's characters where a text was cut at its start, which may be the end of one. */
const CUT_TOKEN = /^…[\w+/=.-]{12,}/;

/**
 * A passage with its keys masked. A key may run through the match, so the passage is masked whole; where that changed
 * the match, its words are no longer told apart.
 */
export function passageOf(raw: unknown): SessionPassage {
  const h = record(raw);
  const before = text(h.before).replace(CUT_TOKEN, "…");
  const match = text(h.match);
  const after = text(h.after);
  const whole = maskKeys(before + match + after);
  const lead = maskKeys(before);
  if (!match || !whole.startsWith(lead + match))
    return { before: whole.slice(0, 2 * PASSAGE_SIDE), match: "", after: "" };
  return {
    before: lead.slice(-PASSAGE_SIDE),
    match,
    after: whole.slice(lead.length + match.length).slice(0, PASSAGE_SIDE),
  };
}

/** A part magpie cut to PART_CHARS around the words found has an ellipsis more at each end. */
const CUT_MARKS = 2;

function sessionTextOf(data: unknown, whole: boolean): SessionText {
  const j = record(data);
  const tr = record(j.transcript);
  const from = num(tr.from);
  const raw = Array.isArray(tr.parts) ? tr.parts : [];
  const parts: SessionPart[] = [];
  raw.forEach((x, k) => {
    const p = partOf(x, from + k, whole ? FULL_CHARS : PART_CHARS + CUT_MARKS);
    if (!p) return;
    const left = num(record(x).cut);
    if (left > 0) {
      p.cut = (p.cut || 0) + left;
      // A long part is cut around the words found in it.
      p.text = p.text.replace(CUT_TOKEN, "…");
    }
    if (p.cut) p.ref = String(p.at);
    parts.push(p);
  });
  return { session: sessionOf(j.session), parts, from, next: typeof j.next === "number" && raw.length ? j.next : null };
}

export function createMagpieSessions({
  bin,
  magpie,
  indexWaitMs = INDEX_WAIT_MS,
}: {
  /** magpie's executable; "" when there is none. */
  bin: string;
  magpie: { remote: boolean };
  indexWaitMs?: number;
}): MagpieSessions {
  /** The runs under way, by their question. */
  const running = new Map<string, Promise<Answer<unknown>>>();
  let listed: { at: number; answer: Answer<MagpieSession[]> } | null = null;
  let kept: MagpieSession[] = [];
  let keptAt = 0;
  let searched: { at: number; words: string; answer: Answer<SaidResult> } | null = null;
  /** The sessions indexed when a search last ran out of time, and how long the next one waits. */
  const index = { done: -1, waitMs: indexWaitMs };

  const run = async (args: readonly string[], maxMb: number, timeoutMs = 15_000): Promise<Answer<unknown>> => {
    if (magpie.remote) return { ok: false, why: "remote", error: "" };
    if (!bin) return { ok: false, why: "unread", error: "" };
    const key = args.join("\n");
    let answer = running.get(key);
    if (!answer) {
      answer = ask(args, maxMb, timeoutMs).finally(() => running.delete(key));
      running.set(key, answer);
    }
    return answer;
  };

  const ask = async (args: readonly string[], maxMb: number, timeoutMs: number): Promise<Answer<unknown>> => {
    // Texts are masked here as they are taken, only as much of each as is shown.
    const r = await runMagpieCli(["sessions", ...args], {
      bin,
      timeoutMs,
      maxBuffer: maxMb * 1024 * 1024,
      json: true,
      mask: false,
    });
    if (r.ok && r.data && typeof r.data === "object") return { ok: true, value: r.data };
    let why: NoTextReason = "unread";
    if (/not allowed/i.test(r.stderr)) why = "denied";
    else if (/no session/i.test(r.stderr)) why = "none";
    return { ok: false, why, error: r.ok ? t("magpie's answer could not be read") : r.stderr };
  };

  /**
   * A page of a conversation, as long as magpie makes one, which takes it no longer than a short one; or, `whole`, the
   * part at `from` alone.
   */
  const show = async (
    ref: string,
    { from = 0, find = "", whole = false }: { from?: number; find?: string; whole?: boolean },
  ): Promise<Answer<SessionText>> => {
    const args = ["show", ref, "--json"];
    if (from) args.push("--from", String(from));
    if (find) args.push("--find", find);
    // The page starts at the part, which is then its first whatever its length.
    if (whole) args.push("--full", "--max-chars", "1");
    // A part loaded whole may be megabytes before it is cut.
    const r = await run(args, whole ? 64 : 8);
    return r.ok ? { ok: true, value: sessionTextOf(r.value, whole) } : r;
  };

  /** The parts right before position `before`. */
  const showBefore = async (ref: string, before: number): Promise<Answer<SessionText>> => {
    const parts: SessionPart[] = [];
    let from = Math.max(0, before - BACK_PARTS);
    let r: Answer<SessionText>;
    // A page of long parts ends before `before`, and is read on from there.
    do {
      r = await show(ref, { from });
      if (!r.ok) return r;
      parts.push(...r.value.parts.filter((p) => p.at < before));
      from = r.value.next ?? before;
    } while (from < before);
    return { ok: true, value: { ...r.value, parts, from: parts[0]?.at ?? before, next: before } };
  };

  /**
   * The last parts. magpie tells where a conversation ends only on the page that ends it, so that page is looked for:
   * from near the `count` of parts, ahead by longer and longer steps, and back by halves once past the end.
   */
  const showLast = async (ref: string, count: number): Promise<Answer<SessionText>> => {
    let from = Math.max(0, count - BACK_PARTS);
    /** A position known to have a part, and the lowest known to have none. */
    let had = 0;
    let past = Number.POSITIVE_INFINITY;
    let step = 0;
    /** The page read last that others follow. */
    let lead: SessionText | null = null;
    for (;;) {
      const r = await show(ref, { from });
      if (!r.ok) return r;
      const { parts, next } = r.value;
      if (next === null && (parts.length || !from)) {
        if (!from || parts.length >= BACK_PARTS / 2) return r;
        if (lead?.next !== from) {
          const before = await showBefore(ref, from);
          if (!before.ok) return before;
          lead = before.value;
        }
        return { ok: true, value: { ...r.value, parts: [...lead.parts, ...parts], from: lead.from } };
      }
      if (next === null) past = from;
      else {
        had = next;
        lead = r.value;
      }
      if (past < Number.POSITIVE_INFINITY) from = Math.floor((had + past) / 2);
      else {
        from = had + step;
        step = 2 * step || BACK_PARTS;
      }
    }
  };

  const list = async (): Promise<Answer<MagpieSession[]>> => {
    if (listed && Date.now() - listed.at < LIST_MS) return listed.answer;
    const at = Date.now();
    const r = await run(["--limit", String(LIST_LIMIT), "--json"], 256);
    if (listed && listed.at >= at) return listed.answer;
    if (r.ok) {
      kept = (Array.isArray(r.value) ? r.value : []).map(sessionOf).filter((s) => s.id);
      keptAt = at;
    }
    listed = { at, answer: r.ok ? { ok: true, value: kept } : r };
    return listed.answer;
  };

  return {
    list,

    async latest() {
      const had = listed;
      if (!had?.answer.ok || Date.now() - had.at < LIST_MS) return { answer: await list(), older: false };
      list().catch(debugFallback("list magpie's sessions", null));
      return { answer: had.answer, older: true };
    },

    kept: () => (magpie.remote ? [] : kept),

    lacks: (id, since) => !magpie.remote && keptAt > since + WRITTEN_MS && !kept.some((s) => s.id === id),

    async search(words, waitMs = index.waitMs) {
      if (searched?.words === words && Date.now() - searched.at < SEARCH_MS) return searched.answer;
      const at = Date.now();
      const began = performance.now();
      // After "--" no word is read as an option.
      const args = ["search", "--json", "--limit", String(SEARCH_LIMIT), "--wait", `${waitMs}ms`, "--", words];
      const r = await run(args, 16, waitMs + SEARCH_MARGIN_MS);
      if (!r.ok) return r;
      const j = record(r.value);
      const progress = { done: num(j.indexed), total: num(j.total) };
      // Sessions missing from an index magpie had the time to finish are ones it cannot read.
      const ranOut = performance.now() - began >= waitMs;
      const indexing = ranOut && (j.listing === true || progress.done < progress.total);
      if (indexing) {
        // A session that takes longer than the wait to read is begun anew each time, so no progress asks for more time.
        if (progress.done <= index.done) index.waitMs = Math.min(INDEX_WAIT_MAX_MS, 2 * index.waitMs);
        index.done = progress.done;
      }
      const hits = new Map<string, SessionPassage>();
      for (const x of Array.isArray(j.hits) ? j.hits : []) {
        const id = text(record(record(x).session).id);
        if (id && !hits.has(id)) hits.set(id, passageOf(record(x).hit));
      }
      const answer = {
        ok: true as const,
        value: { hits, more: j.cut === true, ...(indexing ? { indexing: progress } : {}) },
      };
      if (!indexing) searched = { at, words, answer };
      return answer;
    },

    async read(id, agent, what) {
      // magpie names a session `<agent>:<id>`, and finds one by its id alone where the agent is not known. Claude
      // Desktop's sessions are Claude Code's there.
      const name = agent === "claude-desktop" ? "claude" : agent;
      if (!ID_RE.test(id)) return { ok: false, why: "unread", error: "" };
      const ref = AGENT_RE.test(name) ? `${name}:${id}` : id;
      if ("before" in what) return showBefore(ref, what.before);
      if ("last" in what) return showLast(ref, what.last);
      if ("part" in what) return show(ref, { from: what.part, whole: true });
      if ("find" in what) {
        const found = await show(ref, { find: what.find });
        if (found.ok || !/not in the session/i.test(found.error)) return found;
        const first = await show(ref, {});
        return first.ok ? { ok: true, value: { ...first.value, missed: true } } : first;
      }
      return show(ref, { from: what.from });
    },

    refresh: () => {
      listed = null;
      searched = null;
    },
  };
}
