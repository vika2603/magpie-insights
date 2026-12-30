// Reads other copies of a session's conversation (held.ts) and their pictures: the newest archived requests of a session
// shown from its recording, and the file an agent keeps of its own. A copy is kept for as long as its session is looked
// at, without its pictures, which are read again one by one.
import fsp from "node:fs/promises";
import type { SessionPart } from "../../shared/session.ts";
import { type ArchiveSource, archivedCalls, readCall } from "../archive.ts";
import { pictureUrl } from "../pictures.ts";
import { messagesOf } from "../requestOutline.ts";
import type { Said } from "./exchange.ts";
import { FORMATS } from "./exchangeFormats.ts";
import { lineAt, linesOf } from "./files.ts";
import {
  type Filled,
  filledFrom,
  Held,
  hasPictureMark,
  pictureHash,
  Telling,
  wholeAmong,
  wholeCopies,
} from "./held.ts";
import type { MagpieSession } from "./magpie.ts";
import type { SessionStore } from "./store.ts";
import type { LedgerTurn } from "./turns.ts";

/** How far before a session's last request its archived ones are looked for, and how many of the newest are weighed. */
const LOOKED_MS = 60 * 60_000;
const WEIGHED = 12;
/** A request may have waited this long in magpie before the try its record is of. */
const NEAR_MS = 10 * 60_000;
/** How soon the archive is looked at again for a request it does not have yet, and a file an agent goes on writing. */
const LOOK_AGAIN_MS = 1500;
const FILE_AGAIN_MS = 15_000;
const KEPT_MS = 3 * 60_000;
const KEPT_COPIES = 4;
const MAX_FILE_BYTES = 400 << 20;

interface Copy {
  held: Held;
  /** What it was read from last. */
  of: string;
  at: number;
  /** The newest request it takes account of. */
  route?: number;
}

/** What a picture of an archived request goes by: the request, and its own bytes. */
const pictureName = (route: number, picture: string): string => `${route}-${pictureHash(picture)}`;

const imagesIn = (messages: readonly { parts: Said[] }[]): string[] =>
  messages.flatMap((m) => m.parts.flatMap((p) => p.images ?? []));

export class HeldReader {
  private readonly archive: ArchiveSource;
  /** What this plugin kept of the conversations. */
  private readonly store: Pick<SessionStore, "notes" | "picture"> | null;
  private readonly copies = new Map<string, Copy>();
  private images: { route: number; list: Promise<string[]> } | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(archive: ArchiveSource, store: Pick<SessionStore, "notes" | "picture"> | null = null) {
    this.archive = archive;
    this.store = store;
  }

  /** `parts` of a recording with what the archive has of them; `turns` are the requests of the agent that is shown. */
  async fill(id: string, parts: SessionPart[], turns: readonly LedgerTurn[]): Promise<Filled> {
    const held = await this.archived(id, turns);
    return held ? filledFrom(parts, held) : { parts, lacks: null };
  }

  /** `parts` of a transcript with the pictures the agent's file has of them. */
  async picture(parts: SessionPart[], s: MagpieSession): Promise<SessionPart[]> {
    const held = parts.some(hasPictureMark) ? await this.fromFile(s) : null;
    return held ? filledFrom(parts, held).parts : parts;
  }

  /** Whether the archive has the last of `turns` by now, which it gets a moment after magpie records the request. */
  async hasLast(turns: readonly LedgerTurn[]): Promise<boolean> {
    const last = turns.at(-1);
    if (!last || !this.archive.archive) return false;
    const { files } = await archivedCalls(this.archive.archive, last.time - NEAR_MS, last.time);
    return files.has(last.routeId);
  }

  /** The whole of an answer of the agent that made `turns`, by the ref a page has of its start; null when it is gone. */
  async whole(id: string, turns: readonly LedgerTurn[], ref: string): Promise<Omit<SessionPart, "at"> | null> {
    const held = await this.archived(id, turns);
    return held?.whole(ref) ?? wholeAmong((await this.store?.notes(id, turns.at(-1)?.subagent ?? "")) ?? [], ref);
  }

  /** What the newest archived requests among `turns` have, with what was read of those before them and what is kept. */
  async archived(id: string, turns: readonly LedgerTurn[]): Promise<Held | null> {
    const last = turns.at(-1);
    if (!last || !(this.archive.archive || this.store)) return null;
    const key = `${id} ${last.subagent}`;
    const known = this.copies.get(key);
    if (known && (known.route === last.routeId || Date.now() - known.at < LOOK_AGAIN_MS)) return this.keep(key, known);
    const { files } = await archivedCalls(this.archive.archive, last.time - LOOKED_MS, Date.now());
    const found = turns.filter((x) => files.has(x.routeId)).slice(-WEIGHED);
    const sized = await Promise.all(
      found.map(async ({ routeId }) => {
        const file = files.get(routeId) as string;
        return { routeId, file, size: (await fsp.stat(file).catch(() => null))?.size ?? 0 };
      }),
    );
    const picked = wholeCopies(sized);
    const now = { of: picked.map((x) => x.file).join(" "), at: Date.now(), route: found.at(-1)?.routeId };
    const held = known?.held ?? new Held();
    if (!known) for (const x of (await this.store?.notes(id, last.subagent)) ?? []) held.put(x, true);
    if (!picked.length && held.empty) return null;
    if (known?.of !== now.of)
      for (const { file, routeId } of picked) {
        const call = await readCall(file);
        if ("why" in call) continue;
        const telling = new Telling((note) => held.put(note), { known: held.has });
        for (const m of messagesOf(call.json)) telling.take(m, (x) => pictureName(routeId, x));
      }
    return this.keep(key, { held, ...now });
  }

  private async fromFile(s: MagpieSession): Promise<Held | null> {
    const format = FORMATS[s.agent];
    const stat = format && (await fsp.stat(s.file).catch(() => null));
    if (!stat || stat.size > MAX_FILE_BYTES) return null;
    const of = `${stat.size}:${stat.mtimeMs}`;
    const known = this.copies.get(s.file);
    if (known && (known.of === of || Date.now() - known.at < FILE_AGAIN_MS)) return this.keep(s.file, known);
    const held = new Held();
    const telling = new Telling((note) => held.put(note), { picturesOnly: true });
    for await (const { at, line } of linesOf(s.file)) {
      const step = format.read(line);
      const parts = step?.given ?? step?.said;
      let n = 0;
      if (parts) telling.take({ parts }, () => `f${at}.${n++}`);
    }
    return this.keep(s.file, { held, of, at: Date.now() });
  }

  private keep(key: string, copy: Copy): Held {
    this.copies.delete(key);
    this.copies.set(key, copy);
    if (this.copies.size > KEPT_COPIES) this.copies.delete([...this.copies.keys()][0]);
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.copies.clear();
      this.images = null;
    }, KEPT_MS);
    this.timer.unref();
    return copy.held;
  }

  /** The picture a part of session `id` names (SessionPart.pictures), as an address that holds it; null when it is gone. */
  async read(
    id: string,
    name: string,
    turns: readonly LedgerTurn[],
    s: MagpieSession | undefined,
  ): Promise<string | null> {
    if (name.startsWith("kept-")) return pictureUrl(await this.store?.picture(id, name));
    const [, from] = /^(\d{1,15})-[\w-]{20}$/.exec(name) ?? [];
    if (from) {
      const turn = turns.find((x) => x.routeId === Number(from));
      return turn ? pictureUrl((await this.imagesOf(turn)).find((x) => pictureName(turn.routeId, x) === name)) : null;
    }
    const [, place, nth] = /^f(\d{1,15})\.(\d{1,6})$/.exec(name) ?? [];
    const format = s && FORMATS[s.agent];
    if (!place || !format) return null;
    const line = await lineAt(s.file, Number(place)).catch(() => null);
    const step = line && format.read(line);
    return step ? pictureUrl(imagesIn([{ parts: step.given ?? step.said ?? [] }])[Number(nth)]) : null;
  }

  /** The pictures of an archived request, kept while others of it are asked for. */
  private imagesOf(turn: LedgerTurn): Promise<string[]> {
    if (this.images?.route === turn.routeId) return this.images.list;
    const list = (async () => {
      const { files } = await archivedCalls(this.archive.archive, turn.time - LOOKED_MS, turn.time + LOOKED_MS);
      const file = files.get(turn.routeId);
      const call = file ? await readCall(file) : null;
      return call && !("why" in call) ? imagesIn(messagesOf(call.json)) : [];
    })();
    this.images = { route: turn.routeId, list };
    return list;
  }
}
