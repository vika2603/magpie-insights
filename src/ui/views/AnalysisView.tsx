import type React from "react";
import { useState } from "react";
import type { DimensionId, Metric } from "../../shared/constants";
import { EFFICIENCY, OTHER, RATIO_METRICS } from "../../shared/constants";
import { t } from "../../shared/i18n";
import type { LoadedPage } from "../../shared/types";
import type { AnalysisCell, AnalysisRow, PivotCell, PivotHeader } from "../../shared/views";
import { type BarStackBucket, BarStackChart, TREND_METRIC_NAMES } from "../components/Charts";
import { SegGroup } from "../components/Controls";
import { ChevronIcon } from "../components/Icons";
import { Badge, Card, CardNote, ErrCount, type HideTipFn, pressable, type ShowTipFn } from "../components/Primitives";
import { EmptyRow, SortTh, TableScroll } from "../components/Table";
import { EFFICIENCY_SHORT, METRICS, MONO_DIMS, PRESETS } from "../constants";
import { filterOf, flagsOf, fmtChange, fmtCompact, fmtCount, fmtMetric, fmtMoney, fmtMs, fmtPct } from "../format";
import { TREND_METRICS, type TrendMetric, type UrlChanges } from "../urlState";
import "../styles/accounts-analysis.css";

export interface AnalysisViewProps {
  state: LoadedPage<"analysis">;
  cellMetric: TrendMetric;
  onChangeCellMetric: (metric: TrendMetric) => void;
  onGo: (changes: UrlChanges) => void;
  onOpenPicker: (name: string, btn: HTMLElement) => void;
  onShowTip: ShowTipFn;
  onHideTip: HideTipFn;
}

/** Cell values as they are, or as a share of their row's or column's total. */
type ShareMode = "value" | "row" | "col";

/** Efficiency columns a card narrower than 980px leaves out (.opt-col). */
const FOLDED: ReadonlySet<string> = new Set(["readWrite", "avgOutput", "tps"]);

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

export function AnalysisView({
  state,
  cellMetric,
  onChangeCellMetric,
  onGo,
  onOpenPicker,
  onShowTip,
  onHideTip,
}: AnalysisViewProps) {
  const d = state.data;
  const m = d.metric;
  const metricLabel = METRICS.find(([id]) => id === m)?.[1];
  const mName = metricLabel ? t(metricLabel) : m;
  const preset = PRESETS.find(([r, c]) => r === d.rowDim && c === d.colDim);
  const pickedRow = d.cell && !d.cell.col ? d.cell.row : "";
  const pickedCell = d.cell?.col ? `${d.cell.row}\u001f${d.cell.col}` : "";
  const additive = !RATIO_METRICS.includes(m);
  const cmp = d.compare;
  const [shareMode, setShareMode] = useState<ShareMode>("value");
  const mode: ShareMode = additive && d.colDim ? shareMode : "value";
  // The service orders every row before it picks the top ones (analysis `sort`), so the order is in the URL.
  const sortParam = d.sort;
  const sortDesc = sortParam.startsWith("-");
  const sortBy = sortDesc ? sortParam.slice(1) : sortParam;
  /** A column sorts by its cells, or by their share of the row while the cells show that share. */
  const colSort = (id: string, m2: ShareMode = mode) => `${m2 === "row" ? "pct" : "col"}:${id}`;

  /** The cell's shown value: the metric, or its share of the row or column total. */
  const shown = (r: AnalysisRow, c: PivotHeader): number | null => {
    const v = num(r.cells[c.id]?.[m]);
    if (v === null || mode === "value") return v;
    const base = num(mode === "row" ? r.stat[m] : c.stat[m]);
    return base ? v / base : null;
  };
  const fmtShown = (v: number | null) => (mode === "value" ? fmtMetric(m, v) : fmtPct(v));

  /** Previous value of a row or cell; additive metrics count a missing value as zero. */
  const prevOf = (v: number | null | undefined): number | null => {
    if (!cmp) return null;
    if (v !== undefined && v !== null) return v;
    return additive ? 0 : null;
  };
  const deltaText = (cur: unknown, prev: number | null): string => {
    const c = num(cur);
    if (c === null || prev === null) return "—";
    if (additive) {
      if (prev === 0) return c > 0 ? t("new") : "—";
      return fmtChange((c - prev) / prev);
    }
    const diff = c - prev;
    return `${diff >= 0 ? "+" : "−"}${fmtMetric(m, Math.abs(diff))}`;
  };
  const rowsShown = d.rows;

  let maxHeat = 0;
  if (d.colDim) {
    for (const r of d.rows) {
      for (const c of d.columns) maxHeat = Math.max(maxHeat, shown(r, c) || 0);
    }
  }

  /** Names sort ascending first, numbers descending; a third click goes back to the ranking. */
  const sortHead = (by: string, label: React.ReactNode, className = "n", title?: string, full?: string) => {
    const on = sortBy === by;
    const first = by !== "name";
    const next = () => {
      if (!on) return first ? `-${by}` : by;
      if (sortDesc === first) return first ? by : `-${by}`;
      return null;
    };
    return (
      <SortTh
        key={by}
        label={label}
        active={on}
        desc={sortDesc}
        className={className || undefined}
        title={title}
        full={full}
        onSort={() => onGo({ sort: next() })}
      />
    );
  };

  const rowNameNode = (r: AnalysisRow) => (
    <>
      <span className={MONO_DIMS.includes(d.rowDim) && r.id !== OTHER ? "mono" : undefined}>{r.name}</span>
      {r.extra && (
        <>
          {" "}
          <span className="faint">{r.extra}</span>
        </>
      )}
    </>
  );

  // Picking a row shows its figures; picking it again closes them.
  const pickRow = (r: AnalysisRow) => () => onGo({ cell: pickedRow === r.id ? null : r.id });
  const rowName = (r: AnalysisRow) => (
    <span className="aa-link" title={r.extra ? `${r.name} · ${r.extra}` : r.name}>
      {rowNameNode(r)}
    </span>
  );

  // The comparison column holds a short figure; in a narrow table its header is a short name too.
  const vsHead = (period: string) => (
    <>
      <span className="th-full">{t("vs {period}", { period })}</span>
      <span className="th-short">{t("Change")}</span>
    </>
  );

  const deltaCell = (r: AnalysisRow) => {
    const prev = prevOf(cmp?.rows[r.id]);
    return (
      <td
        className="n aa-delta"
        title={prev === null ? undefined : t("Previous: {value}", { value: fmtMetric(m, prev) })}
      >
        {deltaText(r.stat[m], prev)}
      </td>
    );
  };

  const cutNote = d.rowsCut > 0 && (
    <div className="aa-cut-note">
      {t("{n} more rows are merged into Other to keep this page small; Copy CSV has every row.", {
        n: fmtCount(d.rowsCut),
      })}
    </div>
  );

  // magpie names a session's project folder only in its live trace, so a split by folder has a blank part.
  const noFolder =
    (d.rowDim === "folder" && d.rows.find((r) => r.id === "")) ||
    (d.colDim === "folder" && d.columns.find((c) => c.id === "")) ||
    null;
  const totalCost = num(d.total.cost);
  const folderNote =
    noFolder && totalCost ? (
      <div className="aa-cut-note">
        {t(
          "{share} of the cost has no known project folder: magpie names a session's folder only in its live trace, so sessions that ran while Insights was not reading it have none.",
          { share: fmtPct((num(noFolder.stat.cost) || 0) / totalCost) },
        )}
      </div>
    ) : null;

  const truncated = d.rows.some((r) => r.id === OTHER) || d.columns.some((c) => c.id === OTHER);
  const showAllButton = (truncated || d.all || d.colFrom) && (
    <button type="button" className="text" onClick={() => onGo({ all: d.all ? null : 1, cell: null })}>
      {d.all ? t("Show top rows only") : t("Show all rows and columns")}
    </button>
  );

  // The columns shown become the rows: a time dimension the service made coarser is swapped as shown. A sort by one
  // column names a column that is gone, and a share of the row is a share of the column once they swap.
  const swap = () => {
    if (!d.colDim) return;
    const swapped: Record<ShareMode, ShareMode> = { value: "value", row: "col", col: "row" };
    setShareMode((v) => swapped[v]);
    onGo({
      rows: d.colDim,
      cols: d.rowDim,
      cell: null,
      sort: /^-?(col|pct):/.test(sortParam) ? null : sortParam || null,
    });
  };

  const head = (
    <>
      <b>
        {d.dims[d.rowDim]}
        {d.colDim ? ` × ${d.dims[d.colDim]}` : ""}
      </b>
      <span className="grow" />
      <span className="aa-pickers">
        <span className="aa-pick">
          <span className="faint">{t("Row")}</span>
          <button
            type="button"
            className="text action"
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => onOpenPicker("rows", e.currentTarget)}
          >
            {d.dims[d.rowDim]}
            <ChevronIcon />
          </button>
        </span>
        {d.colDim && (
          <button
            type="button"
            className="text action aa-swap"
            title={t("Swap rows and columns")}
            aria-label={t("Swap rows and columns")}
            onClick={swap}
          >
            <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
              <path
                d="M2.5 5.5h10M10 3l2.5 2.5L10 8M13.5 10.5h-10M6 8l-2.5 2.5L6 13"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        )}
        <span className="aa-pick">
          <span className="faint">{t("Column")}</span>
          <button
            type="button"
            className="text action"
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => onOpenPicker("cols", e.currentTarget)}
          >
            {d.colDim ? d.dims[d.colDim] : t("No split")}
            <ChevronIcon />
          </button>
        </span>
        {d.colDim && (
          <span className="aa-pick">
            <span className="faint">{t("Metric")}</span>
            <button
              type="button"
              className="text action"
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => onOpenPicker("metric", e.currentTarget)}
            >
              {mName}
              <ChevronIcon />
            </button>
          </span>
        )}
        <span className="aa-pick">
          <span className="faint">{t("Compare with")}</span>
          <button
            type="button"
            className="text action"
            data-baseline
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => onOpenPicker("vs", e.currentTarget)}
          >
            {cmp ? cmp.label : t("None")}
            <ChevronIcon />
          </button>
        </span>
      </span>
    </>
  );

  // TTFT p95 is collected for a table without columns, or a pivot by a latency metric.
  const effCols = d.total.p95Ttft === undefined ? EFFICIENCY.filter(([k]) => k !== "p95Ttft") : EFFICIENCY;

  const effCard = (title: string, withPickers = false) => (
    <Card
      head={
        withPickers ? (
          head
        ) : (
          <>
            <b>{title}</b>
            <CardNote
              text={t(
                "Flags rows with avg cost per request ≥ $0.2, cache hit rate below 78%, or failure rate ≥ 5%; click a row for details",
              )}
            />
          </>
        )
      }
    >
      {withPickers && (
        <div className="quota-reset">
          <span>
            {t(
              "Flags rows with avg cost per request ≥ $0.2, cache hit rate below 78%, or failure rate ≥ 5%; click a row for details",
            )}
          </span>
          {showAllButton}
        </div>
      )}
      <TableScroll className="aa-table">
        <table>
          <thead>
            <tr>
              {sortHead("name", d.dims[d.rowDim], "")}
              {effCols.map(([k, label]) => {
                const short = EFFICIENCY_SHORT[k];
                const cls = FOLDED.has(k) ? "n opt-col" : "n";
                return short
                  ? sortHead(`eff:${k}`, t(short), cls, undefined, t(label))
                  : sortHead(`eff:${k}`, t(label), cls);
              })}
              {cmp &&
                sortHead(
                  "delta",
                  vsHead(cmp.label),
                  "n",
                  undefined,
                  t("{metric} vs {period}", { metric: mName, period: cmp.label }),
                )}
            </tr>
          </thead>
          <tbody>
            {rowsShown.length ? (
              rowsShown.map((r) => (
                <tr key={r.id} className={pickedRow === r.id ? "picked" : ""} {...pressable(pickRow(r))}>
                  <td>
                    {rowName(r)}
                    {r.id !== OTHER && flagsOf(r.stat).length > 0 && (
                      <div className="aa-badges">
                        {flagsOf(r.stat).map((flag) => (
                          <Badge key={flag}>{flag}</Badge>
                        ))}
                      </div>
                    )}
                  </td>
                  {effCols.map(([k]) => (
                    <td key={k} className={FOLDED.has(k) ? "n opt-col" : "n"}>
                      {k === "errors" ? <ErrCount n={r.stat.errors} /> : fmtMetric(k, r.stat[k])}
                    </td>
                  ))}
                  {cmp && deltaCell(r)}
                </tr>
              ))
            ) : (
              <EmptyRow cols={effCols.length + (cmp ? 2 : 1)} hint={t("Pick a longer range or clear the filters.")}>
                {t("No requests in this time range")}
              </EmptyRow>
            )}
          </tbody>
          {rowsShown.length > 0 && (
            <tfoot>
              <tr>
                <td>{t("Total")}</td>
                {effCols.map(([k]) => (
                  <td key={k} className={FOLDED.has(k) ? "n opt-col" : "n"}>
                    {fmtMetric(k, d.total[k])}
                  </td>
                ))}
                {cmp && <td className="n aa-delta">{deltaText(d.total[m], prevOf(cmp.total))}</td>}
              </tr>
            </tfoot>
          )}
        </table>
      </TableScroll>
      {withPickers && cutNote}
      {withPickers && folderNote}
    </Card>
  );

  const cellDetail = d.cell && (
    <CellDetailCard
      cell={d.cell}
      rowDim={d.rowDim}
      colDim={d.colDim}
      dims={d.dims}
      cellMetric={cellMetric}
      onChangeCellMetric={onChangeCellMetric}
      onGo={onGo}
      onShowTip={onShowTip}
      onHideTip={onHideTip}
    />
  );

  const otherCols = d.columns.some((c) => c.id === OTHER) ? t('top 8 columns (others grouped as "Other"); ') : "";
  let topNote: string;
  if (d.all) {
    topNote = t("All rows by {metric}; darker cells indicate higher values. Click a cell for details.", {
      metric: additive ? mName : t("Cost"),
    });
  } else if (sortParam) {
    topNote = t(
      "First 40 rows in the order chosen, out of all rows; {cols}darker cells indicate higher values. Click a cell for details.",
      { cols: otherCols },
    );
  } else {
    topNote = t("Top 40 rows by {metric}; {cols}darker cells indicate higher values. Click a cell for details.", {
      metric: additive ? mName : t("Cost"),
      cols: otherCols,
    });
  }

  return (
    <>
      <div className="section">
        <SegGroup
          items={PRESETS.map(([r, c, name]) => [`${r}|${c}`, t(name)] as [string, string])}
          current={preset ? `${preset[0]}|${preset[1]}` : ""}
          onSelect={(id) => {
            const [rows, cols] = id.split("|");
            onGo({ rows, cols, cell: null });
          }}
        />
      </div>

      {!d.colDim ? (
        <>
          {effCard(t("Breakdown & efficiency"), true)}
          {cellDetail}
        </>
      ) : (
        <>
          <Card head={head}>
            <div className="quota-reset aa-pivot-note">
              <span>
                {topNote}{" "}
                {t(
                  "A retried request counts once; a failed try handed on to another account adds its tokens and cost only.",
                )}
                {d.colFrom && (
                  <>
                    {" "}
                    <span className="warn-text">
                      {t("This range has too many {from} columns, so columns are by {to}.", {
                        from: d.dims[d.colFrom],
                        to: d.dims[d.colDim],
                      })}
                    </span>
                  </>
                )}
              </span>
              <span className="grow" />
              {showAllButton}
              {additive && (
                <SegGroup
                  items={[
                    ["value", t("Values")],
                    ["row", t("% of row")],
                    ["col", t("% of column")],
                  ]}
                  current={mode}
                  onSelect={(id) => {
                    const next: ShareMode = id === "row" || id === "col" ? id : "value";
                    setShareMode(next);
                    const col = /^(col|pct):(.*)$/.exec(sortBy);
                    const moved = col ? colSort(col[2], next) : sortBy;
                    if (moved !== sortBy) onGo({ sort: `${sortDesc ? "-" : ""}${moved}` });
                  }}
                />
              )}
            </div>
            <TableScroll className="aa-table">
              <table onMouseLeave={onHideTip}>
                <thead>
                  <tr>
                    {sortHead("name", d.dims[d.rowDim], "")}
                    {d.columns.map((c) =>
                      sortHead(
                        colSort(c.id),
                        <span>
                          <span className="th-name">{c.name}</span>
                          {c.extra && <div className="faint">{c.extra}</div>}
                        </span>,
                        `n${MONO_DIMS.includes(d.colDim) && c.id !== OTHER ? " mono" : ""}`,
                        c.extra ? `${c.name} · ${c.extra}` : c.name,
                      ),
                    )}
                    {sortHead("total", t("Row total"))}
                    {cmp &&
                      sortHead(
                        "delta",
                        vsHead(cmp.label),
                        "n",
                        undefined,
                        t("{metric} vs {period}", { metric: mName, period: cmp.label }),
                      )}
                  </tr>
                </thead>
                <tbody>
                  {rowsShown.length ? (
                    rowsShown.map((r) => (
                      <tr key={r.id} className={pickedRow === r.id ? "picked" : ""}>
                        <td role="button" aria-pressed={pickedRow === r.id} {...pressable(pickRow(r))}>
                          {rowName(r)}
                        </td>
                        {d.columns.map((c) => {
                          const x = r.cells[c.id];
                          if (!x || !(x.calls || x.rejected)) {
                            return (
                              <td key={c.id} className="n heat faint">
                                —
                              </td>
                            );
                          }
                          const v = shown(r, c);
                          // At most 30% of the accent, so text in --fg keeps 4.5:1 on the tint whatever accent the
                          // host sends, a pale yellow in dark or black in light included.
                          const alpha = maxHeat > 0 && v ? 6 + Math.round((v / maxHeat) * 24) : 0;
                          const id = `${r.id}\u001f${c.id}`;
                          const pick = () => onGo({ cell: id === pickedCell ? null : id });
                          // Built for the one cell under the pointer, not for every cell of a large pivot.
                          const renderTip = () => {
                            const prev = cmp ? prevOf(cmp.cells[id]) : null;
                            const cellValue = x[m] ?? 0;
                            const rowTotal = r.stat[m] ?? 0;
                            const colTotal = c.stat[m] ?? 0;
                            return (
                              <>
                                <b>
                                  {r.name} · {c.name}
                                </b>
                                <div>
                                  <span>{t("Cost")}</span> {fmtMoney(x.cost)}
                                </div>
                                {x.unpriced ? (
                                  <div className="warn-text">
                                    {t("{n} unpriced excluded", { n: fmtCount(x.unpriced) })}
                                  </div>
                                ) : null}
                                <div>
                                  <span>{t("Requests")}</span> {fmtCount(x.calls)}
                                </div>
                                <div>
                                  <span>{t("Tokens")}</span> {fmtCompact(x.tokens)}
                                </div>
                                <div>
                                  <span>{t("Cache hit")}</span> {fmtPct(x.hitRate)}
                                </div>
                                <div>
                                  <span>{t("TTFT")}</span> {fmtMs(x.avgTtft)}
                                </div>
                                <div>
                                  <span>{t("Failed requests")}</span> {fmtCount(x.errors)}
                                </div>
                                {x.rejected > 0 && (
                                  <div>
                                    <span>{t("Local rejection")}</span> {fmtCount(x.rejected)}
                                  </div>
                                )}
                                {additive && rowTotal > 0 && (
                                  <div>
                                    <span>{t("Share of row {metric}", { metric: mName })}</span>{" "}
                                    {fmtPct(Math.min(1, cellValue / rowTotal))}
                                  </div>
                                )}
                                {additive && colTotal > 0 && (
                                  <div>
                                    <span>{t("Share of column {metric}", { metric: mName })}</span>{" "}
                                    {fmtPct(Math.min(1, cellValue / colTotal))}
                                  </div>
                                )}
                                {cmp && prev !== null && (
                                  <div>
                                    <span>{cmp.label}</span> {fmtMetric(m, prev)} ({deltaText(x[m], prev)})
                                  </div>
                                )}
                                <div>
                                  <span>{t("Click to view details")}</span>
                                </div>
                              </>
                            );
                          };
                          return (
                            <td
                              key={c.id}
                              className={`n heat aa-cell${id === pickedCell ? " picked-cell" : ""}`}
                              style={{
                                background: `color-mix(in srgb, var(--seq) ${alpha}%, transparent)`,
                                cursor: "pointer",
                              }}
                              role="button"
                              aria-pressed={id === pickedCell}
                              aria-label={`${r.name} · ${c.name}: ${fmtShown(v)}`}
                              onMouseMove={(e) => onShowTip(renderTip(), e)}
                              onMouseLeave={onHideTip}
                              {...pressable(pick)}
                            >
                              {fmtShown(v)}
                              <small>{heatCellSubText(x, m)}</small>
                            </td>
                          );
                        })}
                        <td className="n heat">
                          <b>{fmtMetric(m, r.stat[m])}</b>
                          <small>
                            {m === "cost" ? t("×{n}", { n: fmtCount(r.stat.calls) }) : fmtMoney(r.stat.cost)}
                          </small>
                        </td>
                        {cmp && deltaCell(r)}
                      </tr>
                    ))
                  ) : (
                    <EmptyRow
                      cols={d.columns.length + (cmp ? 3 : 2)}
                      hint={t("Pick a longer range or clear the filters.")}
                    >
                      {t("No requests in this time range")}
                    </EmptyRow>
                  )}
                </tbody>
                {rowsShown.length > 0 && (
                  <tfoot>
                    <tr>
                      <td>{t("Column total")}</td>
                      {d.columns.map((c) => (
                        <td key={c.id} className="n">
                          {fmtMetric(m, c.stat[m])}
                        </td>
                      ))}
                      <td className="n">{fmtMetric(m, d.total[m])}</td>
                      {cmp && <td className="n aa-delta">{deltaText(d.total[m], prevOf(cmp.total))}</td>}
                    </tr>
                  </tfoot>
                )}
              </table>
            </TableScroll>
            {cutNote}
            {folderNote}
          </Card>

          {cellDetail}

          {effCard(t("Efficiency & cache health"))}
        </>
      )}
    </>
  );
}

function heatCellSubText(x: PivotCell, m: Metric): string {
  if (!x.calls) return t("Rejected {n} times", { n: fmtCount(x.rejected) });
  return m === "cost" ? t("×{n}", { n: fmtCount(x.calls) }) : fmtMoney(x.cost);
}

function CellDetailCard({
  cell: c,
  rowDim,
  colDim,
  dims,
  cellMetric,
  onChangeCellMetric,
  onGo,
  onShowTip,
  onHideTip,
}: {
  cell: AnalysisCell;
  rowDim: DimensionId;
  colDim: DimensionId | "";
  dims: Record<DimensionId, string>;
  cellMetric: TrendMetric;
  onChangeCellMetric: (metric: TrendMetric) => void;
  onGo: (changes: UrlChanges) => void;
  onShowTip: ShowTipFn;
  onHideTip: HideTipFn;
}) {
  const fr = filterOf(rowDim, c.row);
  const fc = colDim && c.col ? filterOf(colDim, c.col) : null;
  const asked = c.partDims;
  const parts = asked.filter((k) => k !== rowDim && k !== colDim && c.parts[k]?.length);
  const choices = (Object.keys(dims) as DimensionId[]).filter((k) => k !== rowDim && k !== colDim);
  // The cell can be re-pivoted only when its row and column both map to filters.
  const pivotable = fr && (!colDim || !c.col || fc) && parts.length > 0;

  const togglePart = (k: DimensionId) => {
    const next = asked.includes(k) ? asked.filter((x) => x !== k) : [...asked, k];
    if (next.length) onGo({ parts: next.join(",") });
  };

  const stacks: BarStackBucket[] = c.series.map((b) => ({
    time: b.time,
    total: b[cellMetric] || 0,
    parts: b[cellMetric] ? [{ id: "v", slot: 0, v: b[cellMetric] }] : [],
  }));

  return (
    <Card
      className="is-focus"
      head={
        <>
          <b>
            {c.rowName}
            {c.colName ? ` · ${c.colName}` : ""}
          </b>
          <span className="grow" />
          {fr && (
            <button
              type="button"
              className="text"
              onClick={() =>
                onGo({
                  view: "requests",
                  ...fr,
                  ...(fc || {}),
                  cell: null,
                  mode: "records",
                  sort: "cost",
                })
              }
            >
              {t("View individual requests")}
            </button>
          )}
          {pivotable && (
            <button
              type="button"
              className="text action"
              title={t("Filter to this cell and pivot it by {row} × {col}", {
                row: dims[parts[0]],
                col: parts[1] ? dims[parts[1]] : t("No split"),
              })}
              onClick={() =>
                onGo({ ...fr, ...(fc || {}), rows: parts[0], cols: parts[1] || "none", cell: null, all: null })
              }
            >
              {t("Pivot this cell")}
            </button>
          )}
          {fr && (
            <button type="button" className="text action" onClick={() => onGo({ view: "overview", ...fr, cell: null })}>
              {t("Filter this row in Overview")}
            </button>
          )}
          {fr && fc && (
            <button
              type="button"
              className="text action"
              onClick={() => onGo({ view: "overview", ...fr, ...fc, cell: null })}
            >
              {t("Filter this cell in Overview")}
            </button>
          )}
          <button type="button" className="text" onClick={() => onGo({ cell: null })}>
            {t("Close")}
          </button>
        </>
      }
    >
      <div className="acct-stats first">
        <span>
          <b>{fmtMoney(c.cost)}</b>
          {t("Estimated cost")}
          {c.unpriced > 0 && (
            <span className="warn-text"> · {t("{n} unpriced excluded", { n: fmtCount(c.unpriced) })}</span>
          )}
        </span>
        <span>
          <b>{fmtCount(c.calls)}</b>
          {t("Requests")}
        </span>
        <span>
          <b>{fmtMoney(c.avgCost)}</b>
          {t("Avg cost per request")}
        </span>
        <span>
          <b>{fmtCompact(c.tokens)}</b>
          {t("Total tokens")}
        </span>
        <span>
          <b>{fmtPct(c.hitRate)}</b>
          {t("Cache hit")}
        </span>
        <span>
          <b>{fmtMs(c.avgTtft)}</b>
          {t("TTFT")}
          {c.p95Ttft != null && ` · ${t("p95 {time}", { time: fmtMs(c.p95Ttft) })}`}
        </span>
        <span>
          <b>{fmtMetric("tps", c.tps)}</b>
          {t("Output speed")}
        </span>
        <span>
          <b>{fmtCount(c.errors)}</b>
          {t("Failed requests")}
        </span>
      </div>

      <SegGroup
        items={TREND_METRICS.map((id) => [id, t(TREND_METRIC_NAMES[id])] as const)}
        current={cellMetric}
        onSelect={onChangeCellMetric}
      />

      <BarStackChart
        id="cell-trend"
        height={180}
        stacks={stacks}
        metric={cellMetric}
        hourly={c.bucket === "hour"}
        label={() => ""}
        onShowTip={onShowTip}
        onHideTip={onHideTip}
      />

      <div className="aa-part-pick" role="group" aria-label={t("Break down by")}>
        <span className="faint">{t("Break down by")}</span>
        {choices.map((k) => (
          <button
            key={k}
            type="button"
            className={`aa-plain aa-chip${asked.includes(k) ? " on" : ""}`}
            aria-pressed={asked.includes(k)}
            onClick={() => togglePart(k)}
          >
            {dims[k]}
          </button>
        ))}
      </div>

      {parts.length > 0 && (
        <div className="parts">
          {parts.map((k) => (
            <div key={k} className="ranking">
              <div className="label">{dims[k]}</div>
              {(c.parts[k] || []).map((p) => (
                <button
                  key={p.id}
                  type="button"
                  className="aa-plain quota aa-part"
                  title={t("Filter by this item")}
                  onClick={() => onGo({ ...(filterOf(k, p.id) || {}), cell: null })}
                  disabled={!filterOf(k, p.id)}
                >
                  <div className="quota-labels">
                    <span
                      className={`quota-name${MONO_DIMS.includes(k) ? " mono" : ""}`}
                      title={p.extra ? `${p.name} ${p.extra}` : p.name}
                    >
                      {p.name}
                      {p.extra && (
                        <>
                          {" "}
                          <span className="faint">{p.extra}</span>
                        </>
                      )}
                    </span>
                    <span className="quota-n">
                      {fmtMoney(p.cost)} · {t("×{n}", { n: fmtCount(p.calls) })}
                    </span>
                  </div>
                  <div className="quota-track">
                    <i
                      style={{
                        width: `${c.cost ? Math.min(100, (p.cost / c.cost) * 100) : 0}%`,
                      }}
                    />
                  </div>
                </button>
              ))}
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}
