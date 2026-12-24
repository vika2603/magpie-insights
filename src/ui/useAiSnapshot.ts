import { type RefObject, useMemo } from "react";
import type { Share } from "../shared/analysisTable";
import { FILTERS } from "../shared/constants";
import { filterCondition } from "../shared/filters";
import { t } from "../shared/i18n";
import type { PageState } from "../shared/types";
import { buildViewportContext, viewportLabel } from "../shared/viewport";
import { contextMeter } from "./aiMeter";
import { valueName } from "./components/filterSlots";
import { DIM_NAMES } from "./constants";
import { fmtRangeName } from "./format";
import type { AiBridgeSnapshot } from "./types";
import type { useAiController } from "./useAiController";

/** The levels of a model whose listing names none, kept as one array so the AI snapshot stays the same. */
const NO_LEVELS: string[] = [];

interface AiSnapshotDeps {
  state: PageState;
  ai: ReturnType<typeof useAiController>;
  queryRef: RefObject<URLSearchParams>;
  share: Share;
}

/** What the AI composers show, the AI page's and the dock's, and what the dock sends of the page it sits on. */
export function useAiSnapshot({ state, ai, queryRef, share }: AiSnapshotDeps) {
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
  const autoCompact = state.settings?.autoCompact !== false;
  const aiContext = useMemo(
    () => contextMeter(ai.thread, aiModelInUse, ai.facts, autoCompact),
    [ai.thread, aiModelInUse, ai.facts, autoCompact],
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
      draft: ai.draft,
      busyActionId: ai.busyActionId,
      scrollForceSeq: ai.scrollForceSeq,
      canAttach: ai.canAttach,
      readsImages: ai.imageModels.includes(aiModelInUse),
      imageModel: ai.imageModel,
      effort: aiEffort,
      levels: aiLevels,
      context: aiContext,
      storage: ai.storage,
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
      ai.draft,
      ai.busyActionId,
      ai.scrollForceSeq,
      ai.canAttach,
      ai.imageModels,
      ai.imageModel,
      aiEffort,
      aiLevels,
      aiContext,
      ai.storage,
    ],
  );

  // The full snapshot is built only while the dock shows it; it is built again when a question is sent.
  const viewportCtx = useMemo(
    () => (ai.dockOpen ? buildViewportContext({ ...state, share: share, threads: ai.threads }) : viewportLabel(state)),
    [ai.dockOpen, state, share, ai.threads],
  );

  return { aiData, aiModelInUse, aiEffort, aiContext, aiSnapshot, viewportCtx };
}
