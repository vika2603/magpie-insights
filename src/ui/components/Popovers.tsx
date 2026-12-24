import type React from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { accountName } from "../../shared/accountNames";
import { rowsMatched, type Share, sortFits } from "../../shared/analysisTable";
import type { Metric } from "../../shared/constants";
import { API_DIMS, FILTERS, METRIC_GROUPS, METRIC_NAMES, RATIO_METRICS } from "../../shared/constants";
import { filterText, formatFilterValue, optionsOf, parseFilterValue } from "../../shared/filters";
import { fmtTokens } from "../../shared/format";
import { t } from "../../shared/i18n";
import type { AiModelFacts, AiThreadSummary, PageState } from "../../shared/types";
import type { UrlChanges } from "../urlState";
import { SegGroup } from "./Controls";
import { dimLabel, filterParam, isFilter, useFilterSlots, valueName } from "./filterSlots";
import { CheckIcon, SearchIcon } from "./Icons";
import { imeKey, isTouch } from "./Primitives";
import "../styles/filter-picker.css";

export interface PopAnchor {
  name: string;
  rect: DOMRect;
  width?: number;
  preferAbove?: boolean;
}

export interface PickerItem {
  value: string;
  name: string;
  sub?: string;
  /** Another name the search finds the item by, shown in its tooltip: an account's own name beside its alias. */
  also?: string;
  /** The heading the item is listed under. */
  group?: string;
}

/** An AI model's window and whether it reasons, as its picker row shows them: "1M · reasoning". */
export function modelFactsText(facts: AiModelFacts | undefined): string | undefined {
  if (!facts) return undefined;
  const parts = [facts.window ? fmtTokens(facts.window) : "", facts.reasoning ? t("reasoning") : ""].filter(Boolean);
  return parts.length ? parts.join(" · ") : undefined;
}

/** Focuses the search box of a picker that just opened, except on touch screens where it raises a keyboard. */
function focusSearch(input: HTMLInputElement | null): void {
  const coarse = isTouch() || window.innerWidth <= 680;
  if (coarse) return;
  try {
    input?.focus({ preventScroll: true });
  } catch {
    input?.focus();
  }
}

/**
 * Tab and Shift+Tab go round the controls of an open dialog or picker, so focus never sits behind it on the
 * page. From anywhere else, Tab goes to its first control and Shift+Tab to its last.
 */
export function keepTabInside(box: HTMLElement, e: { key: string; shiftKey: boolean; preventDefault(): void }): void {
  if (e.key !== "Tab") return;
  const stops = [...box.querySelectorAll<HTMLElement>("button, input, select, textarea, a[href], [tabindex]")].filter(
    (x) => x.tabIndex >= 0 && !x.matches(":disabled") && x.getClientRects().length > 0,
  );
  if (!stops.length) return;
  const at = stops.indexOf(document.activeElement as HTMLElement);
  if (e.shiftKey ? at <= 0 : at === -1 || at === stops.length - 1) {
    e.preventDefault();
    stops[e.shiftKey ? stops.length - 1 : 0].focus();
  }
}

/** The items whose name or note holds `query`, in any case. */
export function matchItems<T extends { name: string; sub?: string; also?: string }>(items: T[], query: string): T[] {
  const q = query.trim().toLowerCase();
  return q ? items.filter((x) => [x.name, x.sub, x.also].some((v) => (v || "").toLowerCase().includes(q))) : items;
}

/**
 * The active row of a picker's list of `count` rows, which ArrowDown and ArrowUp move and keep in view.
 * `listRef` goes on the list, whose rows carry their index as `data-i`.
 */
export function useActiveRow(count: number, initial: number) {
  const [active, setActive] = useState(initial);
  const listRef = useRef<HTMLUListElement | null>(null);
  /** Moves the row on an arrow key; false for any other key. */
  const onArrow = (e: React.KeyboardEvent): boolean => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return false;
    e.preventDefault();
    const next = e.key === "ArrowDown" ? Math.min(count - 1, active + 1) : Math.max(0, active - 1);
    setActive(next);
    listRef.current?.querySelector(`li[data-i="${next}"]`)?.scrollIntoView({ block: "nearest" });
    return true;
  };
  return { active, setActive, listRef, onArrow };
}

export function popStyle(rect: DOMRect, width: number, preferAbove = false): React.CSSProperties {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const w = Math.min(width, Math.max(220, vw - 16));
  const left = Math.max(8, Math.min(rect.left, vw - w - 8));
  const below = Math.max(0, vh - rect.bottom - 16);
  const above = Math.max(0, rect.top - 16);
  const ox = rect.left + rect.width / 2 - left;
  if (preferAbove || (below < 220 && above > below)) {
    return {
      width: w,
      left,
      bottom: Math.max(8, vh - rect.top + 6),
      maxHeight: Math.max(140, Math.min(340, above)),
      ["--ox" as string]: `${ox}px`,
    };
  }
  return {
    width: w,
    left,
    top: Math.max(8, rect.bottom + 6),
    maxHeight: Math.max(140, Math.min(360, below)),
    ["--ox" as string]: `${ox}px`,
  };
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
  const { anchor } = props;
  if (isFilter(anchor.name)) {
    return (
      <FilterPickerPop
        key={anchor.name}
        anchor={anchor}
        state={props.state}
        onClose={props.onClose}
        onGo={props.onGo}
      />
    );
  }
  return <ListPickerPop {...props} />;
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
    const sort = analysis?.sort || "";
    if (!analysis || !sort || (change.newCols && /^-?(col|pct):/.test(sort))) return null;
    const table = {
      metric: change.metric ?? analysis.metric,
      split: change.split ?? Boolean(analysis.colDim),
      compare: Boolean(analysis.compare),
      rowsMatched: rowsMatched(analysis),
    };
    return sortFits(sort, table) ? sort : null;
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
      if (name === "cols") items.unshift({ value: "none", name: t("No split") });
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
      sub: filterText(filterParam(f, k), valueName(state.lists, k)),
    }));
    return { placeholder: t("Select filter dimension"), current: "", items, pick: null };
  }, [name, state, slots, aiModel, aiModels, aiFacts, aiModelInUse, aiEffort, aiThreads, activeThreadId]);

  const [query, setQuery] = useState("");
  const shown = useMemo(() => matchItems(spec.items, query), [query, spec.items]);
  const currentIndex = Math.max(
    0,
    spec.items.findIndex((x) => x.value === spec.current),
  );
  const { active, setActive, listRef, onArrow } = useActiveRow(shown.length, currentIndex);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setQuery("");
    setActive(currentIndex);
    focusSearch(inputRef.current);
    // The current item a third down the list, with the items after it in its group in view; the page stays put.
    const list = listRef.current;
    const item = list?.querySelector(`li[data-i="${currentIndex}"]`);
    if (list && item)
      list.scrollTop += item.getBoundingClientRect().top - list.getBoundingClientRect().top - list.clientHeight / 3;
  }, [name]);

  const commit = (idx: number) => {
    const item = shown[idx];
    if (!item) return;
    if (name === "more") {
      onSwitchPicker(item.value);
      return;
    }
    if (name === "vs" && item.value === "custom") {
      onSwitchPicker("vsCalendar");
      return;
    }
    onClose();
    if (name === "aiModel") {
      onPickAiModel(item.value);
      return;
    }
    if (name === "aiEffort") {
      onPickAiEffort?.(item.value);
      return;
    }
    if (name === "aiThreads" && onPickAiThread) {
      onPickAiThread(item.value);
      return;
    }
    if (spec.pick) onGo(spec.pick(item.value), spec.replace ? { replace: true } : undefined);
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

  const width = name === "model" || name === "account" || name === "aiModel" || name === "aiThreads" ? 360 : 300;
  const style = popStyle(anchor.rect, width, name === "aiModel" || name === "aiEffort");

  return (
    <div
      className="pop"
      style={style}
      role="dialog"
      aria-label={spec.placeholder}
      onMouseDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => keepTabInside(e.currentTarget, e)}
    >
      <div className="search">
        <SearchIcon />
        <input
          ref={inputRef}
          placeholder={spec.placeholder}
          autoComplete="off"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
          }}
          onKeyDown={(e) => {
            if (imeKey(e.nativeEvent) || onArrow(e)) return;
            if (e.key === "Escape") {
              e.preventDefault();
              onClose();
            } else if (e.key === "Enter") {
              e.preventDefault();
              commit(active);
            }
          }}
        />
      </div>
      <ul className="opts" role="listbox" ref={listRef}>
        {shown.length === 0 ? (
          <li className="empty">{t("No matches")}</li>
        ) : (
          shown.flatMap((x, i) => [
            ...(x.group && x.group !== shown[i - 1]?.group
              ? [
                  <li key={`group|${x.group}`} className="pop-group" role="presentation">
                    {x.group}
                  </li>,
                ]
              : []),
            <li
              key={`${x.value}|${i}`}
              role="option"
              aria-selected={x.value === spec.current}
              data-i={i}
              className={i === active ? "sel" : ""}
              onMouseEnter={() => setActive(i)}
              onClick={() => commit(i)}
            >
              <span className="check">{x.value === spec.current && <CheckIcon />}</span>
              <span className="name">{x.name}</span>
              {x.sub && <span className="n">{x.sub}</span>}
              {name === "aiThreads" && (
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
              )}
            </li>,
          ])
        )}
      </ul>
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
    </div>
  );
}

/* ------------------------------ Filter picker ------------------------------ */

/**
 * Values of one filter dimension: any number of them, either the only ones shown or the ones left
 * out. Choices are staged and take effect on Apply, since a new page closes the picker.
 */
function FilterPickerPop({
  anchor,
  state,
  onClose,
  onGo,
}: {
  anchor: PopAnchor;
  state: PageState;
  onClose: () => void;
  onGo: (changes: UrlChanges) => void;
}) {
  const name = anchor.name;
  const lists = state.lists;
  const current = filterParam(state.filter, name);
  const initial = useMemo(() => parseFilterValue(current), [current]);
  const [picked, setPicked] = useState<string[]>(() => initial?.values || []);
  const [exclude, setExclude] = useState(Boolean(initial?.exclude));
  const [query, setQuery] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);

  // Values in the filter but not among the options (older than the lists' 90 days, or typed into the
  // URL) are listed first so that they can be taken out. An account is listed by its alias and found
  // by its own name too.
  const names = state.names;
  const items = useMemo((): PickerItem[] => {
    const named = (x: PickerItem): PickerItem => {
      const shown = name === "account" ? accountName(names, x.value, x.name, Boolean(x.sub)) : x.name;
      return shown === x.name ? x : { ...x, name: shown, also: x.name };
    };
    const listed: PickerItem[] = optionsOf(lists, name).map((x) =>
      named({ value: x.id, name: x.name, sub: x.extra || "" }),
    );
    const known = new Set(listed.map((x) => x.value));
    const nameOf = valueName(lists, name);
    // Not listed, an account has no name but its id.
    const extra = (initial?.values || [])
      .filter((v) => !known.has(v))
      .map((v) => named({ value: v, name: name === "account" ? v : nameOf(v) }));
    return [...extra, ...listed];
  }, [lists, name, initial, names]);

  const shown = useMemo(() => matchItems(items, query), [query, items]);
  const { active, setActive, listRef, onArrow } = useActiveRow(shown.length, 0);

  useEffect(() => focusSearch(inputRef.current), []);

  const toggle = (value: string) =>
    setPicked((prev) => (prev.includes(value) ? prev.filter((x) => x !== value) : [...prev, value]));
  const apply = () => {
    const next = formatFilterValue(picked, exclude);
    onClose();
    if (next !== current) onGo({ [name]: next || null, open: null, cell: null, group: null });
  };

  const dim = dimLabel(name);
  let count = t("All {dim}", { dim });
  if (picked.length) {
    count = exclude ? t("{n} left out", { n: picked.length }) : t("{n} selected", { n: picked.length });
  }
  const listId = `fp-list-${name}`;
  const optionId = (i: number) => `fp-opt-${name}-${i}`;
  const width = name === "model" || name === "account" || name === "upstreamKey" ? 360 : 320;

  return (
    <div
      className={`pop filter-pop${exclude ? " is-exclude" : ""}`}
      style={popStyle(anchor.rect, width, false)}
      role="dialog"
      aria-label={t("Filter by {dim}", { dim })}
      onMouseDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => keepTabInside(e.currentTarget, e)}
    >
      <div className="search">
        <SearchIcon />
        <input
          ref={inputRef}
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={shown.length ? optionId(active) : undefined}
          aria-label={t("Search {dim}", { dim })}
          placeholder={t("Search {dim}", { dim })}
          autoComplete="off"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
          }}
          onKeyDown={(e) => {
            if (imeKey(e.nativeEvent) || onArrow(e)) return;
            if (e.key === "Escape") {
              e.preventDefault();
              onClose();
            } else if (e.key === "Enter") {
              e.preventDefault();
              if (e.ctrlKey || e.metaKey) apply();
              else if (shown[active]) toggle(shown[active].value);
            }
          }}
        />
      </div>
      <div className="fp-mode">
        <SegGroup
          items={[
            ["in", t("Only selected")],
            ["out", t("All except selected")],
          ]}
          current={exclude ? "out" : "in"}
          onSelect={(id) => setExclude(id === "out")}
        />
      </div>
      <ul className="opts" role="listbox" id={listId} aria-multiselectable="true" ref={listRef}>
        {shown.length === 0 ? (
          <li className="empty">{t("No matches")}</li>
        ) : (
          shown.map((x, i) => {
            const on = picked.includes(x.value);
            return (
              <li
                key={x.value}
                id={optionId(i)}
                role="option"
                aria-selected={on}
                data-i={i}
                className={`${i === active ? "sel" : ""}${on ? " on" : ""}`}
                onMouseEnter={() => setActive(i)}
                onClick={() => toggle(x.value)}
              >
                <span className="check fp-box">{on && <CheckIcon />}</span>
                <span className="name" title={x.also ? `${x.name} · ${x.also}` : undefined}>
                  {x.name}
                </span>
                {x.sub && <span className="n">{x.sub}</span>}
              </li>
            );
          })
        )}
      </ul>
      <div className="fp-foot">
        <span className="fp-count">{count}</span>
        <button type="button" className="text" disabled={!picked.length} onClick={() => setPicked([])}>
          {t("Clear")}
        </button>
        <button
          type="button"
          className="fp-apply"
          title={t("Or press Ctrl+Enter (⌘+Enter) in the search box")}
          onClick={apply}
        >
          {t("Apply")}
        </button>
      </div>
    </div>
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
      style={popStyle(rect, 520, false)}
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
