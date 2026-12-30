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

/** What a place in a conversation is told by, short enough to keep many. */
const hashed = (text: string): string => createHash("sha1").update(text).digest("base64url").slice(0, 16);

/** What tells a picture from others, by what it holds. */
export const pictureHash = (picture: string): string =>
  createHash("sha1").update(picture).digest("base64url").slice(0, 20);
/** The names of pictures, `<where it is>-<pictureHash>`, without where, as two copies have the same ones. */
const samePictures = (names: readonly string[]): string => names.map((x) => x.slice(x.indexOf("-") + 1)).join();

/** Of an agent's archived requests, oldest first, those that send the conversation as a whole: the newest does. */
export function wholeCopies<T extends { size: number }>(calls: readonly T[]): T[] {
  const most = Math.max(0, ...calls.map((x) => x.size));
  // A small one is a request beside the conversation, such as for a title.
  const newest = calls.findLast((x) => x.size > most / 5);
  // One much larger before it holds what has been summed up since.
  const before = newest && calls.find((x) => x.size === most && x.size > 2 * newest.size);
  return [before, newest].filter((x) => x !== undefined);
}

/** A thing one copy of a conversation has that another may lack, told by what was said around it. */
export interface Note {
  /** What a tool answered, what was asked, or the pictures of a message of the user's. */
  what: "answer" | "asked" | "pictures";
  /** Tells the note from others of its place. */
  id: string;
  /** What it goes with after what the model had said before it; and that alone. */
  near: string;
  alone: string;
  text: string;
  pictures: string[];
}

/** Values by their place, and by what they go with alone where that was said once or had the same value each time. */
class Lookup<T> {
  private readonly near = new Map<string, T | null>();
  private readonly alone = new Map<string, T | null>();
  private readonly textOf: (value: T) => string;

  constructor(textOf: (value: T) => string) {
    this.textOf = textOf;
  }

  put(note: Pick<Note, "near" | "alone">, value: T): void {
    for (const [map, key] of [
      [this.near, note.near],
      [this.alone, note.alone],
    ] as const) {
      const known = map.get(key);
      const same = known === undefined || (known !== null && this.textOf(known) === this.textOf(value));
      // Which of several it was is not known.
      map.set(key, same ? value : null);
    }
  }

  get(before: string, key: string): T | undefined {
    return this.near.get(hashed(`${before}\n${key}`)) ?? this.alone.get(hashed(key)) ?? undefined;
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

const HELD = "held-";
/** Whether a part's ref is of an answer another copy has. */
export const isHeldRef = (ref: string): boolean => ref.startsWith(HELD);

/** The shortest question a session is called by, while it has a longer one. */
const TOLD_CHARS = 6;

/** What is known of a conversation from other copies of it. */
export class Held {
  /** What a tool answered, by its call. */
  readonly answers = new Lookup<Answer>((x) => `${x.text}${x.more}${samePictures(x.pictures)}`);
  /** What was asked, by what the model said next: "" where nobody asked anything. */
  readonly asked = new Lookup<string>((x) => x);
  /** The pictures of a message of the user's, by its words. */
  readonly pictures = new Lookup<string[]>(samePictures);
  /** The first thing asked. */
  opened = "";
  private readonly ids = new Set<string>();
  private readonly wholes = new Map<string, { text: string; pictures: string[] }>();

  has = (id: string): boolean => this.ids.has(id);

  get empty(): boolean {
    return this.ids.size === 0;
  }

  /** Notes a thing; the whole of a long one is left out where it can be read again (`again`). */
  put(note: Note, again = false): void {
    const { what, id, near, text, pictures } = note;
    if (this.ids.has(id)) return;
    this.ids.add(id);
    if (what === "asked") {
      if (text && this.opened.length < TOLD_CHARS) this.opened = text;
      this.asked.put(note, text);
    } else if (what === "pictures") this.pictures.put(note, pictures);
    else {
      if (text.length > START_CHARS && !again) this.wholes.set(near, { text, pictures });
      const more = Math.max(0, text.length - START_CHARS);
      this.answers.put(note, { text: text.slice(0, START_CHARS), more, pictures, ref: `${HELD}${near}` });
    }
  }

  /** The whole of an answer a page has the start of; null when it is gone. */
  whole(ref: string): Omit<SessionPart, "at"> | null {
    const got = this.wholes.get(ref.slice(HELD.length));
    return got ? wholeAnswer(got) : null;
  }
}

const wholeAnswer = ({ text, pictures }: Pick<Note, "text" | "pictures">): Omit<SessionPart, "at"> => ({
  role: "tool",
  kind: "tool_result",
  text,
  ...(pictures.length ? { pictures } : {}),
});

/** The whole of the answer `ref` names among `notes`; null when it is not there. */
export function wholeAmong(notes: readonly Note[], ref: string): Omit<SessionPart, "at"> | null {
  const near = ref.slice(HELD.length);
  const note = notes.find((x) => x.what === "answer" && x.near === near);
  return note ? wholeAnswer(note) : null;
}

/** What agents put in place of an old answer of a tool's to make room. */
const CLEARED = /^\s*\[Old tool result content cleared\]\s*$/;

/** Goes through a copy of a conversation, a message at a time, and notes what it has. */
export class Telling {
  private readonly tell: (note: Note) => void;
  private readonly known: (id: string) => boolean;
  private readonly picturesOnly: boolean;
  private readonly calls = new Map<string, { before: string; key: string }>();
  private before = "";
  private given: Said[] = [];
  private shown: string[] = [];

  /** What is `known` by its id is not noted again. */
  constructor(
    tell: (note: Note) => void,
    { known = () => false, picturesOnly = false }: { known?: (id: string) => boolean; picturesOnly?: boolean } = {},
  ) {
    this.tell = tell;
    this.known = known;
    this.picturesOnly = picturesOnly;
  }

  private note(what: Note["what"], before: string, key: string, text: string, pictures: string[]): void {
    if (!key) return;
    const near = hashed(`${before}\n${key}`);
    const id = `${what[0]}${what[1]}${near}${text.length.toString(36)}${pictures.length ? hashed(samePictures(pictures)) : ""}`;
    if (this.known(id)) return;
    const masked = maskKeys(text.slice(0, WHOLE_CHARS));
    this.tell({ what, id, near, alone: hashed(key), text: masked, pictures });
  }

  /** Takes in a message, whose pictures go by the names `nameOf` gives, asked in their order. */
  take({ parts }: Pick<Message, "parts">, nameOf: (picture: string) => string): void {
    /** Pictures by the text they came with: the one before them, else the one after. */
    const withText = new Map<string, string[]>();
    let early: string[] = [];
    let text = "";
    for (const p of parts) {
      const pictures = (p.images ?? []).map((x) => nameOf(x));
      if (p.role === "assistant") this.said(p);
      else if (p.kind === "tool_result") this.answered(p, pictures);
      else {
        if (!this.picturesOnly) this.given.push(p);
        this.shown.push(...pictures);
        if (p.role === "user" && p.kind === "text" && keyOf(p.text)) {
          text = keyOf(p.text);
          withText.set(text, [...(withText.get(text) ?? []), ...early]);
          early = [];
        }
        if (text) withText.get(text)?.push(...pictures);
        else early.push(...pictures);
      }
    }
    for (const [key, pictures] of withText) if (pictures.length) this.note("pictures", this.before, key, "", pictures);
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
      if (this.before || words.length < 2) {
        const asked = words.join("\n\n");
        this.note("asked", this.before, key, asked, []);
        // Messages sent one after another are shown as one, with the pictures of all.
        if (words.length > 1 && this.shown.length) this.note("pictures", this.before, keyOf(asked), "", this.shown);
      }
    }
    this.given = [];
    this.shown = [];
    if (p.call) this.calls.set(p.call, { before: this.before, key });
    this.before = key;
  }

  private answered(p: Said, pictures: string[]): void {
    const call = p.call ? this.calls.get(p.call) : undefined;
    if (!call || (this.picturesOnly && !pictures.length) || CLEARED.test(p.text)) return;
    this.note("answer", call.before, call.key, this.picturesOnly ? "" : p.text, pictures);
  }
}

const says = (p: SessionPart): boolean => p.role === "assistant" && (p.kind === "text" || p.kind === "tool_use");

/** Parts of a page with what another copy has of them. */
export interface Filled {
  parts: SessionPart[];
  /** Where the first of them is that still misses an answer or a picture; null when none does. */
  lacks: number | null;
}

/** The parts of a page with what `held` has of them. */
export function filledFrom(parts: readonly SessionPart[], held: Held): Filled {
  const out = [...parts];
  let before = "";
  let left = PAGE_CHARS;
  let lacks: number | null = null;
  /** The calls whose answers have not come yet. */
  let open: { i: number; answer: Answer | undefined }[] = [];
  const close = (): void => {
    for (const { i, answer } of open) {
      if (!answer || answer.text.length > left) lacks ??= out[i].at;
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
      else if (hasPictureMark(p)) lacks ??= p.at;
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
