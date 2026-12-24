// What magpie knows of the agents' sessions on this machine, whether they went through its gateway or not: their list,
// a search of what was said in them, and one session's conversation. magpie has no HTTP endpoint for them, so this
// module, and no other, runs `magpie sessions …`; nothing of the command shows in what it gives. It runs when it is
// asked and at no other time, and once for one question however many ask it at the same time. magpie answers only for
// the agents the user allowed it to read, so nothing else may be read of a session it does not give.
import os from "node:os";
import { t } from "../../shared/i18n.ts";
import type { NoTextReason, SessionPart } from "../../shared/session.ts";
import type { SessionPassage } from "../../shared/views.ts";
import { runMagpieCli } from "../tools/cli.ts";
import { maskKeys } from "../util.ts";
import { FULL_CHARS, PAGE_CHARS, PART_CHARS, partOf, str } from "./parts.ts";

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
}

/** Some of a session's conversation, in the order it was said. */
export interface SessionText {
  session: MagpieSession;
  parts: SessionPart[];
  /** The position it starts at, and where the parts after it do; null at the end. */
  from: number;
  next: number | null;
}

/**
 * What to read: the parts from a position on or before one, as many as a page holds; the page a phrase is found on; or
 * one part whole.
 */
export type ReadWhat = { from: number } | { before: number } | { find: string } | { part: number };

export type Answer<T> = { ok: true; value: T } | { ok: false; why: NoTextReason; error: string };

export interface MagpieSessions {
  /** Every session, newest first, at most LIST_MS old. */
  list(): Promise<Answer<MagpieSession[]>>;
  /** The sessions last listed, however long ago, without asking magpie; none before the first list. */
  kept(): readonly MagpieSession[];
  search(words: string): Promise<Answer<SaidResult>>;
  /** Reads session `id`; `agent` as the ledger has it, when it does. */
  read(id: string, agent: string, what: ReadWhat): Promise<Answer<SessionText>>;
  /** Has the next list and search come from magpie. */
  refresh(): void;
}

/** How long a list is given again before magpie is asked anew, and the last search, for the pages of its results. */
const LIST_MS = 10_000;
const SEARCH_MS = 60_000;
/** Sessions of one list at most, far more than an agent keeps. */
const LIST_LIMIT = 100_000;
/** Sessions one search gives at most, the most magpie allows. */
const SEARCH_LIMIT = 100;
/** The largest page of a conversation magpie gives. */
const MAX_CHARS = 100_000;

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
/** A run of a credential's characters at a passage's start, which may be the end of one cut there. */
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

function sessionTextOf(data: unknown, whole: boolean): SessionText {
  const j = record(data);
  const tr = record(j.transcript);
  const from = num(tr.from);
  const raw = Array.isArray(tr.parts) ? tr.parts : [];
  const parts: SessionPart[] = [];
  raw.forEach((x, k) => {
    const p = partOf(x, from + k, whole ? FULL_CHARS : PART_CHARS);
    if (!p) return;
    const left = num(record(x).cut);
    if (left > 0) p.cut = (p.cut || 0) + left;
    if (p.cut) p.ref = String(p.at);
    parts.push(p);
  });
  return { session: sessionOf(j.session), parts, from, next: typeof j.next === "number" && raw.length ? j.next : null };
}

export function createMagpieSessions({
  bin,
  magpie,
}: {
  /** magpie's executable; "" when there is none. */
  bin: string;
  magpie: { remote: boolean };
}): MagpieSessions {
  /** The runs under way, by their question. */
  const running = new Map<string, Promise<Answer<unknown>>>();
  let listed: { at: number; answer: Answer<MagpieSession[]> } | null = null;
  let kept: MagpieSession[] = [];
  let searched: { at: number; words: string; answer: Answer<SaidResult> } | null = null;

  const run = async (args: readonly string[], maxMb: number): Promise<Answer<unknown>> => {
    if (magpie.remote) return { ok: false, why: "remote", error: "" };
    if (!bin) return { ok: false, why: "unread", error: "" };
    const key = args.join("\n");
    let answer = running.get(key);
    if (!answer) {
      answer = ask(args, maxMb).finally(() => running.delete(key));
      running.set(key, answer);
    }
    return answer;
  };

  const ask = async (args: readonly string[], maxMb: number): Promise<Answer<unknown>> => {
    // Texts are masked here as they are taken, only as much of each as is shown.
    const r = await runMagpieCli(["sessions", ...args], {
      bin,
      timeoutMs: 15000,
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

  const show = async (
    ref: string,
    {
      from = 0,
      find = "",
      maxChars,
      whole = false,
    }: { from?: number; find?: string; maxChars: number; whole?: boolean },
  ): Promise<Answer<SessionText>> => {
    const args = ["show", ref, "--json", "--max-chars", String(maxChars)];
    if (from) args.push("--from", String(from));
    if (find) args.push("--find", find);
    if (whole) args.push("--full");
    // A part loaded whole may be megabytes before it is cut.
    const r = await run(args, whole ? 64 : 8);
    return r.ok ? { ok: true, value: sessionTextOf(r.value, whole) } : r;
  };

  /** The parts before position `before`, as many as PAGE_CHARS holds, nearest first kept. */
  const showBefore = async (ref: string, before: number): Promise<Answer<SessionText>> => {
    const back = (n: number) => show(ref, { from: Math.max(0, before - n), maxChars: MAX_CHARS });
    const textOf = (v: SessionText) => v.parts.reduce((s, p) => s + (p.at < before ? p.text.length : 0), 0);
    // A page ends where MAX_CHARS is full, which may be before `before`; twelve parts of at most PART_CHARS each always
    // fit. Parts further back are read at the same time and kept when that page reaches `before` too and the twelve
    // hold little text.
    const [near, wide] = await Promise.all([back(12), before > 12 ? back(60) : null]);
    let r = near;
    if (!r.ok) return r;
    if (wide?.ok && (wide.value.next === null || wide.value.next >= before) && textOf(r.value) < PAGE_CHARS / 2)
      r = wide;
    const all = r.value.parts.filter((p) => p.at < before);
    const parts: SessionPart[] = [];
    let chars = 0;
    for (let k = all.length - 1; k >= 0; k--) {
      if (parts.length && chars + all[k].text.length > PAGE_CHARS) break;
      chars += all[k].text.length;
      parts.unshift(all[k]);
    }
    const from = parts.length ? parts[0].at : before;
    return { ok: true, value: { ...r.value, parts, from, next: before } };
  };

  return {
    async list() {
      if (listed && Date.now() - listed.at < LIST_MS) return listed.answer;
      const at = Date.now();
      const r = await run(["--limit", String(LIST_LIMIT), "--json"], 256);
      if (listed && listed.at >= at) return listed.answer;
      if (r.ok) kept = (Array.isArray(r.value) ? r.value : []).map(sessionOf).filter((s) => s.id);
      listed = { at, answer: r.ok ? { ok: true, value: kept } : r };
      return listed.answer;
    },

    kept: () => (magpie.remote ? [] : kept),

    async search(words) {
      if (searched?.words === words && Date.now() - searched.at < SEARCH_MS) return searched.answer;
      const at = Date.now();
      // After "--" no word is read as an option.
      const r = await run(["search", "--json", "--limit", String(SEARCH_LIMIT), "--", words], 16);
      if (!r.ok) return r;
      const j = record(r.value);
      const hits = new Map<string, SessionPassage>();
      for (const x of Array.isArray(j.hits) ? j.hits : []) {
        const id = text(record(record(x).session).id);
        if (id && !hits.has(id)) hits.set(id, passageOf(record(x).hit));
      }
      searched = { at, words, answer: { ok: true, value: { hits, more: j.cut === true } } };
      return searched.answer;
    },

    async read(id, agent, what) {
      // magpie names a session `<agent>:<id>`, and finds one by its id alone where the agent is not known. Claude
      // Desktop's sessions are Claude Code's there.
      const name = agent === "claude-desktop" ? "claude" : agent;
      if (!ID_RE.test(id)) return { ok: false, why: "unread", error: "" };
      const ref = AGENT_RE.test(name) ? `${name}:${id}` : id;
      if ("before" in what) return showBefore(ref, what.before);
      // The page starts at the part, which is then its first whatever its length.
      if ("part" in what) return show(ref, { from: what.part, maxChars: 1, whole: true });
      if ("find" in what) return show(ref, { find: what.find, maxChars: PAGE_CHARS });
      return show(ref, { from: what.from, maxChars: PAGE_CHARS });
    },

    refresh: () => {
      listed = null;
      searched = null;
    },
  };
}
