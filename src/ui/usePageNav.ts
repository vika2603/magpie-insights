import { useCallback, useEffect, useRef, useState } from "react";
import type { ViewId } from "../shared/constants";
import { currentLang, t } from "../shared/i18n";
import type { LedgerStatus, LoadedPage, PageState, VersionResponse } from "../shared/types";
import type { DayOption } from "../shared/views";
import { RANGE_PARAMS } from "./constants";
import type { AnyLoadedPage } from "./format";
import { setPageClock } from "./format";
import { hrefWithPosition, positionAvailability, type StepAvailability, StepStack, takePosition } from "./navHistory";
import { usePoll } from "./poll";
import { call, failureMessage, initTransport, knownMode, mode, pageToken } from "./transport";
import { type HeldVersions, jsonParams, nextHref, type UrlChanges, writeUrl } from "./urlState";
import { ViewCache, viewKey } from "./viewCache";

/** A request faster than this changes nothing on screen; a slower one dims the view or shows a skeleton. */
const LOADING_DELAY_MS = 120;
/** How often a shown data view asks whether what it reads changed; the service polls magpie every 20 s. */
const VERSION_POLL_MS = 15_000;

/** The service is still reading magpie's records at startup, so views lack the days not read yet. */
export const ledgerLoading = (l: LedgerStatus): boolean => !l.ready || l.progress.done < l.progress.total;

export function isLoaded<V extends ViewId>(state: PageState, view: V): state is LoadedPage<V> {
  return state.view === view && state.data !== undefined;
}

export const hasData = (state: PageState): state is AnyLoadedPage => state.data !== undefined;

/** Parts of a page state that JSON answers leave out while the page has their current version. */
type HeldParts = Pick<PageState, "lists" | "days" | "daysVersion" | "aiMeta">;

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
}

function readInitialState(): PageState {
  try {
    const el = document.getElementById("state");
    if (el?.textContent) return JSON.parse(el.textContent);
  } catch {
    /* falls through to the error state */
  }
  return { view: "overview", source: t("Local magpie"), hasAdmin: false, error: t("Failed to parse page data") };
}

/** What page navigation needs from the rest of the page. */
export interface PageNavHooks {
  /** The AI dock's state and model, which every address carries. */
  dock: () => { dock: { open: boolean; thread: string }; model: string };
  /** Called with each page put on screen, to reset what belongs to the page it replaces. */
  onShow: (next: PageState, q: URLSearchParams) => void;
  toast: (text: string) => void;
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
  const queryRef = useRef(new URLSearchParams(window.location.search));
  const [navPos] = useState(() => takePosition(queryRef.current));
  useState(() =>
    initTransport(state.token || "", currentLang(), () => `${window.location.pathname}?${queryRef.current}`),
  );
  const stepsRef = useRef(new StepStack(`?${queryRef.current}`));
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
  });
  const loadedAtRef = useRef(Date.now());
  const inflightRef = useRef<AbortController | null>(null);
  const cacheRef = useRef(new ViewCache());
  useEffect(() => cacheRef.current.put(viewKey(window.location.search), stateRef.current), []);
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

  const setUiParam = useCallback((k: string, v: string) => {
    const q = queryRef.current;
    if (!v) q.delete(k);
    else q.set(k, v);
    writeUrl(q);
    stepsRef.current.replace(`?${q}`);
  }, []);

  const hrefFor = useCallback(
    (changes: UrlChanges) =>
      nextHref(queryRef.current, { view: stateRef.current.view, ...hooksRef.current.dock() }, changes),
    [],
  );

  /** A page load in navigation mode; the current document stays until the next one arrives. */
  const navigate = useCallback(
    (href: string, view: string = stateRef.current.view, newStep = true) => {
      scheduleBusy(LOADING_DELAY_MS);
      startLoading(view, href);
      const target = hrefWithPosition(href, navPos, newStep);
      if (newStep) window.location.href = target;
      else window.location.replace(target);
    },
    [navPos, scheduleBusy, startLoading],
  );

  const focusActive = useCallback((changes: UrlChanges = {}) => {
    if (!changes.cell && !changes.group && !changes.page) return;
    requestAnimationFrame(() => {
      const focus = document.querySelector(".is-focus");
      if (!focus) return;
      const r = focus.getBoundingClientRect();
      const top = document.querySelector<HTMLElement>("header.bar")?.offsetHeight || 0;
      if (r.top < top || r.top > window.innerHeight - 80) {
        focus.scrollIntoView({ block: "start", behavior: "smooth" });
      }
    });
  }, []);

  /**
   * Shows a fetched page state. `newStep` makes it a step Back returns from; `y` is the scroll position
   * to restore, else the current one within a view and the saved one across views.
   */
  const applyNavState = useCallback(
    (
      next: PageState,
      nextSearch: string,
      changes: UrlChanges,
      same: boolean,
      opts: { preserveScroll?: boolean; newStep?: boolean; y?: number } = {},
    ) => {
      clearBusy();
      stopLoading();
      adopt(heldRef.current, next);

      const nextQ = new URLSearchParams(nextSearch.slice(1));
      const savedY = Number(nextQ.get("y")) || 0;
      nextQ.delete("sync");
      nextQ.delete("y");
      const prevScroll = window.scrollY;

      queryRef.current = nextQ;
      loadedAtRef.current = Date.now();
      setState(next);
      hooksRef.current.onShow(next, nextQ);
      writeUrl(nextQ);
      const shown = `?${nextQ}`;
      if (opts.newStep && shown !== stepsRef.current.current()) stepsRef.current.record(shown, Math.round(prevScroll));
      else stepsRef.current.replace(shown);
      setSteps(stepsRef.current.availability());

      if (!opts.preserveScroll) {
        requestAnimationFrame(() => {
          window.scrollTo(0, opts.y ?? (same ? prevScroll : savedY));
          focusActive(changes);
        });
      }
    },
    [clearBusy, focusActive, stopLoading],
  );

  /** The versions of the parts the page has; answers leave each out while it is current. */
  const held = (): HeldVersions => {
    const h = heldRef.current;
    return { ls: h.lists?.version, dv: h.daysVersion, av: h.aiMeta?.version };
  };
  const listsVersion = (): string | undefined => held().ls;

  const prefetchView = useCallback(
    (viewId: string) => {
      if (knownMode() !== "fetch" || !viewId || viewId === stateRef.current.view || viewId === "ai") return;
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
      step: { newStep: boolean; y?: number },
    ) => {
      const cache = cacheRef.current;
      if (changes.sync) cache.clear();
      const key = viewKey(nextSearch);
      const cached = changes.sync ? undefined : cache.get(key);
      inflightRef.current?.abort();
      const ac = new AbortController();
      inflightRef.current = ac;
      try {
        if (cached) {
          applyNavState(cached.state, nextSearch, changes, same, step);
          if (cache.isFresh(key)) return;
          // Shown at once; replaced quietly when the fresh copy arrives.
          const next = await call<PageState>("json", jsonParams(nextSearch, held()), {
            signal: ac.signal,
          }).catch(() => null);
          if (!next || ac.signal.aborted) return;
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
        if (ac.signal.aborted) return;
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
    [applyNavState, clearBusy, scheduleBusy, startLoading, stopLoading],
  );

  const go = useCallback(
    async (changes: UrlChanges, opts: { keepRangeBack?: boolean } = {}) => {
      if (prefetchTimerRef.current) {
        window.clearTimeout(prefetchTimerRef.current);
        prefetchTimerRef.current = null;
      }
      const same = !changes.view || changes.view === stateRef.current.view;
      if (!opts.keepRangeBack && RANGE_PARAMS.some((k) => k in changes)) setPrevRange(null);
      const withScroll = same ? { ...changes, y: Math.round(window.scrollY) || null } : changes;
      const nextSearch = hrefFor(withScroll);
      const target = String(changes.view || stateRef.current.view);
      // A refresh shows the same step again; anything else is a step Back returns from.
      const newStep = !changes.sync;
      if ((await mode()) === "navigate") {
        navigate(changes.sync ? hrefFor({ ...withScroll, token: pageToken() }) : nextSearch, target, newStep);
        return;
      }
      await load(nextSearch, target, changes, same, { newStep });
    },
    [hrefFor, load, navigate],
  );

  /** Back (-1) or Forward (1) through the page's steps (see navHistory.ts). */
  const stepBy = useCallback(
    async (delta: -1 | 1) => {
      if ((await mode()) === "navigate") {
        if (delta < 0) window.history.back();
        else window.history.forward();
        return;
      }
      const step = stepsRef.current.move(delta, Math.round(window.scrollY));
      if (!step) return;
      setSteps(stepsRef.current.availability());
      setPrevRange(null);
      const target = new URLSearchParams(step.search.slice(1)).get("view") || "overview";
      await load(step.search, target, {}, target === stateRef.current.view, { newStep: false, y: step.y });
    },
    [load],
  );
  const goRef = useRef(go);
  goRef.current = go;

  /** The shown view fetched again and put in place as it is: no dimming, skeleton or scroll, and an open popover
   * stays. Not while a load is under way, or in navigation mode, where it would load the document again. */
  const refreshShown = useCallback(async () => {
    if (inflightRef.current || knownMode() !== "fetch") return;
    const search = `?${queryRef.current}`;
    const next = await call<PageState>("json", jsonParams(search, held())).catch(() => null);
    if (!next || inflightRef.current || `?${queryRef.current}` !== search) return;
    adopt(heldRef.current, next);
    cacheRef.current.put(viewKey(search), next);
    loadedAtRef.current = Date.now();
    setState(next);
  }, []);

  // Live traffic fetches itself; the AI view has no data of this kind.
  const followsData =
    state.view !== "ai" && !state.error && !(isLoaded(state, "requests") && state.data.mode === "live");
  usePoll(followsData, VERSION_POLL_MS, async () => {
    const shown = stateRef.current;
    if (knownMode() !== "fetch" || inflightRef.current) return;
    if (shown.ledgerVersion === undefined || shown.magpieVersion === undefined) return;
    const q = jsonParams(`?${queryRef.current}`);
    q.set("lv", String(shown.ledgerVersion));
    q.set("mv", String(shown.magpieVersion));
    const { changed } = await call<VersionResponse>("version", q);
    // While the startup read goes on, its progress shows even when the days it reads lie outside the view.
    if (changed || (shown.ledger && ledgerLoading(shown.ledger))) await refreshShown();
  });

  // An address with a scroll position or a focused part shows it on load.
  useEffect(() => {
    const q = queryRef.current;
    const y = Number(q.get("y"));
    if (y > 0) window.scrollTo(0, y);
    focusActive({ cell: q.get("cell"), group: q.get("group"), page: q.get("page") });
  }, [focusActive]);

  /** On the page coming back into view: the shown view read again if it was loaded over two minutes ago. */
  const syncIfStale = useCallback(() => {
    if (Date.now() - loadedAtRef.current > 120_000 && stateRef.current.view !== "ai") void goRef.current({ sync: 1 });
  }, []);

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
    setUiParam,
    scheduleBusy,
    clearBusy,
    listsVersion,
    syncIfStale,
  };
}
