import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Share } from "../shared/analysisTable";
import { AI_HISTORY_TOKENS, FILTERS } from "../shared/constants";
import { filterCondition, filterValueOf } from "../shared/filters";
import { currentLang, resolveLang, t } from "../shared/i18n";
import type { AiAssistantItem, AiThreadSummary, AiUserItem, SettingsSaveResponse, TableExport } from "../shared/types";
import { buildViewportContext, viewportLabel } from "../shared/viewport";
import { useFileDropGuard } from "./components/AiAttach";
import { ContextMenu } from "./components/AiContext";
import { AiSidebar, SIDE_ID, useSideDrawer } from "./components/AiSidebar";
import { CalendarPop } from "./components/CalendarPop";
import { tabIdOf } from "./components/Controls";
import { FloatingAiDock } from "./components/FloatingAiDock";
import { valueName } from "./components/filterSlots";
import { PlusIcon, SidebarIcon } from "./components/Icons";
import { DataNotices, PAGE_MENU, PageFooter, PageHeader, PageMenu, VIEW_PANEL_ID } from "./components/PageChrome";
import { CopyFallbackPop, PickerPop, type PopAnchor } from "./components/Popovers";
import { Card, type ToastAction, ToastLayer } from "./components/Primitives";
import { SettingsModal } from "./components/SettingsModal";
import { ViewBar } from "./components/ViewBar";
import { ViewSkeleton } from "./components/ViewSkeleton";
import { DIM_NAMES, RANGE_PARAMS } from "./constants";
import { fmtCount, fmtRangeName, hourFilter } from "./format";
import { setHostShown } from "./poll";
import { applyTheme } from "./theme";
import { hideTip, showTip, TooltipHost } from "./tooltip";
import { call, failureMessage, mode } from "./transport";
import type { AiBridgeSnapshot } from "./types";
import {
  jsonParams,
  type KeySort,
  type LocalUi,
  localUiChanges,
  readLocalUi,
  requestedFilter,
  scopeParams,
  type TrendMetric,
  type UrlChanges,
} from "./urlState";
import { useAiController } from "./useAiController";
import { hasData, isLoaded, usePageNav } from "./usePageNav";
import { useShortcuts } from "./useShortcuts";
import { viewKey } from "./viewCache";
import { AccountsView } from "./views/AccountsView";
import { AiChatView } from "./views/AiChatView";
import { AnalysisView } from "./views/AnalysisView";
import { AnomaliesView } from "./views/AnomaliesView";
import { HubView } from "./views/HubView";
import { RequestsView } from "./views/RequestsView";
import { UsageView } from "./views/UsageView";

// The views re-render only when their own props change, not on every AI stream chunk or toast.
const AnalysisPane = memo(AnalysisView);
const RequestsPane = memo(RequestsView);
const AccountsPane = memo(AccountsView);
const AnomaliesPane = memo(AnomaliesView);
const AiChatPane = memo(AiChatView);
const UsagePane = memo(UsageView);
const AiSidePane = memo(AiSidebar);
const HubPane = memo(HubView);

const ViewBarPane = memo(ViewBar);

/** The popover of the AI composer's context meter. */
const AI_CONTEXT_MENU = "aiContext";
/** The levels of a model whose listing names none, kept as one array so the AI snapshot stays the same. */
const NO_LEVELS: string[] = [];

/** A view built while magpie's reads were still loading is asked for again after this long, at most REASK_TRIES times. */
const REASK_MS = 1000;
const REASK_TRIES = 10;

export function App() {
  const [localUi, setLocalUi] = useState(() => readLocalUi(new URLSearchParams(window.location.search)));
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [popAnchor, setPopAnchor] = useState<PopAnchor | null>(null);
  const [copyFallback, setCopyFallback] = useState<{ text: string; rect: DOMRect } | null>(null);
  const [toast, setToast] = useState<{ text: string; action?: ToastAction }>({ text: "" });
  const toastTimerRef = useRef<number | null>(null);

  const showToast = useCallback((text: string, action?: ToastAction, ms = 2200) => {
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    // The toast's button closes it before it acts.
    const closing = action && {
      ...action,
      run: () => {
        setToast({ text: "" });
        action.run();
      },
    };
    setToast({ text, action: closing });
    toastTimerRef.current = window.setTimeout(() => setToast({ text: "" }), ms);
  }, []);

  const aiRef = useRef<ReturnType<typeof useAiController> | null>(null);
  /** The AI composers, the dock's and the AI page's, that hold text or images not sent yet. */
  const draftsRef = useRef({ dock: false, page: false });
  const onDockDraft = useCallback((held: boolean) => {
    draftsRef.current.dock = held;
  }, []);
  const onPageDraft = useCallback((held: boolean) => {
    draftsRef.current.page = held;
  }, []);
  const {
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
    listsVersion,
    syncIfStale,
    newBuild,
    reloadNewBuild,
  } = usePageNav({
    dock: () => {
      const ai = aiRef.current;
      return { dock: { open: Boolean(ai?.dockOpen), thread: ai?.thread?.id || "" }, model: ai?.model || "" };
    },
    onShow: (next, q, sameStep) => {
      setLocalUi(readLocalUi(q));
      // The header's menu holds the steps and the page's actions, none of them the data, so a fresh answer for its step
      // leaves it open under the reader's finger; any other pop-up shows what the answer replaces.
      setPopAnchor((prev) => (sameStep && prev?.name === PAGE_MENU ? prev : null));
      setCopyFallback(null);
      hideTip();
      aiRef.current?.syncFromPage(next, q);
    },
    toast: showToast,
    aiBusy: () => Boolean(aiRef.current?.running) || draftsRef.current.dock || draftsRef.current.page,
  });
  const goRef = useRef(go);
  goRef.current = go;

  const copyText = useCallback(
    (text: string, btn: HTMLElement | null, what: string) => {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.cssText = "position:fixed;left:-9999px;top:0";
      document.body.append(ta);
      ta.select();
      let ok = false;
      try {
        ok = document.execCommand("copy");
      } catch {
        ok = false;
      }
      ta.remove();
      if (ok) {
        showToast(t("Copied{what}", { what }));
        return;
      }
      const anchor = btn || document.querySelector<HTMLElement>("header.bar");
      if (anchor) {
        setPopAnchor(null);
        setCopyFallback({ text, rect: anchor.getBoundingClientRect() });
      }
    },
    [showToast],
  );

  /** The control that opened the shown popover, which gets focus back when the popover closes itself. */
  const popOpenerRef = useRef<{ el: HTMLElement; name: string } | null>(null);
  const openPickerAt = useCallback((name: string, btn: HTMLElement) => {
    popOpenerRef.current = { el: btn, name };
    setCopyFallback(null);
    setPopAnchor((prev) => (prev && prev.name === name ? null : { name, rect: btn.getBoundingClientRect() }));
  }, []);
  const closePop = useCallback(() => {
    setPopAnchor(null);
    const opener = popOpenerRef.current;
    // Once the popover is gone its focus has fallen to the body; a filter button drawn anew is found by its filter.
    setTimeout(() => {
      if (!opener || (document.activeElement && document.activeElement !== document.body)) return;
      const el = opener.el.isConnected
        ? opener.el
        : document.querySelector<HTMLElement>(`[data-filter="${opener.name}"]`);
      el?.focus({ preventScroll: true });
    }, 0);
  }, []);

  const ai = useAiController(state, queryRef.current, {
    view: state.view,
    hrefFor,
    navigate: (href, newStep = false) => navigate(href, stateRef.current.view, newStep),
    setUiParam,
    toast: showToast,
    openThread: (id) => void goRef.current({ view: "ai", thread: id, showPacket: null }),
    refreshData: () => void goRef.current({ sync: 1 }, { auto: true }),
    scopeParams: () => scopeParams(queryRef.current),
    viewport: () =>
      buildViewportContext({
        ...stateRef.current,
        share: queryRef.current.get("share"),
        threads: aiRef.current?.threads,
      }).summary,
    listsVersion,
    copyText,
    closePacket: () => void goRef.current({ showPacket: null }),
    clearScope: () => void goRef.current({ ...Object.fromEntries(FILTERS.map((x) => [x, null])), scoped: null }),
    openModelPicker: (btn) => openPickerAt("aiModel", btn),
    openEffortPicker: (btn) => openPickerAt("aiEffort", btn),
    openContextMenu: (btn) => openPickerAt(AI_CONTEXT_MENU, btn),
  });
  aiRef.current = ai;

  const copyAiPacket = useCallback(
    async (btn: HTMLElement | null) => {
      if ((await mode()) === "navigate") {
        navigate(hrefFor({ showPacket: 1 }), undefined, false);
        return;
      }
      try {
        const out = await call<{ prompt: string }>("ai-packet", scopeParams(queryRef.current));
        copyText(out.prompt, btn, t("Diagnostic packet"));
      } catch (e) {
        const message = failureMessage(e);
        if (message) showToast(t("Failed to generate data packet: {message}", { message }));
      }
    },
    [copyText, hrefFor, navigate, showToast],
  );

  const copyChat = useCallback(
    (btn: HTMLElement | null) => {
      const msgs = (aiRef.current?.thread?.items || [])
        .filter((x): x is AiUserItem | AiAssistantItem => x.role === "user" || x.role === "assistant")
        .map((x) => {
          if (x.role !== "user") return x.text;
          const images = (x.images || []).map((img) => `[${t("Image")}: ${img.name}]`);
          return [`### ${t("User")}`, ...images, x.text].filter(Boolean).join("\n\n");
        })
        .join("\n\n---\n\n");
      if (!msgs) {
        showToast(t("No messages in this chat yet"));
        return;
      }
      copyText(msgs, btn, t("Chat history"));
    },
    [copyText, showToast],
  );

  /** Copies the view's full table, every row for its filters, which the service writes as CSV. */
  const copyTable = useCallback(
    async (btn: HTMLElement | null) => {
      const S = stateRef.current;
      if (!hasData(S) || S.view === "ai") {
        showToast(t("No data to export yet"));
        return;
      }
      if ((await mode()) === "navigate") {
        navigate(hrefFor({ export: "csv", page: queryRef.current.get("page") }), undefined, false);
        return;
      }
      try {
        // The copy writes the cells as the page shows them, which `share` says and the view's data does not.
        const q = jsonParams(queryRef.current.toString());
        const share = queryRef.current.get("share");
        if (share) q.set("share", share);
        const out = await call<TableExport>("export-table", q);
        if ("error" in out) showToast(t("Failed to copy the table: {message}", { message: out.error }));
        else copyText(out.text, btn, t(" {n} {n:row|rows}", { n: fmtCount(out.rows) }));
      } catch (e) {
        const message = failureMessage(e);
        if (message) showToast(t("Failed to copy the table: {message}", { message }));
      }
    },
    [copyText, hrefFor, navigate, showToast],
  );

  /* ------------------------------ Effects and global events ------------------------------ */

  // A page document loaded to copy its view's table: there is no click to copy with, so the table
  // opens selected for the reader to copy.
  useEffect(() => {
    const exported = stateRef.current.exported;
    if (!exported) return;
    setUiParam("export", "");
    if ("error" in exported) {
      showToast(t("Failed to copy the table: {message}", { message: exported.error }));
      return;
    }
    // On a phone Copy CSV is in the header's menu and its own button is not drawn; the menu's button stands for it.
    const anchor = ["[data-export]", "header.bar .head-more", "header.bar"]
      .map((sel) => document.querySelector<HTMLElement>(sel))
      .find((el) => el && el.getClientRects().length > 0);
    if (anchor) setCopyFallback({ text: exported.text, rect: anchor.getBoundingClientRect() });
  }, [setUiParam, showToast]);

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (e.source !== window.parent) return;
      const m = e.data;
      if (m?.magpie !== 1) return;
      if (m.event === "theme" && m.data) {
        // The server renders the page in one language; a change in magpie's language reloads it.
        if (m.data.lang && resolveLang(m.data.lang) !== currentLang()) {
          const next = new URLSearchParams(queryRef.current);
          next.set("lang", m.data.lang);
          window.location.replace(`?${next}`);
          return;
        }
        applyTheme(Boolean(m.data.dark), m.data.tokens);
        queryRef.current.set("theme", m.data.dark ? "dark" : "light");
        try {
          queryRef.current.set("tk", btoa(unescape(encodeURIComponent(JSON.stringify(m.data.tokens || {})))));
        } catch {
          /* ignore */
        }
      }
      if (m.event === "visibility") {
        setHostShown(Boolean(m.data?.visible));
        if (m.data?.visible) syncIfStale();
      }
      if (m.event === "action" && m.data) {
        if (m.data.provider?.id) {
          void goRef.current({ view: "usage", provider: filterValueOf(m.data.provider.id), agent: null });
        } else if (m.data.agent?.id) {
          void goRef.current({ view: "usage", agent: filterValueOf(m.data.agent.id), provider: null });
        }
      }
    };
    const onMouseDown = () => {
      setPopAnchor(null);
      setCopyFallback(null);
    };
    let lastResizeW = window.innerWidth;
    const onResize = () => {
      const w = window.innerWidth;
      if (w === lastResizeW) return;
      lastResizeW = w;
      setPopAnchor(null);
      setCopyFallback(null);
    };

    window.addEventListener("message", onMessage);
    window.addEventListener("scroll", hideTip, { passive: true });
    document.addEventListener("mousedown", onMouseDown);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("message", onMessage);
      window.removeEventListener("scroll", hideTip);
      document.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("resize", onResize);
    };
  }, [queryRef, stateRef, syncIfStale]);

  useLayoutEffect(() => {
    document.body.classList.toggle("is-ai", state.view === "ai");
  }, [state.view]);

  // Tables' header rows stick under the page's sticky header (--bar-h in app.css), whose height its content sets.
  useLayoutEffect(() => {
    const bar = document.querySelector<HTMLElement>("header.bar");
    if (!bar || typeof ResizeObserver === "undefined") return;
    const root = document.documentElement;
    const ro = new ResizeObserver(() => root.style.setProperty("--bar-h", `${bar.offsetHeight}px`));
    ro.observe(bar);
    return () => ro.disconnect();
  }, []);

  /* ------------------------------ Stable view callbacks ------------------------------ */

  const onGo = useCallback((c: UrlChanges, opts?: { replace?: boolean }) => void go(c, opts), [go]);

  const onAskAi = useCallback((p: string) => void ai.askAbout(p), [ai.askAbout]);
  const onFillAi = useCallback((p: string) => ai.fillPrompt(p), [ai.fillPrompt]);
  const onOpenSettings = useCallback(() => setSettingsOpen(true), []);
  const onStep = useCallback((delta: -1 | 1) => void stepBy(delta), [stepBy]);
  const onSelectView = useCallback((id: string) => void go({ view: id, tab: 1 }), [go]);
  const onRefresh = useCallback(() => void go({ sync: 1, page: queryRef.current.get("page") }), [go, queryRef]);
  const onCopyTable = useCallback((btn: HTMLElement) => void copyTable(btn), [copyTable]);
  const onOpenMenu = useCallback((btn: HTMLElement) => openPickerAt(PAGE_MENU, btn), [openPickerAt]);

  const handleDrillTime = useCallback(
    (time: string, hourly: boolean) => {
      const Q = queryRef.current;
      setPrevRange(Object.fromEntries(RANGE_PARAMS.map((k) => [k, Q.get(k) || null])));
      const day = time.slice(0, 10);
      void go(
        hourly
          ? { ...hourFilter(time), day: null }
          : { period: "custom", from: day, to: day, fromAt: null, toAt: null, hours: null, day: null },
        { keepRangeBack: true },
      );
    },
    [go],
  );

  const handleRangeBack = useCallback(() => {
    if (!prevRange) return;
    const back = prevRange;
    setPrevRange(null);
    void go(back);
  }, [go, prevRange]);

  const handleSettingsSaved = useCallback(
    (resp: SettingsSaveResponse) => {
      setState((prev) => ({
        ...prev,
        ...(resp.hasAdmin !== undefined ? { hasAdmin: resp.hasAdmin } : {}),
        ...(resp.source ? { source: resp.source } : {}),
        ...(resp.config ? { settings: resp.config } : {}),
      }));
      void go({ sync: 1 });
    },
    [go],
  );

  /** Changes controls that only sort or show data the page has: their state, and the URL, which go() reads. */
  const updateLocalUi = useCallback(
    (patch: Partial<LocalUi>) => {
      setLocalUi((prev) => ({ ...prev, ...patch }));
      for (const [k, v] of Object.entries(localUiChanges(patch))) setUiParam(k, v ? String(v) : "");
    },
    [setUiParam],
  );

  useFileDropGuard();
  useShortcuts({
    view: () => stateRef.current.view,
    query: () => queryRef.current,
    modal: settingsOpen,
    popOpen: Boolean(popAnchor || copyFallback),
    closePops: () => {
      if (popAnchor) closePop();
      setCopyFallback(null);
    },
    dockOpen: ai.dockOpen,
    openDock: ai.openDock,
    closeDock: ai.closeDock,
    go,
    stepBy,
    setUi: updateLocalUi,
  });

  const onChangeShare = useCallback((share: Share) => updateLocalUi({ share }), [updateLocalUi]);
  const onChangeTrend = useCallback(
    ({ metric, dim }: { metric?: TrendMetric; dim?: LocalUi["trendDim"] }) => {
      updateLocalUi({
        ...(metric !== undefined ? { trendMetric: metric } : {}),
        ...(dim !== undefined ? { trendDim: dim } : {}),
      });
      // The five quick dimensions are in every Usage answer; only another one needs `trend` and its data.
      if (dim !== undefined && queryRef.current.has("trend")) void go({ trend: null });
    },
    [go, updateLocalUi],
  );
  const onChangeKeySort = useCallback(
    (by: KeySort) => {
      const keySort = localUi.keySort;
      updateLocalUi({ keySort: keySort.by === by ? { by, desc: !keySort.desc } : { by, desc: true } });
    },
    [localUi.keySort, updateLocalUi],
  );

  /* ------------------------------ AI snapshot ------------------------------ */

  const isAi = state.view === "ai";

  const aiScopeLabel = useMemo(() => {
    if (state.view !== "ai") return "";
    const f = state.filter;
    const hasFilter = FILTERS.some((k) => f?.[k]);
    if (!queryRef.current.has("scoped") && !hasFilter) return "";
    const parts = [fmtRangeName(f)];
    for (const k of FILTERS) {
      if (!f?.[k]) continue;
      parts.push(filterCondition(t(DIM_NAMES[k]), f[k], valueName(state.lists, k)));
    }
    return parts.join(" · ");
  }, [state]);

  const aiData = state.view === "ai" ? state.data : undefined;
  const aiModelInUse = ai.model || aiData?.model || "";
  const aiLevels = ai.facts[aiModelInUse]?.levels || NO_LEVELS;
  // An effort the model in use does not take leaves it at its default, as the service sends it.
  const aiEffort = aiLevels.includes(ai.effort) ? ai.effort : "";
  const aiTokens = ai.thread?.id ? ai.thread.context || 0 : 0;
  const aiBudget = ai.facts[aiModelInUse]?.budget || AI_HISTORY_TOKENS;
  const autoCompact = state.settings?.autoCompact !== false;
  const aiContext = useMemo(
    () => (aiTokens ? { tokens: aiTokens, budget: aiBudget, auto: autoCompact } : null),
    [aiTokens, aiBudget, autoCompact],
  );
  const aiSnapshot: AiBridgeSnapshot = useMemo(
    () => ({
      active: isAi && !state.error && Boolean(aiData),
      thread: ai.thread,
      running: ai.running,
      model: aiModelInUse,
      modelsError: aiData?.modelsError || "",
      scopeLabel: aiScopeLabel,
      quickPrompts: aiData?.quickPrompts || [],
      packetText: aiData?.packetText || "",
      live: ai.live,
      busyActionId: ai.busyActionId,
      scrollForceSeq: ai.scrollForceSeq,
      canAttach: ai.canAttach,
      readsImages: ai.imageModels.includes(aiModelInUse),
      imageModel: ai.imageModel,
      effort: aiEffort,
      levels: aiLevels,
      context: aiContext,
    }),
    [
      isAi,
      state,
      aiData,
      aiScopeLabel,
      ai.thread,
      ai.running,
      aiModelInUse,
      ai.live,
      ai.busyActionId,
      ai.scrollForceSeq,
      ai.canAttach,
      ai.imageModels,
      ai.imageModel,
      aiEffort,
      aiLevels,
      aiContext,
    ],
  );

  // The full snapshot is built only while the dock shows it; it is built again when a question is sent.
  const viewportCtx = useMemo(
    () =>
      ai.dockOpen
        ? buildViewportContext({ ...state, share: localUi.share, threads: ai.threads })
        : viewportLabel(state),
    [ai.dockOpen, state, localUi.share, ai.threads],
  );

  /* ------------------------------ Page body rendering ------------------------------ */

  // On the AI view, while a turn streams in, the controller does not take a new page's threads; until it has some,
  // the page's show. A data view's held AI meta can still list threads deleted since, so it shows only the controller's.
  const pageThreads = aiData ? state.aiMeta?.threads : undefined;
  const allThreads = useMemo(
    () => (ai.threads.length ? ai.threads : (pageThreads || []).filter((x) => !ai.gone.includes(x.id))),
    [ai.threads, ai.gone, pageThreads],
  );
  const hasActiveThreadItems = Boolean(ai.thread?.items?.length);
  // A chat of two exchanges or more has an earlier conversation to compact; the service says when it has none.
  const canCompact = !ai.running && (ai.thread?.items.filter((x) => x.role === "user").length ?? 0) >= 2;

  // The conversation list takes the shown thread's state from the thread itself, which is newer than the list's, and
  // lists a thread started on this page before the service's list names it.
  const shownThread = ai.thread;
  const shownRunning = ai.running;
  const sideThreads = useMemo((): AiThreadSummary[] => {
    const id = shownThread?.id;
    if (!id || ai.gone.includes(id)) return allThreads;
    const own = {
      running: shownRunning,
      pending: shownThread.items.filter((x) => x.role === "action" && x.status === "pending").length,
    };
    if (allThreads.some((x) => x.id === id)) return allThreads.map((x) => (x.id === id ? { ...x, ...own } : x));
    if (!shownThread.items.length) return allThreads;
    const title = shownThread.title || t("New chat");
    const fresh = { id, title, model: shownThread.model || "", turns: 0, at: "", updated: new Date().toISOString() };
    return [{ ...fresh, ...own }, ...allThreads];
  }, [allThreads, shownThread, shownRunning, ai.gone]);

  // The AI page's conversation list: a column that folds away (`sb`), or on a phone a drawer. One toggle at the
  // sub-bar's left edge folds and unfolds the column, or opens the drawer.
  const sideDrawer = useSideDrawer();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const sideShown = sideDrawer ? drawerOpen : !localUi.sideFolded;
  const sideToggleRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (!sideDrawer || !isAi) setDrawerOpen(false);
  }, [sideDrawer, isAi]);
  const onSideToggle = useCallback(() => {
    if (sideDrawer) setDrawerOpen(true);
    else updateLocalUi({ sideFolded: !localUi.sideFolded });
  }, [sideDrawer, localUi.sideFolded, updateLocalUi]);
  /** Closes the drawer; the toggle that opened it takes the focus back. */
  const closeDrawer = useCallback(() => {
    setDrawerOpen(false);
    requestAnimationFrame(() => sideToggleRef.current?.focus());
  }, []);
  const onSidePick = useCallback(
    (id: string) => {
      if (sideDrawer) closeDrawer();
      if (id !== aiRef.current?.thread?.id) void go({ view: "ai", thread: id, showPacket: null });
    },
    [go, sideDrawer, closeDrawer],
  );
  const onSideNew = useCallback(() => {
    aiRef.current?.clearThread();
    void go({ view: "ai", thread: null, showPacket: null });
    if (sideDrawer) closeDrawer();
    else document.getElementById("ai-input")?.focus({ preventScroll: true });
  }, [go, sideDrawer, closeDrawer]);
  const onSideDelete = useCallback((id: string) => void aiRef.current?.remove(id), []);

  // While a view loads, its filter bar and the notice below it show the range and filters asked for; a failed
  // load clears `loading`, and they show the page's own again.
  const loadingSearch = loading?.search;
  const pendingFilter = useMemo(
    () => (loadingSearch ? requestedFilter(new URLSearchParams(loadingSearch)) : null),
    [loadingSearch],
  );
  const shownFilter = pendingFilter || state.filter;

  // A view built while some of magpie's reads were still loading (`partial`) is asked for again each second, at most
  // REASK_TRIES times; its panels then say magpie is slow, and the version poll brings the rest.
  const reaskRef = useRef({ key: "", tries: 0 });
  const [magpieSlow, setMagpieSlow] = useState(false);
  useEffect(() => {
    const r = reaskRef.current;
    if (!state.partial) {
      r.key = "";
      r.tries = 0;
      setMagpieSlow(false);
      return;
    }
    const key = viewKey(`?${queryRef.current}`);
    if (r.key !== key) {
      r.key = key;
      r.tries = 0;
    }
    let stopped = false;
    let timer = 0;
    const next = () => {
      if (r.tries >= REASK_TRIES) {
        setMagpieSlow(true);
        return;
      }
      timer = window.setTimeout(async () => {
        // A page loaded as a document cannot ask without loading itself again.
        if ((await mode()) !== "fetch") {
          if (!stopped) setMagpieSlow(true);
          return;
        }
        r.tries += 1;
        await refreshShown();
        // A new answer runs this effect anew; an ask that brought none is followed by the next.
        if (!stopped) next();
      }, REASK_MS);
    };
    next();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [state, refreshShown, queryRef]);

  const dataNotices = <DataNotices ledger={state.ledger} filter={shownFilter} />;

  const viewBar = (view: string, hideRange = false) => (
    <ViewBarPane
      view={view}
      state={state}
      filter={shownFilter}
      hasPrevRange={Boolean(prevRange)}
      hideRange={hideRange}
      openPicker={popAnchor?.name}
      onGo={onGo}
      onOpenPicker={openPickerAt}
      onRangeBack={handleRangeBack}
    />
  );

  const busy = Boolean(loading?.shown);
  const panelProps = (view: string) => ({
    role: "tabpanel",
    id: VIEW_PANEL_ID,
    "aria-labelledby": tabIdOf(view),
  });
  const stageProps = (extra = "") => ({
    ...panelProps(state.view),
    ref: stageRef,
    className: `view-stage${extra}${busy ? " loading" : ""}`,
    "aria-busy": busy || undefined,
  });

  const renderMainBody = () => {
    if (busy && loading && loading.view !== state.view) {
      // The view's filter bar stays in place while its body loads; it waits inert, since a click there would
      // apply to the view still shown.
      const next = loading.view;
      return (
        <div
          {...panelProps(next)}
          className="view-stage"
          aria-busy="true"
          style={loading.height ? { minHeight: loading.height } : undefined}
          key={`loading-${next}`}
        >
          {next !== "ai" && <div inert>{viewBar(next)}</div>}
          <ViewSkeleton view={next} />
        </div>
      );
    }
    if (state.error) {
      const hint =
        state.status === 401 || state.status === 403
          ? t(
              'magpie rejected the request: click "Settings" in the top right to check the admin key. When reading from magpie on another machine, the key must not restrict models, accounts, or budgets.',
            )
          : t(
              'Make sure magpie is running; if a remote URL is configured, click "Settings" in the top right and verify that the URL is reachable.',
            );
      return (
        <div {...panelProps(state.view)} className="view-stage" key="error">
          <Card head={<b className="bad">{t("Failed to read usage from magpie")}</b>}>
            <div className="subscription-account">{state.error}</div>
            <div className="quota-reset">
              <span>{hint}</span>
            </div>
          </Card>
        </div>
      );
    }

    if (isAi) {
      return (
        <div {...stageProps(" ai-stage")} key="ai">
          <div className={`ai-subbar${sideShown && !sideDrawer ? " has-side" : ""}`}>
            <div className="ai-subbar-inner">
              {/* The column's head: as wide as the column while it shows, else the toggle and an icon New chat */}
              <div className="ai-subbar-side">
                <button
                  type="button"
                  ref={sideToggleRef}
                  className="ai-side-toggle"
                  aria-label={sideShown ? t("Hide the conversation list") : t("Show the conversation list")}
                  title={sideShown ? t("Hide the conversation list") : t("Show the conversation list")}
                  aria-expanded={sideShown}
                  aria-controls={sideShown ? SIDE_ID : undefined}
                  onClick={onSideToggle}
                >
                  <SidebarIcon />
                </button>
                {!sideDrawer &&
                  (sideShown ? (
                    <button type="button" className="ai-side-new" onClick={onSideNew}>
                      <PlusIcon />
                      {t("New chat")}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="ai-side-new is-icon"
                      aria-label={t("New chat")}
                      title={t("New chat")}
                      onClick={onSideNew}
                    >
                      <PlusIcon />
                    </button>
                  ))}
              </div>
              <span className="ai-subbar-title">{ai.thread?.title || t("New chat")}</span>
              <div className="ai-subbar-actions">
                {hasActiveThreadItems && (
                  <>
                    {sideDrawer && (
                      <button type="button" className="text action" onClick={onSideNew}>
                        <PlusIcon />
                        {t("New chat")}
                      </button>
                    )}
                    <button type="button" className="text" onClick={(e) => copyChat(e.currentTarget)}>
                      {t("Copy chat")}
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="text"
                  title={t("Copy compact, redacted stats packet")}
                  onClick={(e) => void copyAiPacket(e.currentTarget)}
                >
                  {t("Data packet")}
                </button>
              </div>
            </div>
          </div>
          <div className="ai-body">
            {sideShown && (
              <AiSidePane
                threads={sideThreads}
                activeId={ai.thread?.id || ""}
                drawer={sideDrawer}
                onPick={onSidePick}
                onNew={onSideNew}
                onDelete={onSideDelete}
                onHide={closeDrawer}
              />
            )}
            <div className="ai-chat">
              <AiChatPane snapshot={aiSnapshot} actions={ai.actions} onDraft={onPageDraft} />
            </div>
          </div>
        </div>
      );
    }

    if (isLoaded(state, "analysis")) {
      return (
        <div {...stageProps()} key="analysis">
          {viewBar("analysis")}
          {dataNotices}
          <AnalysisPane
            state={state}
            share={localUi.share}
            onChangeShare={onChangeShare}
            onGo={onGo}
            onOpenPicker={openPickerAt}
            onCopyTable={onCopyTable}
            onShowTip={showTip}
            onHideTip={hideTip}
          />
        </div>
      );
    }

    if (isLoaded(state, "requests")) {
      const live = state.data.mode === "live";
      return (
        <div {...stageProps()} key="requests">
          {viewBar("requests", live)}
          {!live && dataNotices}
          <RequestsPane state={state} onGo={onGo} onAskAi={onAskAi} onCopy={copyText} onRefresh={refreshShown} />
        </div>
      );
    }

    if (isLoaded(state, "accounts")) {
      return (
        <div {...stageProps()} key="accounts">
          {viewBar("accounts")}
          {dataNotices}
          <AccountsPane
            state={state}
            acctState={localUi.acctState}
            open={localUi.open}
            acctSort={localUi.acctSort}
            keyTab={localUi.keyTab}
            showOff={localUi.showOff}
            onUi={updateLocalUi}
            onGo={onGo}
            onFillAi={onFillAi}
            onCopy={copyText}
            onOpenSettings={onOpenSettings}
          />
        </div>
      );
    }

    if (isLoaded(state, "anomalies")) {
      return (
        <div {...stageProps()} key="anomalies">
          {viewBar("anomalies")}
          {dataNotices}
          <AnomaliesPane
            state={state}
            openCause={localUi.failOpen}
            showResolved={localUi.failResolved}
            focusItem={localUi.failItem}
            onUi={updateLocalUi}
            onGo={onGo}
            onAskAi={onAskAi}
            onShowTip={showTip}
            onHideTip={hideTip}
          />
        </div>
      );
    }

    if (isLoaded(state, "overview")) {
      return (
        <div {...stageProps()} key="overview">
          {viewBar("overview")}
          {dataNotices}
          <HubPane
            state={state}
            threads={ai.threads}
            slow={magpieSlow}
            needsAll={localUi.needsAll}
            onUi={updateLocalUi}
            onGo={onGo}
            onFillAi={onFillAi}
            onOpenSettings={onOpenSettings}
            onRefresh={onRefresh}
          />
        </div>
      );
    }

    if (!isLoaded(state, "usage")) {
      return (
        <div {...panelProps(state.view)} className="view-stage" aria-busy="true" key="loading-usage">
          <ViewSkeleton view={state.view} />
        </div>
      );
    }
    return (
      <div {...stageProps()} key="usage">
        {viewBar("usage")}
        {dataNotices}
        <UsagePane
          state={state}
          trendMetric={localUi.trendMetric}
          trendDim={localUi.trendDim}
          keySort={localUi.keySort}
          onChangeTrend={onChangeTrend}
          onChangeKeySort={onChangeKeySort}
          onDrillTime={handleDrillTime}
          onGo={onGo}
          onOpenPicker={openPickerAt}
          onOpenSettings={onOpenSettings}
          onShowTip={showTip}
          onHideTip={hideTip}
        />
      </div>
    );
  };

  return (
    <>
      <PageHeader
        steps={steps}
        current={loading?.view || state.view}
        isAi={isAi}
        hasAdmin={state.hasAdmin}
        menuOpen={popAnchor?.name === PAGE_MENU}
        onStep={onStep}
        onSelectView={onSelectView}
        onPrefetch={prefetchView}
        onRefresh={onRefresh}
        onCopyTable={onCopyTable}
        onOpenMenu={onOpenMenu}
        onOpenSettings={onOpenSettings}
        newBuild={newBuild}
        onReload={reloadNewBuild}
      />

      {renderMainBody()}

      {!isAi && (
        <>
          <PageFooter source={state.source} ledger={state.ledger} />
          <FloatingAiDock
            open={ai.dockOpen}
            hasUnread={ai.unreadDone}
            shareVision={ai.shareVision}
            viewport={viewportCtx}
            snapshot={aiSnapshot}
            actions={ai.actions}
            prompt={ai.prompt}
            threadsCount={allThreads.length}
            onOpen={ai.openDock}
            onClose={ai.closeDock}
            onToggleVision={ai.toggleVision}
            onNewThread={ai.newThread}
            onOpenHistory={(btn) => {
              void ai.load();
              openPickerAt("aiThreads", btn);
            }}
            onExpandFull={() => {
              const tid = ai.thread?.id || null;
              ai.setDockOpen(false);
              void go({ view: "ai", coai: null, thread: tid, showPacket: null });
            }}
            onDraft={onDockDraft}
          />
        </>
      )}

      {popAnchor && (popAnchor.name === "calendar" || popAnchor.name === "vsCalendar") && (
        <CalendarPop
          anchor={popAnchor}
          state={state}
          baseline={popAnchor.name === "vsCalendar"}
          onClose={closePop}
          onGo={onGo}
        />
      )}

      {popAnchor?.name === PAGE_MENU && (
        <PageMenu
          anchor={popAnchor}
          steps={steps}
          view={loading?.view || state.view}
          isAi={isAi}
          hasAdmin={state.hasAdmin}
          onStep={onStep}
          onRefresh={onRefresh}
          onCopyTable={onCopyTable}
          onOpenSettings={onOpenSettings}
          onCompact={ai.thread?.id ? ai.actions.compact : undefined}
          canCompact={canCompact}
          onClose={closePop}
        />
      )}

      {popAnchor?.name === AI_CONTEXT_MENU && aiContext && (
        <ContextMenu
          anchor={popAnchor}
          context={aiContext}
          canCompact={canCompact}
          onCompact={ai.actions.compact}
          onClose={closePop}
        />
      )}

      {popAnchor && !["calendar", "vsCalendar", PAGE_MENU, AI_CONTEXT_MENU].includes(popAnchor.name) && (
        <PickerPop
          anchor={popAnchor}
          state={state}
          aiModel={ai.model}
          aiModels={ai.models}
          aiFacts={ai.facts}
          aiModelInUse={aiModelInUse}
          aiEffort={aiEffort}
          onPickAiEffort={ai.pickEffort}
          aiThreads={allThreads}
          activeThreadId={ai.thread?.id || ""}
          onClose={closePop}
          onGo={onGo}
          share={localUi.share}
          onShare={onChangeShare}
          onPickAiModel={ai.pickModel}
          onPickAiThread={!isAi ? (tid) => void ai.pickThread(tid) : undefined}
          onDeleteThread={(tid) => void ai.remove(tid)}
          onSwitchPicker={(nextName) => setPopAnchor((prev) => (prev ? { ...prev, name: nextName } : null))}
        />
      )}

      {copyFallback && (
        <CopyFallbackPop text={copyFallback.text} rect={copyFallback.rect} onClose={() => setCopyFallback(null)} />
      )}

      <SettingsModal
        open={settingsOpen}
        initialSettings={state.settings}
        models={state.aiMeta?.models}
        onSaved={handleSettingsSaved}
        onClose={() => setSettingsOpen(false)}
      />

      <TooltipHost />
      <ToastLayer text={toast.text} action={toast.action} />
    </>
  );
}
