// The conversations of agents that name no session to the gateway, told from magpie's request archive: every request of
// a conversation sends its first message again, by which those of one conversation are put together, and the newest one
// kept holds the conversation up to then. One that its agent sums up goes on under another first message, and is told to
// be the same by what joined.ts finds in both. They are listed and read beside the sessions, under ids of their own,
// which with their requests are noted over a restart, as magpie keeps its archive for a short time. Requests of which it
// has no copy are followed by their use of the provider's cache (chains.ts), and by the times an agent writes into the
// conversation (timed.ts).
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { type DayClock, localStamp } from "../../shared/days.ts";
import { t } from "../../shared/i18n.ts";
import type { SessionPage, SessionPart } from "../../shared/session.ts";
import { says, termsOf } from "../../shared/session.ts";
import type { TimeWindow } from "../../shared/types.ts";
import type { SessionPassage } from "../../shared/views.ts";
import { type ArchiveSource, answerIn, archivedCalls, callOf, readCall } from "../archive.ts";
import type { Ledger, LedgerReader, RowTable } from "../ledger.ts";
import { hasAnswer, type Message, messagesOf } from "../requestOutline.ts";
import { DIMENSIONS, isUsage, select } from "../stats.ts";
import { debugFallback, debugLog, maskKeys } from "../util.ts";
import { ownWords } from "./asked.ts";
import { chainsOf } from "./chains.ts";
import type { Said } from "./exchange.ts";
import { pictureHash } from "./held.ts";
import { joinedParts, MAX_TIES, type Placed, tiesOf } from "./joined.ts";
import { askedName } from "./names.ts";
import { FULL_CHARS, PART_CHARS, partOf } from "./parts.ts";
import { passageIn } from "./said.ts";
import { partsAt, type Span, timesIn } from "./timed.ts";

/** Days of the archive looked through; the ledger rolls the requests of older ones up. */
const LOOKED_MS = 7 * 86_400_000;
/** Bytes of requests one look opens, the newest first; the next goes on with the others. */
const LOOK_BYTES = 200 << 20;
const LOOK_EVERY_MS = 1000;
/** How often it is looked through while no page asks, so that no part of a conversation leaves it unseen. */
const WATCH_MS = 5 * 60_000;
/** How long after a change the conversations are written down. */
const NOTE_MS = 2000;
/** Requests followed from one to the next, the newest. */
const FOLLOWED = 20_000;
/** Requests written down of one stretch of a conversation, the newest. */
const NOTED_ROUTES = 5000;
/** Requests remembered with the conversation each is of. */
const KNOWN_ROUTES = 100_000;
const START_CHARS = 2000;
const LEAD_CHARS = 200;
/** The shortest text of the user's a conversation is named by, while it has a longer one. */
const TOLD_CHARS = 6;
/** Parts on one page of a conversation, and parts shown before a place gone to. */
const PAGE_PARTS = 200;
const PARTS_BEFORE = 4;
/** Places set aside for each stretch, so that a part keeps its place when the archive drops those before. */
const STRETCH_PLACES = 1_000_000;

/** A conversation as far as its first message stays the same. */
interface Stretch {
  id: string;
  /** The key and the agent it is of. */
  who: string;
  /** The time of its first request known. */
  began: number;
  /** Its newest request kept. */
  routeId: number;
  time: number;
  /** 0 for one of which the archive had no request. */
  messages: number;
  /** The start of the first text of the user's that says something, and of the last; "" without one, or another. */
  opened: string;
  lastAsked: string;
  /** What it is called, by the first thing asked in it. */
  title: string;
  /** Whether the model has answered in it, so that it is a conversation and not a call on its own. */
  answered: boolean;
  /** What other stretches of the conversation are told by (joined.ts), the newest last. */
  ties: string[];
  /** When its turns began, as written in its newest request. */
  times: number[];
}

/** A conversation: its newest stretch, under the id and the name of its first. */
type Talk = Omit<Stretch, "who" | "began" | "ties" | "times"> & {
  /** All of its stretches, in their order. */
  stretches: readonly Stretch[];
};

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
function talkIn(messages: readonly Message[], answer: () => readonly Said[]) {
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
    ties: tiesOf(messages, answer),
    times: timesIn(messages),
  };
}

/** What the pictures of a conversation go by: the same in each request of a stretch, as the page may outlast the newest. */
const PICTURE = "talk-";

/** The stretch a place is in. */
const stretchAt = (at: number): number => Math.floor(at / STRETCH_PLACES);

/** A part of a conversation as the page gets it, with its pictures by name. */
function shownPart(p: Said, at: number, limit: number): SessionPart | null {
  const part = partOf(p, at, limit);
  const pictures = p.images?.map((x) => `${PICTURE}${stretchAt(at)}-${pictureHash(x)}`);
  return part && pictures?.length ? { ...part, pictures } : part;
}

interface UnnamedTalksOptions {
  source: ArchiveSource;
  /** Whether requests may be read: magpie runs here and conversation content is shown. */
  readable: () => boolean;
  /** Where the conversations are noted over a restart; in memory alone without it. */
  file?: string;
}

/** The key and the agent a request is of. */
const whoOf = (tb: RowTable, i: number): string => JSON.stringify([DIMENSIONS.callerKey.id(tb, i), tb.agent.at(i)]);

const idFor = (of: readonly unknown[]): string =>
  `talk-${createHash("sha256").update(JSON.stringify(of)).digest("hex").slice(0, 16)}`;

const isAnswered = (stretches: readonly Stretch[]): boolean => stretches.some((x) => x.answered);

/** A request without a session, by its route. */
interface Asked {
  route: number;
  who: string;
  at: number;
}

/** A conversation as it is written down: its stretches, each with its requests. */
type Noted = (Stretch & { routes: number[] })[];

export class UnnamedTalks {
  private readonly o: UnnamedTalksOptions;
  /** The stretches of a conversation in their order, by the id of each of them. */
  private readonly byId = new Map<string, Stretch[]>();
  /** The stretch of each request looked at; "" for one with none. */
  private readonly byRoute = new Map<number, string>();
  /** The stretch last seen with each tie. */
  private readonly byTie = new Map<string, string>();
  /** What was known when the requests were last followed. */
  private followed = "";
  private looking: Promise<void> | null = null;
  private lookedAt = 0;
  private noting: NodeJS.Timeout | null = null;

  constructor(o: UnnamedTalksOptions) {
    this.o = o;
    if (!o.file) return;
    if (o.readable()) this.readNoted(o.file);
    else this.forget();
  }

  private readNoted(file: string): void {
    try {
      for (const noted of JSON.parse(fs.readFileSync(file, "utf8")) as Noted[]) {
        const stretches = noted.map(({ routes, ...was }) => {
          const stretch = { ...was, times: was.times ?? [] };
          for (const route of routes) this.byRoute.set(route, stretch.id);
          for (const tie of stretch.ties) this.byTie.set(`${stretch.who} ${tie}`, stretch.id);
          return stretch;
        });
        for (const x of stretches) this.byId.set(x.id, stretches);
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") debugLog("read the conversations noted", e);
    }
  }

  /** Looks through the archive from time to time, whether a page asks or not. */
  start(ledger: () => Ledger): void {
    const look = () => {
      if (ledger().ready) void this.look(ledger()).catch(debugFallback("look through the archive", undefined));
    };
    setInterval(look, WATCH_MS).unref();
  }

  /** Drops every conversation, as the setting that hides them does. */
  forget(): void {
    this.byId.clear();
    this.byRoute.clear();
    this.byTie.clear();
    if (this.noting) clearTimeout(this.noting);
    this.noting = null;
    if (this.o.file) fs.rmSync(this.o.file, { force: true });
  }

  private writeSoon(): void {
    const { file } = this.o;
    if (!file) return;
    this.noting ??= setTimeout(() => {
      this.noting = null;
      try {
        const since = Date.now() - LOOKED_MS;
        const kept = [...new Set(this.byId.values())].filter((x) => isAnswered(x) && x[x.length - 1].time >= since);
        const routes = new Map(kept.flat().map((x): [string, number[]] => [x.id, []]));
        for (const [route, id] of this.byRoute) routes.get(id)?.push(route);
        const noted = kept.map(
          (all): Noted =>
            all.map((x, k) => ({
              ...x,
              // What comes next is tied to the last.
              ...(k === all.length - 1 ? {} : { ties: [], times: [] }),
              routes: (routes.get(x.id) ?? []).slice(-NOTED_ROUTES),
            })),
        );
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        const tmp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(noted), { mode: 0o600 });
        fs.renameSync(tmp, file);
      } catch (e) {
        debugLog("note the conversations", e);
      }
    }, NOTE_MS).unref();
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
    if (files.size) await this.readNew(ledger, { ...win, start: Math.max(win.start, oldest) }, files);
    if (this.o.readable()) this.follow(ledger, win);
  }

  private async readNew(ledger: LedgerReader, win: TimeWindow, files: ReadonlyMap<number, string>): Promise<void> {
    const { tb, idx } = select(ledger.rowsFor([win]), win);
    let left = LOOK_BYTES;
    for (let k = idx.length - 1; k >= 0 && left > 0; k--) {
      const i = idx[k];
      const route = tb.routeId[i];
      const file = files.get(route);
      if (!file || !isUsage(tb, i) || tb.session.at(i) || this.byRoute.has(route)) continue;
      left -= (await fsp.stat(file).catch(() => null))?.size ?? 0;
      const call = await readCall(file);
      if (!this.o.readable()) return;
      this.note(tb, i, "why" in call ? null : talkIn(messagesOf(call.json), () => answerIn(call)));
      this.writeSoon();
    }
  }

  /** Puts the requests the archive has no copy of to the conversations they are of, or to ones of their own. */
  private follow(ledger: LedgerReader, win: TimeWindow): void {
    const known = `${ledger.version} ${this.byRoute.size}`;
    if (this.followed === known) return;
    const { tb, idx } = select(ledger.rowsFor([win]), win);
    const rows = Array.from(idx)
      .filter((i) => tb.routeId[i] > 0 && !tb.session.at(i) && isUsage(tb, i))
      .slice(-FOLLOWED)
      .map((i) => ({
        route: tb.routeId[i],
        who: whoOf(tb, i),
        model: tb.model.at(i),
        at: tb.t[i],
        end: tb.t[i] + tb.ms[i],
        read: tb.cr[i],
        written: tb.cw[i],
        sent: tb.in[i] + tb.cr[i] + tb.cw[i],
        out: tb.out[i],
      }));
    for (const chain of chainsOf(rows)) {
      if (chain.length < 2) continue;
      const routes = chain.map((k) => rows[k].route);
      const found = routes.map((x) => this.byId.get(this.byRoute.get(x) ?? "") && this.byRoute.get(x));
      let id = found.find(Boolean) || this.begin(rows[chain[0]]);
      for (const [n, k] of chain.entries()) {
        const next = found[n];
        if (next) {
          if (this.isBlank(id) || this.isBlank(next)) this.join(next, this.byId.get(id) ?? []);
          id = next;
          continue;
        }
        this.byRoute.set(routes[n], id);
        const stretch = this.stretch(id);
        if (!stretch) continue;
        stretch.began = Math.min(stretch.began, rows[k].at);
        if (!stretch.messages) Object.assign(stretch, { routeId: routes[n], time: rows[k].at });
        this.writeSoon();
      }
      this.byId.get(id)?.sort((a, b) => a.began - b.began);
    }
    this.joinByTime(rows);
    this.followed = `${ledger.version} ${this.byRoute.size}`;
  }

  /** Begins a conversation of which the archive had no request, with its first; its id. */
  private begin({ who, at, route }: Asked): string {
    const id = idFor([who, route]);
    const blank = { messages: 0, opened: "", lastAsked: "", title: "", answered: true, ties: [], times: [] };
    this.byId.set(id, [{ id, who, began: at, routeId: route, time: at, ...blank }]);
    this.byRoute.set(route, id);
    return id;
  }

  /** Joins to each conversation the parts of it that the times written in it tell of. */
  private joinByTime(rows: readonly Asked[]): void {
    const timed = [...new Set(this.byId.values())].flat().filter((x) => x.times.length);
    for (const { id, who, times } of timed) {
      const spans = new Map<string, Map<string, Span>>();
      const alone = new Map<string, Asked>();
      const requests = rows
        .filter((r) => r.who === who)
        .map((r) => {
          const stretch = this.byRoute.get(r.route) || String(r.route);
          const of = this.byId.get(stretch)?.[0].id ?? stretch;
          if (of === stretch && !this.byId.has(of)) alone.set(of, r);
          const known = spans.get(of) ?? new Map<string, Span>();
          spans.set(of, known.set(stretch, { from: known.get(stretch)?.from ?? r.at, to: r.at }));
          return { at: r.at, of };
        });
      const own = this.byId.get(id)?.[0].id ?? id;
      for (const part of partsAt(own, times, requests, (x) => [...(spans.get(x)?.values() ?? [])])) {
        const single = alone.get(part);
        this.join(id, this.byId.get(single ? this.begin(single) : part) ?? []);
        this.writeSoon();
      }
      this.byId.get(id)?.sort((a, b) => a.began - b.began);
    }
  }

  private stretch(id: string): Stretch | undefined {
    return this.byId.get(id)?.find((x) => x.id === id);
  }

  private isBlank(id: string): boolean {
    return this.stretch(id)?.messages === 0;
  }

  private note(tb: RowTable, i: number, told: ReturnType<typeof talkIn>): void {
    if (this.byRoute.size >= KNOWN_ROUTES) {
      this.byRoute.clear();
      this.byId.clear();
      this.byTie.clear();
    }
    const routeId = tb.routeId[i];
    if (!told) {
      this.byRoute.set(routeId, "");
      return;
    }
    const { start, ties, ...what } = told;
    const time = tb.t[i];
    const who = whoOf(tb, i);
    const id = idFor([who, start]);
    this.byRoute.set(routeId, id);
    const known = this.stretch(id);
    const stretch = known ?? { id, who, began: time, routeId, time, ...what, ties };
    if (known) {
      const answered = known.answered || what.answered;
      if (known.time <= time) Object.assign(known, what, { routeId, time });
      // Those seen again are the newest, which stay.
      known.ties = [...new Set([...known.ties, ...ties].reverse())].slice(0, 2 * MAX_TIES).reverse();
      Object.assign(known, { answered, began: Math.min(known.began, time) });
    } else this.byId.set(id, [stretch]);
    for (const tie of ties) {
      const key = `${who} ${tie}`;
      const other = this.byId.get(this.byTie.get(key) ?? "");
      if (other) this.join(id, other);
      this.byTie.set(key, id);
    }
    this.byId.get(id)?.sort((a, b) => a.began - b.began);
  }

  /** Makes the conversation of stretch `id` and that of `other` one. */
  private join(id: string, other: Stretch[]): void {
    const own = this.byId.get(id);
    if (!own || own === other) return;
    const all = [...own, ...other];
    for (const x of all) this.byId.set(x.id, all);
  }

  /** The conversation of request `route`, a call on its own among them; undefined of one not looked at. */
  talkOf(route: number): Talk | undefined {
    return this.get(this.byRoute.get(route) ?? "");
  }

  /** The id of the conversation request `route` is listed under; "" for none. */
  idOf(route: number): string {
    const all = this.o.readable() ? this.byId.get(this.byRoute.get(route) ?? "") : undefined;
    return all && isAnswered(all) ? all[0].id : "";
  }

  /** A conversation by its id, or by that of any of its stretches. */
  get(id: string): Talk | undefined {
    const stretches = this.o.readable() ? this.byId.get(id) : undefined;
    if (!stretches) return undefined;
    const { who, began, ties, times, ...last } = stretches[stretches.length - 1];
    const opened = stretches.find((x) => x.opened)?.opened ?? "";
    return {
      ...last,
      id: stretches[0].id,
      title: stretches.find((x) => x.title)?.title ?? "",
      opened,
      lastAsked: last.lastAsked || (last.opened === opened ? "" : last.opened),
      answered: isAnswered(stretches),
      stretches,
    };
  }

  /** What a conversation is called: by the first thing asked in it, or by when it began where that is not known. */
  nameOf(id: string, clock: DayClock): string {
    const talk = this.get(id);
    if (!talk || talk.title) return talk?.title ?? "";
    const time = localStamp(talk.stretches[0].began, clock).slice(5, 16).replace("T", " ");
    return t("Conversation from {time}", { time });
  }

  /** The parts of a stretch as its newest request holds them, with the answer to it; null when it is not kept. */
  private async partsOf({ routeId, time }: Stretch, k: number): Promise<{ parts: Placed[]; answerAt: number } | null> {
    const call = await callOf(this.o.source, { route: routeId, time });
    if ("why" in call) return null;
    const sent = messagesOf(call.json).flatMap((m) => m.parts);
    const first = k * STRETCH_PLACES;
    const parts = [...sent, ...answerIn(call)].map((part, n) => ({ at: first + n, part }));
    return { parts, answerAt: first + sent.length };
  }

  /** The parts of a conversation, as far back as the archive keeps its stretches; null when it has none of the last. */
  private async partsIn(id: string): Promise<{ parts: Placed[]; answerAt: number } | null> {
    const stretches = this.get(id)?.stretches ?? [];
    const read: Placed[][] = [];
    let answerAt = 0;
    for (let k = stretches.length - 1; k >= 0; k--) {
      if (!stretches[k].messages) continue;
      const one = await this.partsOf(stretches[k], k);
      if (!one) break;
      if (!read.length) answerAt = one.answerAt;
      read.unshift(one.parts);
    }
    return read.length ? { parts: joinedParts(read), answerAt } : null;
  }

  /** Every part of the conversation at its place, not masked; none when it is not kept. */
  async said(id: string): Promise<(Said & { at: number })[]> {
    return (await this.partsIn(id))?.parts.map(({ at, part }) => ({ ...part, at })) ?? [];
  }

  /** The newest message of each conversation that has every one of `terms`, with the words around them. */
  async search(terms: readonly string[]): Promise<Map<string, SessionPassage>> {
    const out = new Map<string, SessionPassage>();
    for (const all of new Set(this.byId.values())) {
      if (!isAnswered(all)) continue;
      const said = (await this.parts(all[0].id)).findLast((p) => p.kind === "text" && says(p.text, terms));
      if (said) out.set(all[0].id, passageIn(said.text, terms));
    }
    return out;
  }

  /** Every part of the conversation, each cut where one loaded whole is; none when it is not kept. */
  async parts(id: string): Promise<SessionPart[]> {
    return (await this.said(id)).flatMap((p) => partOf(p, p.at, FULL_CHARS) ?? []);
  }

  /** Part `at` of the conversation whole. */
  async part(id: string, at: number): Promise<SessionPart[] | null> {
    const said = (await this.said(id)).find((p) => p.at === at);
    const part = said && shownPart(said, at, FULL_CHARS);
    return part ? [part] : null;
  }

  /** The name of a picture in the newest request kept (sessions/heldReader.ts), by the one a part gives it. */
  pictureIn(id: string, name: string): string {
    const [, k, hash] = /^talk-(\d{1,6})-([\w-]+)$/.exec(name) ?? [];
    const stretch = hash ? this.get(id)?.stretches[Number(k)] : undefined;
    return stretch ? `${stretch.routeId}-${hash}` : "";
  }

  /** Where request `asked` of the conversation had come to; undefined when it is not kept. */
  private async placeOf(id: string, asked: { route: number; time: number }): Promise<number | undefined> {
    const k = this.get(id)?.stretches.findIndex((x) => x.id === this.byRoute.get(asked.route)) ?? -1;
    const upTo = k < 0 ? null : await callOf(this.o.source, asked);
    if (!upTo || "why" in upTo) return undefined;
    return k * STRETCH_PLACES + messagesOf(upTo.json).reduce((sum, m) => sum + m.parts.length, 0) - 1;
  }

  /**
   * A page of the conversation: from a part on, before one, at words said in it, or at what a request `asked` for; null
   * when its newest request is not kept.
   */
  async page(
    id: string,
    o: { from: number | null; before: number | null; find: string; asked: { route: number; time: number } | null },
  ): Promise<Pick<SessionPage, "parts" | "turns" | "start" | "next" | "total" | "answerAt" | "found" | "hit"> | null> {
    const read = await this.partsIn(id);
    if (!read) return null;
    const { parts: all, answerAt } = read;
    const count = all.length;
    const total = count ? all[count - 1].at + 1 : 0;
    /** How many parts are before place `at`. */
    const upTo = (at: number): number => {
      const k = all.findIndex((x) => x.at >= at);
      return k < 0 ? count : k;
    };
    let hit = -1;
    let found: boolean | undefined;
    if (o.from === null && o.before === null) {
      if (o.find) {
        const terms = termsOf(o.find);
        const has = (p: Said): boolean => says(p.text, terms);
        hit = all.findIndex(({ part }) => part.kind === "text" && has(part));
        if (hit < 0) hit = all.findIndex(({ part }) => part.kind !== "context" && has(part));
        found = hit >= 0;
      } else if (o.asked?.route === this.get(id)?.routeId) hit = Math.max(0, count - 1);
      else if (o.asked) {
        // An earlier request holds the same parts up to what it asked.
        const at = await this.placeOf(id, o.asked);
        if (at !== undefined) hit = Math.max(0, upTo(at + 1) - 1);
      }
    }
    const end = o.before === null ? count : upTo(o.before);
    let start = Math.max(0, hit - PARTS_BEFORE);
    if (o.before !== null) start = Math.max(0, end - PAGE_PARTS);
    else if (o.from !== null) start = upTo(o.from);
    const stop = Math.min(end, start + PAGE_PARTS);
    const parts = all.slice(start, stop).flatMap(({ at, part: p }) => {
      const part = shownPart(p, at, PART_CHARS);
      return part ? [{ ...part, ...(part.cut ? { ref: String(part.at) } : {}) }] : [];
    });
    return {
      parts,
      turns: [],
      start: start === 0 ? 0 : (all[start]?.at ?? total),
      next: stop < count ? all[stop].at : null,
      total,
      answerAt,
      ...(found === undefined ? {} : { found }),
      ...(hit < 0 ? {} : { hit: all[hit]?.at ?? 0 }),
    };
  }
}
