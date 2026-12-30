import { useCallback, useMemo, useRef, useState } from "react";
import { FILTERS } from "../shared/constants";
import { buildViewportContext } from "../shared/viewport";
import { AiPage } from "./AiPage";
import { useFileDropGuard } from "./components/AiAttach";
import { ContextMenu } from "./components/AiContext";
import { CalendarPop } from "./components/CalendarPop";
import { FloatingAiDock } from "./components/FloatingAiDock";
import { isFilter } from "./components/filterSlots";
import { CopyText } from "./components/MarkdownView";
import { PAGE_MENU, PageFooter, PageHeader, PageMenu } from "./components/PageChrome";
import { CopyFallbackPop, PickerPop } from "./components/Popovers";
import { ToastLayer } from "./components/Primitives";
import { ReportCardModal } from "./components/ReportCardModal";
import { SettingsModal } from "./components/SettingsModal";
import { RANGE_PARAMS } from "./constants";
import { hourFilter } from "./format";
import { hideTip, TooltipHost } from "./tooltip";
import { linkChanges, readLocalUi, requestedFilter, scopeParams, type UrlChanges } from "./urlState";
import { useAiController } from "./useAiController";
import { useAiSide } from "./useAiSide";
import { useAiSnapshot } from "./useAiSnapshot";
import { useCopyActions, useExportedTable } from "./useCopyActions";
import { useFetchMode } from "./useFetchMode";
import { useHostEvents } from "./useHostEvents";
import { useLocalUiActions } from "./useLocalUiActions";
import { useMagpieSlow } from "./useMagpieSlow";
import { usePageNav } from "./usePageNav";
import { usePopovers } from "./usePopovers";
import { useSettingsModal } from "./useSettingsModal";
import { useShortcuts } from "./useShortcuts";
import { useToast } from "./useToast";
import { ViewStage } from "./ViewStage";

/** The popover of the AI composer's context meter. */
const AI_CONTEXT_MENU = "aiContext";

export function App() {
  const [localUi, setLocalUi] = useState(() => readLocalUi(new URLSearchParams(window.location.search)));
  const { popAnchor, setPopAnchor, copyFallback, setCopyFallback, openPickerAt, closePop } = usePopovers();
  const { toast, showToast } = useToast();

  const aiRef = useRef<ReturnType<typeof useAiController> | null>(null);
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
    showMore,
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
      // leaves it open under the reader's finger, and a filter's menu stays while its picks change the page; any other
      // pop-up shows what the answer replaces.
      setPopAnchor((prev) => (prev && (isFilter(prev.name) || (sameStep && prev.name === PAGE_MENU)) ? prev : null));
      setCopyFallback(null);
      hideTip();
      aiRef.current?.syncFromPage(next, q);
    },
    toast: showToast,
    aiBusy: () => Boolean(aiRef.current?.running || aiRef.current?.draft.held()),
  });
  const goRef = useRef(go);
  goRef.current = go;

  const { settingsOpen, setSettingsOpen, onOpenSettings, handleSettingsSaved } = useSettingsModal({
    stateRef,
    setState,
    go,
    onNewAddress: useCallback(() => aiRef.current?.clearThread(), []),
  });

  const [cardOpen, setCardOpen] = useState(false);
  const openCard = useCallback(() => setCardOpen(true), []);
  // The card's figures come by fetch only.
  const onOpenCard = useFetchMode() ? openCard : undefined;

  const { copyText, copyAiPacket, copyChat, copyTable } = useCopyActions({
    stateRef,
    queryRef,
    navigate,
    hrefFor,
    showToast,
    setPopAnchor,
    setCopyFallback,
    aiRef,
  });

  const ai = useAiController(state, queryRef.current, {
    view: state.view,
    hrefFor,
    navigate: (href, newStep = false) => navigate(href, stateRef.current.view, newStep),
    setUiParam,
    toast: showToast,
    openThread: (id) => void goRef.current({ view: "ai", thread: id, showPacket: null }),
    openView: (link) => void goRef.current(linkChanges(link, queryRef.current)),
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

  /* ------------------------------ Effects and global events ------------------------------ */

  useExportedTable({ stateRef, setUiParam, showToast, setCopyFallback });

  useHostEvents({ view: state.view, queryRef, stateRef, syncIfStale, goRef, setPopAnchor, setCopyFallback });

  /* ------------------------------ Stable view callbacks ------------------------------ */

  const onGo = useCallback((c: UrlChanges, opts?: { replace?: boolean }) => void go(c, opts), [go]);

  const onAskAi = useCallback((p: string) => void ai.askAbout(p), [ai.askAbout]);
  const onFillAi = useCallback((p: string) => ai.fillPrompt(p), [ai.fillPrompt]);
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

  const { updateLocalUi, onChangeShare, onChangeTrend, onChangeKeySort } = useLocalUiActions({
    localUi,
    setLocalUi,
    setUiParam,
    go,
    queryRef,
  });
  useFileDropGuard();
  useShortcuts({
    view: () => stateRef.current.view,
    query: () => queryRef.current,
    modal: settingsOpen || cardOpen,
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

  /* ------------------------------ AI ------------------------------ */

  const isAi = state.view === "ai";

  const { aiData, aiModelInUse, aiEffort, aiContext, aiSnapshot, viewportCtx } = useAiSnapshot({
    state,
    ai,
    queryRef,
    share: localUi.share,
  });

  const side = useAiSide({
    ai,
    aiRef,
    pageThreads: aiData ? state.aiMeta?.threads : undefined,
    isAi,
    sideFolded: localUi.sideFolded,
    updateLocalUi,
    go,
  });
  // A chat of two exchanges or more has an earlier conversation to compact; the service says when it has none.
  const canCompact = !ai.running && (ai.thread?.items.filter((x) => x.role === "user").length ?? 0) >= 2;

  // While a view loads, its filter bar and the notice below it show the range and filters asked for; a failed
  // load clears `loading`, and they show the page's own again.
  const loadingSearch = loading?.search;
  const pendingFilter = useMemo(
    () => (loadingSearch ? requestedFilter(new URLSearchParams(loadingSearch)) : null),
    [loadingSearch],
  );
  const shownFilter = pendingFilter || state.filter;

  const magpieSlow = useMagpieSlow(state, refreshShown, queryRef);

  return (
    <CopyText value={copyText}>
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
        onOpenCard={onOpenCard}
        newBuild={newBuild}
        onReload={reloadNewBuild}
      />

      <ViewStage
        state={state}
        loading={loading}
        stageRef={stageRef}
        shownFilter={shownFilter}
        hasPrevRange={Boolean(prevRange)}
        openPicker={popAnchor?.name}
        localUi={localUi}
        threads={ai.threads}
        magpieSlow={magpieSlow}
        aiPage={
          <AiPage
            side={side}
            thread={ai.thread}
            aiSnapshot={aiSnapshot}
            actions={ai.actions}
            copyChat={copyChat}
            copyAiPacket={copyAiPacket}
          />
        }
        callbacks={{
          onGo,
          openPickerAt,
          handleRangeBack,
          updateLocalUi,
          onAskAi,
          onFillAi,
          copyText,
          onOpenSettings,
          onRefresh,
          refreshShown,
          showMore,
          onNotice: showToast,
          onCopyTable,
          onChangeShare,
          onChangeTrend,
          onChangeKeySort,
          handleDrillTime,
        }}
      />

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
            prompts={ai.prompts}
            threadsCount={side.allThreads.length}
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
          onOpenCard={onOpenCard}
          onCompact={ai.thread?.id ? ai.actions.compact : undefined}
          canCompact={canCompact}
          onClose={closePop}
        />
      )}

      {popAnchor?.name === AI_CONTEXT_MENU && aiContext && (
        <ContextMenu
          anchor={popAnchor}
          context={aiContext}
          chat={ai.thread?.id || ""}
          canCompact={canCompact}
          onCompact={ai.actions.compact}
          onSession={(sid) => onGo({ view: "requests", mode: "sessions", sid, st: null })}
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
          aiThreads={side.allThreads}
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

      {cardOpen && <ReportCardModal onClose={() => setCardOpen(false)} />}

      <TooltipHost />
      <ToastLayer text={toast.text} action={toast.action} />
    </CopyText>
  );
}
