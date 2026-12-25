import type React from "react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  changeOf,
  flatColumns,
  fmtChangeOf,
  foldRows,
  isTimeDim,
  ownIdOf,
  prevOf,
  rowChange,
  rowDimOf,
  rowsMatched,
  rowsNote,
  type Share,
  shareMode,
  shownCell,
  totalChange,
  unmatchedReason,
} from "../../shared/analysisTable";
import { cellParam, expandedParam, pathOf } from "../../shared/cellParam";
import type { Metric } from "../../shared/constants";
import { METRIC_NAMES, OTHER, RATIO_METRICS } from "../../shared/constants";
import { t } from "../../shared/i18n";
import type { LoadedPage } from "../../shared/types";
import type { AnalysisRow, PivotHeader } from "../../shared/views";
import { dimName, dimTip } from "../accountNames";
import {
  cardNotes,
  cellKey,
  heatSteps,
  howToRead,
  isOther,
  LOW_IS_NOTABLE,
  num,
  readingNotes,
  rowPathText,
  SEP,
  shortName,
} from "../analysisCells";
import { ExpandCaret } from "../components/Icons";
import { MenuItem, MenuPop } from "../components/Menu";
import { Card, type HideTipFn, pressable, type ShowTipFn } from "../components/Primitives";
import { EmptyRow, SortTh, TableScroll } from "../components/Table";
import { MONO_DIMS } from "../constants";
import { noRequestsText } from "../emptyText";
import { fmtCount, fmtMetric, fmtPct, fmtShort, warns } from "../format";
import type { LocalUi, UrlChanges } from "../urlState";
import { AnalysisControls, InfoIcon, MAX_LEVELS } from "./AnalysisMenus";
import { CauseLine } from "./CauseLine";
import { CellDetail } from "./CellDetail";
import { CellTip } from "./CellTip";
import { MetricsMenu } from "./MetricsMenu";
import { TrendLine } from "./TrendLine";
import { usePinnedColumns } from "./usePinnedColumns";
import "../styles/analysis.css";

export interface AnalysisViewProps {
  state: LoadedPage<"analysis">;
  share: Share;
  onChangeShare: (share: Share) => void;
  causesOpen: boolean;
  onUi: (patch: Partial<LocalUi>) => void;
  onGo: (changes: UrlChanges, opts?: { replace?: boolean }) => void;
  onOpenPicker: (name: string, btn: HTMLElement) => void;
  onCopyTable: (btn: HTMLElement) => void;
  onShowTip: ShowTipFn;
  onHideTip: HideTipFn;
}

type MenuName = "card" | "info" | "metrics";

/** The page's phone layout (phone.css). */
const PHONE = "(max-width: 720px)";
const watchPhone = (fn: () => void) => {
  const q = window.matchMedia(PHONE);
  q.addEventListener("change", fn);
  return () => q.removeEventListener("change", fn);
};
const isPhone = () => window.matchMedia(PHONE).matches;

export function AnalysisView({
  state,
  share,
  onChangeShare,
  causesOpen,
  onUi,
  onGo,
  onOpenPicker,
  onCopyTable,
  onShowTip,
  onHideTip,
}: AnalysisViewProps) {
  const d = state.data;
  const none = noRequestsText(state.ledger);
  const m = d.metric;
  const split = Boolean(d.colDim);
  const additive = !RATIO_METRICS.includes(m);
  const cmp = d.compare;
  const phone = useSyncExternalStore(watchPhone, isPhone, () => false);
  const mode = shareMode(d, share);
  const mName = t(METRIC_NAMES[m]);
  const timeRows = isTimeDim(d.rowDim);
  // The ranking lights the column it ranks by: the total of an additive metric, else the cost where the table shows
  // it. Time rows come in time order, which no column names.
  let ranking = "";
  if (!timeRows && additive) ranking = "-total";
  else if (!timeRows && !split && flatColumns(d).includes("cost")) ranking = "-eff:cost";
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

  /* ---- The rows opened to those under them: likewise at once ---- */
  const { levels } = d;
  const [asked, setAsked] = useState<ReadonlySet<string> | null>(null);
  useEffect(() => setAsked(null), [d]);
  const opened = asked ?? new Set(Object.keys(d.children ?? {}));
  const setOpened = (next: ReadonlySet<string>) => {
    setAsked(next);
    onGo({ exp: expandedParam(next) }, { replace: true });
  };
  const toggleLevel = (id: string) => {
    const next = new Set(opened);
    if (!next.delete(id)) next.add(id);
    setOpened(next);
  };
  const opens = (r: AnalysisRow, depth: number) => depth < levels.length && !isOther(r);

  /* ---- Row order: kept while the details are open or the pointer is on the table, so a refresh moves nothing ---- */
  const hoverRef = useRef(false);
  const orderRef = useRef<{ key: string; ids: string[] }>({ key: "", ids: [] });
  const orderKey = JSON.stringify([d.rowDim, d.colDim, m, d.sort, d.all, state.filter]);
  let rows = d.rows;
  const kept = orderRef.current;
  if ((openId || opened.size || hoverRef.current) && kept.key === orderKey) {
    const at = new Map(kept.ids.map((id, i) => [id, i]));
    const pos = (r: AnalysisRow) => (r.id === OTHER ? Number.POSITIVE_INFINITY : (at.get(r.id) ?? kept.ids.length));
    rows = [...d.rows].sort((a, b) => pos(a) - pos(b));
  }
  orderRef.current = { key: orderKey, ids: rows.map((r) => r.id) };

  /* ---- Fold: the first rows with at least 1% of the ranking's total (foldRows) ---- */
  const [foldOpen, setFoldOpen] = useState(false);
  const { shown, folded } = foldRows(d, rows);
  const openTop = openRow === null ? null : pathOf(openRow)[0];
  const foldShown = foldOpen || folded.some((r) => r.id === openTop || opened.has(r.id));
  const rowsCounted = rowsNote(d, shown, folded);

  const shownValue = (r: AnalysisRow, c: PivotHeader) => shownCell(d, r, c, mode);
  const fmtShown = (v: number | null) => (mode === "value" ? fmtValue(m, v) : fmtPct(v));

  /* ---- Shading: five steps by rank among cells of 10 requests or more, and of 1% of the largest unless low is notable ---- */
  const lowNotable = mode === "value" && LOW_IS_NOTABLE.has(m);
  const heat = split ? heatSteps(d, rows, mode, lowNotable) : new Map<string, number>();

  /* ---- Changes against the baseline ---- */
  const rowsUnmatched = Boolean(cmp) && !rowsMatched(d);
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
  const tableRef = usePinnedColumns();

  /* ---- Menus ---- */
  const [menu, setMenu] = useState<{ name: MenuName; anchor: HTMLElement } | null>(null);
  const openMenu = (name: MenuName) => (e: React.MouseEvent<HTMLElement>) => {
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
        up={!first}
        className={className}
        full={full}
        title={title}
        onSort={() => onGo({ sort: next() })}
      />
    );
  };

  const rowName = (r: AnalysisRow) => {
    const dim = rowDimOf(d, r);
    const own = { ...r, id: ownIdOf(r) };
    return (
      <span className="aa-link" title={r.extra ? `${dimTip(dim, own, true)} · ${r.extra}` : dimTip(dim, own)}>
        <span className={MONO_DIMS.includes(dim) && !isOther(r) ? "mono" : undefined}>
          {dimName(dim, own, Boolean(r.extra))}
        </span>
        {r.extra && (
          <>
            {" "}
            <span className="faint">{r.extra}</span>
          </>
        )}
      </span>
    );
  };
  /** A row's name, which opens the rows under it where there is a level under it. */
  const nameOf = (r: AnalysisRow, depth: number) => {
    if (!levels.length) return rowName(r);
    const style = { "--aa-depth": depth } as React.CSSProperties;
    if (!opens(r, depth))
      return (
        <span className="aa-level" style={style}>
          {rowName(r)}
        </span>
      );
    return (
      <button
        type="button"
        className="aa-level aa-opens"
        style={style}
        aria-expanded={opened.has(r.id)}
        onClick={() => toggleLevel(r.id)}
      >
        <ExpandCaret open={opened.has(r.id)} />
        {rowName(r)}
      </button>
    );
  };

  // The columns shown become the rows: a time dimension the service made coarser is swapped as shown. A sort by one
  // column names a column that is gone, and a share of the row is a share of the column once they swap.
  const swap = () => {
    if (!d.colDim) return;
    const swapped: Record<Share, Share> = { value: "value", row: "col", col: "row" };
    onChangeShare(swapped[share]);
    onGo({
      rows: d.colDim,
      cols: d.rowDim,
      exp: null,
      cell: null,
      sort: /^-?(col|pct):/.test(d.sort) ? null : d.sort || null,
    });
  };

  /* ---- The notes behind ⋯ and ⓘ ---- */
  const notes = cardNotes(d, totalCost);
  const truncated = d.rows.some((r) => r.id === OTHER) || d.columns.some((c) => c.id === OTHER);
  const infoLines = readingNotes(d);
  // The first cell with requests stands for the others.
  const example = split
    ? shown
        .filter((r) => !isOther(r))
        .flatMap((r) => d.columns.map((c) => ({ r, c })))
        .find(({ r, c }) => c.id !== OTHER && r.cells[c.id]?.calls)
    : undefined;
  let shades: "high" | "low" | null = null;
  if (heat.size) shades = lowNotable ? "low" : "high";
  const reading = howToRead(
    d,
    mode,
    example
      ? {
          row: rowPathText(d, example.r),
          col: dimName(d.colDim, example.c),
          value: fmtShown(shownValue(example.r, example.c)),
        }
      : null,
    shades,
  );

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
            label={`${rowPathText(d, r)}: ${trendTitle}`}
            onShowTip={onShowTip}
            onHideTip={onHideTip}
          />
        )}
      </td>
    );
  const flatCols = split ? [] : flatColumns(d);
  const colCount = (split ? 2 + d.columns.length : 1 + flatCols.length) + (deltaCol ? 1 : 0) + (trend ? 1 : 0);

  const detailRow = (r: AnalysisRow) => {
    const col = openCol === undefined ? undefined : d.columns.find((c) => c.id === openCol);
    const cell = d.cell && loadedId === openId ? d.cell : undefined;
    return (
      <tr key={`${r.id}${SEP}detail`} className="sub aa-detail-row">
        <td colSpan={colCount}>
          <CellDetail
            d={d}
            cell={cell}
            rowName={rowPathText(d, r)}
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

  const rowClass = (depth: number, picked: boolean) =>
    [depth ? "aa-under-row" : "", picked ? "picked" : ""].filter(Boolean).join(" ") || undefined;

  const splitRow = (r: AnalysisRow, depth: number) => {
    const open = openRow === r.id;
    const delta = cmp ? rowDelta(r) : null;
    // The name opens the row's details, or, with levels, the rows under it, and its total the details.
    const details = {
      role: "button",
      "aria-pressed": open && openCol === undefined,
      ...pressable(() => toggle(r.id)),
    };
    return (
      <tr key={r.id} className={rowClass(depth, open && openCol === undefined)} aria-expanded={open || undefined}>
        <td className="aa-name" {...(levels.length ? {} : details)}>
          {nameOf(r, depth)}
        </td>
        <td className="n aa-total" {...(levels.length ? details : {})}>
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
              aria-label={`${rowPathText(d, r)} · ${dimName(d.colDim, c)}: ${label}`}
              onMouseMove={(e) =>
                onShowTip(
                  <CellTip d={d} r={r} c={c} x={x} id={id} unmatchedNote={unmatchedNote} deltaText={deltaText} />,
                  e,
                )
              }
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

  const flatRow = (r: AnalysisRow, depth: number) => {
    const open = openRow === r.id;
    const delta = cmp ? rowDelta(r) : null;
    const [first, ...rest] = flatCols;
    const fig = (k: Metric) => {
      const text = fmtValue(k, r.stat[k]);
      return !isOther(r) && warns(k, r.stat, totalCost) ? <span className="aa-warn">{text}</span> : text;
    };
    return (
      <tr
        key={r.id}
        className={rowClass(depth, open)}
        aria-expanded={open || undefined}
        {...pressable(() => toggle(r.id))}
      >
        <td className="aa-name">{nameOf(r, depth)}</td>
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

  const rowsOf = (list: AnalysisRow[], depth = 0): React.ReactNode[] =>
    list.flatMap((r) => {
      const out = [split ? splitRow(r, depth) : flatRow(r, depth)];
      if (openRow === r.id) out.push(detailRow(r));
      if (!opens(r, depth) || !opened.has(r.id)) return out;
      const under = d.children?.[r.id];
      if (under) return [...out, ...rowsOf(under, depth + 1)];
      return [
        ...out,
        <tr key={`${r.id}${SEP}under`} className="sub" aria-busy="true">
          <td colSpan={colCount} className="aa-loading">
            {t("Loading…")}
          </td>
        </tr>,
      ];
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
  // Dates of one year leave it to their tooltips, for more columns to fit.
  const years = new Set((d.columns ?? []).map((c) => /^\d{4}(?=-\d\d-\d\d)/.exec(c.name)?.[0] ?? ""));
  const oneYear = years.size === 1 && !years.has("");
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
            <span className="th-name">{oneYear ? c.name.slice(5) : dimName(d.colDim, c, Boolean(c.extra))}</span>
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

  return (
    <>
      <Card
        className="aa-card"
        head={
          <AnalysisControls
            d={d}
            mName={mName}
            menuOpen={menu?.name === "card" || menu?.name === "metrics"}
            onOpenPicker={onOpenPicker}
            onOpenMenu={openMenu("card")}
          />
        }
      >
        {d.rows.length > 0 && (
          <p className="aa-reading">
            {reading.map((x) => (
              <span key={x}>{x}</span>
            ))}
          </p>
        )}
        {d.causes && (
          <CauseLine
            d={d}
            causes={d.causes}
            open={causesOpen}
            phone={phone}
            onOpen={(open) => onUi({ causesOpen: open })}
            onGo={onGo}
          />
        )}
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
                <EmptyRow cols={colCount} hint={none.hint}>
                  {none.title}
                </EmptyRow>
              )}
            </tbody>
            {d.rows.length > 0 && <tfoot>{tfoot}</tfoot>}
          </table>
        </TableScroll>
        <div className="aa-caption">
          <span>
            {rowsCounted.caption}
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
          {split ? (
            <MenuItem
              onClick={() => {
                setMenu(null);
                swap();
              }}
            >
              {t("Swap rows and columns")}
            </MenuItem>
          ) : (
            <MenuItem onClick={() => setMenu({ name: "metrics", anchor: menu.anchor })}>
              {t("Choose the figures…")}
            </MenuItem>
          )}
          {levels.length < MAX_LEVELS && (
            <MenuItem
              onClick={() => {
                setMenu(null);
                onOpenPicker(`level:${levels.length}`, menu.anchor);
              }}
            >
              {t("Break each row down further…")}
            </MenuItem>
          )}
          {levels.length > 0 && (
            <MenuItem
              onClick={() => {
                setMenu(null);
                setOpened(new Set(opened.size ? [] : shown.filter((r) => !isOther(r)).map((r) => r.id)));
              }}
            >
              {opened.size ? t("Close every row") : t("Open every row")}
            </MenuItem>
          )}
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
          <MenuItem
            onClick={() => {
              setMenu(null);
              onCopyTable(menu.anchor);
            }}
          >
            {t("Copy CSV")}
          </MenuItem>
          {notes.map((n) => (
            <p key={n} className="menu-note">
              {n}
            </p>
          ))}
        </MenuPop>
      )}
      {menu?.name === "metrics" && <MetricsMenu d={d} anchor={menu.anchor} onGo={onGo} onClose={() => setMenu(null)} />}
      {menu?.name === "info" && (
        <MenuPop anchor={menu.anchor} label={t("How to read this table")} width={320} onClose={() => setMenu(null)}>
          {infoLines.map((n) => (
            <p key={n} className="menu-note">
              {n}
            </p>
          ))}
        </MenuPop>
      )}
    </>
  );
}
