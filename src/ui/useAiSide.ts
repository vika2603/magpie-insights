import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { t } from "../shared/i18n";
import type { AiThreadSummary } from "../shared/types";
import { useSideDrawer } from "./components/AiSidebar";
import type { LocalUi } from "./urlState";
import type { useAiController } from "./useAiController";
import type { usePageNav } from "./usePageNav";

interface AiSideDeps {
  ai: ReturnType<typeof useAiController>;
  aiRef: RefObject<ReturnType<typeof useAiController> | null>;
  /** The AI page's threads as the page's answer lists them, while the AI view shows. */
  pageThreads: AiThreadSummary[] | undefined;
  isAi: boolean;
  sideFolded: boolean;
  updateLocalUi(patch: Partial<LocalUi>): void;
  go: ReturnType<typeof usePageNav>["go"];
}

/** The AI conversations: every thread the page lists, and the AI page's conversation list and its toggle. */
export function useAiSide({ ai, aiRef, pageThreads, isAi, sideFolded, updateLocalUi, go }: AiSideDeps) {
  // On the AI view, while a turn streams in, the controller does not take a new page's threads; until it has some,
  // the page's show. A data view's held AI meta can still list threads deleted since, so it shows only the controller's.
  const allThreads = useMemo(
    () => (ai.threads.length ? ai.threads : (pageThreads || []).filter((x) => !ai.gone.includes(x.id))),
    [ai.threads, ai.gone, pageThreads],
  );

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
  const sideShown = sideDrawer ? drawerOpen : !sideFolded;
  const sideToggleRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (!sideDrawer || !isAi) setDrawerOpen(false);
  }, [sideDrawer, isAi]);
  const onSideToggle = useCallback(() => {
    if (sideDrawer) setDrawerOpen(true);
    else updateLocalUi({ sideFolded: !sideFolded });
  }, [sideDrawer, sideFolded, updateLocalUi]);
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

  return {
    allThreads,
    sideThreads,
    sideDrawer,
    sideShown,
    sideToggleRef,
    onSideToggle,
    closeDrawer,
    onSidePick,
    onSideNew,
    onSideDelete,
  };
}
