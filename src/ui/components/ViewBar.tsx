import type { ReactNode } from "react";
import { FILTERS, PERIODS } from "../../shared/constants";
import { filterText, filterValueName, parseFilterValue } from "../../shared/filters";
import { t } from "../../shared/i18n";
import type { FilterState, PageState } from "../../shared/types";
import { accountTip } from "../accountNames";
import { fmtRangeName, tonightStart } from "../format";
import type { UrlChanges } from "../urlState";
import { SegGroup } from "./Controls";
import { dimLabel, filterParam, useFilterSlots, valueName } from "./filterSlots";
import { ArrowIcon, CalendarIcon, ChevronIcon } from "./Icons";

export function ViewBar({
  view,
  state,
  filter,
  hasPrevRange,
  hideRange = false,
  rangeLast = false,
  openPicker = "",
  end,
  onGo,
  onOpenPicker,
  onRangeBack,
}: {
  view: string;
  state: PageState;
  /** The range and filters to show: those of a view being loaded, else the page's. */
  filter: FilterState | undefined;
  hasPrevRange: boolean;
  hideRange?: boolean;
  /** Puts the range after the filters, named for the figures it sets, in a view that shows how things are now. */
  rangeLast?: boolean;
  /** The name of the picker open over the page, for its button's aria-expanded. */
  openPicker?: string;
  /** What the bar ends with. */
  end?: ReactNode;
  onGo: (changes: UrlChanges) => void;
  onOpenPicker: (name: string, btn: HTMLElement) => void;
  onRangeBack: () => void;
}) {
  const f = filter;
  const own = useFilterSlots(view, f);
  const nameOf = (name: string) => filterText(filterParam(f, name), valueName(state, name));
  // Accounts show by alias; the tooltip also gives each one's own name.
  const tipOf = (name: string): string | undefined => {
    if (name !== "account") return undefined;
    const own = filterValueName(state.lists, name, null);
    return filterText(filterParam(f, name), (id) => accountTip(id, own(id)), Number.POSITIVE_INFINITY);
  };
  const rest = FILTERS.filter((k) => !own.pick.includes(k));
  const filtered = FILTERS.some((k) => f?.[k]);
  const custom = f?.range === "custom" || f?.range === "hours";
  const customName = custom ? fmtRangeName(f) : t("Custom");

  const range = (
    <>
      <SegGroup
        items={PERIODS.map(([id, label]): [string, string, undefined, string?] => [
          id,
          t(label),
          undefined,
          id === "tonight" ? tonightStart() : undefined,
        ])}
        current={custom ? "" : f?.range || "today"}
        onSelect={(id) =>
          onGo({
            period: id,
            day: null,
            from: null,
            to: null,
            fromAt: null,
            toAt: null,
            hours: null,
            group: null,
            page: null,
          })
        }
      >
        <button
          type="button"
          className={`opt range-opt${custom ? " on" : ""}`}
          aria-pressed={custom}
          aria-haspopup="dialog"
          aria-expanded={openPicker === "calendar"}
          aria-label={customName}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => onOpenPicker("calendar", e.currentTarget)}
        >
          <CalendarIcon />
          <span>{customName}</span>
        </button>
      </SegGroup>
      {hasPrevRange && (
        <button type="button" className="filter-btn is-action" onClick={onRangeBack}>
          <ArrowIcon dir="left" />
          {t("Back to previous range")}
        </button>
      )}
    </>
  );

  return (
    <div className="usage-head view-bar">
      {!hideRange && !rangeLast && (
        <>
          {range}
          {(own.pick.length > 0 || own.more.length > 0) && <i className="sep" />}
        </>
      )}
      <div className="filter-row">
        {own.pick.map((name) => {
          const active = Boolean(filterParam(f, name));
          const excluded = Boolean(parseFilterValue(filterParam(f, name))?.exclude);
          return (
            <span key={name} className="filter-group">
              <button
                type="button"
                className={`filter-btn${active ? " on" : ""}${excluded ? " is-exclude" : ""}`}
                data-filter={name}
                aria-haspopup="dialog"
                aria-expanded={openPicker === name}
                onMouseDown={(e) => e.stopPropagation()}
                onClick={(e) => onOpenPicker(name, e.currentTarget)}
              >
                {active ? (
                  <>
                    <span className="filter-k">{dimLabel(name)}</span>
                    <span title={tipOf(name)}>{nameOf(name)}</span>
                  </>
                ) : (
                  <>
                    {dimLabel(name)}
                    <ChevronIcon />
                  </>
                )}
              </button>
              {/* Over the filter button's end, but beside it in the tab order rather than inside it. */}
              {active && (
                <button
                  type="button"
                  className="filter-clear-x"
                  aria-label={t("Clear {dim} filter", { dim: dimLabel(name) })}
                  title={t("Clear {dim} filter", { dim: dimLabel(name) })}
                  onClick={() => onGo({ [name]: null })}
                >
                  ×
                </button>
              )}
            </span>
          );
        })}
        {rest.map((name) =>
          filterParam(f, name) ? (
            <span key={name} className="chip" title={tipOf(name)}>
              {t("{dim}: {value}", { dim: dimLabel(name), value: nameOf(name) })}
              <button
                type="button"
                className="x"
                title={t("Remove this filter")}
                onClick={() => onGo({ [name]: null })}
              >
                ×
              </button>
            </span>
          ) : null,
        )}
        {own.more.length > 0 && (
          <button
            type="button"
            className="filter-btn"
            aria-haspopup="dialog"
            aria-expanded={openPicker === "more"}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => onOpenPicker("more", e.currentTarget)}
          >
            {t("More")}
            <ChevronIcon />
          </button>
        )}
        {filtered && (
          <button
            type="button"
            className="filter-btn is-action"
            style={{ color: "var(--red-ink)" }}
            onClick={() =>
              onGo({
                ...Object.fromEntries(FILTERS.map((x) => [x, null])),
                open: null,
                cell: null,
                group: null,
              })
            }
          >
            {t("Reset")}
          </button>
        )}
      </div>
      {!hideRange && rangeLast && (
        <div className="range-last" title={t("Rows show the state now; the range sets the In range figures")}>
          <span className="faint">{t("Usage period")}</span>
          {range}
        </div>
      )}
      {end}
    </div>
  );
}
