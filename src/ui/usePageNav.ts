import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { DEFAULT_VIEW, type ViewId } from "../shared/constants";
import { currentLang, t } from "../shared/i18n";
import { ENTER_PARAM, resolveView } from "../shared/params";
import type { LedgerStatus, LoadedPage, PageState, VersionResponse } from "../shared/types";
import type { DayOption } from "../shared/views";
import { setAccountNames } from "./accountNames";
import { RANGE_PARAMS } from "./constants";
import type { AnyLoadedPage } from "./format";
import { setPageClock } from "./format";
import { FOLLOWED_PAGES, pagesShown, withMore } from "./moreRows";
import {
  hrefWithPosition,
  keepScroll,
  keptScroll,
  positionAvailability,
  type StepAvailability,
  StepStack,
  takePosition,
} from "./navHistory";
import { usePoll } from "./poll";
import { restoreScroll, stopRestore } from "./scrollRestore";
import { forgetSteps, showStep } from "./stepMemory";
import { call, failureMessage, initTransport, knownMode, mode, pageToken } from "./transport";
import { newBuildAction, servesNewBuild, UI_BUILD } from "./uiBuild";
import { type HeldVersions, jsonParams, nextHref, type UrlChanges, writeUrl } from "./urlState";
import { type CachedView, ViewCache, viewKey } from "./viewCache";

/** A request faster than this changes nothing on screen; a slower one dims the view or shows a skeleton. */
const LOADING_DELAY_MS = 120;
/** How often a shown data view asks whether what it reads changed; the service polls magpie every 20 s. */
const VERSION_POLL_MS = 15_000;

/** The service is still reading magpie's records at startup, so views lack the days not read yet. */
export const ledgerLoading = (l: LedgerStatus): boolean => !l.ready || l.progress.done < l.progress.total;

export function isLoaded<V extends ViewId>(state: PageState, view: V): state is LoadedPage<V> {
  return state.view === view && state.data !== undefined;
}

/** How far down a page still counts as at its top. */
const TOP_PX = 200;

export const hasData = (state: PageState): state is AnyLoadedPage => state.data !== undefined;

/** Address parameters that name a part of the page to bring into view, marked `.is-focus`, once it is shown. */
const FOCUS_PARAMS = ["cell", "msg", "cause", "fi"] as const;

/**
 * Whether this document was loaded afresh, not by a reload or by Back or Forward to its entry, whose reader expects
 * the page where they left it.
 */
const loadedAfresh = (): boolean => {
  const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
  return !nav || nav.type === "navigate";
};

/** The `data-focus-key` of the focused control, which a step keeps to focus it again on coming back. */
const focusKey = (): string | undefined =>
  document.activeElement?.closest<HTMLElement>("[data-focus-key]")?.dataset.focusKey;

/**
 * `q` naming the view it opens (resolveView): an address of the former Overview page with Usage's parameters names
 * Usage, so the address shows the view on screen. Whether it changed.
 */
function nameView(q: URLSearchParams): boolean {
  const view = resolveView(q);
  if (view === (q.get("view") || DEFAULT_VIEW)) return false;
  q.set("view", view);
  return true;
}

/** The page's address as it opens, naming the view it shows (nameView). */
function openingAddress(): URLSearchParams {
  const q = new URLSearchParams(window.location.search);
  // A frame that refuses to have its address changed still has it.
  q.delete(ENTER_PARAM);
  if (nameView(q)) writeUrl(q);
  return q;
}

/** A page's address as its kept scroll position is filed under: without the position the address may carry. */
const pageSearch = (q: URLSearchParams): string => {
  const rest = new URLSearchParams(q);
  rest.delete("y");
  return `?${rest}`;
};

/** Parts of a page state that JSON answers leave out while the page has their current version. */
type HeldParts = Pick<PageState, "lists" | "days" | "daysVersion" | "aiMeta" | "names">;

/** `days` with today's entry as an answer sends it in place of theirs, or first, as the newest, if they lack one. */
function withToday(days: DayOption[] | undefined, today: DayOption | undefined): DayOption[] | undefined {
  if (!today || !days) return days;
  if (!days.some((d) => d.date === today.date)) return [today, ...days];
  return days.map((d) => (d.date === today.date ? today : d));
}

/** Takes the parts an answer carries as the page's own, and fills in from `held` those it left out. */
function adopt(held: HeldParts, next: PageState): void {
  if (next.lists) held.lists = next.lists;
  else next.lists = held.lists;
  if (next.days) {
    held.days = next.days;
    held.daysVersion = next.daysVersion;
  } else {
    next.days = withToday(held.days, next.today);
  }
  if (next.aiMeta) held.aiMeta = next.aiMeta;
  else next.aiMeta = held.aiMeta;
  if (next.names) held.names = next.names;
  else next.names = held.names;
}

function readInitialState(): PageState {
  try {
    const el = document.getElementById("state");
    if (el?.textContent) return JSON.parse(el.textContent);
  } catch {
    /* falls through to the error state */
  }
  return { view: DEFAULT_VIEW, source: t("Local magpie"), hasAdmin: false, error: t("Failed to parse page data") };
}

/** What page navigation needs from the rest of the page. */
interface PageNavHooks {
  /** The AI dock's state and model, which every address carries. */
  dock: () => { dock: { open: boolean; thread: string }; model: string };
  /** Called with each page put on screen, to reset what belongs to the page it replaces; `sameStep` when it is a
   * fresh answer for the step already shown, as a refresh's. */
  onShow: (next: PageState, q: URLSearchParams, sameStep: boolean) => void;
  toast: (text: string) => void;
  /** The AI streams a reply or its composer holds a draft, which loading the page anew would cut off. */
  aiBusy: () => boolean;
}

/**
 * The shown page and the ways to another: its state, address and steps (Back and Forward), the view cache and
 * prefetch, loads in fetch mode and page loads in navigation mode, and the poll that refreshes the shown view
 * when what it reads changed.
 */
export function usePageNav(hooks: PageNavHooks) {
  const hooksRef = useRef(hooks);
  hooksRef.current = hooks;

  const [state, setState] = useState<PageState>(readInitialState);
  const stateRef = useRef(state);
  stateRef.current = state;
  const clock = state.ledger?.clock;
  if (clock) setPageClock(clock);
  setAccountNames(state.names);
  const [opening] = useState(openingAddress);
  const queryRef = useRef(opening);
  const [navPos] = useState(() => takePosition(queryRef.current));
  // The position the page opens at: its entry's, else its address's. The page's own address then leaves it out, so
  // the addresses of its steps, which are compared and kept, never carry one (keepScroll keeps it apart).
  const [openAt] = useState(() => {
    const y = keptScroll(queryRef.current);
    queryRef.current.delete("y");
    return y;
  });
  // A reload for a new token opens where the reader was.
  useState(() =>
    initTransport(state.token || "", currentLang(), () => {
      const q = new URLSearchParams(queryRef.current);
      if (window.scrollY) q.set("y", String(Math.round(window.scrollY)));
      return `${window.location.pathname}?${q}`;
    }),
  );
  const stepsRef = useRef(new StepStack(pageSearch(queryRef.current)));
  /** The step whose page is on screen. */
  const shownStepRef = useRef(stepsRef.current.currentId());
  const [steps, setSteps] = useState<StepAvailability>({ back: false, forward: false });
  useEffect(() => {
    void mode().then((m) =>
      setSteps(m === "navigate" ? positionAvailability(navPos) : stepsRef.current.availability()),
    );
  }, [navPos]);

  const heldRef = useRef<HeldParts>({
    lists: state.lists,
    days: state.days,
    daysVersion: state.daysVersion,
    aiMeta: state.aiMeta,
    names: state.names,
  });
  /** The build the service last said it serves (uiBuild.ts); `newBuild` once it is not this bundle's. */
  const servedRef = useRef(state.build);
  const [newBuild, setNewBuild] = useState(() => servesNewBuild(UI_BUILD, state.build));
  /** Takes in the build a fresh answer names; whether it is another build than this bundle's. */
  const noteBuild = useCallback((served: string | undefined): boolean => {
    if (!served) return false;
    servedRef.current = served;
    const other = servesNewBuild(UI_BUILD, served);
    setNewBuild(other);
    return other;
  }, []);
  /** What a fetch-mode step or answer does while the service may serve another build (uiBuild.ts newBuildAction). */
  const newBuildFor = useCallback(
    (served: string | undefined, byReader: boolean) =>
      newBuildAction({ own: UI_BUILD, served, mode: "fetch", byReader, aiBusy: byReader && hooksRef.current.aiBusy() }),
    [],
  );
  const loadedAtRef = useRef(Date.now());
  const inflightRef = useRef<AbortController | null>(null);
  const cacheRef = useRef(new ViewCache());
  // Without the session the document opened with, which the page reads afresh each time it opens it again.
  useEffect(() => {
    const { session: _, ...view } = stateRef.current;
    cacheRef.current.put(viewKey(window.location.search), view);
  }, []);
  const prefetchTimerRef = useRef<number | null>(null);
  const busyTimerRef = useRef<number | null>(null);

  const [prevRange, setPrevRange] = useState<UrlChanges | null>(null);
  /** The view being loaded and the URL search it asks for; `shown` once the request outlasts LOADING_DELAY_MS,
   * with the height of the view it replaces, which its skeleton keeps so the content below does not jump twice. */
  const [loading, setLoading] = useState<{ view: string; search: string; shown: boolean; height?: number } | null>(
    null,
  );
  const loadingTimerRef = useRef<number | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  /** Where to scroll and what to focus once the page put on screen has drawn; `seq` draws it again for them. */
  const restoreRef = useRef<{ y: number; focus?: string; changes: UrlChanges } | null>(null);
  const [restoreSeq, setRestoreSeq] = useState(0);

  const scheduleBusy = useCallback((ms: number) => {
    if (busyTimerRef.current) window.clearTimeout(busyTimerRef.current);
    busyTimerRef.current = window.setTimeout(() => {
      busyTimerRef.current = null;
      document.body.classList.add("busy");
    }, ms);
  }, []);

  const clearBusy = useCallback(() => {
    if (busyTimerRef.current) {
      window.clearTimeout(busyTimerRef.current);
      busyTimerRef.current = null;
    }
    document.body.classList.remove("busy");
  }, []);

  const startLoading = useCallback((view: string, search: string) => {
    if (loadingTimerRef.current) window.clearTimeout(loadingTimerRef.current);
    setLoading({ view, search, shown: false });
    loadingTimerRef.current = window.setTimeout(() => {
      loadingTimerRef.current = null;
      const height = stageRef.current?.offsetHeight;
      setLoading((prev) => prev && { ...prev, shown: true, height });
    }, LOADING_DELAY_MS);
  }, []);

  const stopLoading = useCallback(() => {
    if (loadingTimerRef.current) window.clearTimeout(loadingTimerRef.current);
    loadingTimerRef.current = null;
    setLoading(null);
  }, []);

  useEffect(
    () => () => {
      clearBusy();
      if (loadingTimerRef.current) window.clearTimeout(loadingTimerRef.current);
    },
    [clearBusy],
  );

  /** Keeps `y`, the current scroll position by default, as the shown page's, after each change to its address. */
  const keepPosition = useCallback((y = window.scrollY) => keepScroll(pageSearch(queryRef.current), Math.round(y)), []);

  const setUiParam = useCallback(
    (k: string, v: string) => {
      const q = queryRef.current;
      if (!v) q.delete(k);
      else q.set(k, v);
      writeUrl(q);
      keepPosition();
      stepsRef.current.replace(`?${q}`);
    },
    [keepPosition],
  );

  const hrefFor = useCallback(
    (changes: UrlChanges) =>
      nextHref(queryRef.current, { view: stateRef.current.view, ...hooksRef.current.dock() }, changes),
    [],
  );

  /** The control that left this document in navigation mode, focused again if the browser brings it back. */
  const leftByRef = useRef<string | undefined>(undefined);

  /** A page load in navigation mode; the current document stays until the next one arrives. */
  const navigate = useCallback(
    (href: string, view: string = stateRef.current.view, newStep = true) => {
      leftByRef.current = focusKey();
      keepPosition();
      scheduleBusy(LOADING_DELAY_MS);
      startLoading(view, href);
      const target = hrefWithPosition(href, navPos, newStep);
      if (newStep) window.location.href = target;
      else window.location.replace(target);
    },
    [keepPosition, navPos, scheduleBusy, startLoading],
  );

  /**
   * Fetch mode: loads the page at `search` as a document in place of this one, which brings the build the service now
   * serves. Steps of this document are not carried over; `y`, when given, is the scroll position the page opens at in
   * place of the one `search` names.
   */
  const loadDocument = useCallback(
    (search: string, view: string, y?: number) => {
      const q = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
      q.delete("sync");
      if (y !== undefined && y > 0) q.set("y", String(Math.round(y)));
      else if (y !== undefined) q.delete("y");
      scheduleBusy(LOADING_DELAY_MS);
      startLoading(view, `?${q}`);
      window.location.replace(`?${q}`);
    },
    [scheduleBusy, startLoading],
  );

  const focusActive = useCallback((changes: UrlChanges = {}) => {
    if (!FOCUS_PARAMS.some((k) => changes[k])) return;
    requestAnimationFrame(() => {
      const focus = document.querySelector(".is-focus");
      if (!focus) return;
      const r = focus.getBoundingClientRect();
      const top = document.querySelector<HTMLElement>("header.bar")?.offsetHeight || 0;
      if (r.top < top || r.top > window.innerHeight - 80) {
        stopRestore();
        focus.scrollIntoView({ block: "start", behavior: "smooth" });
      }
    });
  }, []);

  /**
   * Shows a fetched page state. `newStep` makes it a step Back returns from, left at `leavingY`, the position when the
   * navigation began; `y` is the scroll position to restore, else the current one within a view and the saved one
   * across views; `restore` says Back or Forward brought the step back, so that its views give back what they kept of
   * it.
   */
  const applyNavState = useCallback(
    (
      next: PageState,
      nextSearch: string,
      changes: UrlChanges,
      same: boolean,
      opts: {
        preserveScroll?: boolean;
        newStep?: boolean;
        y?: number;
        focus?: string;
        leavingY?: number;
        leavingFocus?: string;
        restore?: boolean;
      } = {},
    ) => {
      clearBusy();
      stopLoading();
      adopt(heldRef.current, next);

      const nextQ = new URLSearchParams(nextSearch.slice(1));
      nameView(nextQ);
      const savedY = Number(nextQ.get("y")) || 0;
      nextQ.delete("sync");
      nextQ.delete("y");
      const prevScroll = window.scrollY;

      queryRef.current = nextQ;
      loadedAtRef.current = Date.now();
      setState(next);
      writeUrl(nextQ);
      const shown = `?${nextQ}`;
      if (opts.newStep && shown !== stepsRef.current.current())
        stepsRef.current.record(shown, opts.leavingY ?? Math.round(prevScroll), opts.leavingFocus);
      else stepsRef.current.replace(shown);
      const stepId = stepsRef.current.currentId();
      hooksRef.current.onShow(next, nextQ, stepId === shownStepRef.current);
      shownStepRef.current = stepId;
      showStep(stepId, Boolean(opts.restore));
      setSteps(stepsRef.current.availability());

      if (opts.preserveScroll) {
        keepPosition();
      } else {
        const y = opts.y ?? (same ? prevScroll : savedY);
        keepPosition(y);
        restoreRef.current = { y, focus: opts.focus, changes };
        setRestoreSeq((n) => n + 1);
      }
    },
    [clearBusy, keepPosition, stopLoading],
  );

  // Once the page put on screen has drawn, with its lists at their full length.
  useLayoutEffect(() => {
    const r = restoreRef.current;
    if (!r) return;
    restoreRef.current = null;
    restoreScroll(r.y);
    if (r.focus)
      document.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(r.focus)}"]`)?.focus({ preventScroll: true });
    focusActive(r.changes);
  }, [restoreSeq, focusActive]);

  /** The versions of the parts the page has; answers leave each out while it is current. */
  const held = (): HeldVersions => {
    const h = heldRef.current;
    return { ls: h.lists?.version, dv: h.daysVersion, av: h.aiMeta?.version, nv: h.names?.version };
  };
  const listsVersion = (): string | undefined => held().ls;

  const prefetchView = useCallback(
    (viewId: string) => {
      if (knownMode() !== "fetch" || !viewId || viewId === stateRef.current.view || viewId === "ai") return;
      // The next step loads the new build as a page.
      if (servesNewBuild(UI_BUILD, servedRef.current)) return;
      if (prefetchTimerRef.current) window.clearTimeout(prefetchTimerRef.current);
      prefetchTimerRef.current = window.setTimeout(() => {
        prefetchTimerRef.current = null;
        if (viewId === stateRef.current.view) return;
        const nextSearch = hrefFor({ view: viewId, tab: 1 });
        const key = viewKey(nextSearch);
        const cache = cacheRef.current;
        if (cache.isFresh(key) || cache.pending(key)) return;
        // The page takes in a prefetch's parts only once it shows it, so a prefetch that lands after a
        // newer answer does not put back what that answer replaced.
        const request = call<PageState>("json", jsonParams(nextSearch, held()))
          .then((next) => {
            cache.put(key, next);
            return next;
          })
          .catch(() => null);
        cache.track(key, request);
      }, 60);
    },
    [hrefFor],
  );

  /** Fetch mode: shows the page at `nextSearch`, from the view cache when it has it. */
  const load = useCallback(
    async (
      nextSearch: string,
      target: string,
      changes: UrlChanges,
      same: boolean,
      step: {
        newStep: boolean;
        y?: number;
        focus?: string;
        leavingY?: number;
        leavingFocus?: string;
        restore?: boolean;
        /** The page's own update, not a step the reader took (uiBuild.ts newBuildAction). */
        auto?: boolean;
      },
    ) => {
      const cache = cacheRef.current;
      if (changes.sync) {
        cache.clear();
        forgetSteps();
      }
      const key = viewKey(nextSearch);
      /** The view on screen, where the step only opens something in it; the cache has none that is still filled in. */
      const onScreen = (): Pick<CachedView, "state"> | undefined => {
        const { session: _, ...view } = stateRef.current;
        return !view.error && view.view !== "ai" && viewKey(`?${queryRef.current}`) === key
          ? { state: view }
          : undefined;
      };
      const cached = changes.sync ? undefined : (cache.get(key) ?? onScreen());
      inflightRef.current?.abort();
      const ac = new AbortController();
      inflightRef.current = ac;
      /**
       * Whether the step, once the service is known to serve another build than this bundle's, was left to be loaded as
       * a page or kept as it is. A cached answer is older than what the page last heard, so only a fresh one is noted.
       */
      const leftForNewBuild = (next: PageState, fresh: boolean): boolean => {
        if (fresh) noteBuild(next.build);
        const action = newBuildFor(servedRef.current, !step.auto);
        if (action === "load") loadDocument(nextSearch, target);
        else if (action === "keep") {
          clearBusy();
          stopLoading();
        }
        return action !== "apply";
      };
      try {
        if (cached) {
          if (leftForNewBuild(cached.state, false)) return;
          applyNavState(cached.state, nextSearch, changes, same, step);
          if (cache.isFresh(key)) return;
          // Shown at once; replaced quietly when the fresh copy arrives, unless it is another build's.
          const next = await call<PageState>("json", jsonParams(nextSearch, held()), {
            signal: ac.signal,
          }).catch(() => null);
          if (!next || ac.signal.aborted || noteBuild(next.build)) return;
          adopt(heldRef.current, next);
          cache.put(key, next);
          if (viewKey(`?${queryRef.current}`) === key)
            applyNavState(next, nextSearch, changes, true, { preserveScroll: true });
          return;
        }
        startLoading(target, nextSearch);
        scheduleBusy(LOADING_DELAY_MS);
        let next = changes.sync ? null : await (cache.pending(key) ?? null);
        if (ac.signal.aborted) return;
        if (!next) {
          // A sync asks for everything afresh.
          next = await call<PageState>("json", jsonParams(nextSearch, changes.sync ? {} : held()), {
            signal: ac.signal,
          });
        }
        if (ac.signal.aborted || leftForNewBuild(next, true)) return;
        adopt(heldRef.current, next);
        cache.put(key, next);
        applyNavState(next, nextSearch, changes, same, step);
      } catch (e) {
        if (ac.signal.aborted) return;
        clearBusy();
        stopLoading();
        const message = failureMessage(e);
        if (message) hooksRef.current.toast(message);
      } finally {
        if (inflightRef.current === ac) inflightRef.current = null;
      }
    },
    [applyNavState, clearBusy, loadDocument, newBuildFor, noteBuild, scheduleBusy, startLoading, stopLoading],
  );

  /** `opts.auto`: the page's own update, such as a refresh on coming back into view, not a step the reader took. */
  const go = useCallback(
    async (changes: UrlChanges, opts: { keepRangeBack?: boolean; replace?: boolean; auto?: boolean } = {}) => {
      if (prefetchTimerRef.current) {
        window.clearTimeout(prefetchTimerRef.current);
        prefetchTimerRef.current = null;
      }
      const same = !changes.view || changes.view === stateRef.current.view;
      if (!opts.keepRangeBack && RANGE_PARAMS.some((k) => k in changes)) setPrevRange(null);
      // Where the step is left: the reader may scroll on while the next page loads.
      const leavingY = Math.round(window.scrollY);
      const withScroll = same ? { ...changes, y: leavingY || null } : changes;
      const nextSearch = hrefFor(withScroll);
      const target = String(changes.view || stateRef.current.view);
      // A refresh shows the same step again and a replacing change takes its place; anything else is a step Back
      // returns from.
      const newStep = !changes.sync && !opts.replace;
      if ((await mode()) === "navigate") {
        navigate(changes.sync ? hrefFor({ ...withScroll, token: pageToken() }) : nextSearch, target, newStep);
        return;
      }
      // Once the service is known to serve another build, the reader's step loads it without fetching first.
      const known = newBuildFor(servedRef.current, !opts.auto);
      if (known === "load") loadDocument(nextSearch, target);
      else if (known === "apply")
        await load(nextSearch, target, changes, same, { newStep, leavingY, leavingFocus: focusKey(), auto: opts.auto });
    },
    [hrefFor, load, loadDocument, navigate, newBuildFor],
  );

  /** Back (-1) or Forward (1) through the page's steps (see navHistory.ts). */
  const stepBy = useCallback(
    async (delta: -1 | 1) => {
      if ((await mode()) === "navigate") {
        if (delta < 0) window.history.back();
        else window.history.forward();
        return;
      }
      const step = stepsRef.current.move(delta, Math.round(window.scrollY), focusKey());
      if (!step) return;
      setSteps(stepsRef.current.availability());
      setPrevRange(null);
      const target = resolveView(new URLSearchParams(step.search.slice(1)));
      if (newBuildFor(servedRef.current, true) === "load") {
        loadDocument(step.search, target, step.y);
        return;
      }
      await load(step.search, target, {}, target === stateRef.current.view, {
        newStep: false,
        y: step.y,
        focus: step.focus,
        restore: true,
      });
    },
    [load, loadDocument, newBuildFor],
  );
  const goRef = useRef(go);
  goRef.current = go;

  /** The shown view fetched again and put in place as it is: no dimming, skeleton or scroll, and an open popover
   * stays. Not while a load is under way, or in navigation mode, where it would load the document again. Those who ask
   * while the same view is being fetched wait for that one. */
  const refreshingRef = useRef<{ search: string; done: Promise<void> } | null>(null);
  const refreshShown = useCallback((): Promise<void> => {
    const search = `?${queryRef.current}`;
    if (refreshingRef.current?.search === search) return refreshingRef.current.done;
    const refresh = async () => {
      if (inflightRef.current || knownMode() !== "fetch") return;
      const next = await call<PageState>("json", jsonParams(search, held())).catch(() => null);
      // Another build's answer is kept from this bundle, which may not draw it; the bar offers the reload.
      if (!next || noteBuild(next.build) || inflightRef.current || `?${queryRef.current}` !== search) return;
      adopt(heldRef.current, next);
      cacheRef.current.put(viewKey(search), next);
      loadedAtRef.current = Date.now();
      setState(next);
    };
    const done = refresh().finally(() => {
      if (refreshingRef.current?.done === done) refreshingRef.current = null;
    });
    refreshingRef.current = { search, done };
    return done;
  }, [noteBuild]);

  /** The view with the rows of `page` after those of its list (moreRows.ts), the rest of it as it is. */
  const showMore = useCallback(
    async (page: number): Promise<void> => {
      if ((await mode()) === "navigate") return go({ page }, { replace: true });
      const search = `?${queryRef.current}`;
      const q = jsonParams(search, held());
      q.set("page", String(page));
      q.set("add", "1");
      const next = await call<PageState>("json", q).catch(() => null);
      if (!next || noteBuild(next.build) || inflightRef.current || `?${queryRef.current}` !== search) return;
      const more = withMore(stateRef.current, next);
      if (!more) return;
      setUiParam("page", String(page));
      setState(more);
    },
    [go, noteBuild, setUiParam],
  );

  // A long list is read again from its first page once the reader is back at its top; not beside an open session, where
  // the list has a scroll box of its own.
  const long = pagesShown(state) > FOLLOWED_PAGES;
  useEffect(() => {
    if (!long) return;
    const onScroll = () => {
      if (window.scrollY > TOP_PX || queryRef.current.get("sid") || inflightRef.current || knownMode() !== "fetch")
        return;
      setUiParam("page", "");
      void refreshShown();
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, [long, refreshShown, setUiParam]);

  // The newest requests fetch themselves; the AI view has no data of this kind. Once the service serves another build,
  // the page's data stays as it is until the reader reloads.
  const followsData =
    !newBuild &&
    !long &&
    state.view !== "ai" &&
    !state.error &&
    !(isLoaded(state, "requests") && state.data.mode === "records" && state.data.live);
  usePoll(followsData, VERSION_POLL_MS, async () => {
    const shown = stateRef.current;
    if (knownMode() !== "fetch" || inflightRef.current) return;
    if (shown.ledgerVersion === undefined || shown.magpieVersion === undefined) return;
    const q = jsonParams(`?${queryRef.current}`);
    q.set("lv", String(shown.ledgerVersion));
    q.set("mv", String(shown.magpieVersion));
    if (shown.reviewVersion !== undefined) q.set("rv", String(shown.reviewVersion));
    // Aliases changed in magpie reach the page with the next answer.
    const nv = heldRef.current.names?.version;
    if (nv !== undefined) q.set("nv", nv);
    const { changed, build } = await call<VersionResponse>("version", q);
    if (noteBuild(build)) return;
    // While the startup read goes on, its progress shows even when the days it reads lie outside the view.
    if (changed || (shown.ledger && ledgerLoading(shown.ledger))) await refreshShown();
  });

  // On load: where this history entry was left, so a reload, or Back to a page loaded as a document, opens where the
  // reader was; else the scroll position the address names, then the focused part it names, as a fetched change
  // shows it. Where the page can keep the entry's position, the browser restores none of its own, which it does before
  // the view has its full height or, in a sandboxed frame, not on a reload; where it cannot, the browser's stays.
  useEffect(() => {
    const q = queryRef.current;
    if (keepPosition(openAt)) window.history.scrollRestoration = "manual";
    if (openAt > 0) restoreScroll(openAt);
    if (loadedAfresh()) focusActive(Object.fromEntries(FOCUS_PARAMS.map((k) => [k, q.get(k)])));
  }, [focusActive, keepPosition, openAt]);

  // The entry's scroll position is kept as the reader scrolls.
  useEffect(() => {
    let timer = 0;
    const keep = () => {
      window.clearTimeout(timer);
      keepPosition();
    };
    const keepSoon = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(keep, 200);
    };
    window.addEventListener("scroll", keepSoon, { passive: true });
    window.addEventListener("pagehide", keep);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("scroll", keepSoon);
      window.removeEventListener("pagehide", keep);
    };
  }, [keepPosition]);

  // Back to this document from the browser's page cache brings it back as it was left: without the load it had
  // started, and with the focus on the control that left it.
  useEffect(() => {
    const back = (e: PageTransitionEvent) => {
      if (!e.persisted) return;
      clearBusy();
      stopLoading();
      restoreRef.current = { y: window.scrollY, focus: leftByRef.current, changes: {} };
      setRestoreSeq((n) => n + 1);
    };
    window.addEventListener("pageshow", back);
    return () => window.removeEventListener("pageshow", back);
  }, [clearBusy, stopLoading]);

  /** On the page coming back into view: the shown view read again if it was loaded over two minutes ago. */
  const syncIfStale = useCallback(() => {
    if (Date.now() - loadedAtRef.current > 120_000 && stateRef.current.view !== "ai")
      void goRef.current({ sync: 1 }, { auto: true });
  }, []);

  /** The page loaded anew where it is, for the build the service now serves; the reader asks for it on the bar. */
  const reloadNewBuild = useCallback(() => {
    loadDocument(`?${queryRef.current}`, stateRef.current.view, window.scrollY);
  }, [loadDocument]);

  return {
    state,
    setState,
    stateRef,
    queryRef,
    steps,
    loading,
    stageRef,
    prevRange,
    setPrevRange,
    hrefFor,
    navigate,
    go,
    stepBy,
    prefetchView,
    refreshShown,
    showMore,
    setUiParam,
    listsVersion,
    syncIfStale,
    newBuild,
    reloadNewBuild,
  };
}
