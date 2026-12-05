// Keeping a tool's answer within what the model reads well. A long answer slows each later step of the turn, and one
// cut at a fixed length leaves broken JSON the model cannot read; so an answer is shrunk part by part, and it says what
// it left out, which the model can ask for with a narrower call.

/** The most characters of JSON a read tool's answer takes (about 3K tokens), its note on what was left out included. */
export const RESULT_CHARS = 12_000;

/** The most characters of any tool result in the model's history; a result past it is cut by jsonWithin. */
export const HISTORY_CHARS = 24_000;

/** Text this long or shorter is cut only once nothing else can shrink, and then to LAST_TEXT at the least. */
const MIN_TEXT = 240;
const LAST_TEXT = 40;
/** Parts named in `leftOut`; the rest are counted. */
const LEFT_OUT_MAX = 8;

export interface FitOptions {
  /** The most characters of the answer's JSON; RESULT_CHARS by default. */
  max?: number;
  /** Fields at the answer's top level whose text or list keeps its end, as a log keeps its newest lines. */
  tail?: readonly string[];
}

/** What an answer that was shrunk says about it, under `cut`. */
export interface CutNote {
  note: string;
  leftOut: string[];
}

type Container = Record<string, unknown> | unknown[];
type Box = Record<string | number, unknown>;

interface Part {
  parent: Container;
  key: string | number;
  path: string;
  /** Its size in JSON characters. */
  size: number;
  tail: boolean;
}

/** What is kept of a shrunk part: of `total` items or characters, `kept`. */
interface Shrunk {
  kind: "items" | "chars";
  total: number;
  kept: number;
  tail: boolean;
}

const json = (v: unknown): string => JSON.stringify(v) ?? "null";

const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/** Every list and every text longer than `minText` in `root`, with its place and its size in JSON. */
function partsOf(root: Container, tail: readonly string[], minText: number): Part[] {
  const out: Part[] = [];
  const walk = (parent: Container, key: string | number, path: string, keepsEnd: boolean): void => {
    const v = (parent as Box)[key];
    if (Array.isArray(v)) {
      if (v.length) out.push({ parent, key, path, size: json(v).length, tail: keepsEnd });
      for (let i = 0; i < v.length; i++) walk(v, i, `${path}[${i}]`, false);
    } else if (isRecord(v)) {
      for (const k of Object.keys(v)) walk(v, k, path ? `${path}.${k}` : k, false);
    } else if (typeof v === "string" && v.length > minText) {
      out.push({ parent, key, path, size: json(v).length, tail: keepsEnd });
    }
  };
  if (Array.isArray(root)) for (let i = 0; i < root.length; i++) walk(root, i, `[${i}]`, false);
  else for (const k of Object.keys(root)) walk(root, k, k, tail.includes(k));
  return out;
}

/** The path of every value in `root`, written as partsOf writes them. */
function pathsOf(root: Container): Set<string> {
  const out = new Set<string>();
  const walk = (v: unknown, path: string): void => {
    out.add(path);
    if (Array.isArray(v)) for (let i = 0; i < v.length; i++) walk(v[i], `${path}[${i}]`);
    else if (isRecord(v)) for (const [k, x] of Object.entries(v)) walk(x, path ? `${path}.${k}` : k);
  };
  walk(root, "");
  return out;
}

/** A piece of `s` whose JSON takes at most `room` characters: its start, or its end; at a line's end where one is near. */
function cutText(s: string, room: number, fromEnd: boolean): string {
  // Escapes make JSON longer than the text, so the piece is sized by its JSON and taken smaller until it fits.
  let keep = Math.floor((s.length * room) / json(s).length);
  let piece = s;
  for (let i = 0; i < 12 && keep > 0; i++) {
    piece = fromEnd ? s.slice(s.length - keep) : s.slice(0, keep);
    if (json(piece).length <= room) break;
    keep = Math.floor(keep * 0.9);
  }
  if (fromEnd) {
    const nl = piece.indexOf("\n");
    return nl >= 0 && nl < piece.length / 4 ? piece.slice(nl + 1) : piece;
  }
  const nl = piece.lastIndexOf("\n");
  return nl > (piece.length * 3) / 4 ? piece.slice(0, nl) : piece;
}

const fmt = (n: number): string => n.toLocaleString("en-US");

/** Shrinks the largest part that can shrink by about `over` JSON characters; false when none can. */
function shrinkOne(
  root: Container,
  over: number,
  tail: readonly string[],
  floor: number,
  shrunk: Map<string, Shrunk>,
): boolean {
  for (const part of partsOf(root, tail, floor).sort((a, b) => b.size - a.size)) {
    const box = part.parent as Box;
    const v = box[part.key];
    const known = shrunk.get(part.path);
    if (Array.isArray(v)) {
      if (v.length < 2) continue;
      // About as many items as the answer is over, by the list's average item, and one more.
      const keep = Math.max(1, Math.min(v.length - 1, v.length - Math.ceil((over / part.size) * v.length) - 1));
      box[part.key] = part.tail ? v.slice(v.length - keep) : v.slice(0, keep);
      shrunk.set(part.path, { kind: "items", total: known?.total ?? v.length, kept: keep, tail: part.tail });
      return true;
    }
    const s = String(v);
    const room = Math.max(json(s.slice(0, floor)).length, part.size - over - 16);
    if (room >= part.size) continue;
    const piece = cutText(s, room, part.tail);
    if (piece.length >= s.length) continue;
    box[part.key] = piece;
    shrunk.set(part.path, { kind: "chars", total: known?.total ?? s.length, kept: piece.length, tail: part.tail });
    return true;
  }
  return false;
}

/** Takes whole items out of the largest list, down to none; false when no list has any. */
function dropItems(root: Container, over: number, tail: readonly string[], shrunk: Map<string, Shrunk>): boolean {
  const lists = partsOf(root, tail, Number.POSITIVE_INFINITY).sort((a, b) => b.size - a.size);
  const part = lists[0];
  if (!part) return false;
  const v = (part.parent as Box)[part.key] as unknown[];
  const keep = Math.max(0, Math.min(v.length - 1, v.length - Math.ceil((over / part.size) * v.length)));
  (part.parent as Box)[part.key] = part.tail ? v.slice(v.length - keep) : v.slice(0, keep);
  const known = shrunk.get(part.path);
  shrunk.set(part.path, { kind: "items", total: known?.total ?? v.length, kept: keep, tail: part.tail });
  return true;
}

/** Takes the largest fields of the answer's top level out, as many as `over` takes; false when none is left. */
function dropFields(root: Container, over: number, dropped: string[]): boolean {
  if (Array.isArray(root)) return false;
  const sizes = Object.entries(root)
    .filter(([k]) => k !== "now")
    .map(([k, v]) => [k, json(v).length + k.length + 4] as const)
    .sort((a, b) => b[1] - a[1]);
  let freed = 0;
  for (const [k, size] of sizes) {
    if (freed >= over) break;
    delete root[k];
    dropped.push(k);
    freed += size;
  }
  return freed > 0;
}

/** The note on what `root` left out of the answer it was shrunk from. */
function cutNote(root: Container, shrunk: Map<string, Shrunk>, dropped: readonly string[], max: number): CutNote {
  const kept = pathsOf(root);
  // A part inside a list item or field that was taken out is not named.
  const lines = [
    ...dropped.map((k) => `${k}: left out`),
    ...[...shrunk]
      .filter(([path]) => kept.has(path))
      .map(
        ([path, s]) =>
          `${path}: ${s.tail ? "last" : "first"} ${fmt(s.kept)} of ${fmt(s.total)} ${s.kind === "items" ? "items" : "characters"}`,
      ),
  ];
  const leftOut =
    lines.length > LEFT_OUT_MAX
      ? [...lines.slice(0, LEFT_OUT_MAX), `${lines.length - LEFT_OUT_MAX} more parts shortened`]
      : lines;
  return {
    note: `This answer was shortened to about ${fmt(max)} characters; leftOut names what is missing. Ask again more narrowly (one section, filters, a shorter period or a lower limit) for the rest, and do not treat what is missing as absent.`,
    leftOut,
  };
}

/**
 * `value` shrunk until its JSON, with `cut` saying what was left out, takes at most `max` characters. The part that
 * takes most room goes first: a list keeps its first items (its last in a `tail` field), and a text its start (its end
 * in a `tail` field), cut by about as much as the answer is over. Once nothing shrinks that way, texts are cut shorter,
 * then whole list items and at last whole fields of the top level are left out. An answer within `max` comes back as it
 * is. Never changes `value`.
 */
export function fitResult<T>(value: T, { max = RESULT_CHARS, tail = [] }: FitOptions = {}): T | (T & { cut: CutNote }) {
  if (json(value).length <= max || !value || typeof value !== "object") return value;
  const root = structuredClone(value) as unknown as Container;
  const shrunk = new Map<string, Shrunk>();
  const dropped: string[] = [];
  const answer = (): T & { cut: CutNote } => {
    const cut = cutNote(root, shrunk, dropped, max);
    return (Array.isArray(root) ? { items: root, cut } : { ...root, cut }) as unknown as T & { cut: CutNote };
  };
  let floor = MIN_TEXT;
  for (;;) {
    const out = answer();
    const over = json(out).length - max;
    if (over <= 0) return out;
    if (shrinkOne(root, over, tail, floor, shrunk)) continue;
    if (floor > LAST_TEXT) {
      floor = LAST_TEXT;
      continue;
    }
    if (dropItems(root, over, tail, shrunk) || dropFields(root, over, dropped)) continue;
    return out;
  }
}

/**
 * `value` as JSON of at most `max` characters that still parses: as it is when it fits, else shrunk by fitResult, else
 * its start as text with a note. For the model's history, which takes any tool's result.
 */
export function jsonWithin(value: unknown, max = HISTORY_CHARS): string {
  const text = json(value);
  if (text.length <= max) return text;
  const fitted = json(fitResult(value, { max }));
  if (fitted.length <= max) return fitted;
  const note = `This result was ${fmt(text.length)} characters, more than the ${fmt(max)} a tool result may take, and could not be shortened by parts; preview holds its start as text. Ask again more narrowly.`;
  let keep = max - note.length - 64;
  let out = "";
  for (let i = 0; i < 8; i++) {
    out = json({ truncated: true, note, preview: text.slice(0, Math.max(0, keep)) });
    if (out.length <= max) return out;
    keep -= out.length - max + 16;
  }
  return json({ truncated: true, note });
}
