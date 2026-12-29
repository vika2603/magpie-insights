// One session's conversation as its panel reads it (format=session, src/server/sessions.ts): the pages loaded, the
// words looked for in it, what each of its questions cost, and the place in it the reader is at. Back or Forward to a
// step gives it as it was left (stepMemory.ts); any other visit reads it afresh.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { t } from "../../shared/i18n";
import type {
  NoTextReason,
  SessionHead,
  SessionMark,
  SessionPage,
  SessionPart,
  SessionPartPage,
  SessionQuestions,
  SessionTurn,
} from "../../shared/session";
import { termsOf } from "../../shared/session";
import { patternOf, placesIn } from "../foundWords";
import { usePoll } from "../poll";
import { keepFor, restoredFor } from "../stepMemory";
import { useTicking } from "../ticker";
import { call, failureMessage, mode } from "../transport";
import { buildRows, LONG_CHARS, type Place, showsPlace } from "./sessionRows";

/** The pane a session's conversation scrolls in. */
export const SESSION_SCROLL = "sess-scroll";
/** The strip of the session's questions, which sticks to the pane's top. */
export const SESSION_STRIP = "sp-asked";
/** Room left over a message brought to the pane's top, in pixels. */
const TOP_GAP = 12;

/** Where in the pane a message is at its top, under the strip, from the pane's own top. */
export const topOf = (pane: HTMLElement): number =>
  (pane.querySelector<HTMLElement>(`.${SESSION_STRIP}`)?.offsetHeight ?? 0) + TOP_GAP;
/** How long a session stays open before it is read, so that those passed over with the arrow keys are not. */
const PASSED_MS = 100;
/** A session is at work for this long after it last moved on. */
const WORK_MS = 2 * 60_000;
/** How often one read to its end is asked for more, at work and at rest. */
const AT_WORK_MS = 2000;
const AT_REST_MS = 10_000;
/** Pixels from the pane's end that count as being at it. */
const AT_END = 40;

const leftUnder = (pane: HTMLElement): number => pane.scrollHeight - pane.scrollTop - pane.clientHeight;

/** What is read of a session, from its pages. */
export interface Loaded {
  source: SessionPage["source"];
  why?: NoTextReason;
  head: SessionHead;
  canFind: boolean;
  parts: SessionPart[];
  /** Requests joined to the parts, by their position. */
  turns: Map<number, SessionTurn>;
  timeline: SessionTurn[];
  start: number;
  next: number | null;
  answerAt?: number;
}

const joinedTurns = (p: SessionPage): [number, SessionTurn][] =>
  p.source === "timeline" ? [] : p.turns.map((x) => [x.at, x]);
const timelineOf = (p: SessionPage): SessionTurn[] => (p.source === "timeline" ? p.turns : []);

const loadedOf = (p: SessionPage): Loaded => ({
  source: p.source,
  why: p.why,
  head: p.head,
  canFind: p.canFind,
  parts: p.parts,
  turns: new Map(joinedTurns(p)),
  timeline: timelineOf(p),
  start: p.start,
  next: p.next,
  answerAt: p.answerAt,
});

/** Where a panel given back reads on from, when it had reached its end: past its last item, or its last answer again. */
function readOnFrom(v: Loaded): number | null {
  if (v.next !== null) return null;
  if (v.answerAt !== undefined) return v.answerAt;
  const last = (v.source === "timeline" ? v.timeline : v.parts).at(-1);
  return last ? last.at + 1 : null;
}

/** `v` with the page after it. */
const withAfter = (v: Loaded, page: SessionPage): Loaded => ({
  ...v,
  parts: [...(page.answerAt === undefined ? v.parts : v.parts.filter((p) => p.at < page.start)), ...page.parts],
  turns: new Map([...v.turns, ...joinedTurns(page)]),
  timeline: [...v.timeline, ...timelineOf(page)],
  next: page.next,
  answerAt: page.answerAt,
});

/** Where a find ended, and what was looked for. */
export interface Found extends Place {
  words: string;
  terms: string[];
}

/** What a panel shows, kept for Back and Forward to return to. */
interface Kept {
  view: Loaded;
  asked: SessionQuestions | null;
  words: string | null;
  found: Found | null;
  /** Keys of the folds and long texts open. */
  open: Set<string>;
  /** How far its pane is scrolled. */
  top: number;
}

/** Where a conversation opens, when not at its start. */
export interface SessionPlace {
  /** At words said in it: these, or where they are not found, the next. */
  find?: string[];
  /** At the question a request made at this time belongs to. */
  time?: string;
}

/** What is being read: the first page, those before or after it, or that of a place gone to. */
type Busy = "" | "first" | "earlier" | "more" | "place";

export interface SessionToRead {
  id: string;
  /** A subagent of the session, whose recorded requests are then read alone. */
  agent: string;
  /** What to read of it, when not the best there is. */
  src?: SessionPage["source"];
  place?: SessionPlace;
  /** The session's first page, when the page came with it. */
  given?: SessionPage;
}

export type SessionRead = ReturnType<typeof useSession>;

export function useSession({ id, agent, src = agent ? "recording" : undefined, place, given }: SessionToRead) {
  const key = `session\n${id}\n${agent}\n${src ?? ""}`;
  const [was] = useState(() => restoredFor<Kept>(key));
  const [view, setView] = useState<Loaded | null>(was?.view ?? null);
  const [asked, setAsked] = useState<SessionQuestions | null>(was?.asked ?? null);
  const [error, setError] = useState("");
  const [nav, setNav] = useState(false);
  const [busy, setBusy] = useState<Busy>(() => {
    if (!was) return "first";
    return readOnFrom(was.view) === null ? "" : "more";
  });
  /** The question whose page is being read, to be gone to; -1 when none is. */
  const [going, setGoing] = useState(-1);
  /** The words in the box to look for; null while it is closed. */
  const [words, setWords] = useState(was?.words ?? null);
  const [missed, setMissed] = useState(false);
  const [found, setFound] = useState(was?.found ?? null);
  /** Counts the pages shown afresh, whose folds are then read again from `open`. */
  const [seq, setSeq] = useState(0);
  const open = useMemo(() => was?.open ?? new Set<string>(), [was]);
  const listRef = useRef<HTMLOListElement | null>(null);
  const acRef = useRef<AbortController | null>(null);
  // The first item shown before earlier pages are put above it, and where it was on screen.
  const keepRef = useRef<{ el: Element; top: number } | null>(null);
  /** The place to bring to the pane's top once it is drawn, and the words looked for there. */
  const bringRef = useRef<{ place: Place; terms: string[] } | null>(null);
  const topRef = useRef(was?.top ?? 0);
  /** Counts the places gone to: a page read for one is dropped once another is asked for. */
  const placesRef = useRef(0);
  /** Ends what `what` was busy with, unless something else was begun in its place. */
  const done = useCallback((what: Busy) => setBusy((now) => (now === what ? "" : now)), []);

  const paneOf = () => listRef.current?.closest<HTMLElement>(`.${SESSION_SCROLL}`) ?? null;

  const bring = useCallback(({ at, question }: Place, terms: readonly string[] = []) => {
    const box = paneOf();
    const list = listRef.current;
    if (!box || !list) return;
    // Its row, or that of the call it is the result of; a subagent's conversation inside has places of its own.
    const rows = [...list.querySelectorAll<HTMLElement>(".sp-item")].filter((x) => x.closest(".sp-convo") === list);
    const el =
      rows.find((x) => question !== undefined && Number(x.dataset.question) === question) ??
      rows.filter((x) => Number(x.dataset.at) <= at).at(-1) ??
      list;
    const texts = placesIn(el, terms);
    for (const { text, places } of texts)
      text.scrollTop +=
        places[0].getBoundingClientRect().top - text.getBoundingClientRect().top - text.clientHeight / 3;
    const over = topOf(box);
    const room = box.clientHeight - over;
    const top = el.getBoundingClientRect().top;
    // The words come into view where the part alone would leave them below it.
    const down = texts.length ? texts[0].places[0].getBoundingClientRect().top - top : 0;
    box.scrollTop += top - box.getBoundingClientRect().top - over + (down > room * 0.7 ? down - room / 3 : 0);
  }, []);

  const ask = useCallback(
    async (params: Record<string, string | number>): Promise<SessionPage | null> => {
      acRef.current?.abort();
      const ac = new AbortController();
      acRef.current = ac;
      setError("");
      try {
        const what = { id, ...(agent ? { agent } : {}), ...params };
        return await call<SessionPage>("session", what, { signal: ac.signal });
      } catch (e) {
        if (!ac.signal.aborted) setError(failureMessage(e) || t("Failed to read the session"));
        return null;
      }
    },
    [id, agent],
  );

  /** Shows a page in place of those loaded, at the part asked for, which has `words` when they were looked for. */
  const showAt = useCallback(
    (page: SessionPage, words = "") => {
      const next = loadedOf(page);
      const terms = termsOf(words);
      const place = page.hit === undefined ? null : { at: page.hit, question: page.question };
      const row = place && terms.length > 0 && buildRows({ parts: page.parts }).find((r) => showsPlace(r, place));
      if (row) {
        open.add(`steps:${row.key}`).add(row.key);
        // A long text shows whole where the words lie past its start, or in its rest, not loaded yet.
        const m = patternOf(terms).exec(row.part.text);
        if (!m || m.index + m[0].length > LONG_CHARS) open.add(`${row.key}:all`);
      }
      bringRef.current = place && { place, terms };
      setFound(place && row ? { ...place, words, terms } : null);
      setSeq((n) => n + 1);
      setView((v) => ({ ...next, head: v?.head ?? next.head }));
    },
    [open],
  );

  // Where the panel opened first; it stays there whatever its row says later.
  const [openAt] = useState({ place, given });

  const first = useCallback(async () => {
    setBusy("first");
    const navigates = (await mode()) === "navigate";
    setNav(navigates);
    const phrases = openAt.place?.find ?? [];
    if (openAt.given && (navigates || !phrases.length)) showAt(openAt.given);
    else if (!navigates && phrases.length) {
      let said = "";
      let page: SessionPage | null = null;
      for (said of phrases) {
        page = await ask({ find: said });
        if (page?.found !== false) break;
      }
      if (page) {
        // Words not found are told of in the box, which is then open.
        const lost = page.found === false;
        setMissed(lost);
        if (lost) setWords(said);
        showAt(page, said);
      }
    } else if (!navigates) {
      const time = openAt.place?.time;
      const page = await ask({ ...(src ? { src } : {}), ...(time ? { time } : {}) });
      if (page) showAt(page);
    }
    done("first");
  }, [ask, src, openAt, showAt, done]);

  /** The page after those loaded, from position `from`, put after them. */
  const loadAfter = useCallback(
    async (source: SessionPage["source"], from: number) => {
      setBusy("more");
      const page = await ask({ src: source, from });
      if (page) setView((v) => v && withAfter(v, page));
      done("more");
    },
    [ask, done],
  );

  // A panel given back by Back or Forward reads on from where it ended, so that a session still going is current.
  useEffect(() => {
    const from = was ? readOnFrom(was.view) : null;
    let timer = 0;
    if (!was) timer = window.setTimeout(() => void first(), agent || openAt.given ? 0 : PASSED_MS);
    else if (from !== null) void loadAfter(was.view.source, from);
    return () => {
      window.clearTimeout(timer);
      acRef.current?.abort();
    };
  }, [first, loadAfter, was, agent, openAt]);

  // A session read to its end goes on here as it does at the agent: its new part is read once its mark has changed.
  const [movedAt, setMovedAt] = useState(0);
  const lastAt = Math.max(movedAt, Date.parse(view?.head.last ?? "") || 0);
  const atWork = useTicking((now) => now - lastAt < WORK_MS);
  /** Something came while the reader was further up. */
  const [newer, setNewer] = useState(false);
  const markRef = useRef("");
  /** The pane before what came is drawn: one at its end is to be there again, one that grew has more below. */
  const cameRef = useRef<{ atEnd: boolean; height: number } | null>(null);
  const follow = async () => {
    const from = view && readOnFrom(view);
    if (!view || from === null) return;
    const { mark } = await call<SessionMark>("session-mark", { id });
    if (mark === markRef.current) return;
    const [page, costs] = await Promise.all([
      call<SessionPage>("session", { id, src: view.source, from }),
      call<SessionQuestions>("session-questions", { id }),
    ]);
    const box = paneOf();
    if (box) cameRef.current = { atEnd: leftUnder(box) <= AT_END, height: box.scrollHeight };
    // What was shown when it was asked for may have made way for another part of the session.
    setView((now) => (now === view ? { ...withAfter(now, page), head: page.head } : now));
    setAsked(costs);
    // The first mark is of what was there when the session was opened.
    if (markRef.current) setMovedAt(Date.now());
    markRef.current = mark;
  };
  usePoll(view?.next === null && busy === "" && !agent && !nav, atWork ? AT_WORK_MS : AT_REST_MS, follow);

  // What the questions cost comes after the conversation, and again once it holds one asked since.
  const newest = Math.max(-1, ...(view?.parts ?? []).map((p) => p.question ?? -1));
  const unknown = !agent && !nav && newest >= (asked?.questions.length ?? 0);
  useEffect(() => {
    if (!unknown) return;
    const ac = new AbortController();
    call<SessionQuestions>("session-questions", { id }, { signal: ac.signal }).then(setAsked, () => {
      if (!ac.signal.aborted) setAsked((had) => had ?? { id, questions: [], before: { cost: 0, requests: 0 } });
    });
    return () => ac.abort();
  }, [unknown, id]);

  const keptRef = useRef<Kept | null>(null);
  useEffect(() => {
    if (!view) return;
    keptRef.current = { view, asked, words, found, open, top: topRef.current };
    keepFor(key, keptRef.current);
  }, [key, view, asked, words, found, open]);

  // The pane opens where the panel was left, and remembers how far it is scrolled.
  const drawn = view !== null;
  useLayoutEffect(() => {
    const box = agent || !drawn ? null : paneOf();
    if (!box) return;
    if (bringRef.current === null) box.scrollTop = topRef.current;
    const keep = () => {
      topRef.current = box.scrollTop;
      if (leftUnder(box) <= AT_END) setNewer(false);
      if (keptRef.current) keptRef.current.top = box.scrollTop;
    };
    box.addEventListener("scroll", keep, { passive: true });
    return () => box.removeEventListener("scroll", keep);
  }, [agent, drawn]);

  const more = () => {
    if (view && view.next !== null) void loadAfter(view.source, view.next);
  };

  const earlier = async () => {
    if (!view || view.start <= 0) return;
    setBusy("earlier");
    const page = await ask({ src: view.source, before: view.start });
    if (page) {
      const el = listRef.current?.firstElementChild;
      keepRef.current = el ? { el, top: el.getBoundingClientRect().top } : null;
      setView(
        (v) =>
          v && {
            ...v,
            parts: [...page.parts, ...v.parts],
            turns: new Map([...joinedTurns(page), ...v.turns]),
            timeline: [...timelineOf(page), ...v.timeline],
            start: page.start,
          },
      );
    }
    done("earlier");
  };

  /** Shows the page `params` name once it is read, unless another place is asked for meanwhile. */
  const goToPage = async (params: Record<string, string | number>, show: (page: SessionPage) => void) => {
    const turn = ++placesRef.current;
    setBusy("place");
    const page = await ask(params);
    if (turn !== placesRef.current) return;
    if (page) show(page);
    setGoing(-1);
    done("place");
  };

  const runFind = async () => {
    const typed = words?.trim();
    if (!view || !typed) return;
    setGoing(-1);
    setMissed(false);
    await goToPage({ src: view.source, find: typed }, (page) => {
      if (page.found !== false) return showAt(page, typed);
      setMissed(true);
      setFound(null);
    });
  };

  /** Goes to question `k`: to where it is loaded, else to the page it is on. */
  const goTo = async (k: number) => {
    const part = view?.parts.find((p) => p.question === k);
    if (part) {
      bring(part);
      return;
    }
    setGoing(k);
    await goToPage({ question: k }, showAt);
  };

  const source = view?.source ?? "timeline";
  /** Loads the rest of a part in its place, or the parts a part of kind "more" stands for. */
  const loadPart = useCallback(
    async (ref: string) => {
      const load = (to: (p: SessionPart) => SessionPart[]) =>
        setView((v) => v && { ...v, parts: v.parts.flatMap((p) => (p.ref === ref ? to(p) : [p])) });
      try {
        const what = { id, ...(agent ? { agent } : {}), src: source, part: ref };
        const { parts } = await call<SessionPartPage>("session", what);
        load((p) => {
          if (p.at !== parts[0]?.at) return [p];
          if (p.kind === "more") return parts;
          return parts.map((x) => ({ ...x, turn: p.turn, question: p.question, model: p.model ?? x.model }));
        });
      } catch (e) {
        setError(failureMessage(e) || t("Failed to read the session"));
        // The part keeps its button.
        load((p) => [{ ...p }]);
      }
    },
    [id, agent, source],
  );

  // Pages put above keep what was on screen where it was; a part asked for is brought to the pane's top.
  useLayoutEffect(() => {
    const box = paneOf();
    const keep = keepRef.current;
    keepRef.current = null;
    if (box && keep?.el.isConnected) box.scrollTop += keep.el.getBoundingClientRect().top - keep.top;
    const came = cameRef.current;
    cameRef.current = null;
    if (box && came?.atEnd) box.scrollTop = box.scrollHeight;
    // A step that came into a fold shows nothing new.
    else if (box && came && box.scrollHeight - came.height > AT_END) setNewer(true);
    const to = bringRef.current;
    if (!to || !listRef.current) return;
    bringRef.current = null;
    bring(to.place, to.terms);
  });

  return {
    view,
    asked,
    error,
    nav,
    busy,
    going,
    found,
    seq,
    open,
    listRef,
    /** Whether it moves on now, which shows here by itself. */
    atWork: atWork && view?.next === null && !agent && !nav,
    newer,
    toEnd: () => {
      const box = paneOf();
      if (box) box.scrollTop = box.scrollHeight;
      setNewer(false);
    },
    first: () => void first(),
    more,
    earlier: () => void earlier(),
    find: {
      words,
      busy: busy === "place",
      missed,
      open: () => setWords(found?.words ?? ""),
      set: (typed: string) => {
        setWords(typed);
        setMissed(false);
      },
      run: () => void runFind(),
      close: () => {
        setWords(null);
        setFound(null);
        // The reader reads on from the place found.
        paneOf()?.focus({ preventScroll: true });
      },
    },
    goTo: (k: number) => void goTo(k),
    loadPart: (ref: string) => void loadPart(ref),
  };
}
