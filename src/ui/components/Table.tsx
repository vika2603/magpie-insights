// Tables: column headers, the sortable header, TableScroll that lays every table out one way, the empty row and the
// pager under a paged table.
import type React from "react";
import { Children, createContext, isValidElement, useContext, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { t } from "../../shared/i18n";
import { ArrowIcon } from "./Icons";

/** True inside the copy of a header row that TableScroll keeps in view: its controls stay out of the Tab order. */
const HeadCopy = createContext(false);

/** A column header; with `full`, `label` is a short name and `full` its tooltip and the name assistive technology reads. */
export function Th({ label, full, className }: { label: string; full?: string; className?: string }) {
  return (
    <th className={className} title={full} aria-label={full}>
      {label}
    </th>
  );
}

/**
 * A sortable column header: a real button inside the th, with aria-sort on the column sorted by. With `full`, the
 * label is a short name and `full` the tooltip and the button's accessible name.
 */
export function SortTh({
  label,
  active,
  desc,
  onSort,
  className,
  title,
  full,
}: {
  label: React.ReactNode;
  active: boolean;
  desc: boolean;
  onSort: () => void;
  className?: string;
  title?: string;
  full?: string;
}) {
  const copy = useContext(HeadCopy);
  let sort: "ascending" | "descending" | undefined;
  if (active) sort = desc ? "descending" : "ascending";
  return (
    <th className={className} aria-sort={sort} title={title ?? full}>
      <button type="button" className="th-sort" aria-label={full} tabIndex={copy ? -1 : undefined} onClick={onSort}>
        {label}
        {active && <ArrowIcon dir={desc ? "down" : "up"} />}
      </button>
    </th>
  );
}

/** How the header row's copy is laid out: the table's width and its shown header cells' widths, as drawn. */
interface HeadLayout {
  width: number;
  cols: number[];
}

const sameLayout = (a: HeadLayout | null, b: HeadLayout | null) =>
  a === b ||
  (a !== null &&
    b !== null &&
    a.width === b.width &&
    a.cols.length === b.cols.length &&
    a.cols.every((w, i) => w === b.cols[i]));

/** Scrolls each of `to` sideways to where `from` is. */
const follow = (from: HTMLElement | null, ...to: (HTMLElement | null)[]) => {
  if (!from) return;
  for (const el of to) if (el && Math.abs(el.scrollLeft - from.scrollLeft) >= 1) el.scrollLeft = from.scrollLeft;
};

/**
 * Every table in a card, laid out one way. Its first column stays in place while the others scroll sideways in the
 * card, with a cue on each side that has columns out of view. A copy of its header row lies over the table's own
 * and sticks under the page's header while the rows scroll by. A table wider than its card hides its box's bar and,
 * as magpie's ledger does (.led-hscroll), shows one on the window's bottom edge instead.
 * The child is one <table>; its <thead>, if it has one, has one row.
 */
export function TableScroll({
  className = "",
  children,
}: {
  className?: string;
  children: React.ReactElement<{ className?: string; children?: React.ReactNode }>;
}) {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const headRef = useRef<HTMLDivElement | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);
  const observer = useRef<ResizeObserver | null>(null);
  const observed = useRef<Element[]>([]);
  // The table's scroll width while it is wider than the box; 0 when it fits.
  const [wide, setWide] = useState(0);
  // Which sides have columns out of view: "l", "r", both or neither.
  const [more, setMore] = useState("");
  const [head, setHead] = useState<HeadLayout | null>(null);
  const thead = Children.toArray(children.props.children).find((c) => isValidElement(c) && c.type === "thead");

  const edges = (box: HTMLElement) => {
    const left = box.scrollLeft > 1;
    const right = box.scrollLeft + box.clientWidth < box.scrollWidth - 1;
    // The first column sticks only under more-left, so the classes go on in the frame of the scroll itself; the
    // render the state brings comes a frame or more later, and the column would slide away and snap back meanwhile.
    box.parentElement?.classList.toggle("more-left", left);
    box.parentElement?.classList.toggle("more-right", right);
    setMore(`${left ? "l" : ""}${right ? "r" : ""}`);
  };
  /** Scrolls the box to where the header copy or the bar was scrolled, and marks its edges in the same frame. */
  const lead = (from: HTMLElement | null) => {
    follow(from, boxRef.current);
    if (boxRef.current) edges(boxRef.current);
  };
  const headCells = (box: HTMLElement) => [
    ...box.querySelectorAll<HTMLElement>(":scope > table > thead > tr:first-child > th"),
  ];
  const measure = () => {
    const box = boxRef.current;
    const table = box?.firstElementChild;
    if (!box || !table) return;
    // The box's scroll width as the table alone makes it, whatever an open row's details hold: they are laid out by
    // whether the table is wide, so they must not decide it.
    const pad = getComputedStyle(box);
    const width = Math.round(
      table.getBoundingClientRect().width + parseFloat(pad.paddingLeft) + parseFloat(pad.paddingRight),
    );
    setWide(width > box.clientWidth + 1 ? width : 0);
    edges(box);
    // a column a narrow box leaves out (.opt-col) is left out of the copy too, which lies in the same container
    const cols = headCells(box)
      .filter((th) => th.getClientRects().length > 0)
      .map((th) => th.getBoundingClientRect().width);
    const next = cols.length ? { width: table.getBoundingClientRect().width, cols } : null;
    setHead((prev) => (sameLayout(prev, next) ? prev : next));
  };

  // A resize lays the copy out again before the frame is drawn, so its columns never lag the table's.
  useLayoutEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => flushSync(measure));
    observer.current = ro;
    return () => {
      ro.disconnect();
      observer.current = null;
      observed.current = [];
    };
  }, []);
  // After each render, which may have replaced the header's cells: watch the box, the table and the cells.
  useLayoutEffect(() => {
    const box = boxRef.current;
    const ro = observer.current;
    if (!box) return;
    const els = [box, ...(box.firstElementChild ? [box.firstElementChild] : []), ...headCells(box)];
    if (ro && (els.length !== observed.current.length || els.some((el, i) => el !== observed.current[i]))) {
      ro.disconnect();
      for (const el of els) ro.observe(el);
      observed.current = els;
    }
    measure();
    follow(box, headRef.current, barRef.current);
  });

  return (
    <div
      className={`tbl${wide ? " wide" : ""}${more.includes("l") ? " more-left" : ""}${more.includes("r") ? " more-right" : ""}${className ? ` ${className}` : ""}`}
    >
      <div
        ref={boxRef}
        className="scroll"
        onScroll={(e) => {
          follow(e.currentTarget, headRef.current, barRef.current);
          edges(e.currentTarget);
        }}
      >
        {children}
      </div>
      {thead && head && (
        // The copy takes the pointer, the table's own header row the keyboard and assistive technology; a press on
        // the copy leaves the focus where it was.
        <div className="tbl-head" aria-hidden="true" onMouseDown={(e) => e.preventDefault()}>
          <div ref={headRef} className="tbl-head-view" onScroll={() => lead(headRef.current)}>
            <table className={children.props.className} style={{ width: head.width, tableLayout: "fixed" }}>
              <colgroup>
                {head.cols.map((w, i) => (
                  <col key={i} style={{ width: w }} />
                ))}
              </colgroup>
              <HeadCopy.Provider value={true}>{thead}</HeadCopy.Provider>
            </table>
          </div>
        </div>
      )}
      {wide > 0 && (
        <div ref={barRef} className="hscroll" aria-hidden="true" tabIndex={-1} onScroll={() => lead(barRef.current)}>
          <div style={{ width: wide }} />
        </div>
      )}
    </div>
  );
}

/** Previous and Next around `label`, under a table of `pages` pages; `onPage` gets the page to show. */
export function Pager({
  page,
  pages,
  label,
  onPage,
}: {
  page: number;
  pages: number;
  label: string;
  onPage: (page: number) => void;
}) {
  return (
    <div className="pager">
      {page > 1 && (
        <button type="button" className="text action" onClick={() => onPage(page - 1)}>
          {t("Previous page")}
        </button>
      )}
      <span>{label}</span>
      {page < pages && (
        <button type="button" className="text action" onClick={() => onPage(page + 1)}>
          {t("Next page")}
        </button>
      )}
    </div>
  );
}

/**
 * The figures a ranking table leaves out of its rows on a phone (.phone-list in app.css), for an open row's details:
 * each under its column's name, a `wide` one, such as a model id, on a line of its own; then `children`, the controls
 * the hidden cells hold. Drawn on a phone only, where the rows show their name and ranked figure alone.
 */
export function PhoneFigs({
  items,
  children,
}: {
  items: [string, React.ReactNode, boolean?][];
  children?: React.ReactNode;
}) {
  return (
    <>
      <dl className="phone-figs">
        {items.map(([label, value, wide]) => (
          <div key={label} className={wide ? "wide" : undefined}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      {children && <div className="phone-acts">{children}</div>}
    </>
  );
}

/** magpie's empty state: what is missing in bold, and what to try below it. */
export function EmptyRow({ cols, children, hint }: { cols: number; children: React.ReactNode; hint?: string }) {
  return (
    <tr className="empty-row">
      <td colSpan={cols} className="empty-state">
        <b>{children}</b>
        {hint}
      </td>
    </tr>
  );
}
