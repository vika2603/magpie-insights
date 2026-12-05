import type React from "react";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import {
  changeOf,
  fmtChangeOf,
  foldRows,
  isTimeDim,
  prevOf,
  rankMetricOf,
  rowChange,
  rowsMatched,
  rowsNote,
  type Share,
  shareMode,
  shownCell,
  totalChange,
  unmatchedReason,
} from "../../shared/analysisTable";
import { cellParam } from "../../shared/cellParam";
import type { Metric } from "../../shared/constants";
import { EFFICIENCY, METRIC_NAMES, OTHER, RATIO_METRICS, tableColumns } from "../../shared/constants";
import { t } from "../../shared/i18n";
import type { LoadedPage, Stat } from "../../shared/types";
import type {
  AnalysisCell,
  AnalysisData,
  AnalysisRow,
  AnalysisTrend,
  PivotCell,
  PivotHeader,
} from "../../shared/views";
import { dimName, dimTip } from "../accountNames";
import { type BarStackBucket, BarStackChart } from "../components/Charts";
import { ArrowIcon, ChevronIcon, ExpandCaret, MoreIcon } from "../components/Icons";
import { keepTabInside, popStyle } from "../components/Popovers";
import { Card, type HideTipFn, pressable, type ShowTipFn } from "../components/Primitives";
import { EmptyRow, SortTh, TableScroll } from "../components/Table";
import { METRIC_SHORT, MONO_DIMS, PRESETS } from "../constants";
import {
  filterOf,
  fmtClock,
  fmtCompact,
  fmtCount,
  fmtMetric,
  fmtMoney,
  fmtMs,
  fmtPct,
  fmtShort,
  warns,
} from "../format";
import type { UrlChanges } from "../urlState";
import "../styles/analysis.css";

export interface AnalysisViewProps {
  state: LoadedPage<"analysis">;
  share: Share;
  onChangeShare: (share: Share) => void;
  onGo: (changes: UrlChanges, opts?: { replace?: boolean }) => void;
  onOpenPicker: (name: string, btn: HTMLElement) => void;
  onCopyTable: (btn: HTMLElement) => void;
  onShowTip: ShowTipFn;
  onHideTip: HideTipFn;
}

/** Joins a row id and a column id into a cell id, as the URL's `cell` holds it. */
const SEP = "\u001f";
/** Metrics where a low value is the one to look at, so the darkest shade goes to the lowest. */
const LOW_IS_NOTABLE: ReadonlySet<string> = new Set(["hitRate", "tps", "readWrite"]);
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

/** The page's phone layout (app.css). */
const PHONE = "(max-width: 720px)";
const watchPhone = (fn: () => void) => {
  const q = window.matchMedia(PHONE);
  q.addEventListener("change", fn);
  return () => q.removeEventListener("change", fn);
};
const isPhone = () => window.matchMedia(PHONE).matches;

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const shortName = (m: Metric) => t(METRIC_SHORT[m] ?? METRIC_NAMES[m]);

function CloseIcon() {
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
      <path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}

function InfoIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <g fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
        <circle cx="8" cy="8" r="6" />
        <path d="M8 7.2v3.6" />
      </g>
      <circle cx="8" cy="5" r="0.9" fill="currentColor" />
    </svg>
  );
}

/**
 * A popover menu at `anchor`, drawn over the page so no table box clips it. A press outside, Escape or a resize
 * closes it; Escape goes no further, so it does not also close the details under it.
 */
function MenuPop({
  anchor,
  label,
  width = 280,
  onClose,
  children,
}: {
  anchor: HTMLElement;
  label: string;
  width?: number;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const close = (refocus: boolean) => {
      closeRef.current();
      if (refocus) anchor.focus({ preventScroll: true });
    };
    const down = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node) && !anchor.contains(e.target as Node)) close(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopImmediatePropagation();
      close(true);
    };
    const resize = () => close(false);
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key, true);
    window.addEventListener("resize", resize);
    ref.current?.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
    return () => {
      document.removeEventListener("mousedown", down);
      document.removeEventListener("keydown", key, true);
      window.removeEventListener("resize", resize);
    };
  }, [anchor]);
  return createPortal(
    <div
      ref={ref}
      className="pop aa-menu"
      role="menu"
      aria-label={label}
      style={popStyle(anchor.getBoundingClientRect(), width)}
      onKeyDown={(e) => keepTabInside(e.currentTarget, e)}
    >
      <div className="aa-menu-body">{children}</div>
    </div>,
    document.body,
  );
}

function MenuItem({ onClick, title, children }: { onClick: () => void; title?: string; children: React.ReactNode }) {
  return (
    <button type="button" role="menuitem" className="aa-menu-item" title={title} onClick={onClick}>
      {children}
    </button>
  );
}

/** A picker in the card's sentence: its value and a chevron, opening the searchable list `name`. */
function SentencePick({
  name,
  value,
  onOpenPicker,
  label,
}: {
  name: string;
  value: string;
  label: string;
  onOpenPicker: (name: string, btn: HTMLElement) => void;
}) {
  return (
    <button
      type="button"
      className="aa-pick"
      data-pick={name}
      aria-haspopup="dialog"
      aria-label={`${label}: ${value}`}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => onOpenPicker(name, e.currentTarget)}
    >
      {value}
      <ChevronIcon />
    </button>
  );
}

/** A trend's bucket as its tooltip names it: an hour or a date, or the first and last of several. */
function bucketName(b: AnalysisTrend["buckets"][number], hourly: boolean): string {
  if (b.from === b.to) return hourly ? fmtClock(b.from) : b.from;
  if (!hourly) return t("{from} to {to}", { from: b.from, to: b.to });
  const end = `${String((Number(b.to.slice(11, 13)) + 1) % 24).padStart(2, "0")}:00`;
  return t("{from} to {to}", { from: fmtClock(b.from), to: end });
}

/** Size of a row's trend line, in px. */
const SPARK_W = 80;
const SPARK_H = 22;

/**
 * A row's trend as a line in its cell, broken where a ratio has too few requests; the pointer over it marks the
 * bucket under it and shows its time and value.
 */
function TrendLine({
  trend,
  values,
  metric,
  label,
  onShowTip,
  onHideTip,
}: {
  trend: AnalysisTrend;
  values: (number | null)[];
  metric: Metric;
  label: string;
  onShowTip: ShowTipFn;
  onHideTip: HideTipFn;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const known = values.filter((v): v is number => v !== null);
  if (!known.length) return null;
  const n = values.length;
  const lo = Math.min(0, ...known);
  const span = Math.max(...known) - lo || 1;
  const x = (i: number) => (n > 1 ? 2 + (i * (SPARK_W - 4)) / (n - 1) : SPARK_W / 2);
  const y = (v: number) => SPARK_H - 3 - ((v - lo) / span) * (SPARK_H - 6);
  // Runs of points between the buckets without a value; a run of one is a dot.
  const runs: [number, number][][] = [[]];
  values.forEach((v, i) => {
    if (v === null) runs.push([]);
    else runs[runs.length - 1].push([x(i), y(v)]);
  });
  const hourly = trend.bucket === "hour";
  const tip = (i: number) => {
    const v = values[i];
    return (
      <>
        <b>{bucketName(trend.buckets[i], hourly)}</b>
        <div>
          <span>{t(METRIC_NAMES[metric])}</span> {v === null ? t("Fewer than 10 requests") : fmtMetric(metric, v)}
        </div>
      </>
    );
  };
  const move = (e: React.MouseEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const i = n > 1 ? Math.round(((e.clientX - r.left - 2) / (r.width - 4)) * (n - 1)) : 0;
    const at = Math.min(n - 1, Math.max(0, i));
    setHover(at);
    onShowTip(tip(at), e);
  };
  const on = hover === null ? null : values[hover];
  return (
    <svg
      className="aa-spark"
      width={SPARK_W}
      height={SPARK_H}
      viewBox={`0 0 ${SPARK_W} ${SPARK_H}`}
      role="img"
      aria-label={label}
      onMouseMove={move}
      onMouseLeave={() => {
        setHover(null);
        onHideTip();
      }}
    >
      {runs
        .filter((run) => run.length)
        .map((run, k) =>
          run.length > 1 ? (
            <polyline key={k} points={run.map(([a, b]) => `${a.toFixed(1)},${b.toFixed(1)}`).join(" ")} />
          ) : (
            <circle key={k} cx={run[0][0]} cy={run[0][1]} r="1.5" />
          ),
        )}
      {hover !== null && <line className="aa-spark-at" x1={x(hover)} x2={x(hover)} y1="1" y2={SPARK_H - 1} />}
      {hover !== null && on !== null && <circle className="aa-spark-dot" cx={x(hover)} cy={y(on)} r="2.5" />}
    </svg>
  );
}

/** The page's key of an open row, or of an open cell: its row and column ids joined by SEP. */
const cellKey = (row: string, col?: string): string => (col === undefined ? row : `${row}${SEP}${col}`);

/** Text around a picker, from a sentence such as "rows by {dim}". */
const around = (text: string, slot: string): [string, string] => {
  const at = text.indexOf(slot);
  return at < 0 ? [text, ""] : [text.slice(0, at), text.slice(at + slot.length)];
};

export function AnalysisView({
  state,
  share,
  onChangeShare,
  onGo,
  onOpenPicker,
  onCopyTable,
  onShowTip,
  onHideTip,
}: AnalysisViewProps) {
  const d = state.data;
  const m = d.metric;
  const split = Boolean(d.colDim);
  const additive = !RATIO_METRICS.includes(m);
  const cmp = d.compare;
  const phone = useSyncExternalStore(watchPhone, isPhone, () => false);
  const mode = shareMode(d, share);
  const rankMetric = rankMetricOf(m);
  const mName = t(METRIC_NAMES[m]);
  const timeRows = isTimeDim(d.rowDim);
  // The ranking lights the column it ranks by: the total of an additive metric, else the cost where the table shows
  // it. Time rows come in time order, which no column names.
  let ranking = "";
  if (!timeRows && additive) ranking = "-total";
  else if (!timeRows && !split && tableColumns(m, Boolean(cmp)).includes("cost")) ranking = "-eff:cost";
  const shownSort = d.sort || ranking;
  const sortDesc = shownSort.startsWith("-");
  const sortBy = sortDesc ? shownSort.slice(1) : shownSort;
  const colSort = (id: string, s: Share = mode) => `${s === "row" ? "pct" : "col"}:${id}`;
  const totalCost = num(d.total.cost) ?? 0;
  const fmtValue = (k: string, v: number | null | undefined) => (phone ? fmtShort(k, v) : fmtMetric(k, v));

  /* ---- The open details: a pick shows at once, before the page with its figures arrives ---- */
  // null when nothing is open: a row's id may be empty, as a dimension's "(none)" row is.
  const loadedId = d.cell ? cellKey(d.cell.row, d.cell.col) : null;
  // undefined follows the URL; null is a close and a key a pick, both until the page they asked for arrives.
  const [pending, setPending] = useState<string | null | undefined>(undefined);
  // Each page that arrives settles a pick.
  useEffect(() => setPending(undefined), [d]);
  const openId = pending === undefined ? loadedId : pending;
  const sepAt = openId === null ? -1 : openId.indexOf(SEP);
  const openRow = sepAt < 0 ? openId : (openId?.slice(0, sepAt) ?? null);
  const openCol = sepAt < 0 ? undefined : openId?.slice(sepAt + 1);
  const toggle = (row: string, col?: string) => {
    const next = openId === cellKey(row, col) ? null : cellKey(row, col);
    setPending(next);
    onGo({ cell: next === null ? null : cellParam(row, col) }, { replace: true });
  };
  const close = () => {
    setPending(null);
    onGo({ cell: null }, { replace: true });
  };

  /* ---- Row order: kept while the details are open or the pointer is on the table, so a refresh moves nothing ---- */
  const hoverRef = useRef(false);
  const orderRef = useRef<{ key: string; ids: string[] }>({ key: "", ids: [] });
  const orderKey = JSON.stringify([d.rowDim, d.colDim, m, d.sort, d.all, state.filter]);
  let rows = d.rows;
  const kept = orderRef.current;
  if ((openId || hoverRef.current) && kept.key === orderKey) {
    const at = new Map(kept.ids.map((id, i) => [id, i]));
    const pos = (r: AnalysisRow) => (r.id === OTHER ? Number.POSITIVE_INFINITY : (at.get(r.id) ?? kept.ids.length));
    rows = [...d.rows].sort((a, b) => pos(a) - pos(b));
  }
  orderRef.current = { key: orderKey, ids: rows.map((r) => r.id) };

  /* ---- Fold: the first rows with at least 1% of the ranking's total (foldRows) ---- */
  const [foldOpen, setFoldOpen] = useState(false);
  const { shown, folded } = foldRows(d, rows);
  const foldShown = foldOpen || folded.some((r) => r.id === openRow);
  const rowsCounted = rowsNote(d, shown, folded);

  const shownValue = (r: AnalysisRow, c: PivotHeader) => shownCell(d, r, c, mode);
  const fmtShown = (v: number | null) => (mode === "value" ? fmtValue(m, v) : fmtPct(v));

  /* ---- Shading: five steps by rank among cells of 10 requests or more, and of 1% of the largest unless low is notable ---- */
  const lowNotable = mode === "value" && LOW_IS_NOTABLE.has(m);
  const heat = new Map<string, number>();
  if (split) {
    const values: [string, number][] = [];
    let max = 0;
    for (const r of rows) {
      for (const c of d.columns) {
        if ((r.cells[c.id]?.calls ?? 0) < 10) continue;
        const v = shownValue(r, c);
        if (v === null) continue;
        values.push([`${r.id}${SEP}${c.id}`, v]);
        max = Math.max(max, v);
      }
    }
    const ranked = lowNotable ? values : values.filter(([, v]) => v > 0 && v >= max * 0.01);
    ranked.sort((a, b) => (lowNotable ? a[1] - b[1] : b[1] - a[1]));
    for (const [i, [id]] of ranked.entries()) heat.set(id, Math.ceil(((ranked.length - i) * 5) / ranked.length));
  }

  /* ---- Changes against the baseline ---- */
  const rowsUnmatched = Boolean(cmp) && !rowsMatched(d);
  const cellsUnmatched = Boolean(cmp?.unmatched);
  const unmatchedNote = unmatchedReason(d);
  const deltaText = (cur: unknown, prev: number | null): string => fmtChangeOf(m, changeOf(m, num(cur), prev));
  const rowDelta = (r: AnalysisRow) => {
    const prev = prevOf(d, r.id);
    let title: string | undefined;
    if (rowsUnmatched) title = unmatchedNote;
    else if (prev !== null) title = t("Previous: {value}", { value: fmtMetric(m, prev) });
    return { text: fmtChangeOf(m, rowChange(d, r)), title };
  };
  const totalDelta = () => fmtChangeOf(m, totalChange(d));

  /* ---- Pinned columns: name, total and change stay in view while the cells scroll sideways ---- */
  // Where the second and third columns stick follows the widths of the first two header cells, which a
  // ResizeObserver reports as they change; it watches them again whenever the header row is drawn anew.
  const tableRef = useRef<HTMLTableElement | null>(null);
  const pinRef = useRef<{ ro: ResizeObserver | null; cells: Element[] }>({ ro: null, cells: [] });
  useLayoutEffect(() => {
    const cells = tableRef.current?.tHead?.rows[0]?.cells;
    const pin = pinRef.current;
    if (!cells || cells.length < 2 || typeof ResizeObserver === "undefined") return;
    if (cells[0] === pin.cells[0] && cells[1] === pin.cells[1]) return;
    pin.ro?.disconnect();
    pin.ro = new ResizeObserver(() => {
      const head = tableRef.current?.tHead?.rows[0]?.cells;
      const box = tableRef.current?.closest<HTMLElement>(".tbl");
      if (!head || head.length < 2 || !box) return;
      const a = head[0].getBoundingClientRect().width;
      box.style.setProperty("--aa-pin1", `${a}px`);
      box.style.setProperty("--aa-pin2", `${a + head[1].getBoundingClientRect().width}px`);
    });
    pin.cells = [cells[0], cells[1]];
    for (const el of pin.cells) pin.ro.observe(el);
  });
  useEffect(() => () => pinRef.current.ro?.disconnect(), []);

  /* ---- Menus ---- */
  const [menu, setMenu] = useState<{ name: "card" | "info"; anchor: HTMLElement } | null>(null);
  const openMenu = (name: "card" | "info") => (e: React.MouseEvent<HTMLElement>) => {
    const anchor = e.currentTarget;
    setMenu((prev) => (prev?.name === name ? null : { name, anchor }));
  };

  /** Names sort ascending first, numbers descending; a third click goes back to the ranking. */
  const sortHead = (by: string, label: React.ReactNode, className: string, full?: string, title?: string) => {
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
        className={className}
        full={full}
        title={title}
        onSort={() => onGo({ sort: next() })}
      />
    );
  };

  const rowName = (r: AnalysisRow) => (
    <span className="aa-link" title={r.extra ? `${dimTip(d.rowDim, r, true)} · ${r.extra}` : dimTip(d.rowDim, r)}>
      <span className={MONO_DIMS.includes(d.rowDim) && r.id !== OTHER ? "mono" : undefined}>
        {dimName(d.rowDim, r, Boolean(r.extra))}
      </span>
      {r.extra && (
        <>
          {" "}
          <span className="faint">{r.extra}</span>
        </>
      )}
    </span>
  );

  // The columns shown become the rows: a time dimension the service made coarser is swapped as shown. A sort by one
  // column names a column that is gone, and a share of the row is a share of the column once they swap.
  const swap = () => {
    if (!d.colDim) return;
    const swapped: Record<Share, Share> = { value: "value", row: "col", col: "row" };
    onChangeShare(swapped[share]);
    onGo({
      rows: d.colDim,
      cols: d.rowDim,
      cell: null,
      sort: /^-?(col|pct):/.test(d.sort) ? null : d.sort || null,
    });
  };

  /* ---- The card's head: one sentence of pickers ---- */
  const [rowsBefore, rowsAfter] = around(t("rows by {dim}"), "{dim}");
  const [colsBefore, colsAfter] = around(t("columns by {dim}"), "{dim}");
  const [vsBefore, vsAfter] = around(t("vs {period}"), "{period}");
  const head = (
    <div className="aa-sentence">
      <SentencePick name="metric" label={t("Metric")} value={mName} onOpenPicker={onOpenPicker} />
      <span className="aa-clause">
        <span className="aa-dot" aria-hidden="true" />
        {rowsBefore}
        <SentencePick name="rows" label={t("Row")} value={d.dims[d.rowDim]} onOpenPicker={onOpenPicker} />
        {rowsAfter}
      </span>
      <span className="aa-clause">
        <span className="aa-dot" aria-hidden="true" />
        {split && colsBefore}
        <SentencePick
          name="cols"
          label={t("Column")}
          value={d.colDim ? d.dims[d.colDim] : t("No split")}
          onOpenPicker={onOpenPicker}
        />
        {split && colsAfter}
        {split && (
          <button
            type="button"
            className="aa-icon aa-swap"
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
      </span>
      <span className="aa-clause">
        <span className="aa-dot" aria-hidden="true" />
        {vsBefore}
        <SentencePick
          name="vs"
          label={t("Compare with")}
          value={cmp ? cmp.label : t("None")}
          onOpenPicker={onOpenPicker}
        />
        {vsAfter}
      </span>
      <span className="grow" />
      <button
        type="button"
        className="aa-icon"
        aria-label={t("More actions")}
        title={t("More actions")}
        aria-haspopup="menu"
        aria-expanded={menu?.name === "card"}
        data-menu="card"
        onMouseDown={(e) => e.stopPropagation()}
        onClick={openMenu("card")}
      >
        <MoreIcon />
      </button>
    </div>
  );

  /* ---- The notes behind ⋯ and ⓘ ---- */
  // magpie names a session's project folder only in its live trace, so a split by folder has a blank part.
  const noFolder =
    (d.rowDim === "folder" && d.rows.find((r) => r.id === "")) ||
    (d.colDim === "folder" && d.columns.find((c) => c.id === "")) ||
    null;
  const notes = [
    t("A retried request counts once; a failed try handed on to another account adds its tokens and cost only."),
    d.rowsCut > 0
      ? t("{n} more {n:row is|rows are} merged into Other to keep this page small; Copy CSV has every row.", {
          n: fmtCount(d.rowsCut),
        })
      : "",
    noFolder && totalCost
      ? t(
          "{share} of the cost has no known project folder: magpie names a session's folder only in its live trace, so sessions that ran while Insights was not reading it have none.",
          { share: fmtPct((num(noFolder.stat.cost) || 0) / totalCost) },
        )
      : "",
  ].filter(Boolean);
  const truncated = d.rows.some((r) => r.id === OTHER) || d.columns.some((c) => c.id === OTHER);
  const darker = lowNotable
    ? t("Darker: lower {metric}", { metric: mName })
    : t("Darker: higher {metric}", { metric: mName });
  const infoLines = [
    split
      ? t(
          "Shades rank the cells in five steps. Cells of fewer than 10 requests stay plain, as do cells under 1% of the largest unless the lowest are the ones to look at.",
        )
      : "",
    t(
      "Amber marks a cost per request of $0.20 or more, a cache hit rate under 78% or a failure rate of 5% or more, in rows of at least 10 requests and 1% of the cost.",
    ),
    timeRows || d.all
      ? ""
      : t("Rows under 1% of the total {metric} fold away, and at most 15 show until you open the rest.", {
          metric: t(METRIC_NAMES[rankMetric]),
        }),
  ].filter(Boolean);

  /* ---- Table ---- */
  const deltaCol = Boolean(cmp) && !phone;
  const trend = d.trend;
  const trendTitle = t("{metric} over the range", { metric: mName });
  const trendCell = (r: AnalysisRow) =>
    trend && (
      <td className="aa-trend">
        {trend.rows[r.id] && (
          <TrendLine
            trend={trend}
            values={trend.rows[r.id]}
            metric={m}
            label={`${dimName(d.rowDim, r)}: ${trendTitle}`}
            onShowTip={onShowTip}
            onHideTip={onHideTip}
          />
        )}
      </td>
    );
  const flatCols = split ? [] : tableColumns(m, Boolean(cmp));
  const colCount = (split ? 2 + d.columns.length : 1 + flatCols.length) + (deltaCol ? 1 : 0) + (trend ? 1 : 0);

  const tipFor = (r: AnalysisRow, c: PivotHeader, x: PivotCell, id: string) => {
    const prev = prevOf(d, id, true);
    const cellValue = x[m] ?? 0;
    const rowTotal = r.stat[m] ?? 0;
    const colTotal = c.stat[m] ?? 0;
    return (
      <>
        <b>
          {dimName(d.rowDim, r)} · {dimName(d.colDim, c)}
        </b>
        <div>
          <span>{t("Cost")}</span> {fmtMoney(x.cost)}
        </div>
        {x.unpriced ? <div className="warn-text">{t("{n} unpriced excluded", { n: fmtCount(x.unpriced) })}</div> : null}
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
            <span>{t("Share of row {metric}", { metric: mName })}</span> {fmtPct(Math.min(1, cellValue / rowTotal))}
          </div>
        )}
        {additive && colTotal > 0 && (
          <div>
            <span>{t("Share of column {metric}", { metric: mName })}</span> {fmtPct(Math.min(1, cellValue / colTotal))}
          </div>
        )}
        {cmp && cellsUnmatched && <div>{unmatchedNote}</div>}
        {cmp && prev !== null && (
          <div>
            <span>{cmp.label}</span> {fmtMetric(m, prev)} ({deltaText(x[m], prev)})
          </div>
        )}
      </>
    );
  };

  const detailRow = (r: AnalysisRow) => {
    const col = openCol === undefined ? undefined : d.columns.find((c) => c.id === openCol);
    const cell = d.cell && loadedId === openId ? d.cell : undefined;
    return (
      <tr key={`${r.id}${SEP}detail`} className="sub aa-detail-row">
        <td colSpan={colCount}>
          <CellDetail
            d={d}
            cell={cell}
            rowName={dimName(d.rowDim, r)}
            colName={col ? dimName(d.colDim, col) : (openCol ?? "")}
            prev={prevOf(d, openId ?? "", openCol !== undefined)}
            deltaText={deltaText}
            phone={phone}
            totalCost={totalCost}
            onGo={onGo}
            onClose={close}
            onOpenPicker={onOpenPicker}
            onShowTip={onShowTip}
            onHideTip={onHideTip}
          />
        </td>
      </tr>
    );
  };

  const splitRow = (r: AnalysisRow) => {
    const open = openRow === r.id;
    const delta = cmp ? rowDelta(r) : null;
    return (
      <tr key={r.id} className={open && openCol === undefined ? "picked" : undefined} aria-expanded={open || undefined}>
        <td
          className="aa-name"
          role="button"
          aria-pressed={open && openCol === undefined}
          {...pressable(() => toggle(r.id))}
        >
          {rowName(r)}
        </td>
        <td className="n aa-total">
          <b>{fmtValue(m, r.stat[m])}</b>
          {phone && delta && <small className="aa-under">{delta.text}</small>}
        </td>
        {deltaCol && delta && (
          <td className="n aa-delta" title={delta.title}>
            {delta.text}
          </td>
        )}
        {trendCell(r)}
        {d.columns.map((c) => {
          const x = r.cells[c.id];
          if (!x || !(x.calls || x.rejected)) {
            return (
              <td key={c.id} className="n heat faint">
                —
              </td>
            );
          }
          const id = cellKey(r.id, c.id);
          const v = shownValue(r, c);
          const step = heat.get(id);
          const label = x.calls ? fmtShown(v) : t("Rejected {n} {n:time|times}", { n: fmtCount(x.rejected) });
          return (
            <td
              key={c.id}
              className={`n heat aa-cell${step ? ` aa-h${step}` : ""}${id === openId ? " picked-cell" : ""}`}
              role="button"
              aria-pressed={id === openId}
              aria-label={`${dimName(d.rowDim, r)} · ${dimName(d.colDim, c)}: ${label}`}
              onMouseMove={(e) => onShowTip(tipFor(r, c, x, id), e)}
              onMouseLeave={onHideTip}
              {...pressable(() => toggle(r.id, c.id))}
            >
              {label}
            </td>
          );
        })}
      </tr>
    );
  };

  const flatRow = (r: AnalysisRow) => {
    const open = openRow === r.id;
    const delta = cmp ? rowDelta(r) : null;
    const [first, ...rest] = flatCols;
    const fig = (k: Metric) => {
      const text = fmtValue(k, r.stat[k]);
      return r.id !== OTHER && warns(k, r.stat, totalCost) ? <span className="aa-warn">{text}</span> : text;
    };
    return (
      <tr
        key={r.id}
        className={open ? "picked" : undefined}
        aria-expanded={open || undefined}
        {...pressable(() => toggle(r.id))}
      >
        <td className="aa-name">{rowName(r)}</td>
        <td className="n aa-total">
          <b>{fig(first)}</b>
          {phone && delta && <small className="aa-under">{delta.text}</small>}
        </td>
        {deltaCol && delta && (
          <td className="n aa-delta" title={delta.title}>
            {delta.text}
          </td>
        )}
        {trendCell(r)}
        {rest.map((k) => (
          <td key={k} className="n">
            {fig(k)}
          </td>
        ))}
      </tr>
    );
  };

  const rowsOf = (list: AnalysisRow[]) =>
    list.flatMap((r) => {
      const tr = split ? splitRow(r) : flatRow(r);
      return openRow === r.id ? [tr, detailRow(r)] : [tr];
    });

  const foldRow = folded.length > 0 && (
    <tr className="aa-fold" key="fold">
      <td colSpan={colCount}>
        <button type="button" className="aa-fold-btn" aria-expanded={foldShown} onClick={() => setFoldOpen(!foldShown)}>
          <ExpandCaret open={foldShown} />
          {rowsCounted.fold}
        </button>
      </td>
    </tr>
  );

  const [firstCol, ...restCols] = flatCols;
  // Where rows do not line up with the baseline they have no change to sort by (the service drops such a sort).
  let changeHead: React.ReactNode = null;
  if (cmp && rowsUnmatched) {
    changeHead = (
      <th key="delta" className="n aa-delta" title={unmatchedNote}>
        <span className="th-sort">{t("Change")}</span>
      </th>
    );
  } else if (cmp) {
    changeHead = sortHead(
      "delta",
      t("Change"),
      "n aa-delta",
      t("{metric} vs {period}", { metric: mName, period: cmp.label }),
    );
  }
  const trendHead = trend && (
    <th className="aa-trend" title={trendTitle}>
      <span className="th-sort">{t("Trend")}</span>
    </th>
  );
  const thead = split ? (
    <tr>
      {sortHead("name", d.dims[d.rowDim], "aa-name")}
      {sortHead(
        "total",
        additive ? t("Total") : t("Overall"),
        "n aa-total",
        additive ? t("{metric}, total", { metric: mName }) : t("{metric}, overall", { metric: mName }),
      )}
      {deltaCol && changeHead}
      {trendHead}
      {d.columns.map((c) =>
        sortHead(
          colSort(c.id),
          <span>
            <span className="th-name">{dimName(d.colDim, c, Boolean(c.extra))}</span>
            {c.extra && <span className="faint"> {c.extra}</span>}
          </span>,
          `n${MONO_DIMS.includes(d.colDim) && c.id !== OTHER ? " mono" : ""}`,
          undefined,
          c.extra ? `${dimTip(d.colDim, c, true)} · ${c.extra}` : dimTip(d.colDim, c),
        ),
      )}
    </tr>
  ) : (
    <tr>
      {sortHead("name", d.dims[d.rowDim], "aa-name")}
      {sortHead("total", shortName(firstCol), "n aa-total", t(METRIC_NAMES[firstCol]))}
      {deltaCol && changeHead}
      {trendHead}
      {restCols.map((k) => sortHead(`eff:${k}`, shortName(k), "n", t(METRIC_NAMES[k])))}
    </tr>
  );

  // A ratio's row and column figures are its value over all their requests, not a sum.
  let totalName = additive ? t("Total") : t("Overall");
  if (split && additive) totalName = t("Column total");
  const tfoot = (
    <tr>
      <td>{totalName}</td>
      <td className="n aa-total">
        {fmtValue(m, d.total[m])}
        {phone && cmp && <small className="aa-under">{totalDelta()}</small>}
      </td>
      {deltaCol && <td className="n aa-delta">{totalDelta()}</td>}
      {trend && <td className="aa-trend" />}
      {split
        ? d.columns.map((c) =>
            // A column of rejected requests alone sums nothing, as its cells say, but the rejections it counts.
            c.stat.calls || (m === "rejected" && c.stat.rejected) ? (
              <td key={c.id} className="n">
                {fmtValue(m, c.stat[m])}
              </td>
            ) : (
              <td key={c.id} className="n faint">
                —
              </td>
            ),
          )
        : restCols.map((k) => (
            <td key={k} className="n">
              {fmtValue(k, d.total[k])}
            </td>
          ))}
    </tr>
  );

  const preset = PRESETS.find((p) => p.rows === d.rowDim && p.cols === d.colDim && p.metric === m);

  return (
    <>
      <div className="aa-presets" role="group" aria-label={t("Presets")}>
        {PRESETS.map((p) => (
          <button
            key={p.name}
            type="button"
            className={`aa-preset${p === preset ? " on" : ""}`}
            aria-pressed={p === preset}
            onClick={() => onGo({ rows: p.rows, cols: p.cols, metric: p.metric, sort: null, cell: null, parts: null })}
          >
            {t(p.name)}
          </button>
        ))}
      </div>

      <Card className="aa-card" head={head}>
        <TableScroll
          className={`aa-table${split ? " aa-pinned" : ""}${deltaCol && split ? " aa-pin3" : ""}${timeRows ? " aa-compact" : ""}`}
        >
          <table
            ref={tableRef}
            onMouseEnter={() => {
              hoverRef.current = true;
            }}
            onMouseLeave={() => {
              hoverRef.current = false;
              onHideTip();
            }}
          >
            <thead>{thead}</thead>
            <tbody>
              {d.rows.length ? (
                <>
                  {rowsOf(shown)}
                  {foldRow}
                  {foldShown && rowsOf(folded)}
                </>
              ) : (
                <EmptyRow cols={colCount} hint={t("Pick a longer range or clear the filters.")}>
                  {t("No requests in this time range")}
                </EmptyRow>
              )}
            </tbody>
            {d.rows.length > 0 && <tfoot>{tfoot}</tfoot>}
          </table>
        </TableScroll>
        <div className="aa-caption">
          <span>
            {rowsCounted.caption}
            {split && ` · ${darker}`}
            {d.colFrom && (
              <>
                {" · "}
                <span className="warn-text">
                  {t("This range has too many {from} columns, so columns are by {to}.", {
                    from: d.dims[d.colFrom],
                    to: d.dims[d.colDim || d.colFrom],
                  })}
                </span>
              </>
            )}
            {cmp?.unmatched && ` · ${unmatchedNote}`}
          </span>
          <button
            type="button"
            className="aa-icon aa-info"
            aria-label={t("How to read this table")}
            title={t("How to read this table")}
            aria-haspopup="dialog"
            onMouseDown={(e) => e.stopPropagation()}
            onClick={openMenu("info")}
          >
            <InfoIcon />
          </button>
        </div>
      </Card>

      {menu?.name === "card" && (
        <MenuPop anchor={menu.anchor} label={t("More actions")} onClose={() => setMenu(null)}>
          <MenuItem
            onClick={() => {
              setMenu(null);
              onCopyTable(menu.anchor);
            }}
          >
            {t("Copy CSV")}
          </MenuItem>
          {(truncated || d.all || d.colFrom) && (
            <MenuItem
              onClick={() => {
                setMenu(null);
                onGo({ all: d.all ? null : 1, cell: null });
              }}
            >
              {d.all ? t("Show top rows only") : t("Show all rows and columns")}
            </MenuItem>
          )}
          {notes.map((n) => (
            <p key={n} className="aa-menu-note">
              {n}
            </p>
          ))}
        </MenuPop>
      )}
      {menu?.name === "info" && (
        <MenuPop anchor={menu.anchor} label={t("How to read this table")} width={320} onClose={() => setMenu(null)}>
          {infoLines.map((n) => (
            <p key={n} className="aa-menu-note">
              {n}
            </p>
          ))}
        </MenuPop>
      )}
    </>
  );
}

/**
 * The open row's or cell's details, one row under it as tall from the pick until its figures arrive: four figures
 * with the rest behind ▸ More, its trend over its own span, and its breakdown by one dimension.
 */
function CellDetail({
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
  const fr = c ? filterOf(d.rowDim, c.row) : null;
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
