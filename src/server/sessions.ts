// One session's conversation for the requests view's session panel (format=session). It is read from the first
// source that has it:
// 1. magpie's CLI (`magpie sessions show`), over the transcript the agent keeps on this machine, when magpie is local;
// 2. magpie's recordings of the gateway's conversations (setting `gatewayConversations`), which it writes beside its
//    settings, so they are readable only when magpie runs where this service does;
// 3. the ledger's requests of the session, as a timeline without text.
// Every text sent is cut to a size and has key-shaped strings masked; the recordings are not masked by magpie.
import type { Stats } from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DAY } from "../shared/constants.ts";
import { filterValueOf } from "../shared/filters.ts";
import { t } from "../shared/i18n.ts";
import type {
  NoTextReason,
  SessionHead,
  SessionPage,
  SessionPart,
  SessionPartPage,
  SessionSource,
  SessionSubagent,
  SessionTurn,
} from "../shared/session.ts";
import { joinRecords, type RecordFeatures } from "./join.ts";
import type { Ledger, RowTable } from "./ledger.ts";
import { UNPRICED } from "./ledger.ts";
import { type PartShape, type RawPart, type RawRecord, type ReadOptions, readRecord } from "./recorded.ts";
import { isProbe, select } from "./stats.ts";
import { runMagpieCli } from "./tools/cli.ts";
import { localStamp, maskKeys, safeErrorMessage } from "./util.ts";
import { recordKind } from "./views/requests.ts";

/** Characters of text a page holds, as the CLI counts them. */
export const PAGE_CHARS = 50_000;
/** Characters of one part shown before it is cut; the CLI cuts at the same length. */
export const PART_CHARS = 8000;
/** Characters of one part loaded whole. */
export const FULL_CHARS = 60_000;
/** Bytes of one answer as JSON. */
export const MAX_ANSWER_BYTES = 200_000;
/** Requests of the timeline on one page. */
export const TIMELINE_PAGE = 100;
/** Characters a recorded context counts for in a page's budget. */
const CONTEXT_CHARS = 500;
/** Recorded requests read for one page at most, however short. */
const RECORDS_PAGE = 60;
/** The CLI's largest page. */
const CLI_MAX_CHARS = 100_000;
/**
 * Characters read past a part's length before it is masked and cut there, so that a credential across the cut is
 * still whole when it is masked.
 */
const MASK_MARGIN = 512;
/** Bytes of texts read from one recorded request for a page, past which its parts are left for a later read. */
const KEEP_BYTES = 2 * 200_000;

/** Where the sources are. */
export interface SessionSources {
  /** magpie's CLI; "" when there is none. */
  bin: string;
  /** magpie's recordings of the gateway's conversations: `<UTC day>/<folder>/turns.jsonl`. */
  recordings: string;
  /** magpie's settings, whose `gatewayConversations` turns the recordings on. */
  settingsFile: string;
}

export function defaultSessionSources(bin: string): SessionSources {
  const dir = path.join(os.homedir(), ".config", "magpie");
  return { bin, recordings: path.join(dir, "gateway-conversations"), settingsFile: path.join(dir, "settings.json") };
}

/** A request of the session with what joining and the header need besides what the page gets. */
interface LedgerTurn extends SessionTurn {
  time: number;
  agent: string;
  agentName: string;
  handedOn: boolean;
}

const str = (v: unknown, max = 200): string => (typeof v === "string" ? maskKeys(v).slice(0, max) : "");
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

function turnOf(tb: RowTable, i: number): LedgerTurn {
  const kind = recordKind(tb, i);
  return {
    at: 0,
    time: tb.t[i],
    t: localStamp(tb.t[i], tb.clock),
    kind,
    status: tb.status[i],
    requested: tb.req.at(i),
    model: tb.model.at(i),
    account: tb.account.at(i) || tb.upKeyName.at(i) || tb.providerName.at(i) || tb.provider.at(i),
    in: tb.in[i],
    out: tb.out[i],
    cr: tb.cr[i],
    cw: tb.cw[i],
    reasoning: tb.reasoning[i],
    cost: tb.cost[i],
    ...((tb.flags[i] & UNPRICED) !== 0 ? { unpriced: true } : {}),
    ms: tb.ms[i],
    ttft: tb.ttft[i],
    stop: tb.stop.at(i),
    error: maskKeys(tb.err.at(i)).slice(0, 1200),
    subagent: tb.subagent.at(i),
    upBytes: tb.upBytes[i],
    upSys: tb.upSys[i],
    upTools: tb.upTools[i],
    agent: tb.agent.at(i),
    agentName: tb.agentName.at(i),
    handedOn: tb.handedOn[i] === 1,
  };
}

/**
 * Every request of session `id` the ledger keeps, oldest first. A rolled-up day holds entries instead of its rows,
 * so its rows are read from its saved segment.
 */
export function sessionTurns(ledger: Ledger, id: string): LedgerTurn[] {
  const filters = { session: filterValueOf(id) };
  const out: LedgerTurn[] = [];
  const disk = new Set<number>();
  // Without windows the table is left as it is, and is read before anything else may move its rows.
  const tb = ledger.rowsFor([]);
  const { idx } = select(tb, { start: Number.NEGATIVE_INFINITY, end: Number.POSITIVE_INFINITY }, filters);
  for (let k = 0; k < idx.length; k++) {
    const i = idx[k];
    const d = Math.floor(tb.t[i] / DAY);
    if (ledger.frozen.has(d)) disk.add(d);
    else if (!isProbe(tb, i)) out.push(turnOf(tb, i));
  }
  for (const d of disk) {
    const day = ledger.dayRows(d);
    if (!day) continue;
    const rows = select(day, { start: d * DAY, end: (d + 1) * DAY }, filters);
    for (let k = 0; k < rows.idx.length; k++) if (!isProbe(day, rows.idx[k])) out.push(turnOf(day, rows.idx[k]));
  }
  out.sort((a, b) => a.time - b.time);
  out.forEach((x, k) => {
    x.at = k;
  });
  return out;
}

const mostOf = (values: string[]): string => {
  const n = new Map<string, number>();
  for (const v of values) if (v) n.set(v, (n.get(v) || 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1])[0]?.[0] || "";
};

/** Models that served `turns`, the costliest first. */
function modelsByCost(turns: LedgerTurn[]): string[] {
  const costs = new Map<string, number>();
  for (const x of turns) {
    const m = x.model || x.requested;
    if (m) costs.set(m, (costs.get(m) || 0) + x.cost);
  }
  return [...costs].sort((a, b) => b[1] - a[1]).map(([m]) => m);
}

function headOf(turns: LedgerTurn[], folder: string): SessionHead {
  const first = turns[0].time;
  const last = turns[turns.length - 1].time;
  return {
    agent: mostOf(turns.map((x) => x.agentName || x.agent)),
    folder,
    title: "",
    models: modelsByCost(turns),
    cost: turns.reduce((s, x) => s + x.cost, 0),
    calls: turns.filter((x) => !x.handedOn && x.kind !== "rejected").length,
    errors: turns.filter((x) => x.kind === "error").length,
    first: turns[0].t,
    last: turns[turns.length - 1].t,
    durationMs: last - first,
  };
}

/** The turn as the page gets it. */
function sent(x: LedgerTurn): SessionTurn {
  const { time: _t, agent: _a, agentName: _n, handedOn: _h, ...rest } = x;
  return rest;
}

/* ------------------------------ Parts ------------------------------ */

/** A part of a transcript or a recording, as either writes it; null for anything else. */
function partOf(raw: unknown, at: number, limit = PART_CHARS): SessionPart | null {
  if (!raw || typeof raw !== "object") return null;
  const p = raw as Record<string, unknown>;
  if (typeof p.text !== "string" || typeof p.kind !== "string") return null;
  // Only what is shown is masked, with MASK_MARGIN after it so that a credential the cut runs through is masked whole.
  const read = p.text.length > limit + MASK_MARGIN ? p.text.slice(0, limit + MASK_MARGIN) : p.text;
  const text = maskKeys(read);
  const shown = text.length > limit ? text.slice(0, limit) : text;
  const part: SessionPart = { at, role: str(p.role, 40) || "assistant", kind: str(p.kind, 40), text: shown };
  const name = str(p.name);
  if (name) part.name = name;
  const model = str(p.model, 120);
  if (model) part.model = model;
  const left = typeof p.left === "number" ? p.left : 0;
  const cut = p.text.length - read.length + text.length - shown.length + left;
  if (cut > 0) part.cut = cut;
  return part;
}

/** A part's text cut to `chars`, the rest counted as cut. */
function cutPart(p: SessionPart, chars: number): SessionPart {
  if (p.text.length <= chars) return p;
  return { ...p, text: p.text.slice(0, chars), cut: (p.cut || 0) + p.text.length - chars };
}

const bytesOf = (v: unknown): number => Buffer.byteLength(JSON.stringify(v));

/** Bytes a part of kind "more" takes in an answer. */
const MORE_BYTES = 200;

/**
 * Parts of one position within `budget` bytes of JSON: the first ones as they are, the rest behind one part of kind
 * "more" whose `ref` loads them (a recorded request's parts have refs `<request>.<part>`), and a first part too large
 * alone cut. Subagent marks are kept after them.
 */
export function fitParts(parts: SessionPart[], budget: number): SessionPart[] {
  const body = parts.filter((p) => p.kind !== "subagent");
  const marks = parts.filter((p) => p.kind === "subagent");
  let used = MORE_BYTES + marks.reduce((n, p) => n + bytesOf(p) + 1, 0);
  const kept: SessionPart[] = [];
  let k = 0;
  for (; k < body.length; k++) {
    let p = body[k];
    let n = bytesOf(p) + 1;
    if (used + n > budget) {
      if (kept.length) break;
      for (let chars = PART_CHARS / 2; used + n > budget && chars >= 250; chars /= 2) {
        p = cutPart(p, chars);
        n = bytesOf(p) + 1;
      }
    }
    kept.push(p);
    used += n;
  }
  const rest = body.slice(k);
  if (rest.length) {
    const first = rest[0];
    let ref = first.kind === "more" ? first.ref : undefined;
    if (!ref && /^\d+\.\d+$/.test(first.ref || "")) ref = `${first.ref}-`;
    kept.push({
      at: first.at,
      role: first.role,
      kind: "more",
      text: "",
      // A part of kind "more" among them already stands for the parts a long line left unread.
      hidden: rest.reduce((n, p) => n + (p.kind === "more" ? p.hidden || 0 : 1), 0),
      ...(ref ? { ref } : {}),
      ...(first.turn !== undefined ? { turn: first.turn } : {}),
    });
  }
  return [...kept, ...marks];
}

/**
 * The page within MAX_ANSWER_BYTES: whole positions are left out from its far end (`ahead`: its end, else its start),
 * and a single position still too large keeps what fits (fitParts).
 */
export function capPage(page: SessionPage, ahead: boolean, maxBytes = MAX_ANSWER_BYTES): SessionPage {
  let size = bytesOf(page);
  if (size <= maxBytes) return page;
  if (page.source === "timeline") {
    const turns = [...page.turns];
    while (turns.length > 1 && size > maxBytes) {
      const x = ahead ? turns.pop() : turns.shift();
      size -= bytesOf(x) + 1;
    }
    const start = ahead ? page.start : (turns[0]?.at ?? page.start);
    const next = ahead && turns.length ? turns[turns.length - 1].at + 1 : page.next;
    return {
      ...page,
      turns,
      start,
      next: next !== null && page.total !== undefined && next >= page.total ? null : next,
    };
  }
  let parts = [...page.parts];
  const ats = [...new Set(parts.map((p) => p.at))];
  let start = page.start;
  let next = page.next;
  while (ats.length > 1 && size > maxBytes) {
    const at = (ahead ? ats.pop() : ats.shift()) as number;
    size -= parts.filter((p) => p.at === at).reduce((s, p) => s + bytesOf(p) + 1, 0);
    parts = parts.filter((p) => p.at !== at);
    if (ahead) next = at;
    else start = ats[0];
  }
  const turnsUsed = new Set(parts.map((p) => p.turn));
  const turns = page.turns.filter((x) => turnsUsed.has(x.at));
  if (size > maxBytes) parts = fitParts(parts, maxBytes - bytesOf({ ...page, parts: [], turns, start, next }));
  return { ...page, parts, start, next, turns };
}

/* ------------------------------ CLI ------------------------------ */

const AGENT_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;

/** The CLI's name of a ledger session: `<agent>:<id>`; Claude Desktop's sessions are Claude Code's. */
export function cliRef(agent: string, id: string): string {
  const name = agent === "claude-desktop" ? "claude" : agent;
  return AGENT_RE.test(name) && ID_RE.test(id) ? `${name}:${id}` : "";
}

interface CliShow {
  parts: SessionPart[];
  from: number;
  next: number | null;
  title: string;
  cwd: string;
}

type CliResultOf<T> = { ok: true; value: T } | { ok: false; why: NoTextReason; error: string };

/** One `magpie sessions show`; the why of a failure tells a session magpie has no transcript of. */
async function cliShow(
  bin: string,
  ref: string,
  opts: { from?: number; find?: string; maxChars: number; full?: boolean },
): Promise<CliResultOf<CliShow>> {
  const args = ["sessions", "show", ref, "--json", "--max-chars", String(opts.maxChars)];
  if (opts.from) args.push("--from", String(opts.from));
  if (opts.find) args.push("--find", opts.find);
  if (opts.full) args.push("--full");
  // A part loaded whole may be megabytes before it is cut.
  const r = await runMagpieCli(args, {
    bin,
    timeoutMs: 15000,
    maxBuffer: (opts.full ? 64 : 8) * 1024 * 1024,
    json: true,
  });
  if (!r.ok) {
    let why: NoTextReason = "unread";
    if (/not allowed/i.test(r.stderr)) why = "denied";
    else if (/no session/i.test(r.stderr)) why = "none";
    return { ok: false, why, error: r.stderr };
  }
  if (!r.data || typeof r.data !== "object")
    return { ok: false, why: "unread", error: t("magpie's answer could not be read") };
  const j = r.data as Record<string, unknown>;
  const tr = (j?.transcript || {}) as Record<string, unknown>;
  const session = (j?.session || {}) as Record<string, unknown>;
  const from = num(tr.from);
  const raw = Array.isArray(tr.parts) ? tr.parts : [];
  const parts: SessionPart[] = [];
  raw.forEach((x, k) => {
    const p = partOf(x, from + k, opts.full ? FULL_CHARS : PART_CHARS);
    if (!p) return;
    const left = num((x as Record<string, unknown>).cut);
    if (left > 0) p.cut = (p.cut || 0) + left;
    if (p.cut) p.ref = String(p.at);
    parts.push(p);
  });
  return {
    ok: true,
    value: {
      parts,
      from,
      next: typeof j.next === "number" && raw.length ? j.next : null,
      title: str(session.title),
      cwd: str(session.cwd, 400),
    },
  };
}

/** The parts before position `before`, as many as PAGE_CHARS holds, nearest first kept. */
async function cliBefore(bin: string, ref: string, before: number): Promise<CliResultOf<CliShow>> {
  const show = (back: number) => cliShow(bin, ref, { from: Math.max(0, before - back), maxChars: CLI_MAX_CHARS });
  const textOf = (v: CliShow) => v.parts.reduce((s, p) => s + (p.at < before ? p.text.length : 0), 0);
  // A page of the CLI ends where CLI_MAX_CHARS is full, which may be before `before`; twelve parts of at most
  // PART_CHARS each always fit. Parts further back are read at the same time and kept when that page reaches
  // `before` too and the twelve hold little text.
  const [near, wide] = await Promise.all([show(12), before > 12 ? show(60) : null]);
  let r = near;
  if (!r.ok) return r;
  if (wide?.ok && (wide.value.next === null || wide.value.next >= before) && textOf(r.value) < PAGE_CHARS / 2) r = wide;
  const all = r.value.parts.filter((p) => p.at < before);
  const kept: SessionPart[] = [];
  let chars = 0;
  for (let k = all.length - 1; k >= 0; k--) {
    if (kept.length && chars + all[k].text.length > PAGE_CHARS) break;
    chars += all[k].text.length;
    kept.unshift(all[k]);
  }
  const from = kept.length ? kept[0].at : before;
  return { ok: true, value: { ...r.value, parts: kept, from, next: before } };
}

/* ------------------------------ Recordings ------------------------------ */

/** One recorded request: its line in a file of a day folder. */
export interface LineRef {
  file: string;
  start: number;
  end: number;
  time: number;
  /** The model the request named, as the line's start has it; "" when it does not. */
  model: string;
}

interface FileIndex {
  size: number;
  mtimeMs: number;
  /** Bytes indexed: the end of the last whole line. */
  end: number;
  /** Session → start, end, time and model (RecordingIndex.models) of each of its lines, flat. */
  sessions: Map<string, number[]>;
  lines: number;
}

/** Bytes of a line's start in which its session and time are looked for. */
const HEAD_BYTES = 4096;
const CHUNK_BYTES = 1 << 20;
const SESSION_FIELD = /"session":"((?:[^"\\]|\\.)*)"/;
const TIME_FIELD = /"time":"([^"\\]*)"/;
const MODEL_FIELD = /"model":"((?:[^"\\]|\\.)*)"/;
/** Numbers the index holds per line. */
const FIELDS = 4;
/** Models the index names; a line of any further one is indexed without its model. */
const MAX_MODELS = 10_000;

const jsonString = (v: string | undefined): string | undefined => {
  if (v === undefined) return undefined;
  try {
    return JSON.parse(`"${v}"`);
  } catch {
    return undefined;
  }
};

/** Day folders are named by UTC date. */
const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/**
 * Which lines of magpie's recordings are whose. Each file is read once, a chunk at a time, for the session and time
 * at the start of each line; a file that grows (today's) is read on from where the last read ended. The index holds
 * four numbers per line, for `maxLines` lines at most, the files used longest ago dropped first. One file is indexed
 * by one caller at a time: a caller that comes while it is read waits, then finds it read.
 */
export class RecordingIndex {
  readonly dir: string;
  private readonly maxLines: number;
  private files = new Map<string, FileIndex>();
  private busy = new Map<string, Promise<unknown>>();
  private lines = 0;
  private models: string[] = [];
  private modelIds = new Map<string, number>();
  /** Bytes read from the files so far. */
  bytesRead = 0;

  constructor(dir: string, maxLines = 300_000) {
    this.dir = dir;
    this.maxLines = maxLines;
  }

  /** Lines the index holds, over all files. */
  get size(): number {
    return this.lines;
  }

  /** The lines of session `id` in the day folders of the times `times`, oldest first. */
  async linesOf(id: string, times: readonly number[]): Promise<LineRef[]> {
    const days = new Set<string>();
    // A request may be recorded a moment before the ledger's time for it, across midnight.
    for (const x of times) for (const d of [x - 120_000, x, x + 120_000]) days.add(utcDay(d));
    const out: LineRef[] = [];
    for (const day of [...days].sort()) {
      let names: string[];
      try {
        names = await fsp.readdir(path.join(this.dir, day));
      } catch {
        continue;
      }
      for (const name of names.sort()) {
        const file = path.join(this.dir, day, name, "turns.jsonl");
        const refs = (await this.indexOf(file))?.sessions.get(id);
        if (!refs) continue;
        for (let k = 0; k < refs.length; k += FIELDS)
          out.push({
            file,
            start: refs[k],
            end: refs[k + 1],
            time: refs[k + 2],
            model: this.models[refs[k + 3]] ?? "",
          });
      }
    }
    return out.sort((a, b) => a.time - b.time || a.file.localeCompare(b.file) || a.start - b.start);
  }

  private indexOf(file: string): Promise<FileIndex | null> {
    const prev = this.busy.get(file);
    const run = prev ? prev.then(() => this.indexNow(file)) : this.indexNow(file);
    const settled = run.catch(() => null);
    this.busy.set(file, settled);
    void settled.then(() => {
      if (this.busy.get(file) === settled) this.busy.delete(file);
    });
    return run;
  }

  private async indexNow(file: string): Promise<FileIndex | null> {
    let st: Stats;
    try {
      st = await fsp.stat(file);
    } catch {
      this.forget(file);
      return null;
    }
    let idx = this.files.get(file);
    if (idx && idx.size === st.size && idx.mtimeMs === st.mtimeMs) {
      this.files.delete(file);
      this.files.set(file, idx);
      return idx;
    }
    let fh: fsp.FileHandle;
    try {
      fh = await fsp.open(file, "r");
    } catch {
      this.forget(file);
      return null;
    }
    try {
      // A file only grows while it is recorded: a larger one is read on from the last whole line, as long as that
      // line still ends there. Anything else is read again from the start.
      if (idx && (st.size <= idx.size || !(await endsLine(fh, idx.end)))) idx = undefined;
      // Out of the index while it is read, so that files dropped meanwhile for other files' lines count right.
      this.forget(file);
      idx ??= { size: 0, mtimeMs: 0, end: 0, sessions: new Map(), lines: 0 };
      await this.scan(fh, idx, st.size);
      idx.size = st.size;
      idx.mtimeMs = st.mtimeMs;
    } finally {
      await fh.close();
    }
    this.files.set(file, idx);
    this.lines += idx.lines;
    for (const [name, old] of this.files) {
      if (this.lines <= this.maxLines || old === idx) break;
      this.forget(name);
    }
    return idx;
  }

  private forget(file: string): void {
    const idx = this.files.get(file);
    if (!idx) return;
    this.lines -= idx.lines;
    this.files.delete(file);
  }

  /** Reads `fh` from `idx.end` up to `size` a chunk at a time and notes each whole line's session. */
  private async scan(fh: fsp.FileHandle, idx: FileIndex, size: number): Promise<void> {
    const buf = Buffer.allocUnsafe(CHUNK_BYTES);
    let pos = idx.end;
    let lineStart = idx.end;
    // The start of a line begun in an earlier chunk.
    let head: Buffer | null = null;
    while (pos < size) {
      const { bytesRead } = await fh.read(buf, 0, Math.min(CHUNK_BYTES, size - pos), pos);
      if (!bytesRead) break;
      this.bytesRead += bytesRead;
      const view = buf.subarray(0, bytesRead);
      let i = 0;
      while (i < bytesRead) {
        const nl = view.indexOf(10, i);
        const stop = nl === -1 ? bytesRead : nl;
        if (!head || head.length < HEAD_BYTES) {
          const piece = view.subarray(i, Math.min(stop, i + HEAD_BYTES - (head?.length || 0)));
          head = head ? Buffer.concat([head, piece]) : Buffer.from(piece);
        }
        if (nl === -1) break;
        await this.note(fh, idx, head, lineStart, pos + nl);
        head = null;
        lineStart = pos + nl + 1;
        i = nl + 1;
      }
      pos += bytesRead;
    }
    idx.end = lineStart;
  }

  private async note(fh: fsp.FileHandle, idx: FileIndex, head: Buffer, start: number, end: number): Promise<void> {
    if (end <= start) return;
    const s = head.toString("utf8");
    let session: unknown = jsonString(SESSION_FIELD.exec(s)?.[1]);
    let time: unknown = TIME_FIELD.exec(s)?.[1];
    let model: unknown = jsonString(MODEL_FIELD.exec(s)?.[1]);
    if (session === undefined || time === undefined) {
      // Not at the line's start: the line is read for them, its texts only counted.
      const rec = await readRecord(fh, start, end, { keepChars: 0, keepBytes: 0 });
      session = rec?.session;
      time = rec?.time;
      model = rec?.model;
    }
    if (typeof session !== "string" || !session) return;
    const at = Date.parse(String(time));
    let refs = idx.sessions.get(session);
    if (!refs) idx.sessions.set(session, (refs = []));
    refs.push(start, end, Number.isFinite(at) ? at : 0, this.modelId(typeof model === "string" ? model : ""));
    idx.lines++;
  }

  private modelId(model: string): number {
    let id = this.modelIds.get(model);
    if (id === undefined && this.models.length < MAX_MODELS) {
      id = this.models.push(model.slice(0, 120)) - 1;
      this.modelIds.set(model, id);
    }
    return id ?? -1;
  }
}

async function endsLine(fh: fsp.FileHandle, end: number): Promise<boolean> {
  if (end === 0) return true;
  const b = Buffer.alloc(1);
  const { bytesRead } = await fh.read(b, 0, 1, end - 1);
  return bytesRead === 1 && b[0] === 10;
}

/** Reads recorded requests, keeping each file open while a page is read. */
class LineReader {
  /** Each file opened once, however many reads ask for it at the same time. */
  private open = new Map<string, Promise<fsp.FileHandle>>();

  /** The request of `ref`; one on a line longer than PARSE_BYTES gives the parts `o` asks for, as many as fit. */
  async record(ref: LineRef, o: Partial<ReadOptions> = {}): Promise<RawRecord | null> {
    try {
      let opening = this.open.get(ref.file);
      if (!opening) {
        opening = fsp.open(ref.file, "r");
        this.open.set(ref.file, opening);
      }
      const fh = await opening;
      return await readRecord(fh, ref.start, ref.end, {
        keepChars: PART_CHARS + MASK_MARGIN,
        keepBytes: KEEP_BYTES,
        ...o,
      });
    } catch {
      return null;
    }
  }

  async close(): Promise<void> {
    await Promise.allSettled([...this.open.values()].map(async (opening) => (await opening).close()));
    this.open.clear();
  }
}

/**
 * The parts of recorded request `r` from its part `from` up to `to`, each with the ref that loads it whole and the
 * request's model on the output's parts; `skip` leaves a part out. Parts that a long line left unread follow as one
 * part of kind "more", whose ref reads them.
 */
function recordParts(
  rec: RawRecord | null,
  r: number,
  turn: LedgerTurn | null,
  o: { from?: number; to?: number; limit?: number; skip?: (raw: RawPart) => boolean } = {},
): SessionPart[] {
  if (!rec) return [];
  const from = o.from ?? 0;
  const to = o.to ?? Number.POSITIVE_INFINITY;
  const model = str(rec.model, 120);
  const out: SessionPart[] = [];
  for (const raw of rec.parts) {
    if (raw.index < from || raw.index >= to || !raw.ok || o.skip?.(raw)) continue;
    const p = partOf(raw, r, o.limit);
    if (!p) continue;
    p.ref = `${r}.${raw.index}`;
    if (raw.gone > 0) p.gone = raw.gone;
    // Parts of the output are the model's.
    if (raw.output && !p.model && model) p.model = model;
    if (turn) p.turn = turn.at;
    out.push(p);
  }
  const unread = rec.unread;
  if (unread && o.to === undefined && unread.index >= from)
    out.push({
      at: r,
      role: str(unread.role, 40) || "assistant",
      kind: "more",
      text: "",
      hidden: unread.count,
      ref: `${r}.${unread.index}-`,
      ...(turn ? { turn: turn.at } : {}),
    });
  return out;
}

/** A 32-bit FNV-1a hash of a text, for telling texts apart without keeping them. */
function hashOf(text: string): string {
  let h = 2166136261;
  for (let k = 0; k < text.length; k++) h = Math.imul(h ^ text.charCodeAt(k), 16777619) >>> 0;
  return h.toString(36);
}

/** What a recorded request tells the join: its status, its output's length and what tells its context apart. */
function featuresOf(rec: RawRecord | null): RecordFeatures | null {
  if (!rec) return null;
  const outChars = rec.shape.reduce((n, p) => n + (p.output ? p.chars : 0), 0);
  const contexts = rec.streamed
    ? rec.shape.filter((p) => p.kind === "context").map((p) => p.sig || "")
    : rec.parts.filter((p) => p.kind === "context").map((p) => `${p.name}:${p.text.length}:${hashOf(p.text)}`);
  return { status: rec.status, outChars, context: contexts.join("|"), cut: rec.cut };
}

/** Turns the recordings on: magpie's setting, read each time as it may change. */
async function recordingOn(settingsFile: string): Promise<boolean> {
  try {
    const s = JSON.parse(await fsp.readFile(settingsFile, "utf8"));
    return s?.gatewayConversations === true;
  } catch {
    return false;
  }
}

/** Where a subagent began among the main agent's recorded requests: after request `after`, or before the first (-1). */
interface SubagentMark {
  after: number;
  part: SessionPart;
}

/** The recorded requests of one agent of the session, each with its ledger row, and for the main agent its subagents. */
interface AgentLines {
  lines: LineRef[];
  joins: (LedgerTurn | null)[];
  /** Whether the row of each is uncertain (join.ts). */
  doubts: boolean[];
  marks: SubagentMark[];
}

function subagentOf(id: string, turns: LedgerTurn[]): SessionSubagent {
  return {
    id: str(id),
    requests: turns.length,
    cost: turns.reduce((s, x) => s + x.cost, 0),
    models: modelsByCost(turns),
    first: turns[0].t,
    last: turns[turns.length - 1].t,
  };
}

/** Each session's recorded requests and the place of each one's ledger row, for the sessions read last. */
type JoinCache = Map<string, { key: string; all: LineRef[]; joined: (number | null)[]; uncertain: Set<number> }>;
const JOIN_CACHE_SESSIONS = 16;

/** The session's recorded requests and the ledger row of each, joined again only when either changed. */
async function joinedLines(
  index: RecordingIndex,
  id: string,
  turns: LedgerTurn[],
  cache: JoinCache,
): Promise<{ all: LineRef[]; joined: (LedgerTurn | null)[]; uncertain: Set<number> }> {
  const all = await index.linesOf(
    id,
    turns.map((x) => x.time),
  );
  const last = all[all.length - 1];
  const key = [all.length, last?.file, last?.end, turns.length, turns[turns.length - 1]?.time].join("\n");
  let known = cache.get(id);
  if (known?.key !== key) {
    const reader = new LineReader();
    try {
      const { rows, uncertain } = await joinRecords(all, turns, async (k) =>
        featuresOf(await reader.record(all[k], { keepBytes: 0 })),
      );
      known = { key, all, joined: rows.map((x) => x?.at ?? null), uncertain };
    } finally {
      await reader.close();
    }
  }
  cache.delete(id);
  cache.set(id, known);
  for (const old of cache.keys()) {
    if (cache.size <= JOIN_CACHE_SESSIONS) break;
    cache.delete(old);
  }
  // The rows as the ledger has them now, at the places joined.
  return { all, joined: known.joined.map((at) => (at === null ? null : turns[at])), uncertain: known.uncertain };
}

/**
 * The session's recorded requests of `agent`: a subagent's id, or "" for the main agent. A recording does not tell
 * which agent sent a request, so the ledger row joined to it tells (its `subagent`); a request without a row is taken
 * for the main agent's.
 */
async function agentLines(
  index: RecordingIndex,
  id: string,
  turns: LedgerTurn[],
  agent: string,
  cache: JoinCache,
): Promise<AgentLines> {
  const { all, joined, uncertain } = await joinedLines(index, id, turns, cache);
  const lines: LineRef[] = [];
  const joins: (LedgerTurn | null)[] = [];
  const doubts: boolean[] = [];
  const subs = new Map<string, { time: number; turns: LedgerTurn[] }>();
  all.forEach((x, k) => {
    const turn = joined[k];
    const sub = turn?.subagent || "";
    if (sub === agent) {
      lines.push(x);
      joins.push(turn);
      doubts.push(uncertain.has(k));
    } else if (!agent && turn) {
      let g = subs.get(sub);
      if (!g) subs.set(sub, (g = { time: x.time, turns: [] }));
      g.turns.push(turn);
    }
  });
  const marks: SubagentMark[] = [];
  for (const [sub, g] of subs) {
    // The last of the main agent's requests recorded before the subagent's first.
    let lo = 0;
    let hi = lines.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (lines[mid].time <= g.time) lo = mid + 1;
      else hi = mid;
    }
    const after = lo - 1;
    marks.push({
      after,
      part: { at: Math.max(after, 0), role: "assistant", kind: "subagent", text: "", sub: subagentOf(sub, g.turns) },
    });
  }
  marks.sort((a, b) => a.after - b.after);
  return { lines, joins, doubts, marks };
}

interface RecordedPage {
  parts: SessionPart[];
  turns: SessionTurn[];
  start: number;
  next: number | null;
  total: number;
}

/**
 * Recorded requests from position `from` on, or those before `before`, as many as PAGE_CHARS holds, with the marks of
 * the subagents that began among them. A context part the same as the one of its name before it is left out: the
 * agent sends its system prompt with every request.
 */
async function recordedPage(
  { lines, joins, doubts, marks }: AgentLines,
  { from, before }: { from: number; before: number | null },
): Promise<RecordedPage> {
  const reader = new LineReader();
  try {
    const total = lines.length;
    const records = new Map<number, RawRecord | null>();
    let start: number;
    let end: number;
    // A context is mostly the one before it again, which the page leaves out, so it counts for little here; the
    // answer's size is kept by capPage.
    const charsOf = (rec: RawRecord | null) =>
      (rec?.shape || []).reduce(
        (s: number, p: PartShape) => s + Math.min(p.kind === "context" ? CONTEXT_CHARS : PART_CHARS, p.chars),
        0,
      );
    if (before !== null) {
      end = Math.min(Math.max(0, before), total);
      start = end;
      let chars = 0;
      while (start > 0 && end - start < RECORDS_PAGE && (start === end || chars < PAGE_CHARS)) {
        const rec = await reader.record(lines[start - 1]);
        records.set(start - 1, rec);
        chars += charsOf(rec);
        start--;
      }
    } else {
      start = Math.min(Math.max(0, from), total);
      end = start;
      let chars = 0;
      while (end < total && end - start < RECORDS_PAGE && (end === start || chars < PAGE_CHARS)) {
        const rec = await reader.record(lines[end]);
        records.set(end, rec);
        chars += charsOf(rec);
        end++;
      }
    }
    // A context read whole is compared by its text; one a long line left cut, by its length and its text's start.
    const contextOf = (p: RawPart) => (p.left ? `${p.text.length + p.left}:${hashOf(p.text)}` : p.text);
    const lastContext = new Map<string, string>();
    if (start > 0) {
      for (const p of (await reader.record(lines[start - 1]))?.parts || [])
        if (p.kind === "context" && p.ok) lastContext.set(p.name, contextOf(p));
    }
    const seenBefore = (raw: RawPart): boolean => {
      if (raw.kind !== "context") return false;
      const text = contextOf(raw);
      if (lastContext.get(raw.name) === text) return true;
      lastContext.set(raw.name, text);
      return false;
    };
    const marksAfter = (r: number) => marks.filter((m) => m.after === r).map((m) => m.part);
    const parts: SessionPart[] = start === 0 ? marksAfter(-1) : [];
    const joined: SessionTurn[] = [];
    for (let r = start; r < end; r++) {
      const turn = joins[r] ?? null;
      if (turn) joined.push(doubts[r] ? { ...sent(turn), uncertain: true } : sent(turn));
      parts.push(...recordParts(records.get(r) ?? null, r, turn, { skip: seenBefore }), ...marksAfter(r));
    }
    return { parts, turns: joined, start, next: end < total ? end : null, total };
  } finally {
    await reader.close();
  }
}

/**
 * A page of the recordings of the session's agent `agent` ("" for the main one); null when magpie does not record
 * or recorded none of it. Never rejects.
 */
async function readRecorded(
  index: RecordingIndex,
  cache: JoinCache,
  settingsFile: string,
  id: string,
  turns: LedgerTurn[],
  agent: string,
  from: number,
  before: number | null,
): Promise<RecordedPage | { error: string } | null> {
  try {
    if (!(await recordingOn(settingsFile))) return null;
    const lines = await agentLines(index, id, turns, agent, cache);
    return lines.lines.length || lines.marks.length ? await recordedPage(lines, { from, before }) : null;
  } catch (e) {
    return { error: safeErrorMessage(e) };
  }
}

/* ------------------------------ Reader ------------------------------ */

export interface SessionReaderOptions {
  magpie: { remote: boolean };
  ledger: () => Ledger;
  /** The plugin setting "Show conversation content". */
  showText: () => boolean;
  sources: SessionSources;
}

type Answer = { status: number; body: SessionPage | SessionPartPage | { error: string; code?: string } };

const badRequest = (error: string, code = "bad_request"): Answer => ({ status: 400, body: { error, code } });

const CONTROL = /\p{Cc}/u;

/** A position of the query, written in digits only; null when absent, -1 when it is not one. */
function position(q: URLSearchParams, name: string): number | null {
  const v = q.get(name);
  if (v === null || v === "") return null;
  const n = /^\d+$/.test(v) ? Number(v) : -1;
  return Number.isSafeInteger(n) ? n : -1;
}

/**
 * Reads one session's conversation (format=session): `id`, and `src`, `agent` (a subagent's id, whose recorded
 * requests are read alone), `from`, `before`, `find` or `part`.
 */
export function createSessionReader(o: SessionReaderOptions): (q: URLSearchParams) => Promise<Answer> {
  const index = new RecordingIndex(o.sources.recordings);
  const joins: JoinCache = new Map();

  return async (q) => {
    const id = (q.get("id") || "").trim();
    if (!id || id.length > 200 || CONTROL.test(id)) return badRequest(t("Missing or invalid session ID"));
    const ledger = o.ledger();
    if (!ledger.ready) return { status: 503, body: { error: t("Local copy of request records is not ready yet") } };
    const from = position(q, "from");
    const before = position(q, "before");
    if (from === -1 || before === -1) return badRequest(t("Invalid page position"));
    const find = (q.get("find") || "").trim();
    if (find.length > 200 || find.startsWith("-") || CONTROL.test(find))
      return badRequest(t("Search words must not start with - or exceed 200 characters"));
    const want = q.get("src") || "";
    const agent = (q.get("agent") || "").trim();
    if (agent.length > 200 || CONTROL.test(agent)) return badRequest(t("Missing or invalid session ID"));
    const turns = sessionTurns(ledger, id);
    if (!turns.length)
      return {
        status: 404,
        body: { error: t("This session is not in the local copy of request records."), code: "no_session" },
      };
    const head = headOf(turns, ledger.folders.get(id) || "");
    const local = !o.magpie.remote;
    const ref = cliRef(mostOf(turns.map((x) => x.agent)), id);
    const { bin, recordings, settingsFile } = o.sources;
    const base = (source: SessionSource) => ({
      id,
      source,
      head,
      canFind: source === "cli",
      ...(agent ? { agent } : {}),
    });

    const partRef = q.get("part");
    if (partRef !== null) {
      if (!o.showText()) return badRequest(t("Conversation content is turned off in the plugin settings."), "off");
      try {
        let parts: SessionPart[] | null = null;
        if (want === "cli" && local && bin && ref && !agent) parts = await cliPart(bin, ref, partRef);
        else if (want === "recording" && local && recordings)
          parts = await recordedPart(index, joins, turns, id, agent, partRef);
        if (!parts) return { status: 404, body: { error: t("This part could not be read again."), code: "no_part" } };
        if (partRef.endsWith("-")) parts = fitParts(parts, MAX_ANSWER_BYTES - bytesOf({ parts: [] }));
        else {
          const part = parts[0];
          for (
            let chars = FULL_CHARS;
            bytesOf({ parts }) > MAX_ANSWER_BYTES && chars >= 1000;
            chars = Math.floor(chars / 2)
          )
            parts = [cutPart(part, chars)];
        }
        return { status: 200, body: { parts } };
      } catch (e) {
        return { status: 502, body: { error: safeErrorMessage(e) } };
      }
    }

    const timeline = (why?: NoTextReason): Answer => {
      const total = turns.length;
      const end = before !== null ? Math.min(before, total) : Math.min(total, (from ?? 0) + TIMELINE_PAGE);
      const start = before !== null ? Math.max(0, end - TIMELINE_PAGE) : Math.min(from ?? 0, total);
      const page: SessionPage = {
        ...base("timeline"),
        ...(why ? { why } : {}),
        parts: [],
        turns: turns.slice(start, end).map(sent),
        start,
        next: end < total ? end : null,
        total,
      };
      return { status: 200, body: capPage(page, before === null) };
    };

    if (!o.showText()) return timeline("off");
    if (want === "timeline") return timeline();
    if (!local) return timeline("remote");
    const subagent = turns.every((x) => x.subagent);
    let why: NoTextReason = bin && ref ? "none" : "unread";

    // The recordings are read while the CLI runs, and used only when the CLI has no transcript: magpie on a
    // server keeps none of its users' transcripts, and the CLI takes a moment to say so. A subagent's own requests
    // are read only from the recordings.
    const recorded =
      want === "" || want === "recording"
        ? readRecorded(index, joins, settingsFile, id, turns, agent, from ?? 0, before)
        : Promise.resolve(null);
    if ((want === "" || want === "cli") && bin && ref && !agent) {
      const r =
        before !== null
          ? await cliBefore(bin, ref, before)
          : await cliShow(bin, ref, { from: from ?? 0, find, maxChars: PAGE_CHARS });
      if (r.ok) {
        const v = r.value;
        // magpie's CLI finds the words as one phrase, in any case, in the user's and the model's messages only (not
        // in thinking, tool calls or their results). It starts a found page a few parts before a place they are, not
        // always the first, and answers words it does not find with the first page; only a found page starts after
        // the first part.
        const words = find.toLowerCase();
        let hit = find ? v.parts.find((p) => p.kind === "text" && p.text.toLowerCase().includes(words))?.at : undefined;
        const found = find ? hit !== undefined || v.from > 0 : undefined;
        // Found where no part shows the words: past where a message is cut, or where masking changed them. The first
        // message cut short is marked, else the page's first part.
        let hitCut = false;
        if (found && hit === undefined) {
          const cut = v.parts.find((p) => p.kind === "text" && p.cut);
          hit = (cut ?? v.parts[0])?.at;
          hitCut = cut !== undefined;
        }
        const page: SessionPage = {
          ...base("cli"),
          head: { ...head, title: v.title, folder: head.folder || v.cwd },
          parts: v.parts,
          turns: [],
          start: v.parts.length ? v.parts[0].at : v.from,
          next: v.next,
          ...(found !== undefined ? { found } : {}),
          ...(hit !== undefined ? { hit } : {}),
          ...(hitCut ? { hitCut } : {}),
        };
        return { status: 200, body: capPage(page, before === null) };
      }
      if (want === "cli") return { status: 502, body: { error: r.error || t("Failed to read the session") } };
      why = r.why;
    }

    const rec = await recorded;
    if (rec && "parts" in rec) {
      const page: SessionPage = { ...base("recording"), ...rec };
      return { status: 200, body: capPage(page, before === null) };
    }
    if (want === "recording")
      return {
        status: rec ? 502 : 404,
        body: { error: rec?.error || t("magpie's recording of this session is gone.") },
      };
    if (subagent && why === "none") why = "subagent";
    return timeline(why);
  };
}

async function cliPart(bin: string, ref: string, partRef: string): Promise<SessionPart[] | null> {
  if (!/^\d{1,15}$/.test(partRef)) return null;
  const at = Number(partRef);
  const r = await cliShow(bin, ref, { from: at, maxChars: 1, full: true });
  if (!r.ok) throw new Error(r.error || t("Failed to read the session"));
  const p = r.value.parts.find((x) => x.at === at);
  return p ? [{ ...p, ...(p.cut ? { ref: partRef } : {}) }] : null;
}

/**
 * Part `<request>.<part>` of the agent's recorded requests, cut at FULL_CHARS, or with `<request>.<part>-` the parts
 * of the request from that one on.
 */
async function recordedPart(
  index: RecordingIndex,
  cache: JoinCache,
  turns: LedgerTurn[],
  id: string,
  agent: string,
  partRef: string,
): Promise<SessionPart[] | null> {
  const m = /^(\d{1,15})\.(\d{1,15})(-?)$/.exec(partRef);
  if (!m) return null;
  const [r, k] = [Number(m[1]), Number(m[2])];
  const { lines, joins } = await agentLines(index, id, turns, agent, cache);
  if (r >= lines.length) return null;
  const reader = new LineReader();
  try {
    const parts = m[3]
      ? recordParts(await reader.record(lines[r], { from: k }), r, joins[r], { from: k })
      : recordParts(await reader.record(lines[r], { only: k, keepChars: FULL_CHARS + MASK_MARGIN }), r, joins[r], {
          from: k,
          to: k + 1,
          limit: FULL_CHARS,
        });
    return parts.length ? parts : null;
  } finally {
    await reader.close();
  }
}
