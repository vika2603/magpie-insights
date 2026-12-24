// The parts of a session's conversation as the page gets them: each text cut to a size and masked, and an answer kept
// within its size.
import type { SessionPage, SessionPart } from "../../shared/session.ts";
import { maskKeys } from "../util.ts";

/** Characters of text a page holds, as the CLI counts them. */
export const PAGE_CHARS = 50_000;
/** Characters of one part shown before it is cut; the CLI cuts at the same length. */
export const PART_CHARS = 8000;
/** Characters of one part loaded whole. */
export const FULL_CHARS = 60_000;
/** Bytes of one answer as JSON. */
export const MAX_ANSWER_BYTES = 200_000;
/**
 * Characters read past a part's length before it is masked and cut there, so that a credential across the cut is
 * still whole when it is masked.
 */
export const MASK_MARGIN = 512;

export const str = (v: unknown, max = 200): string => (typeof v === "string" ? maskKeys(v).slice(0, max) : "");

/** A part of a transcript or a recording, as either writes it; null for anything else. */
export function partOf(raw: unknown, at: number, limit = PART_CHARS): SessionPart | null {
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
export function cutPart(p: SessionPart, chars: number): SessionPart {
  if (p.text.length <= chars) return p;
  return { ...p, text: p.text.slice(0, chars), cut: (p.cut || 0) + p.text.length - chars };
}

export const bytesOf = (v: unknown): number => Buffer.byteLength(JSON.stringify(v));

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
