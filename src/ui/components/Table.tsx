// Tables: column headers, the sortable header, TableScroll that lays every table out one way, the empty row and the
// end of a table that loads more.
import type React from "react";
import {
  Children,
  createContext,
  Fragment,
  isValidElement,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { flushSync } from "react-dom";
import { t } from "../../shared/i18n";
import { isNameColumn, nextSort, type Sorting } from "../../shared/sorting";
import { fmtCount } from "../format";
import type { UrlChanges } from "../urlState";
import { useFetchMode } from "../useFetchMode";
import { useMedia } from "../useMedia";
import { ArrowIcon, ArrowLeftIcon, ArrowRightIcon } from "./Icons";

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

/** One order a header offers: its name, whether the rows are in it now and which way, and how they get into it. */
interface SortPart {
  label: React.ReactNode;
  active: boolean;
  desc: boolean;
  onSort: () => void;
  /** Its first way is upwards, as that of names. */
  up?: boolean;
  /** For a short label: the tooltip and the button's accessible name. */
  full?: string;
}

/**
 * A sortable column header: a real button inside the th for each order it offers (`parts`, for a column of two
 * figures), with aria-sort on the column sorted by. Under the pointer, a faint arrow tells which way a click sorts.
 */
export function SortTh({
  parts,
  className,
  title,
  ...only
}: { className?: string; title?: string } & (
  | ({ parts?: undefined } & SortPart)
  | ({ parts: readonly SortPart[] } & { [K in keyof SortPart]?: undefined })
)) {
  const copy = useContext(HeadCopy);
  const orders = parts ?? [only as SortPart];
  const now = orders.find((x) => x.active);
  let sort: "ascending" | "descending" | undefined;
  if (now) sort = now.desc ? "descending" : "ascending";
  return (
    <th className={className} aria-sort={sort} title={title ?? (parts ? undefined : only.full)}>
      {orders.map(({ label, active, desc, onSort, up, full }, i) => (
        <Fragment key={i}>
          {i > 0 && " / "}
          <button
            type="button"
            className={`th-sort${active ? " on" : ""}`}
            aria-label={full}
            title={parts && full}
            tabIndex={copy ? -1 : undefined}
            onClick={onSort}
          >
            {label}
            {active ? (
              <ArrowIcon dir={desc ? "down" : "up"} />
            ) : (
              <span className="sort-hint">
                <ArrowIcon dir={up ? "up" : "down"} />
              </span>
            )}
          </button>
        </Fragment>
      ))}
    </th>
  );
}

/** What a header needs to sort by column `by` a list whose order the address holds (sorting.ts). */
export const sortedBy = (
  now: Sorting,
  by: string,
  onGo: (changes: UrlChanges) => void,
): Pick<SortPart, "active" | "desc" | "up" | "onSort"> => ({
  active: now.sort === by,
  desc: now.desc,
  up: isNameColumn(by),
  onSort: () => onGo({ sort: nextSort(now, by), page: null }),
});

/**
 * How the header row's copy is laid out: the table's width and its shown header cells' widths, as drawn; and, for the
 * name column's switch, the header row's height and the column's right edge from the table's box.
 */
interface HeadLayout {
  width: number;
  cols: number[];
  height: number;
  edge: number;
}

const sameLayout = (a: HeadLayout | null, b: HeadLayout | null) =>
  a === b ||
  (a !== null &&
    b !== null &&
    a.width === b.width &&
    a.height === b.height &&
    a.edge === b.edge &&
    a.cols.length === b.cols.length &&
    a.cols.every((w, i) => w === b.cols[i]));

// Whether the reader narrowed the name column, one choice for every table, kept on this device.
const NARROW_NAMES_KEY = "magpie-insights.narrowNames";
const narrowWatchers = new Set<() => void>();
let narrowNames: boolean | null = null;

const isNarrowNames = (): boolean => {
  if (narrowNames === null) {
    try {
      narrowNames = window.localStorage.getItem(NARROW_NAMES_KEY) === "1";
    } catch {
      narrowNames = false;
    }
  }
  return narrowNames;
};

const watchNarrowNames = (fn: () => void) => {
  narrowWatchers.add(fn);
  return () => {
    narrowWatchers.delete(fn);
  };
};

const setNarrowNames = (on: boolean) => {
  narrowNames = on;
  try {
    if (on) window.localStorage.setItem(NARROW_NAMES_KEY, "1");
    else window.localStorage.removeItem(NARROW_NAMES_KEY);
  } catch {
    /* a sandboxed frame has no storage: the choice lasts while the page is open */
  }
  for (const fn of narrowWatchers) fn();
};

/** Below this width a ranking table (.phone-list in tables.css) shows each row's name and ranked figure alone, unscrolled. */
const RANKING_PHONE = "(max-width: 599.98px)";

/** Where the header copy and the bar were last seen or put sideways, so a scroll event that moved neither is known. */
const placed = new WeakMap<HTMLElement, number>();

/** Scrolls each of `to` sideways to where `from` is. */
const follow = (from: HTMLElement | null, ...to: (HTMLElement | null)[]) => {
  if (!from) return;
  for (const el of to) {
    if (!el || Math.abs(el.scrollLeft - from.scrollLeft) < 1) continue;
    el.scrollLeft = from.scrollLeft;
    placed.set(el, el.scrollLeft);
  }
};

/**
 * Every table in a card, laid out one way. Its first column stays in place while the others scroll sideways in the
 * card, with a cue on each side that has columns out of view. A copy of its header row lies over the table's own
 * and sticks under the page's header while the rows scroll by, on a phone only over a table wider than its card. Such a
 * table hides its box's bar and, as magpie's ledger does (.led-hscroll), shows one on the window's bottom edge instead.
 * A first column of `names` has a switch in the header row, on its right edge, that narrows it for every table at
 * once, so more columns fit beside it on a phone. It shows while the column is held in view and while the column is
 * narrowed; a ranking table on a phone, which never scrolls, has none.
 * The child is one <table>; its <thead>, if it has one, has one row.
 */
export function TableScroll({
  className = "",
  names = true,
  children,
}: {
  className?: string;
  /** False for a first column of short values, such as times, that gains nothing from narrowing. */
  names?: boolean;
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
  const narrow = useSyncExternalStore(watchNarrowNames, isNarrowNames, () => false);
  const rankingPhone = useMedia(RANKING_PHONE);
  const foldable = names && Boolean(thead) && !(rankingPhone && className.split(" ").includes("phone-list"));
  const cut = foldable && narrow;

  const edges = (box: HTMLElement, scrolls = wide > 0) => {
    const left = scrolls && box.scrollLeft > 1;
    const right = scrolls && box.scrollLeft + box.clientWidth < box.scrollWidth - 1;
    // The first column sticks only under more-left, so the classes go on in the frame of the scroll itself; the
    // render the state brings comes a frame or more later, and the column would slide away and snap back meanwhile.
    box.parentElement?.classList.toggle("more-left", left);
    box.parentElement?.classList.toggle("more-right", right);
    setMore(`${left ? "l" : ""}${right ? "r" : ""}`);
  };
  /** Scrolls the box to where the header copy or the bar was scrolled, and marks its edges in the same frame. */
  const lead = (from: HTMLElement | null) => {
    // After a layout change clamps them, as narrowing the names does, Chrome sends the copy and the bar scroll events
    // that move neither; the box may have moved since, and following them would drag it back.
    if (!from || placed.get(from) === from.scrollLeft) return;
    placed.set(from, from.scrollLeft);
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
      table.getBoundingClientRect().width + Number.parseFloat(pad.paddingLeft) + Number.parseFloat(pad.paddingRight),
    );
    const scrolls = width > box.clientWidth + 1;
    setWide(scrolls ? width : 0);
    edges(box, scrolls);
    // a column a narrow box leaves out (.opt-col) is left out of the copy too, which lies in the same container
    const shown = headCells(box).filter((th) => th.getClientRects().length > 0);
    const cols = shown.map((th) => th.getBoundingClientRect().width);
    const next = cols.length
      ? {
          width: table.getBoundingClientRect().width,
          cols,
          height: shown[0].getBoundingClientRect().height,
          edge: Number.parseFloat(pad.paddingLeft) + cols[0],
        }
      : null;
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
      className={`tbl${wide ? " wide" : ""}${more.includes("l") ? " more-left" : ""}${more.includes("r") ? " more-right" : ""}${cut ? " names-cut" : ""}${className ? ` ${className}` : ""}`}
    >
      {foldable && head && (
        // Before the table, so the keyboard reaches it first; it sticks with the header row's copy.
        <div className="name-fold-bar" style={{ height: head.height }}>
          <button
            type="button"
            className="name-fold"
            style={{ left: head.edge }}
            aria-expanded={!cut}
            aria-label={cut ? t("Show names in full") : t("Narrow the name column")}
            title={cut ? t("Show names in full") : t("Narrow the name column")}
            onClick={() => setNarrowNames(!cut)}
          >
            <span className="name-fold-knob">{cut ? <ArrowRightIcon /> : <ArrowLeftIcon />}</span>
          </button>
        </div>
      )}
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

interface MoreRowsProps {
  page: number;
  pages: number;
  /** How many rows are loaded, and how many there are. */
  shown: number;
  total: number;
  /** Loads the rows up to the end of a page. */
  onMore: (page: number) => Promise<void>;
}

/** The end of a table with more rows, which load as it is neared, or by a click where that takes a page load. */
export function MoreRows({ page, pages, shown, total, onMore }: MoreRowsProps) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const auto = useFetchMode();
  const load = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    await onMore(page + 1).finally(() => {
      busyRef.current = false;
      setBusy(false);
    });
  };
  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(() => {
    const el = ref.current;
    // Looked at anew with each page, as one may leave the end in view.
    if (!auto || !el || page >= pages) return;
    // A margin counts for the box that scrolls alone.
    const box = el.closest(".sess-list");
    const root = box && getComputedStyle(box).overflowY === "auto" ? box : document;
    const near = new IntersectionObserver((seen) => seen.some((x) => x.isIntersecting) && void loadRef.current(), {
      root,
      rootMargin: "600px 0px",
    });
    near.observe(el);
    return () => near.disconnect();
  }, [auto, page, pages]);
  if (page >= pages) return null;
  return (
    <div className="more-rows" ref={ref}>
      <button type="button" className="text" disabled={busy} onClick={() => void load()}>
        {busy ? t("Loading…") : t("Load more")}
      </button>
      <span>
        {fmtCount(shown)} / {fmtCount(total)}
      </span>
    </div>
  );
}

/**
 * The figures a ranking table leaves out of its rows on a phone (.phone-list in tables.css), for an open row's details:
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
