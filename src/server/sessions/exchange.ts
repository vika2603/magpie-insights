// What one request gave the model and what it answered, read from what its agent keeps of the session. An agent keeps a
// conversation, not requests: what was put in it since the answer before is what a request added, and the lines of one
// answer are what came back. magpie's record of a request names the answer by the id some agents keep too; for the
// others the answer is the one written as the request ended. Order and length alone tell too little: by them half of
// Claude Code's requests came out as another's. What each agent keeps is read in exchangeFormats.ts and openCode.ts.
import { chunksOf } from "./files.ts";

/** Something said in a conversation. */
export interface Said {
  /** user, assistant or tool. */
  role: string;
  /** text, thinking, tool_use, tool_result, image or context, as magpie names the parts of a transcript. */
  kind: string;
  /** A tool's or a context's name. */
  name?: string;
  /** The id of a tool's call, which its result names. */
  call?: string;
  /** For a message in the user's place that another agent sent: that agent. */
  by?: string;
  text: string;
  /** The pictures it holds, each in base64 or as an address that holds it; for the service alone. */
  images?: string[];
}

export interface Exchange {
  /** What the conversation grew by since the answer before. */
  added: Said[];
  answer: Said[];
  /** The answer was told by its time, not by its id. */
  byTime?: true;
  /** The answer before was too far back to be read, so more may have been added. */
  partial?: true;
}

/** Which answer is looked for. */
export interface Wanted {
  /** The id magpie noted of it; "" when it noted none. */
  id: string;
  /** When the request began and ended, ms. */
  begin: number;
  end: number;
}

/** What a line of a conversation says: what the model was given, or what it said and in which answer. */
export interface Step {
  given?: Said[];
  said?: Said[];
  /** The id of the answer, as magpie notes it. */
  id?: string;
  /** The answer ends with this line, whose id is that of the lines before too. */
  ends?: true;
  /** When it was written, ms. */
  at?: number;
  /** The conversation before this line was left out. */
  gap?: true;
}

export interface Format {
  /** Whether every answer has its id, by which it is then found among the bytes of a file, however long. */
  ids: boolean;
  /** Whether a text comes in pieces, a line each. */
  pieces?: true;
  /** What a line says; null when it says nothing. */
  read(line: Buffer): Step | null;
}

/** How long after a request ended its answer may be written; the agent has it a moment after the gateway. */
const LATE_MS = 2000;
/** Chunks of a file kept behind the place read, for what was added before an answer. */
const KEPT_CHUNKS = 8;
const NEWLINE = 10;

interface Answer extends Exchange {
  id: string;
  /** When its last line was written. */
  at: number;
}

/** Puts steps together into answers. */
class Answers {
  /** Whether every answer has an id, and so ends with its lines; else it ends as something is given to the model. */
  private readonly ids: boolean;
  private given: Said[] = [];
  private now: Answer | null = null;
  /** What was added before the next answer may have been left out. */
  private gap = false;
  /** The tools called, by the ids of their calls. */
  private readonly tools = new Map<string, string>();

  constructor(ids: boolean) {
    this.ids = ids;
  }

  /** A tool's result under the tool's name. */
  private named(p: Said): Said {
    const name = p.name || (p.call && this.tools.get(p.call));
    return name ? { ...p, name } : p;
  }

  /** Takes a step; gives the answer that is whole by it. */
  take({ given, said, id = "", ends, at = 0, gap }: Step): Answer | null {
    let whole: Answer | null = null;
    if (gap) this.gap = true;
    if (this.now && ((given?.length && !this.ids) || (said && id && this.now.id && this.now.id !== id)))
      whole = this.end();
    if (given) this.given.push(...given.map((p) => this.named(p)));
    for (const p of said ?? []) if (p.call && p.name) this.tools.set(p.call, p.name);
    if (said || ends) {
      if (!this.now) {
        this.now = { id, at, added: this.given, answer: [], ...(this.gap ? { partial: true } : {}) };
        this.given = [];
        this.gap = false;
      }
      this.now.answer.push(...(said ?? []));
      if (said && at) this.now.at = at;
    }
    if (!ends || !this.now) return whole;
    if (id) this.now.id = id;
    return this.end();
  }

  /** The answer at hand, as nothing follows it. */
  end(): Answer | null {
    const { now } = this;
    this.now = null;
    return now;
  }
}

/** The one of two answers written nearer to when the request `want` names ended, if either may be its answer. */
function nearer(best: Answer | null, a: Answer | null, want: Wanted): Answer | null {
  // An answer with another id than the one noted is another request's.
  if (!a || (a.id && want.id) || a.at < want.begin || a.at > want.end + LATE_MS) return best;
  return best && Math.abs(best.at - want.end) <= Math.abs(a.at - want.end) ? best : a;
}

/** The exchange `want` names among the steps of a conversation; null when it is not there. */
export async function exchangeAmong(
  steps: AsyncIterable<Step> | Iterable<Step>,
  want: Wanted,
  ids = false,
): Promise<Exchange | null> {
  const answers = new Answers(ids);
  const exchangeOf = ({ added, answer, partial }: Answer): Exchange => ({
    added,
    answer,
    ...(partial ? { partial } : {}),
  });
  const named = (a: Answer | null): Exchange | null => (a && want.id && a.id === want.id ? exchangeOf(a) : null);
  let best: Answer | null = null;
  for await (const step of steps) {
    const a = answers.take(step);
    const found = named(a);
    if (found) return found;
    best = nearer(best, a, want);
    if (a && !a.id && a.at > want.end + LATE_MS) break;
  }
  const last = answers.end();
  best = nearer(best, last, want);
  return named(last) ?? (best && { ...exchangeOf(best), byTime: true });
}

/** The steps of a file of lines; with `near`, from a little before the first place that has it. */
export async function* stepsIn(file: string, format: Format, near = ""): AsyncGenerator<Step> {
  const needle = Buffer.from(near);
  const kept: Buffer[] = [];
  let found = !near;
  let dropped = false;
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of chunksOf(file)) {
    let bytes: Buffer;
    if (found) bytes = Buffer.concat([rest, chunk]);
    else {
      kept.push(Buffer.from(chunk));
      if (!Buffer.concat(kept.slice(-2)).includes(needle)) {
        if (kept.length > KEPT_CHUNKS) dropped = Boolean(kept.shift());
        continue;
      }
      found = true;
      bytes = Buffer.concat(kept);
      kept.length = 0;
      if (dropped) {
        bytes = bytes.subarray(bytes.indexOf(NEWLINE) + 1);
        yield { gap: true };
      }
    }
    let from = 0;
    for (let nl = bytes.indexOf(NEWLINE); nl !== -1; nl = bytes.indexOf(NEWLINE, from)) {
      const step = format.read(bytes.subarray(from, nl));
      from = nl + 1;
      if (step) yield step;
    }
    rest = Buffer.from(bytes.subarray(from));
  }
  const last = found && rest.length ? format.read(rest) : null;
  if (last) yield last;
}

/** `parts` with the pieces of a text put together. */
function joined(parts: readonly Said[]): Said[] {
  const out: Said[] = [];
  for (const p of parts) {
    const last = out.at(-1);
    if (last && (p.kind === "text" || p.kind === "thinking") && last.kind === p.kind && last.role === p.role)
      last.text += p.text;
    else out.push({ ...p });
  }
  return out;
}

/** The exchange `want` names in an agent's file of lines. */
export async function exchangeIn(file: string, format: Format, want: Wanted): Promise<Exchange | null> {
  const x = await exchangeAmong(stepsIn(file, format, format.ids ? want.id : ""), want, format.ids);
  return x && format.pieces ? { ...x, added: joined(x.added), answer: joined(x.answer) } : x;
}
