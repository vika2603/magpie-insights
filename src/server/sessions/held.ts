// What another copy of a conversation has that the one shown lacks. A recording leaves out what its tools answered,
// what a long session was asked and every picture; the newest archived request of the session sends all of that again.
// The two are matched by what was said, as neither names its parts for the other.
import { createHash } from "node:crypto";
import { type SessionPart, saidKey } from "../../shared/session.ts";
import type { Message } from "../requestOutline.ts";
import { maskKeys } from "../util.ts";
import { askedText } from "./asked.ts";
import type { Said } from "./exchange.ts";

/** Characters of a tool's answer put into a page, of all those in one, and of one read on its own. */
const START_CHARS = 1200;
const PAGE_CHARS = 60_000;
const WHOLE_CHARS = 60_000;
/** Characters of a text its key is made of; more than a key has, as marks and spaces go. */
const KEYED_CHARS = 4000;

export const keyOf = (text: string): string => saidKey(maskKeys(text.slice(0, KEYED_CHARS)));

/** Values by what was said, and by what the model had said before it where the same was said more than once. */
class Lookup<T> {
  private readonly near = new Map<string, T>();
  /** Null where what was said more than once had another value each time. */
  private readonly alone = new Map<string, T | null>();
  private readonly textOf: (value: T) => string;

  constructor(textOf: (value: T) => string) {
    this.textOf = textOf;
  }

  add(before: string, key: string, value: T): void {
    if (!key) return;
    this.near.set(`${before}\n${key}`, value);
    const known = this.alone.get(key);
    const again = known === undefined || (known !== null && this.textOf(known) === this.textOf(value));
    this.alone.set(key, again ? value : null);
  }

  get(before: string, key: string): T | undefined {
    return this.near.get(`${before}\n${key}`) ?? this.alone.get(key) ?? undefined;
  }
}

interface Answer {
  text: string;
  /** Characters left out. */
  more: number;
  pictures: string[];
  /** What the whole of it is asked for by. */
  ref: string;
}

/** Whether a part's ref is of an answer another copy has. */
export const isHeldRef = (ref: string): boolean => ref.startsWith("held-");

/** A copy of a conversation, taken in a message at a time. */
export class Held {
  /** What a tool answered, by its call. */
  readonly answers = new Lookup<Answer>((x) => `${x.text}${x.pictures}`);
  private readonly byRef = new Map<string, { text: string; pictures: string[] }>();
  /** What was asked, by what the model said next: "" where nobody asked anything. */
  readonly asked = new Lookup<string>((x) => x);
  /** The pictures of a message of the user's, by its words. */
  readonly pictures = new Lookup<string[]>(String);
  private readonly calls = new Map<string, { before: string; key: string }>();
  private readonly picturesOnly: boolean;
  private before = "";
  private given: Said[] = [];

  constructor({ picturesOnly = false } = {}) {
    this.picturesOnly = picturesOnly;
  }

  /** Takes in a message, whose pictures go by the names `nameNext` gives, in their order. */
  take({ parts }: Pick<Message, "parts">, nameNext: () => string): void {
    /** Pictures by the text they came with: the one before them, else the one after. */
    const withText = new Map<string, string[]>();
    let early: string[] = [];
    let text = "";
    for (const p of parts) {
      const pictures = (p.images ?? []).map(nameNext);
      if (p.role === "assistant") this.said(p);
      else if (p.kind === "tool_result") this.answered(p, pictures);
      else {
        if (!this.picturesOnly) this.given.push(p);
        if (p.role === "user" && p.kind === "text" && keyOf(p.text)) {
          text = keyOf(p.text);
          withText.set(text, [...(withText.get(text) ?? []), ...early]);
          early = [];
        }
        if (text) withText.get(text)?.push(...pictures);
        else early.push(...pictures);
      }
    }
    for (const [key, pictures] of withText) if (pictures.length) this.pictures.add(this.before, key, pictures);
  }

  private said(p: Said): void {
    if (p.kind !== "text" && p.kind !== "tool_use") return;
    const key = keyOf(p.text);
    if (!this.picturesOnly) {
      const words = this.given
        .filter((x) => x.role === "user" && x.kind === "text")
        .map((x) => askedText(x.text))
        .filter(Boolean);
      // A conversation that was summed up starts with all that was asked in it.
      if (this.before || words.length < 2) this.asked.add(this.before, key, words.join("\n\n"));
      this.given = [];
    }
    if (p.call) this.calls.set(p.call, { before: this.before, key });
    this.before = key;
  }

  private answered(p: Said, pictures: string[]): void {
    const call = p.call ? this.calls.get(p.call) : undefined;
    if (!call || (this.picturesOnly && !pictures.length)) return;
    const text = this.picturesOnly ? "" : maskKeys(p.text.slice(0, WHOLE_CHARS));
    // Told by its place in what was said, it is found again in a later copy.
    const ref = `held-${createHash("sha1").update(`${call.before}\n${call.key}`).digest("hex").slice(0, 16)}`;
    if (text.length > START_CHARS) this.byRef.set(ref, { text, pictures });
    const more = Math.max(0, text.length - START_CHARS);
    this.answers.add(call.before, call.key, { text: text.slice(0, START_CHARS), more, pictures, ref });
  }

  /** The whole of an answer a page has the start of; null when it is gone. */
  whole(ref: string): Omit<SessionPart, "at"> | null {
    const got = this.byRef.get(ref);
    if (!got) return null;
    const { text, pictures } = got;
    return { role: "tool", kind: "tool_result", text, ...(pictures.length ? { pictures } : {}) };
  }
}

const says = (p: SessionPart): boolean => p.role === "assistant" && (p.kind === "text" || p.kind === "tool_use");

/** The parts of a page with what `held` has of them, and whether an answer or a picture is still missing. */
export function filledFrom(parts: readonly SessionPart[], held: Held): { parts: SessionPart[]; lacks: boolean } {
  const out = [...parts];
  let before = "";
  let left = PAGE_CHARS;
  let lacks = false;
  /** The calls whose answers have not come yet. */
  let open: { i: number; answer: Answer | undefined }[] = [];
  const close = (): void => {
    for (const { i, answer } of open) {
      if (!answer || answer.text.length > left) lacks = true;
      else {
        const { text, more, pictures, ref } = answer;
        left -= text.length;
        const result: SessionPart = { at: out[i].at, role: "tool", kind: "tool_result", text };
        if (more) Object.assign(result, { cut: more, ref });
        if (pictures.length) result.pictures = pictures;
        out[i] = { ...out[i], result };
      }
    }
    open = [];
  };
  parts.forEach((p, i) => {
    if (says(p)) {
      // What a step's tools answered comes before what the model says next.
      if (open.length && parts[open[0].i].at !== p.at) close();
      const key = saidKey(p.text);
      if (p.kind === "tool_use") open.push({ i, answer: held.answers.get(before, key) });
      before = key;
    } else if (p.kind === "tool_result") {
      const pictures = open.shift()?.answer?.pictures;
      if (pictures?.length) out[i] = { ...p, pictures };
    } else if (p.role === "user" && p.kind === "text") {
      const pictures = held.pictures.get(before, saidKey(p.text));
      if (pictures) out[i] = { ...p, pictures };
      else if (hasPictureMark(p)) lacks = true;
    }
  });
  close();
  return { parts: out, lacks };
}

/** Whether a part tells of a picture that it does not have. */
export const hasPictureMark = (p: SessionPart): boolean =>
  p.kind === "image" ||
  (p.kind === "tool_result" && p.text.includes("[image]")) ||
  (p.role === "user" && p.kind === "text" && /\[Image #\d+\]|<image\b|codex-clipboard-/.test(p.text));
