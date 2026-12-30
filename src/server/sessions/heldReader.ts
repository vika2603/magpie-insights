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
import { filledFrom, Held, hasPictureMark } from "./held.ts";
import type { MagpieSession } from "./magpie.ts";
import type { LedgerTurn } from "./turns.ts";

/** How far before a session's last request its archived ones are looked for, and how many of the newest are weighed. */
const LOOKED_MS = 60 * 60_000;
const WEIGHED = 12;
/** A copy is read again no sooner, as the archived requests of a long session take a tenth of a second each. */
const AGAIN_MS = 15_000;
const KEPT_MS = 3 * 60_000;
const KEPT_COPIES = 4;
const MAX_FILE_BYTES = 400 << 20;

interface Copy {
  held: Held;
  /** What it was read from. */
  of: string;
  at: number;
}

const imagesIn = (messages: readonly { parts: Said[] }[]): string[] =>
  messages.flatMap((m) => m.parts.flatMap((p) => p.images ?? []));

export class HeldReader {
  private readonly archive: ArchiveSource;
  private readonly copies = new Map<string, Copy>();
  private images: { route: number; list: Promise<string[]> } | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(archive: ArchiveSource) {
    this.archive = archive;
  }

  /** `parts` of a recording with what the archive has of them; `turns` are the requests of the agent that is shown. */
  async fill(id: string, parts: SessionPart[], turns: readonly LedgerTurn[]): Promise<SessionPart[]> {
    return this.filled(parts, (again) => this.archived(id, turns, again));
  }

  /** `parts` of a transcript with the pictures the agent's file has of them. */
  async picture(parts: SessionPart[], s: MagpieSession): Promise<SessionPart[]> {
    return parts.some(hasPictureMark) ? this.filled(parts, () => this.fromFile(s)) : parts;
  }

  private async filled(parts: SessionPart[], read: (again: boolean) => Promise<Held | null>): Promise<SessionPart[]> {
    const held = await read(false);
    if (!held) return parts;
    const got = filledFrom(parts, held);
    const newer = got.lacks ? await read(true) : held;
    return newer && newer !== held ? filledFrom(parts, newer).parts : got.parts;
  }

  /** What the newest archived requests among `turns` have; one read already is given unless `again` asks for a newer. */
  async archived(id: string, turns: readonly LedgerTurn[], again = false): Promise<Held | null> {
    const last = turns.at(-1);
    if (!last || !this.archive.archive) return null;
    const key = `${id} ${last.subagent}`;
    const known = this.copies.get(key);
    if (known && (!again || Date.now() - known.at < AGAIN_MS)) return this.keep(key, known);
    const { files } = await archivedCalls(this.archive.archive, last.time - LOOKED_MS, Date.now());
    const found = turns.filter((x) => files.has(x.routeId)).slice(-WEIGHED);
    const sized = await Promise.all(
      found.map(async ({ routeId }) => {
        const file = files.get(routeId) as string;
        return { routeId, file, size: (await fsp.stat(file).catch(() => null))?.size ?? 0 };
      }),
    );
    const most = Math.max(0, ...sized.map((x) => x.size));
    // A small one is a request beside the conversation, such as for a title.
    const newest = sized.findLast((x) => x.size > most / 5);
    if (!newest) return known?.held ?? null;
    // One much larger before it holds what has been summed up since.
    const before = sized.find((x) => x.size === most && x.size > 2 * newest.size);
    const picked = before ? [before, newest] : [newest];
    const of = picked.map((x) => x.file).join(" ");
    if (known?.of === of) return this.keep(key, { ...known, at: Date.now() });
    const held = new Held();
    for (const { file, routeId } of picked) {
      const call = await readCall(file);
      let n = 0;
      if (!("why" in call)) for (const m of messagesOf(call.json)) held.take(m, () => `a${routeId}.${n++}`);
    }
    return this.keep(key, { held, of, at: Date.now() });
  }

  private async fromFile(s: MagpieSession): Promise<Held | null> {
    const format = FORMATS[s.agent];
    const stat = format && (await fsp.stat(s.file).catch(() => null));
    if (!stat || stat.size > MAX_FILE_BYTES) return null;
    const of = `${stat.size}:${stat.mtimeMs}`;
    const known = this.copies.get(s.file);
    if (known && (known.of === of || Date.now() - known.at < AGAIN_MS)) return this.keep(s.file, known);
    const held = new Held({ picturesOnly: true });
    for await (const { at, line } of linesOf(s.file)) {
      const step = format.read(line);
      const parts = step?.given ?? step?.said;
      let n = 0;
      if (parts) held.take({ parts }, () => `f${at}.${n++}`);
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

  /** The picture a part names (SessionPart.pictures), as an address that holds it; null when it is gone. */
  async read(name: string, turns: readonly LedgerTurn[], s: MagpieSession | undefined): Promise<string | null> {
    const [, from, place, nth] = /^([af])(\d{1,15})\.(\d{1,6})$/.exec(name) ?? [];
    if (from === "a") {
      const route = Number(place);
      const turn = turns.find((x) => x.routeId === route);
      return turn ? pictureUrl((await this.imagesOf(turn))[Number(nth)]) : null;
    }
    const format = s && FORMATS[s.agent];
    if (from !== "f" || !format) return null;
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
