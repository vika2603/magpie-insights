import { type Dispatch, type SetStateAction, useCallback } from "react";
import type { Share } from "../shared/analysisTable";
import { type KeySort, type LocalUi, localUiChanges, type TrendMetric } from "./urlState";
import type { usePageNav } from "./usePageNav";

type Nav = ReturnType<typeof usePageNav>;

interface LocalUiDeps extends Pick<Nav, "setUiParam" | "go" | "queryRef"> {
  localUi: LocalUi;
  setLocalUi: Dispatch<SetStateAction<LocalUi>>;
}

/** The changes to the controls that only sort or show data the page has, which the views call. */
export function useLocalUiActions({ localUi, setLocalUi, setUiParam, go, queryRef }: LocalUiDeps) {
  /** Changes controls that only sort or show data the page has: their state, and the URL, which go() reads. */
  const updateLocalUi = useCallback(
    (patch: Partial<LocalUi>) => {
      setLocalUi((prev) => ({ ...prev, ...patch }));
      for (const [k, v] of Object.entries(localUiChanges(patch))) setUiParam(k, v ? String(v) : "");
    },
    [setUiParam],
  );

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

  return { updateLocalUi, onChangeShare, onChangeTrend, onChangeKeySort };
}
