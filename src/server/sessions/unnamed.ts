// The conversations of agents that name no session to the gateway, told from magpie's request archive: every request of
// a conversation sends its first message again, by which those of one conversation are put together, and the newest one
// kept holds the conversation up to then. They are listed and read beside the sessions, under ids of their own.
import { createHash } from "node:crypto";
import fsp from "node:fs/promises";
import type { SessionPage, SessionPart } from "../../shared/session.ts";
import { says, termsOf } from "../../shared/session.ts";
import type { SessionPassage } from "../../shared/views.ts";
import { type ArchiveSource, answerIn, archivedCalls, callOf, readCall } from "../archive.ts";
import type { LedgerReader, RowTable } from "../ledger.ts";
import { hasAnswer, type Message, messagesOf } from "../requestOutline.ts";
import { DIMENSIONS, isUsage, select } from "../stats.ts";
import { maskKeys } from "../util.ts";
import { ownWords } from "./asked.ts";
import type { Said } from "./exchange.ts";
import { pictureHash } from "./held.ts";
import { askedName } from "./names.ts";
import { FULL_CHARS, PART_CHARS, partOf } from "./parts.ts";
import { passageIn } from "./said.ts";

/** Days of the archive looked through; the ledger rolls the requests of older ones up. */
const LOOKED_MS = 7 * 86_400_000;
/** Bytes of requests one look opens, the newest first; the next goes on with the others. */
const LOOK_BYTES = 200 << 20;
const LOOK_EVERY_MS = 1000;
/** Requests remembered with the conversation each is of. */
const KNOWN_ROUTES = 100_000;
const START_CHARS = 2000;
const LEAD_CHARS = 200;
/** The shortest text of the user's a conversation is named by, while it has a longer one. */
const TOLD_CHARS = 6;
/** Parts on one page of a conversation, and parts shown before a place gone to. */
const PAGE_PARTS = 200;
const PARTS_BEFORE = 4;

interface Talk {
  id: string;
  /** Its newest request kept. */
  routeId: number;
  time: number;
  messages: number;
  /** The start of the first text of the user's that says something, and of the last; "" without one, or another. */
  opened: string;
  lastAsked: string;
  /** What it is called, by the first thing asked in it. */
  title: string;
  /** Whether the model has answered in it, so that it is a conversation and not a call on its own. */
  answered: boolean;
}

/** The start of a text on one line, masked. */
export function leadOf(words: string, max = LEAD_CHARS): string {
  const line = maskKeys(words.slice(0, 4 * max))
    .replace(/\s+/g, " ")
    .trim();
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

/**
 * What was asked in a part: what the user wrote, without what the agent put in their place, or what another agent sent
 * (`by`); "" for any other part.
 */
export function askedIn(p: Said): string {
  if (p.by) return p.text.trim();
  return p.role === "user" && p.kind === "text" ? ownWords(p.text) : "";
}

/** What a request tells of its conversation; null for one with no messages in a shape known. */
function talkIn(messages: readonly Message[]) {
  const opening = messages.find((m) => m.role !== "system" && m.role !== "developer");
  if (!opening) return null;
  const asked = messages.flatMap((m) => m.parts.map(askedIn)).filter(Boolean);
  // One that begins with a summary goes on with answers such as "yes".
  const first = asked.find((x) => x.length >= TOLD_CHARS) ?? asked[0] ?? "";
  return {
    start: JSON.stringify(opening.parts.map((p) => [p.kind, p.text])).slice(0, START_CHARS),
    messages: messages.length,
    opened: leadOf(first),
    title: askedName(maskKeys(first.slice(0, START_CHARS)), LEAD_CHARS),
    lastAsked: asked.length > 1 ? leadOf(asked[asked.length - 1]) : "",
    answered: hasAnswer(messages),
  };
}

/** What the pictures of a conversation go by: the same in each of its requests, as the page may outlast the newest. */
const PICTURE = "talk-";

/** A part of a conversation as the page gets it, with its pictures by name. */
function shownPart(p: Said, at: number, limit: number): SessionPart | null {
  const part = partOf(p, at, limit);
  return part && p.images?.length ? { ...part, pictures: p.images.map((x) => PICTURE + pictureHash(x)) } : part;
}

interface UnnamedTalksOptions {
  source: ArchiveSource;
  /** Whether requests may be read: magpie runs here and conversation content is shown. */
  readable: () => boolean;
}

export class UnnamedTalks {
  private readonly o: UnnamedTalksOptions;
  private readonly byId = new Map<string, Talk>();
  /** The conversation of each request looked at; "" for one with none. */
  private readonly byRoute = new Map<number, string>();
  private looking: Promise<void> | null = null;
  private lookedAt = 0;

  constructor(o: UnnamedTalksOptions) {
    this.o = o;
  }

  /** Looks through the requests that came since the last look. */
  look(ledger: LedgerReader): Promise<void> {
    if (!this.o.readable() || Date.now() - this.lookedAt < LOOK_EVERY_MS) return this.looking ?? Promise.resolve();
    this.looking ??= this.lookNow(ledger).finally(() => {
      this.looking = null;
      this.lookedAt = Date.now();
    });
    return this.looking;
  }

  private async lookNow(ledger: LedgerReader): Promise<void> {
    const now = Date.now();
    const win = { start: now - LOOKED_MS, end: now + 1 };
    const { files, oldest } = await archivedCalls(this.o.source.archive, win.start, now);
    if (!files.size) return;
    const { tb, idx } = select(ledger.rowsFor([win]), { ...win, start: Math.max(win.start, oldest) });
    let left = LOOK_BYTES;
    for (let k = idx.length - 1; k >= 0 && left > 0; k--) {
      const i = idx[k];
      const route = tb.routeId[i];
      const file = files.get(route);
      if (!file || !isUsage(tb, i) || tb.session.at(i) || this.byRoute.has(route)) continue;
      left -= (await fsp.stat(file).catch(() => null))?.size ?? 0;
      const call = await readCall(file);
      this.note(tb, i, "why" in call ? null : talkIn(messagesOf(call.json)));
    }
  }

  private note(tb: RowTable, i: number, told: ReturnType<typeof talkIn>): void {
    if (this.byRoute.size >= KNOWN_ROUTES) {
      this.byRoute.clear();
      this.byId.clear();
    }
    const routeId = tb.routeId[i];
    if (!told) {
      this.byRoute.set(routeId, "");
      return;
    }
    const { start, ...what } = told;
    const of = JSON.stringify([DIMENSIONS.callerKey.id(tb, i), tb.agent.at(i), start]);
    const id = `talk-${createHash("sha256").update(of).digest("hex").slice(0, 16)}`;
    this.byRoute.set(routeId, id);
    const known = this.byId.get(id);
    if (!known || known.time <= tb.t[i])
      this.byId.set(id, { id, routeId, time: tb.t[i], ...what, answered: what.answered || Boolean(known?.answered) });
  }

  /** The conversation of request `route`, a call on its own among them; undefined of one not looked at. */
  talkOf(route: number): Talk | undefined {
    return this.o.readable() ? this.byId.get(this.byRoute.get(route) ?? "") : undefined;
  }

  /** The id of the conversation request `route` is listed under; "" for none. */
  idOf(route: number): string {
    const talk = this.talkOf(route);
    return talk?.answered ? talk.id : "";
  }

  get(id: string): Talk | undefined {
    return this.o.readable() ? this.byId.get(id) : undefined;
  }

  /** The parts of a conversation as request `route` of it holds them, with the answer to it; null when it is not kept. */
  private async partsAt(route: number, time: number): Promise<{ said: Said[]; answerAt: number } | null> {
    const call = await callOf(this.o.source, { route, time });
    if ("why" in call) return null;
    const sent = messagesOf(call.json).flatMap((m) => m.parts);
    return { said: [...sent, ...answerIn(call)], answerAt: sent.length };
  }

  /** Every part of the conversation, not masked; none when it is not kept. */
  async said(id: string): Promise<Said[]> {
    const talk = this.get(id);
    return (talk && (await this.partsAt(talk.routeId, talk.time))?.said) ?? [];
  }

  /** The newest message of each conversation that has every one of `terms`, with the words around them. */
  async search(terms: readonly string[]): Promise<Map<string, SessionPassage>> {
    const out = new Map<string, SessionPassage>();
    for (const { id, answered } of this.byId.values()) {
      if (!answered) continue;
      const said = (await this.parts(id)).findLast((p) => p.kind === "text" && says(p.text, terms));
      if (said) out.set(id, passageIn(said.text, terms));
    }
    return out;
  }

  /** Every part of the conversation, each cut where one loaded whole is; none when it is not kept. */
  async parts(id: string): Promise<SessionPart[]> {
    return (await this.said(id)).flatMap((p, k) => partOf(p, k, FULL_CHARS) ?? []);
  }

  /** Part `at` of the conversation whole. */
  async part(id: string, at: number): Promise<SessionPart[] | null> {
    const talk = this.get(id);
    const said = talk && (await this.partsAt(talk.routeId, talk.time))?.said[at];
    const part = said && shownPart(said, at, FULL_CHARS);
    return part ? [part] : null;
  }

  /** The name of a picture in the newest request kept (sessions/heldReader.ts), by the one a part gives it. */
  pictureIn(id: string, name: string): string {
    const talk = this.get(id);
    return talk && name.startsWith(PICTURE) ? `${talk.routeId}-${name.slice(PICTURE.length)}` : "";
  }

  /**
   * A page of the conversation: from a part on, before one, at words said in it, or at what a request `asked` for; null
   * when none of its requests is kept.
   */
  async page(
    id: string,
    o: { from: number | null; before: number | null; find: string; asked: { route: number; time: number } | null },
  ): Promise<Pick<SessionPage, "parts" | "turns" | "start" | "next" | "total" | "answerAt" | "found" | "hit"> | null> {
    const talk = this.get(id);
    const read = talk && (await this.partsAt(talk.routeId, talk.time));
    if (!read) return null;
    const { said, answerAt } = read;
    const total = said.length;
    let hit: number | undefined;
    let found: boolean | undefined;
    if (o.from === null && o.before === null) {
      if (o.find) {
        const terms = termsOf(o.find);
        const has = (p: Said): boolean => says(p.text, terms);
        let at = said.findIndex((p) => p.kind === "text" && has(p));
        if (at < 0) at = said.findIndex((p) => p.kind !== "context" && has(p));
        found = at >= 0;
        if (found) hit = at;
      } else if (o.asked && o.asked.route !== talk.routeId) {
        // An earlier request holds the same parts up to what it asked.
        const upTo = await callOf(this.o.source, o.asked);
        const n = "why" in upTo ? 0 : messagesOf(upTo.json).reduce((sum, m) => sum + m.parts.length, 0);
        if (n > 0) hit = Math.min(n, total) - 1;
      } else if (o.asked) hit = Math.max(0, total - 1);
    }
    const end = o.before === null ? total : Math.min(o.before, total);
    const start =
      o.before === null
        ? Math.min(total, o.from ?? Math.max(0, (hit ?? 0) - PARTS_BEFORE))
        : Math.max(0, end - PAGE_PARTS);
    const stop = Math.min(end, start + PAGE_PARTS);
    const parts = said.slice(start, stop).flatMap((p, k) => {
      const part = shownPart(p, start + k, PART_CHARS);
      return part ? [{ ...part, ...(part.cut ? { ref: String(part.at) } : {}) }] : [];
    });
    return {
      parts,
      turns: [],
      start,
      next: stop < total ? stop : null,
      total,
      answerAt,
      ...(found === undefined ? {} : { found }),
      ...(hit === undefined ? {} : { hit }),
    };
  }
}
