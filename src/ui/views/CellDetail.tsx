import { useState } from "react";
import type { Metric } from "../../shared/constants";
import { EFFICIENCY } from "../../shared/constants";
import { t } from "../../shared/i18n";
import type { Stat } from "../../shared/types";
import type { AnalysisCell, AnalysisData } from "../../shared/views";
import { dimName, dimTip } from "../accountNames";
import { rowFilter, shortName } from "../analysisCells";
import { type BarStackBucket, BarStackChart } from "../components/Charts";
import { ArrowIcon, ChevronIcon, CloseIcon, ExpandCaret, MoreIcon } from "../components/Icons";
import { MenuItem, MenuPop } from "../components/Menu";
import type { HideTipFn, ShowTipFn } from "../components/Primitives";
import { MONO_DIMS } from "../constants";
import { filterOf, fmtCount, fmtMetric, fmtMoney, fmtMs, fmtShort, warns } from "../format";
import type { UrlChanges } from "../urlState";

/** The series a cell's trend draws for each metric; a ratio or a part of the tokens draws cost or tokens. */
const CHART_METRIC: Partial<Record<Metric, string>> = {
  calls: "calls",
  errors: "errors",
  rejected: "rejected",
  tokens: "tokens",
  input: "tokens",
  output: "tokens",
  cacheRead: "tokens",
  cacheWrite: "tokens",
  reasoning: "tokens",
};
/** The figures a cell's details always show; ▸ More adds the rest of EFFICIENCY and the cost per 1M tokens. */
const FIGURES: readonly Metric[] = ["cost", "calls", "hitRate", "errors"];
const MORE_FIGURES: readonly Metric[] = [
  ...EFFICIENCY.map(([k]) => k as Metric).filter((k) => !FIGURES.includes(k) && k !== "p95Ttft"),
  "costPerMTok",
];

/**
 * The open row's or cell's details, one row under it as tall from the pick until its figures arrive: four figures
 * with the rest behind ▸ More, its trend over its own span, and its breakdown by one dimension.
 */
export function CellDetail({
  d,
  cell: c,
  rowName,
  colName,
  prev,
  deltaText,
  phone,
  totalCost,
  onGo,
  onClose,
  onOpenPicker,
  onShowTip,
  onHideTip,
}: {
  d: AnalysisData;
  cell: AnalysisCell | undefined;
  rowName: string;
  colName: string;
  prev: number | null;
  deltaText: (cur: unknown, prev: number | null) => string;
  phone: boolean;
  totalCost: number;
  onGo: (changes: UrlChanges, opts?: { replace?: boolean }) => void;
  onClose: () => void;
  onOpenPicker: (name: string, btn: HTMLElement) => void;
  onShowTip: ShowTipFn;
  onHideTip: HideTipFn;
}) {
  const [more, setMore] = useState(false);
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  const m = d.metric;
  const title = `${rowName}${colName ? ` · ${colName}` : ""}`;
  const fr = c ? rowFilter(d, c.row) : null;
  const fc = c && d.colDim && c.col ? filterOf(d.colDim, c.col) : null;
  const partDim = c?.partDims[0];
  const parts = (partDim && c?.parts[partDim]) || [];
  // The cell can be pivoted on its own only when its row and column both map to filters.
  const pivotable = Boolean(fr && (!d.colDim || !c?.col || fc) && partDim);
  const chartMetric = CHART_METRIC[m] ?? "cost";
  const stacks: BarStackBucket[] = (c?.series || []).map((b) => {
    const v = Number(b[chartMetric as keyof typeof b]) || 0;
    return { time: b.time, total: v, parts: v ? [{ id: "v", slot: 0, v }] : [] };
  });

  const figure = (k: Metric) => {
    const v = c ? (c as Stat)[k] : null;
    const text = phone ? fmtShort(k, v as number | null) : fmtMetric(k, v as number | null);
    return (
      <span key={k} className="aa-fig">
        <b className={c && warns(k, c, totalCost) ? "aa-warn" : undefined}>
          {k === "avgTtft" && c?.p95Ttft != null ? `${text} · ${t("p95 {time}", { time: fmtMs(c.p95Ttft) })}` : text}
        </b>
        {shortName(k)}
        {k === m && prev !== null && c && <span className="aa-fig-delta"> {deltaText(c[k], prev)}</span>}
      </span>
    );
  };

  return (
    <div className={`aa-detail${more ? " more" : ""}`} role="region" aria-label={title} aria-busy={!c}>
      <div className="aa-detail-head">
        <b className="aa-detail-name" title={title}>
          {title}
        </b>
        <span className="grow" />
        <span className="aa-acts">
          {c && fr && (
            <button
              type="button"
              className="text action aa-requests"
              onClick={() =>
                onGo({ view: "requests", ...fr, ...(fc || {}), cell: null, parts: null, mode: "records", sort: "cost" })
              }
            >
              {t("View {n} {n:request|requests}", { n: fmtCount(c.calls) })}
              <ArrowIcon dir="right" />
            </button>
          )}
          {c && fr && (
            <button
              type="button"
              className="aa-icon"
              aria-label={t("More actions")}
              title={t("More actions")}
              aria-haspopup="menu"
              aria-expanded={Boolean(menu)}
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                const anchor = e.currentTarget;
                setMenu((prev) => (prev ? null : anchor));
              }}
            >
              <MoreIcon />
            </button>
          )}
        </span>
        <button type="button" className="aa-icon aa-close" aria-label={t("Close")} title={t("Close")} onClick={onClose}>
          <CloseIcon />
        </button>
      </div>

      {c ? (
        <div className="aa-detail-body">
          <div className="aa-detail-main">
            <div className="aa-figs">
              {FIGURES.map(figure)}
              <button type="button" className="aa-more" aria-expanded={more} onClick={() => setMore(!more)}>
                <ExpandCaret open={more} />
                {t("More")}
              </button>
            </div>
            {more && <div className="aa-figs aa-figs-more">{MORE_FIGURES.map(figure)}</div>}
            {c.unpriced > 0 && (
              <div className="aa-detail-note warn-text">{t("{n} unpriced excluded", { n: fmtCount(c.unpriced) })}</div>
            )}
            <div className="aa-chart">
              {stacks.length > 1 && (
                <BarStackChart
                  id="cell-trend"
                  height={phone ? 120 : 104}
                  stacks={stacks}
                  metric={chartMetric}
                  hourly={c.bucket === "hour"}
                  label={() => ""}
                  onShowTip={onShowTip}
                  onHideTip={onHideTip}
                />
              )}
            </div>
          </div>
          <div className="aa-detail-parts">
            {partDim && (
              <div className="aa-parts-head">
                <span>{t("Break down by")}</span>
                <button
                  type="button"
                  className="aa-pick"
                  data-pick="parts"
                  aria-haspopup="dialog"
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={(e) => onOpenPicker("parts", e.currentTarget)}
                >
                  {d.dims[partDim]}
                  <ChevronIcon />
                </button>
              </div>
            )}
            <div className="aa-parts-list">
              {partDim &&
                parts.map((p) => {
                  const filter = filterOf(partDim, p.id);
                  return (
                    <button
                      key={p.id}
                      type="button"
                      className="aa-part"
                      title={filter ? t("Filter by this item") : undefined}
                      disabled={!filter}
                      onClick={() => filter && onGo({ ...filter, cell: null })}
                    >
                      <span
                        className={`aa-part-name${MONO_DIMS.includes(partDim) ? " mono" : ""}`}
                        title={partDim === "account" ? dimTip(partDim, p, Boolean(p.extra)) : undefined}
                      >
                        {dimName(partDim, p, Boolean(p.extra))}
                        {p.extra && <span className="faint"> {p.extra}</span>}
                      </span>
                      <span className="aa-part-n">{fmtMoney(p.cost)}</span>
                      <i style={{ width: `${c.cost ? Math.min(100, (p.cost / c.cost) * 100) : 0}%` }} />
                    </button>
                  );
                })}
            </div>
          </div>
        </div>
      ) : (
        <div className="aa-detail-body aa-loading">{t("Loading…")}</div>
      )}

      {menu && c && fr && (
        <MenuPop anchor={menu} label={t("More actions")} onClose={() => setMenu(null)}>
          {pivotable && partDim && (
            <MenuItem
              title={t("Filter to this cell and pivot it by {row} × {col}", {
                row: d.dims[partDim],
                col: t("No split"),
              })}
              onClick={() => {
                setMenu(null);
                onGo({
                  ...fr,
                  ...(fc || {}),
                  rows: partDim,
                  levels: null,
                  exp: null,
                  cols: "none",
                  cell: null,
                  parts: null,
                  all: null,
                  sort: null,
                });
              }}
            >
              {t("Pivot this cell")}
            </MenuItem>
          )}
          <MenuItem
            onClick={() => {
              setMenu(null);
              onGo({ view: "usage", ...fr, cell: null });
            }}
          >
            {t("Filter this row in Usage")}
          </MenuItem>
          {fc && (
            <MenuItem
              onClick={() => {
                setMenu(null);
                onGo({ view: "usage", ...fr, ...fc, cell: null });
              }}
            >
              {t("Filter this cell in Usage")}
            </MenuItem>
          )}
        </MenuPop>
      )}
    </div>
  );
}
