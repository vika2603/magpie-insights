// One session's conversation as its panel reads it (format=session, src/server/sessions.ts): the pages loaded, the
// words looked for in it, what each of its questions cost, and the place in it the reader is at. Back or Forward to a
// step gives it as it was left (stepMemory.ts); any other visit reads it afresh.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { t } from "../../shared/i18n";
import type {
  NoTextReason,
  SessionHead,
  SessionHit,
  SessionHits,
  SessionMark,
  SessionPage,
  SessionPart,
  SessionPartPage,
  SessionQuestions,
  SessionTurn,
} from "../../shared/session";
import { says, termsOf } from "../../shared/session";
import { patternOf, placesIn } from "../foundWords";
import { usePoll } from "../poll";
import { keepFor, restoredFor } from "../stepMemory";
import { useTicking } from "../ticker";
import { call, failureMessage, mode } from "../transport";
import type { LiveSince } from "./LiveLine";
import { buildRows, LONG_CHARS, type Place, rowAt } from "./sessionRows";

/** The pane a session's conversation scrolls in. */
export const SESSION_SCROLL = "sess-scroll";
/** Room left over a message brought to the pane's top, in pixels. */
export const TOP_GAP = 12;
/** How long a session stays open before it is read, so that those passed over with the arrow keys are not. */
const PASSED_MS = 100;
/** A session is at work for this long after it last moved on. */
const WORK_MS = 2 * 60_000;
/** How often one read to its end is asked for more, at work and at rest. */
const AT_WORK_MS = 2000;
const AT_REST_MS = 10_000;
/** How long the rest of a part is waited for: the service has it in a moment, so a longer wait is a lost connection. */
const PART_MS = 15_000;
/** Pixels from the pane's end that count as being at it. */
const AT_END = 40;

const leftUnder = (pane: HTMLElement): number => pane.scrollHeight - pane.scrollTop - pane.clientHeight;
/** Where in what the pane scrolls an element is, however far it is scrolled. */
const placeIn = (pane: HTMLElement, el: Element): number =>
  el.getBoundingClientRect().top - pane.getBoundingClientRect().top + pane.scrollTop;

/** The last item of the list that begins on screen, but not its first where it has more, which may fold into another. */
function lastSeen(pane: HTMLElement, list: HTMLElement): Element | null {
  const { bottom } = pane.getBoundingClientRect();
  const [first, ...rest] = list.children;
  const drawn = rest.filter((x) => x.getClientRects().length);
  return drawn.filter((x) => x.getBoundingClientRect().top < bottom).at(-1) ?? drawn[0] ?? first ?? null;
}

/** The first item of the list that begins on screen, or below it where one item fills the pane. */
function firstSeen(pane: HTMLElement, list: HTMLElement): Element | null {
  const { top } = pane.getBoundingClientRect();
  return [...list.children].find((x) => x.getClientRects().length && x.getBoundingClientRect().top >= top) ?? null;
}

/** What is read of a session, from its pages. */
export interface Loaded {
  source: SessionPage["source"];
  why?: NoTextReason;
  head: SessionHead;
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

/** Whether `had` shows all that `now`, the same part read again, does; the rest of it may have been loaded since. */
const covers = (had: SessionPart | undefined, now: SessionPart | undefined): boolean =>
  !now ||
  (had !== undefined &&
    had.turn === now.turn &&
    had.text.startsWith(now.text) &&
    String(had.pictures) === String(now.pictures) &&
    covers(had.result, now.result));

/** `v` with the page after it, which may begin with parts of `v` read again. */
const withAfter = (v: Loaded, page: SessionPage): Loaded => ({
  ...v,
  parts: [
    ...v.parts.filter((p) => p.at < page.start),
    ...page.parts.map((p) => {
      const had = p.ref && v.parts.find((x) => x.ref === p.ref);
      return had && covers(had, p) ? had : p;
    }),
  ],
  turns: new Map([...v.turns, ...joinedTurns(page)]),
  timeline: [...v.timeline, ...timelineOf(page)],
  next: page.next,
  answerAt: page.answerAt,
});

/** `v` with the page before it. */
const withBefore = (v: Loaded, page: SessionPage): Loaded => ({
  ...v,
  parts: [...page.parts, ...v.parts],
  turns: new Map([...joinedTurns(page), ...v.turns]),
  timeline: [...timelineOf(page), ...v.timeline],
  // A page that got no further back is not asked for again.
  start: Math.min(page.start, v.start - 1),
});

/** `v` with the questions among its parts marked, where only the list of them tells which they are. */
function marked(v: Loaded | null, asked: SessionQuestions | null): Loaded | null {
  const places = new Map(asked?.questions.flatMap((q) => (q.ref === undefined ? [] : [[q.ref, q.at] as const])));
  if (!v || !places.size) return v;
  const parts = v.parts.map((p) => {
    const question = places.get(p.ref ?? String(p.at));
    return question === undefined ? p : { ...p, question };
  });
  return { ...v, parts };
}

/** `parts` with what was read whole of the one that goes by `ref`, or with the parts it stands for. */
const withWhole = (parts: readonly SessionPart[], ref: string, got: readonly SessionPart[]): SessionPart[] =>
  parts.flatMap((p): readonly SessionPart[] => {
    if (p.result?.ref === ref) return [{ ...p, result: { ...got[0], at: p.at } }];
    if (p.ref !== ref || p.at !== got[0]?.at) return [p];
    if (p.kind === "more") return got;
    return got.map((x) => ({ ...x, turn: p.turn, question: p.question, model: p.model ?? x.model }));
  });

/** What loads the rest of the part at `place` where the words are in that; undefined where they show. */
function restWith(parts: readonly SessionPart[], place: Place, words: string): string | undefined {
  const row = rowAt(buildRows({ parts }), place)?.row;
  const part = [row?.part, row?.result].find(
    (x) => x && (place.ref === undefined ? x.at === place.at : x.ref === place.ref),
  );
  return part?.cut && !says(part.text, termsOf(words)) ? part.ref : undefined;
}

/** Where a find ended, and what was looked for. */
export interface Found extends Place {
  words: string;
  terms: string[];
}

/** What a find came to: the messages with its `words`, the steps, and which of them is shown. */
interface Hits {
  words: string;
  said: SessionHit[];
  steps: SessionHit[];
  inSteps: boolean;
  k: number;
}
const hitsOf = (h: Hits): SessionHit[] => (h.inSteps ? h.steps : h.said);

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

/** Where a conversation opens, when not at its newest part. */
export interface SessionPlace {
  /** At words said in it: these, or where they are not found, the next. */
  find?: string[];
  /** The subagent whose conversation it is in. */
  agent?: string;
  /** At the question a request made at this time belongs to. */
  time?: string;
}

/** What is being read: the first page, those before or after it, or that of a place gone to. */
type Busy = "" | "first" | "earlier" | "more" | "place";

/** What could not be read, and why. */
export interface Failed {
  what: Busy;
  why: string;
}

interface SessionToRead {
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
  const [loaded, setLoaded] = useState<Loaded | null>(was?.view ?? null);
  const [asked, setAsked] = useState<SessionQuestions | null>(was?.asked ?? null);
  const view = useMemo(() => marked(loaded, asked), [loaded, asked]);
  const [failed, setFailed] = useState<Failed | null>(null);
  const [nav, setNav] = useState(false);
  const [busy, setBusy] = useState<Busy>(() => {
    if (!was) return "first";
    return readOnFrom(was.view) === null ? "" : "more";
  });
  /** The question whose page is being read, to be gone to; -1 when none is. */
  const [going, setGoing] = useState(-1);
  /** The words in the box to look for; null while it is closed. */
  const [words, setWords] = useState(was?.words ?? null);
  const [hits, setHits] = useState<Hits | null>(null);
  const [found, setFound] = useState(was?.found ?? null);
  /** Counts the pages shown afresh, whose folds are then read again from `open`. */
  const [seq, setSeq] = useState(0);
  const open = useMemo(() => was?.open ?? new Set<string>(), [was]);
  const listRef = useRef<HTMLOListElement | null>(null);
  const acRef = useRef<AbortController | null>(null);
  // An item on screen before earlier pages are put above them all, and where it was in what the pane scrolls.
  const keepRef = useRef<{ el: Element; y: number } | null>(null);
  /** The place to bring to the pane's top once it is drawn, and the words looked for there. */
  const bringRef = useRef<{ place: Place; terms: string[] } | null>(null);
  const topRef = useRef(was?.top ?? 0);
  /** The pane before what came is drawn: one at its end is to be there again, one that grew has more below. */
  const cameRef = useRef<{ atEnd: boolean; height: number } | null>(null);
  /** Something came while the reader was further up. */
  const [newer, setNewer] = useState(false);
  /** The conversation's end is more than a pane below. */
  const [away, setAway] = useState(false);
  /** Counts the places gone to: a page read for one is dropped once another is asked for. */
  const placesRef = useRef(0);
  /** Ends what `what` was busy with, unless something else was begun in its place. */
  const done = useCallback((what: Busy) => setBusy((now) => (now === what ? "" : now)), []);

  const paneOf = () => listRef.current?.closest<HTMLElement>(`.${SESSION_SCROLL}`) ?? null;

  const bring = useCallback(({ at, question }: Place, terms: readonly string[] = []) => {
    const box = paneOf();
    const list = listRef.current;
    if (!box || !list) return;
    // Its row, or that of the call it is the result of.
    const rows = [...list.querySelectorAll<HTMLElement>(".sp-item")];
    const el =
      ((terms.length > 0 && list.querySelector<HTMLElement>(".sp-item.hit")) ||
        rows.find((x) => question !== undefined && Number(x.dataset.question) === question)) ??
      rows.filter((x) => Number(x.dataset.at) <= at).at(-1) ??
      list;
    const texts = placesIn(el, terms);
    for (const { text, places } of texts)
      text.scrollTop +=
        places[0].getBoundingClientRect().top - text.getBoundingClientRect().top - text.clientHeight / 3;
    const room = box.clientHeight - TOP_GAP;
    const top = el.getBoundingClientRect().top;
    // The words come into view where the part alone would leave them below it.
    const down = texts.length ? texts[0].places[0].getBoundingClientRect().top - top : 0;
    box.scrollTop += top - box.getBoundingClientRect().top - TOP_GAP + (down > room * 0.7 ? down - room / 3 : 0);
  }, []);

  const ask = useCallback(
    async <T = SessionPage>(
      what: Busy,
      params: Record<string, string | number>,
      format = "session",
    ): Promise<T | null> => {
      acRef.current?.abort();
      const ac = new AbortController();
      acRef.current = ac;
      setFailed(null);
      try {
        const page = { id, ...(agent ? { agent } : {}), ...params };
        return await call<T>(format, page, { signal: ac.signal });
      } catch (e) {
        if (!ac.signal.aborted) setFailed({ what, why: failureMessage(e) || t("Failed to read the session") });
        return null;
      }
    },
    [id, agent],
  );

  /** Has the part at `place` among `parts` brought into view once they are drawn anew, with `words` marked and unfolded. */
  const lead = useCallback(
    (parts: readonly SessionPart[], place: Place | null, words: string) => {
      const terms = termsOf(words);
      const at = place && terms.length > 0 ? rowAt(buildRows({ parts }), place) : null;
      if (at) {
        const { key, part } = at.row;
        open.add(`steps:${key}`).add(key);
        // A long text shows whole where the words lie past its start, or in its rest, not loaded yet.
        const m = patternOf(terms).exec(part.text);
        if (!m || m.index + m[0].length > LONG_CHARS) open.add(`${key}:all`);
      }
      bringRef.current = place && { place: at?.place ?? place, terms };
      setFound(at ? { ...at.place, words, terms } : null);
      setSeq((n) => n + 1);
    },
    [open],
  );

  /**
   * Shows a page in place of those loaded, at the part asked for, which has `words` when they were looked for, or at
   * its end when none was.
   */
  const showAt = useCallback(
    (page: SessionPage, words = "", to?: Place) => {
      const next = loadedOf(page);
      const { hit: at, question, hitRef: ref } = page;
      const place = to ?? (at === undefined ? null : { at, question, ref });
      lead(page.parts, place, words);
      if (!place && page.next === null) cameRef.current = { atEnd: true, height: 0 };
      setNewer(false);
      setLoaded((v) => ({ ...next, head: v?.head ?? next.head }));
    },
    [lead],
  );

  // Where the panel opened first; it stays there whatever its row says later.
  const [openAt] = useState({ place, given });

  const first = useCallback(async () => {
    setBusy("first");
    const phrases = openAt.place?.find ?? [];
    // What came with the page is shown at once, whichever way the rest is to be reached.
    const shown = openAt.given && !phrases.length;
    if (openAt.given && shown) showAt(openAt.given);
    const navigates = (await mode()) === "navigate";
    setNav(navigates);
    if (shown) {
      done("first");
      return;
    }
    if (openAt.given && navigates) showAt(openAt.given);
    else if (!navigates && phrases.length) {
      let said = "";
      let page: SessionPage | null = null;
      for (said of phrases) {
        page = await ask("first", { find: said });
        if (page?.found !== false) break;
      }
      if (page?.found === false) {
        // Words not found are told of in the box, which is then open.
        setHits({ words: said, said: [], steps: [], inSteps: false, k: 0 });
        setWords(said);
        page = await ask("first", { src: page.source, end: 1 });
      }
      if (page) showAt(page, said);
    } else if (!navigates) {
      const time = openAt.place?.time;
      const page = await ask("first", { ...(src ? { src } : {}), ...(time ? { time } : {}), end: 1 });
      if (page) showAt(page);
    }
    done("first");
  }, [ask, src, openAt, showAt, done]);

  /** The page after those loaded, from position `from`, put after them. */
  const loadAfter = useCallback(
    async (source: SessionPage["source"], from: number) => {
      setBusy("more");
      const page = await ask("more", { src: source, from });
      if (page) setLoaded((v) => v && withAfter(v, page));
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
  const [live, setLive] = useState<LiveSince | null>(null);
  const lately = useTicking((now) => now - lastAt < WORK_MS);
  const atWork = live !== null || lately;
  const markRef = useRef("");
  const follow = async () => {
    const from = view && readOnFrom(view);
    if (!view || from === null) return;
    const { mark, live: now } = await call<SessionMark>("session-mark", { id });
    setLive(now ? { ...now, since: Date.now() - now.ms } : null);
    if (mark === markRef.current) return;
    const [page, costs] = await Promise.all([
      call<SessionPage>("session", { id, src: view.source, from }),
      call<SessionQuestions>("session-questions", { id, src: view.source }),
    ]);
    const box = paneOf();
    if (box) cameRef.current = { atEnd: leftUnder(box) <= AT_END, height: box.scrollHeight };
    // What was shown when it was asked for may have made way for another part of the session.
    setLoaded((now) => (now && readOnFrom(now) === from ? { ...withAfter(now, page), head: page.head } : now));
    setAsked(costs);
    // The first mark is of what was there when the session was opened.
    if (markRef.current) setMovedAt(Date.now());
    markRef.current = mark;
  };
  usePoll(view?.next === null && busy === "" && !agent && !nav, atWork ? AT_WORK_MS : AT_REST_MS, follow);

  /** Has the pane, once drawn anew, show what it does now: its end where it is there, else the item `seen` picks. */
  const hold = useCallback((seen: typeof firstSeen) => {
    const box = paneOf();
    const list = listRef.current;
    if (!box || !list) return;
    const el = seen(box, list);
    if (leftUnder(box) <= AT_END) cameRef.current = { atEnd: true, height: box.scrollHeight };
    else keepRef.current = el && { el, y: placeIn(box, el) };
  }, []);

  // The questions' times and costs take room at the messages.
  const showAsked = useCallback(
    (to: (had: SessionQuestions | null) => SessionQuestions) => {
      if (!bringRef.current) hold(firstSeen);
      setAsked(to);
    },
    [hold],
  );

  // The questions come after the conversation, and again once it holds one asked since.
  const newest = Math.max(-1, ...(view?.parts ?? []).map((p) => p.question ?? -1));
  const known = asked !== null && newest < asked.questions.length;
  const unread =
    agent || nav || known || busy === "first" || src === "timeline" || view?.source === "timeline"
      ? undefined
      : view?.source;
  useEffect(() => {
    if (!unread) return;
    const ac = new AbortController();
    call<SessionQuestions>("session-questions", { id, src: unread }, { signal: ac.signal }).then(
      (costs) => showAsked(() => costs),
      () => {
        if (!ac.signal.aborted) showAsked((had) => had ?? { id, questions: [], before: { cost: 0, requests: 0 } });
      },
    );
    return () => ac.abort();
  }, [unread, id, showAsked]);

  const keptRef = useRef<Kept | null>(null);
  useEffect(() => {
    if (!loaded) return;
    keptRef.current = { view: loaded, asked, words, found, open, top: topRef.current };
    keepFor(key, keptRef.current);
  }, [key, loaded, asked, words, found, open]);

  // The pane opens where the panel was left, and remembers how far it is scrolled.
  const drawn = view !== null;
  useLayoutEffect(() => {
    const box = drawn ? paneOf() : null;
    if (!box) return;
    if (bringRef.current === null) box.scrollTop = topRef.current;
    const keep = () => {
      topRef.current = box.scrollTop;
      if (leftUnder(box) <= AT_END) setNewer(false);
      setAway(leftUnder(box) > box.clientHeight);
      if (keptRef.current) keptRef.current.top = box.scrollTop;
    };
    box.addEventListener("scroll", keep, { passive: true });
    return () => box.removeEventListener("scroll", keep);
  }, [drawn]);

  const more = () => {
    if (view && view.next !== null) void loadAfter(view.source, view.next);
  };

  const earlier = async () => {
    if (!view || view.start <= 0) return;
    setBusy("earlier");
    const page = await ask("earlier", { src: view.source, before: view.start });
    if (page) {
      hold(lastSeen);
      setLoaded((v) => v && withBefore(v, page));
    }
    done("earlier");
  };

  /** Shows the page `params` name once it is read, unless another place is asked for meanwhile. */
  const goToPage = async (params: Record<string, string | number>, show: (page: SessionPage) => void) => {
    const turn = ++placesRef.current;
    setBusy("place");
    const page = await ask("place", params);
    if (turn !== placesRef.current) return;
    if (page) show(page);
    setGoing(-1);
    done("place");
  };

  /** Shows place `k` of what was found, counted round. */
  const goToHit = async (h: Hits, k: number) => {
    const list = hitsOf(h);
    if (!view || !list.length) return;
    const at = (k + list.length) % list.length;
    setHits({ ...h, k: at });
    const { step, ...place } = list[at];
    const from: Record<string, string | number> =
      place.question === undefined
        ? { src: view.source, from: Math.max(0, place.at - 1) }
        : { question: place.question };
    const turn = ++placesRef.current;
    setBusy("place");
    const here = rowAt(buildRows({ parts: view.parts }), place) !== null;
    const page = here ? null : await ask("place", from);
    const parts = page?.parts ?? view.parts;
    const ref = here || page ? restWith(parts, place, h.words) : undefined;
    const rest = ref === undefined ? null : await ask<SessionPartPage>("place", { src: view.source, part: ref });
    if (turn !== placesRef.current) return;
    done("place");
    const whole = (all: readonly SessionPart[]) => (ref && rest ? withWhole(all, ref, rest.parts) : [...all]);
    if (page) return showAt({ ...page, parts: whole(page.parts) }, h.words, place);
    if (!here) return;
    if (rest) setLoaded((v) => v && { ...v, parts: whole(v.parts) });
    lead(whole(parts), place, h.words);
  };

  /** Finds the words in the box, the newest message with them first, else the newest step. */
  const runFind = async () => {
    const typed = words?.trim();
    if (!view || !typed) return;
    setGoing(-1);
    const turn = ++placesRef.current;
    setBusy("place");
    const got = await ask<SessionHits>("place", { src: view.source, find: typed }, "session-find");
    if (turn !== placesRef.current) return;
    done("place");
    if (!got) return;
    const said = got.hits.filter((x) => !x.step);
    const h = { words: typed, said, steps: got.hits.filter((x) => x.step), inSteps: !said.length, k: 0 };
    setHits(h);
    setFound(null);
    await goToHit(h, -1);
  };

  /** Goes to question `k`: to where it is loaded, else to the page it is on. */
  const goTo = async (k: number) => {
    const part = view?.parts.find((p) => p.question === k);
    if (part) {
      bring(part);
      return;
    }
    setGoing(k);
    const ref = asked?.questions[k]?.ref;
    if (!view || ref === undefined) return goToPage({ question: k }, showAt);
    const from = Number.parseInt(ref, 10);
    await goToPage({ src: view.source, from }, (page) => showAt({ ...page, hit: from, question: k }));
  };

  const toEnd = () => {
    setNewer(false);
    if (view?.next !== null) return void goToPage({ src: view?.source ?? "", end: 1 }, showAt);
    const box = paneOf();
    if (box) box.scrollTop = box.scrollHeight;
  };

  const source = view?.source ?? "timeline";
  /** Loads the rest of a part in its place, or the parts a part of kind "more" stands for. */
  const loadPart = useCallback(
    async (ref: string) => {
      try {
        const what = { id, ...(agent ? { agent } : {}), src: source, part: ref };
        const { parts } = await call<SessionPartPage>("session", what, { signal: AbortSignal.timeout(PART_MS) });
        setLoaded((v) => v && { ...v, parts: withWhole(v.parts, ref, parts) });
      } catch (e) {
        setFailed({ what: "place", why: failureMessage(e) || t("Failed to read the session") });
        // A part drawn anew has its button back.
        const again = (p: SessionPart): SessionPart => (p.ref === ref ? { ...p } : p);
        setLoaded(
          (v) =>
            v && { ...v, parts: v.parts.map((p) => (p.result ? { ...again(p), result: again(p.result) } : again(p))) },
        );
      }
    },
    [id, agent, source],
  );

  // Pages put above keep what was on screen where it was; a part asked for is brought to the pane's top.
  useLayoutEffect(() => {
    const box = paneOf();
    const keep = keepRef.current;
    keepRef.current = null;
    if (box && keep?.el.isConnected) box.scrollTop += placeIn(box, keep.el) - keep.y;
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
    failed,
    nav,
    busy,
    going,
    found,
    seq,
    open,
    listRef,
    /** Whether it moves on now, which shows here by itself. */
    atWork: atWork && view?.next === null && !agent && !nav,
    /** Its replies under way. */
    live,
    newer,
    /** Whether the newest part is far below, or not loaded. */
    away: view !== null && !nav && (view.next !== null || away),
    toEnd,
    first: () => void first(),
    more,
    earlier: () => void earlier(),
    find: {
      words,
      busy: busy === "place",
      got:
        hits && hits.words === words?.trim()
          ? {
              at: hits.k + 1,
              of: hitsOf(hits).length,
              inSteps: hits.inSteps,
              others: (hits.inSteps ? hits.said : hits.steps).length,
            }
          : null,
      open: () => setWords((typed) => typed ?? found?.words ?? ""),
      set: setWords,
      run: () => void runFind(),
      step: (by: -1 | 1) => void (hits && goToHit(hits, hits.k + by)),
      others: () => void (hits && goToHit({ ...hits, inSteps: !hits.inSteps }, -1)),
      close: () => {
        setWords(null);
        setHits(null);
        setFound(null);
        // The reader reads on from the place found.
        paneOf()?.focus({ preventScroll: true });
      },
    },
    goTo: (k: number) => void goTo(k),
    loadPart,
  };
}
