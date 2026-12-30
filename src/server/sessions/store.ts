// Keeps what magpie's recordings leave out of a conversation: what tools answered, what was asked, and pictures. magpie's
// request archive has all of it, but only until it is full, which on a busy gateway is an hour or two. With the setting
// on, each thing new in it is taken once, packed, and kept in this plugin's cache folder by day and session; once that
// is as large as the setting allows, the oldest sessions of the oldest day go first.
import { createHash } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";
import { archivedCalls, readCall } from "../archive.ts";
import type { LedgerReader } from "../ledger.ts";
import { messagesOf } from "../requestOutline.ts";
import { select } from "../stats.ts";
import { debugFallback } from "../util.ts";
import { type Note, pictureHash, Telling, wholeCopies } from "./held.ts";

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

const FIRST_MS = 20_000;
const RUN_MS = 2 * 60_000;
/** How far back the archive is looked through, and how long a request may have waited before the try it records. */
const LOOKED_MS = 3 * 60 * 60_000;
const WAITED_MS = 10 * 60_000;
/** What is left of the size allowed once the oldest is gone, so that not every run deletes. */
const TRIM_TO = 0.9;
/** Agents whose kept things are remembered, so as not to keep them again, and requests looked at. */
const KNOWN_AGENTS = 64;
const LOOKED_ROUTES = 50_000;
/** Bytes before each pack of notes that tell its length. */
const LENGTH_BYTES = 4;

const PICTURE = /^kept-[\w-]{20}$/;
const DAY_FOLDER = /^\d{4}-\d\d-\d\d$/;

const hidden = (name: string): string => createHash("sha256").update(name).digest("hex").slice(0, 24);

interface Call {
  session: string;
  agent: string;
  file: string;
}

export interface SessionStoreOptions {
  dir: string;
  /** magpie's request archive. */
  archive: string;
  ledger: () => LedgerReader & { ready: boolean };
  /** Whether conversations may be read now. */
  may: () => boolean;
  /** The bytes it may take; 0 keeps nothing, and deletes what was kept. */
  limit: () => number;
}

async function bytesIn(dir: string): Promise<number> {
  let sum = 0;
  for (const x of await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const at = path.join(dir, x.name);
    sum += x.isDirectory() ? await bytesIn(at) : ((await fsp.stat(at).catch(() => null))?.size ?? 0);
  }
  return sum;
}

/** The notes of a file, and how much of it is whole: a write that was cut short leaves a broken end. */
async function readNotes(file: string): Promise<{ notes: Note[]; whole: number; size: number }> {
  const raw = await fsp.readFile(file).catch(() => Buffer.alloc(0));
  const notes: Note[] = [];
  let at = 0;
  while (at + LENGTH_BYTES <= raw.length) {
    const end = at + LENGTH_BYTES + raw.readUInt32BE(at);
    const text = end <= raw.length && (await gunzip(raw.subarray(at + LENGTH_BYTES, end)).catch(() => null));
    if (!text) break;
    for (const line of text.toString("utf8").split("\n")) if (line) notes.push(JSON.parse(line));
    at = end;
  }
  return { notes, whole: at, size: raw.length };
}

export class SessionStore {
  private readonly o: SessionStoreOptions;
  private last: Promise<void> = Promise.resolve();
  /** Bytes it takes; null until counted. */
  private bytes: number | null = null;
  /** The notes and pictures kept of an agent, by their ids and names. */
  private readonly known = new Map<string, Set<string>>();
  private readonly looked = new Set<number>();

  constructor(o: SessionStoreOptions) {
    this.o = o;
  }

  start(): void {
    setTimeout(() => void this.run(), FIRST_MS).unref();
    setInterval(() => void this.run(), RUN_MS).unref();
  }

  /** Takes what is new, and deletes what is past the size allowed, or all of it with none allowed. */
  run(): Promise<void> {
    this.last = this.last.then(() => this.take()).catch(debugFallback("keep what sessions had", undefined));
    return this.last;
  }

  async used(): Promise<number> {
    this.bytes ??= await bytesIn(this.o.dir);
    return this.bytes;
  }

  private async take(): Promise<void> {
    if (!this.o.limit()) {
      if (this.bytes !== 0) await fsp.rm(this.o.dir, { recursive: true, force: true });
      this.bytes = 0;
      this.known.clear();
      this.looked.clear();
      return;
    }
    await this.used();
    if (this.o.may() && this.o.ledger().ready)
      for (const calls of await this.fresh()) {
        if (!this.o.limit()) return;
        await this.keep(calls).catch(debugFallback("keep what a session had", undefined));
      }
    const limit = this.o.limit();
    if (limit && (await this.used()) > limit) await this.trim(limit * TRIM_TO);
  }

  /** The archived requests not looked at before, by the agent that made them, oldest first. */
  private async fresh(): Promise<Call[][]> {
    const now = Date.now();
    const { files } = await archivedCalls(this.o.archive, now - LOOKED_MS, now);
    const win = { start: now - LOOKED_MS - WAITED_MS, end: now + 1 };
    const { tb, idx } = select(this.o.ledger().rowsFor([win]), win, {});
    const agents = new Map<string, Call[]>();
    if (this.looked.size > LOOKED_ROUTES) this.looked.clear();
    for (let k = 0; k < idx.length; k++) {
      const route = tb.routeId[idx[k]];
      const [session, agent, file] = [tb.session.at(idx[k]), tb.subagent.at(idx[k]), files.get(route)];
      if (!file || !session || this.looked.has(route)) continue;
      this.looked.add(route);
      const key = `${session}\n${agent}`;
      agents.set(key, [...(agents.get(key) ?? []), { session, agent, file }]);
    }
    return [...agents.values()];
  }

  /** Keeps what the requests of one agent have that is not kept yet. */
  private async keep(calls: readonly Call[]): Promise<void> {
    const { session, agent } = calls[0];
    const sized = await Promise.all(
      calls.map(async ({ file }) => ({ file, size: (await fsp.stat(file).catch(() => null))?.size ?? 0 })),
    );
    const known = await this.knownOf(session, agent);
    const notes: Note[] = [];
    const pictures = new Map<string, string>();
    const tell = (note: Note): void => {
      known.add(note.id);
      notes.push(note);
    };
    const nameOf = (picture: string): string => {
      const name = `kept-${pictureHash(picture)}`;
      pictures.set(name, picture);
      return name;
    };
    for (const { file } of wholeCopies(sized)) {
      const call = await readCall(file);
      if ("why" in call) continue;
      const telling = new Telling(tell, { known: (id) => known.has(id) });
      for (const m of messagesOf(call.json)) telling.take(m, nameOf);
    }
    if (!notes.length) return;
    const folder = path.join(this.o.dir, new Date().toISOString().slice(0, 10), hidden(session));
    await fsp.mkdir(folder, { recursive: true, mode: 0o700 });
    for (const name of new Set(notes.flatMap((x) => x.pictures))) {
      if (known.has(name)) continue;
      known.add(name);
      const body = await gzip(pictures.get(name) ?? "");
      // Another agent of the session may have it there.
      const written = await fsp.writeFile(path.join(folder, name), body, { flag: "wx", mode: 0o600 }).then(
        () => true,
        () => false,
      );
      if (written) this.bytes = (this.bytes ?? 0) + body.length;
    }
    const body = await gzip(notes.map((x) => `${JSON.stringify(x)}\n`).join(""));
    const length = Buffer.alloc(LENGTH_BYTES);
    length.writeUInt32BE(body.length);
    await fsp.appendFile(path.join(folder, `${hidden(agent)}.notes`), Buffer.concat([length, body]), { mode: 0o600 });
    this.bytes = (this.bytes ?? 0) + LENGTH_BYTES + body.length;
  }

  private async knownOf(session: string, agent: string): Promise<Set<string>> {
    const key = `${session}\n${agent}`;
    let known = this.known.get(key);
    if (!known) {
      known = new Set();
      for (const file of await this.filesOf(session, `${hidden(agent)}.notes`)) {
        const { notes, whole, size } = await readNotes(file);
        // What is written next would not be found after a broken end.
        if (whole < size) await fsp.truncate(file, whole);
        for (const x of notes) for (const id of [x.id, ...x.pictures]) known.add(id);
      }
    }
    this.known.delete(key);
    this.known.set(key, known);
    if (this.known.size > KNOWN_AGENTS) this.known.delete([...this.known.keys()][0]);
    return known;
  }

  private async days(): Promise<string[]> {
    const names = await fsp.readdir(this.o.dir).catch(() => []);
    return names.filter((x) => DAY_FOLDER.test(x)).sort();
  }

  /** Where the session has a file of that name, by day. */
  private async filesOf(session: string, name: string): Promise<string[]> {
    const out: string[] = [];
    for (const day of await this.days()) {
      const file = path.join(this.o.dir, day, hidden(session), name);
      if (await fsp.stat(file).catch(() => null)) out.push(file);
    }
    return out;
  }

  /** What is kept of an agent of the session, the first kept first. */
  async notes(session: string, agent: string): Promise<Note[]> {
    if (!this.o.limit()) return [];
    const out: Note[] = [];
    for (const file of await this.filesOf(session, `${hidden(agent)}.notes`))
      for (const x of (await readNotes(file)).notes) out.push(x);
    return out;
  }

  /** A picture of the session, by its name in the notes; "" when it is gone. */
  async picture(session: string, name: string): Promise<string> {
    if (!PICTURE.test(name) || !this.o.limit()) return "";
    const [file] = await this.filesOf(session, name);
    const body = file && (await fsp.readFile(file).catch(() => null));
    return body ? (await gunzip(body)).toString("utf8") : "";
  }

  private async trim(to: number): Promise<void> {
    for (const day of await this.days()) {
      const dir = path.join(this.o.dir, day);
      const sessions = await Promise.all(
        (await fsp.readdir(dir)).map(async (x) => {
          const folder = path.join(dir, x);
          return { folder, at: (await fsp.stat(folder).catch(() => null))?.mtimeMs ?? 0 };
        }),
      );
      for (const { folder } of sessions.sort((a, b) => a.at - b.at)) {
        const freed = await bytesIn(folder);
        await fsp.rm(folder, { recursive: true, force: true });
        this.bytes = Math.max(0, (this.bytes ?? 0) - freed);
        if (this.bytes <= to) return;
      }
      await fsp.rmdir(dir).catch(() => {});
    }
  }
}
