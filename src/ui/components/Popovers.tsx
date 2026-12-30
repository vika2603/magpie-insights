import { useEffect, useMemo, useRef } from "react";
import { type Share, sortFitsPage } from "../../shared/analysisTable";
import type { Metric } from "../../shared/constants";
import { API_DIMS, FILTERS, METRIC_GROUPS, METRIC_NAMES, RATIO_METRICS } from "../../shared/constants";
import { filterText } from "../../shared/filters";
import { fmtTokens } from "../../shared/format";
import { t } from "../../shared/i18n";
import type { AiModelFacts, AiThreadSummary, PageState } from "../../shared/types";
import type { UrlChanges } from "../urlState";
import { SegGroup } from "./Controls";
import { FilterPicker } from "./FilterPicker";
import { dimLabel, filterParam, isFilter, useFilterSlots, valueName } from "./filterSlots";
import { type PickerItem, PickList } from "./PickList";
import { type PopAnchor, popStyle } from "./pop";

/** An AI model's window and whether it reasons, as its picker row shows them: "1M · reasoning". */
export function modelFactsText(facts: AiModelFacts | undefined): string | undefined {
  if (!facts) return undefined;
  const parts = [facts.window ? fmtTokens(facts.window) : "", facts.reasoning ? t("reasoning") : ""].filter(Boolean);
  return parts.length ? parts.join(" · ") : undefined;
}

/* ------------------------------ Searchable dropdown picker ------------------------------ */

type PickerPopProps = {
  anchor: PopAnchor;
  state: PageState;
  aiModel: string;
  aiModels?: string[];
  /** What magpie's model list says of each AI model, by id. */
  aiFacts?: Record<string, AiModelFacts>;
  /** The AI model the next message goes to, whose levels the effort picker offers. */
  aiModelInUse?: string;
  /** The reasoning effort the next message asks for; empty for the model's default. */
  aiEffort?: string;
  onPickAiEffort?: (effort: string) => void;
  aiThreads: AiThreadSummary[];
  activeThreadId: string;
  onClose: () => void;
  onGo: (changes: UrlChanges, opts?: { replace?: boolean }) => void;
  /** Analysis cells as values or shares, which the metric picker's foot switches. */
  share?: Share;
  onShare?: (share: Share) => void;
  onPickAiModel: (model: string) => void;
  onPickAiThread?: (tid: string) => void;
  onDeleteThread: (tid: string) => void;
  onSwitchPicker: (nextName: string) => void;
};

/** A filter dimension gets the multi-select picker; dimensions, metrics, models and threads pick one. */
export function PickerPop(props: PickerPopProps) {
  const { anchor, state, onClose, onGo } = props;
  const { name } = anchor;
  if (isFilter(name))
    return <FilterPicker key={name} anchor={anchor} name={name} state={state} onClose={onClose} onGo={onGo} />;
  return <ListPickerPop key={name} {...props} />;
}

function ListPickerPop({
  anchor,
  state,
  aiModel,
  aiModels,
  aiFacts,
  aiModelInUse = "",
  aiEffort = "",
  onPickAiEffort,
  aiThreads,
  activeThreadId,
  onClose,
  onGo,
  share = "value",
  onShare,
  onPickAiModel,
  onPickAiThread,
  onDeleteThread,
  onSwitchPicker,
}: PickerPopProps) {
  const name = anchor.name;
  const f = state.filter;
  const analysis = state.view === "analysis" ? state.data : undefined;
  const usage = state.view === "usage" ? state.data : undefined;
  const ai = state.view === "ai" ? state.data : undefined;
  const slots = useFilterSlots(state.view, f);

  /**
   * The sort a pick keeps, written out so that one the service dropped, which the URL may still hold, does not come
   * back: the shown sort, unless the new table has no column for it or the pick changes the columns it names.
   */
  const sortAfter = (change: { metric?: Metric; split?: boolean; newCols?: boolean }): string | null => {
    const { newCols, ...table } = change;
    if (!analysis || (newCols && /^-?(col|pct):/.test(analysis.sort))) return null;
    return sortFitsPage(analysis, table);
  };

  const spec = useMemo((): {
    placeholder: string;
    current: string;
    items: PickerItem[];
    pick: ((v: string) => UrlChanges) | null;
    /** The pick takes the place of the shown step instead of adding one. */
    replace?: boolean;
  } => {
    if (name === "rows" || name === "cols") {
      // An empty value would be dropped from the URL and bring back the default columns.
      const cur = name === "rows" ? analysis?.rowDim : analysis?.colDim || "none";
      const other = name === "rows" ? analysis?.colDim : analysis?.rowDim;
      const items: PickerItem[] = Object.entries(analysis?.dims || {})
        .filter(([id]) => id !== other && id !== "session")
        .map(([id, label]) => ({ value: id, name: String(label) }));
      if (name === "cols") items.unshift({ value: "none", name: t("Several figures") });
      return {
        placeholder: t("Search dimensions"),
        current: cur || "",
        items,
        pick: (v: string) => {
          const split = name === "cols" ? v !== "none" : Boolean(analysis?.colDim);
          const levels = (analysis?.levels ?? []).filter((x) => x !== v);
          return {
            [name]: v,
            levels: levels.join() || null,
            ...(name === "rows" || levels.length !== analysis?.levels.length ? { exp: null } : {}),
            cell: null,
            sort: sortAfter({ split, newCols: name === "cols" && v !== cur }),
          };
        },
      };
    }
    if (name.startsWith("level:") && analysis) {
      // The dimension of a level under the rows: any that is not in the table yet.
      const { levels } = analysis;
      const at = Number(name.slice("level:".length));
      const taken: string[] = [analysis.rowDim, analysis.colDim, "session", ...levels.filter((_, i) => i !== at)];
      const items: PickerItem[] = Object.entries(analysis.dims)
        .filter(([id]) => !taken.includes(id) && !["day", "week", "hour"].includes(id))
        .map(([id, label]) => ({ value: id, name: String(label) }));
      if (at < levels.length) items.unshift({ value: "none", name: t("Remove this level") });
      return {
        placeholder: t("Search dimensions"),
        current: levels[at] || "",
        items,
        pick: (v: string) => {
          const next: string[] = [...levels];
          if (v === "none") next.splice(at, 1);
          else next[at] = v;
          return { levels: next.join() || null, exp: null, cell: null };
        },
      };
    }
    if (name === "parts") {
      // A selected cell's breakdown, by any dimension but its axes.
      const items: PickerItem[] = Object.entries(analysis?.dims || {})
        .filter(([id]) => id !== analysis?.rowDim && id !== analysis?.colDim)
        .map(([id, label]) => ({ value: id, name: String(label) }));
      return {
        placeholder: t("Search dimensions"),
        current: analysis?.cell?.partDims[0] || "",
        items,
        pick: (v: string) => ({ parts: v }),
        replace: true,
      };
    }
    if (name === "trend") {
      return {
        placeholder: t("Search dimensions"),
        current: usage?.trend?.dim || "",
        items: FILTERS.filter((k) => !(API_DIMS as readonly string[]).includes(k)).map((k) => ({
          value: k,
          name: dimLabel(k),
        })),
        pick: (v: string) => ({ trend: v }),
      };
    }
    if (name === "metric") {
      return {
        placeholder: t("Search metrics"),
        current: analysis?.metric || "cost",
        items: METRIC_GROUPS.flatMap((g) =>
          g.metrics.map((id) => ({ value: id, name: t(METRIC_NAMES[id]), group: t(g.name) })),
        ),
        pick: (v: string) => ({ metric: v, sort: sortAfter({ metric: v as Metric }) }),
      };
    }
    if (name === "vs") {
      const cmp = analysis?.compare;
      return {
        placeholder: t("Search baselines"),
        current: cmp ? cmp.vs || "prev" : "",
        items: [
          { value: "prev", name: t("Previous period") },
          { value: "week", name: t("Same period last week") },
          { value: "custom", name: t("Custom range…"), sub: cmp?.vs === "custom" ? cmp.label : undefined },
        ],
        pick: (v: string) => ({ vs: v === "prev" ? null : v, vsFrom: null, vsTo: null }),
      };
    }
    if (name === "aiModel") {
      const models: string[] = aiModels?.length ? aiModels : state.aiMeta?.models || [];
      return {
        placeholder: t("Search magpie models"),
        current: aiModel || ai?.model || state.aiMeta?.model || "",
        items: models
          .filter(Boolean)
          .map((id) => ({ value: String(id), name: String(id), sub: modelFactsText(aiFacts?.[id]) })),
        pick: null,
      };
    }
    if (name === "aiEffort") {
      return {
        placeholder: t("Reasoning effort"),
        current: aiEffort,
        items: [
          { value: "", name: t("Model's default") },
          ...(aiFacts?.[aiModelInUse]?.levels || []).map((level) => ({ value: level, name: level })),
        ],
        pick: null,
      };
    }
    if (name === "aiThreads") {
      return {
        placeholder: t("Search chat history"),
        current: activeThreadId || "",
        items: aiThreads.map((x) => ({ value: x.id, name: `${x.running ? "⏳ " : ""}${x.title}`, sub: x.at || "" })),
        pick: (v: string) => ({ view: "ai", thread: v, showPacket: null }),
      };
    }
    const items: PickerItem[] = slots.more.map((k) => ({
      value: k,
      name: dimLabel(k),
      sub: filterText(filterParam(f, k), valueName(state, k)),
    }));
    return { placeholder: t("Select filter dimension"), current: "", items, pick: null };
  }, [name, state, slots, aiModel, aiModels, aiFacts, aiModelInUse, aiEffort, aiThreads, activeThreadId]);

  const commit = (value: string) => {
    if (name === "more") {
      onSwitchPicker(value);
      return;
    }
    if (name === "vs" && value === "custom") {
      onSwitchPicker("vsCalendar");
      return;
    }
    onClose();
    if (name === "aiModel") {
      onPickAiModel(value);
      return;
    }
    if (name === "aiEffort") {
      onPickAiEffort?.(value);
      return;
    }
    if (name === "aiThreads" && onPickAiThread) {
      onPickAiThread(value);
      return;
    }
    if (spec.pick) onGo(spec.pick(value), spec.replace ? { replace: true } : undefined);
  };

  // With a column split, the metric picker's foot shows cells as values or as shares of their row or column. A sort
  // by a column's cells follows: by the cells' share of the row, or by the cells, which order a column's share alike.
  const shares =
    name === "metric" && analysis?.colDim && onShare && !RATIO_METRICS.includes(analysis.metric) ? analysis : null;
  const pickShare = (next: Share) => {
    if (!shares || !onShare) return;
    onShare(next);
    const desc = shares.sort.startsWith("-");
    const by = desc ? shares.sort.slice(1) : shares.sort;
    const col = /^(col|pct):(.*)$/.exec(by);
    const moved = col ? `${next === "row" ? "pct" : "col"}:${col[2]}` : by;
    if (moved !== by) onGo({ sort: `${desc ? "-" : ""}${moved}` });
  };

  return (
    <PickList
      anchor={anchor}
      label={spec.placeholder}
      items={spec.items}
      isOn={(v) => v === spec.current}
      onPick={commit}
      onClose={onClose}
      above={name === "aiModel" || name === "aiEffort"}
      itemEnd={
        name === "aiThreads"
          ? (x) => (
              <button
                type="button"
                className="pop-del"
                title={t("Delete this conversation")}
                onClick={(e) => {
                  e.stopPropagation();
                  onClose();
                  onDeleteThread(x.value);
                }}
              >
                ×
              </button>
            )
          : undefined
      }
    >
      {shares && (
        <div className="pop-foot">
          <span>{t("Show cells as")}</span>
          <SegGroup
            items={[
              ["value", t("Values")],
              ["row", t("% of row")],
              ["col", t("% of column")],
            ]}
            current={share}
            onSelect={pickShare}
          />
        </div>
      )}
    </PickList>
  );
}

/* ------------------------------ Clipboard fallback dialog ------------------------------ */

export function CopyFallbackPop({ text, rect, onClose }: { text: string; rect: DOMRect; onClose: () => void }) {
  const ref = useRef<HTMLTextAreaElement | null>(null);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, [text]);

  return (
    <div
      className="pop"
      style={popStyle(rect, 520)}
      onMouseDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          onClose();
        }
      }}
    >
      <div className="hint">
        {t("The browser does not allow this plugin page to write to the clipboard. Select all content below and copy.")}
      </div>
      <textarea ref={ref} className="export" readOnly value={text} />
    </div>
  );
}
