// A list whose rows open a session's conversation beside it: that of the sessions and that of the questions asked in
// them. The session open is `sid` in the address, and the time it is opened at `st`. From 1000px of width the list
// narrows to a column and each side scrolls by itself; narrower, the conversation takes the page (session-list.css). Up
// and Down go from row to row, and Esc closes the one open (useShortcuts.ts).
import type React from "react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { filterValueOf } from "../../shared/filters";
import { t } from "../../shared/i18n";
import type { SessionHead, SessionPage } from "../../shared/session";
import type { FilterState } from "../../shared/types";
import type { RequestsData } from "../../shared/views";
import { ArrowLeftIcon } from "../components/Icons";
import { BrandDot, Card, pressable } from "../components/Primitives";
import { ListToggle, type SessionNamed } from "../components/SessionHead";
import { SessionPanel } from "../components/SessionPanel";
import { Pager } from "../components/Table";
import type { SessionPlace } from "../components/useSession";
import { firstDay, fmtCount, fmtMoney, lastDay, magpieDate } from "../format";
import { stopRestore } from "../scrollRestore";
import type { UrlChanges } from "../urlState";
import { ListSplit, useListWidth } from "./ListSplit";
import "../styles/session-list.css";

/** What the lists beside a conversation are given by the view. */
export interface ReadingProps {
  filter: FilterState | undefined;
  /** The key figures over the list. */
  stats: React.ReactNode;
  /** What sorts the list where it is narrow. */
  sorting: React.ReactNode;
  /** The session open, or "", and the time of the request it is opened at. */
  sid: string;
  at: string;
  /** The first page of the session the document was opened with. */
  given?: SessionPage;
  onGo: (changes: UrlChanges, opts?: { replace?: boolean }) => void;
  onAskAi: (prompt: string) => void;
  onCopy: (text: string, btn: HTMLElement | null, what: string) => void;
}

/** What a row opens: a session, at a time in it when it has one. `key` tells the row from the others. */
export interface Opens {
  key: string;
  sid: string;
  at?: string;
}

/** What makes a table row open its session. */
export type RowProps = (row: Opens) => React.HTMLAttributes<HTMLTableRowElement>;

const WHOLE_LOG: UrlChanges = { period: "all", day: null, from: null, to: null, fromAt: null, toAt: null, hours: null };

/** Whether range `f` surely holds all of a session's requests, by magpie's days. */
function holds(f: FilterState | undefined, head: SessionHead): boolean {
  if (!f || f.range === "all") return true;
  const [from, to] = [head.first, head.last].map((x) => magpieDate(Date.parse(x)));
  // A range that starts or ends within a day may cut that day's requests.
  const cutStart = ["24h", "hours", "tonight"].includes(f.range || "") || f.fromAt;
  return (cutStart ? from > firstDay(f) : from >= firstDay(f)) && (f.toAt ? to < lastDay(f) : to <= lastDay(f));
}

const rowOf = (key: string) => document.querySelector<HTMLElement>(`[data-sess-row="${CSS.escape(key)}"]`);
const headerBottom = (): number => document.querySelector("header.bar")?.getBoundingClientRect().bottom || 0;

/**
 * Opens a row's session, and keeps the reader's place as the list narrows and widens: the row picked stays where it is
 * on screen as far as the list can scroll, and the list comes back as it was left, at the row last open.
 */
function useOpenRow(openKey: string, onGo: ReadingProps["onGo"]) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const paneRef = useRef<HTMLDivElement | null>(null);
  const shownRef = useRef("");
  // Whether the reader was in the conversation as another row was opened, whose own then takes the keys.
  const insideRef = useRef(false);
  // The window's scroll position before the first row opened, and where the row picked was on screen.
  const leftRef = useRef<{ y: number; rowTop: number } | null>(null);

  const open = useCallback(
    ({ key, sid, at }: Opens) => {
      if (key === openKey) {
        paneRef.current?.focus({ preventScroll: true });
        return;
      }
      if (!openKey) leftRef.current = { y: window.scrollY, rowTop: rowOf(key)?.getBoundingClientRect().top ?? 0 };
      insideRef.current = paneRef.current?.contains(document.activeElement) ?? false;
      // Back closes the pane, whatever was read in it.
      onGo({ sid, st: at ?? null }, { replace: Boolean(openKey) });
    },
    [openKey, onGo],
  );

  useLayoutEffect(() => {
    const was = shownRef.current;
    shownRef.current = openKey;
    const row = rowOf(openKey || was);
    const left = leftRef.current;
    if (!openKey) {
      leftRef.current = null;
      if (!was) return undefined;
      // Before the next frame is drawn, and after the page's own restore, which it takes over.
      const frame = requestAnimationFrame(() => {
        stopRestore();
        window.scrollTo(0, left?.y ?? 0);
        const r = row?.getBoundingClientRect();
        if (r && (r.top < headerBottom() + r.height || r.bottom > window.innerHeight))
          row?.scrollIntoView({ block: "center" });
        row?.focus({ preventScroll: true });
      });
      return () => cancelAnimationFrame(frame);
    }
    const list = listRef.current;
    if (!list?.offsetWidth) {
      if (was !== openKey && left) paneRef.current?.focus({ preventScroll: true });
      return undefined;
    }
    if (!row) return undefined;
    if (!was && left) list.scrollTop += row.getBoundingClientRect().top - left.rowTop;
    row.scrollIntoView({ block: was || left ? "nearest" : "center" });
    const active = document.activeElement;
    if (insideRef.current) paneRef.current?.focus({ preventScroll: true });
    else if (left && (active === document.body || list.contains(active))) row.focus({ preventScroll: true });
    return undefined;
  }, [openKey]);

  return { listRef, paneRef, open };
}

interface ReadingListProps extends Omit<ReadingProps, "stats" | "sorting" | "at"> {
  data: RequestsData;
  rows: readonly Opens[];
  /** The key of the row open, or "". */
  openKey: string;
  /** Where in its conversation the session opens. */
  place: SessionPlace | undefined;
  named: SessionNamed;
  head: React.ReactNode;
  /** What stands over the table, and under it, while no session is open. */
  top: React.ReactNode;
  end?: React.ReactNode;
  table: (rowProps: RowProps) => React.ReactNode;
  /** The button that leads back to the list where the conversation takes the page. */
  back: string;
}

export function ReadingList({
  data: d,
  filter,
  rows,
  sid,
  openKey,
  place,
  named,
  given,
  head,
  top,
  end,
  table,
  back,
  onGo,
  onAskAi,
  onCopy,
}: ReadingListProps) {
  const { listRef, paneRef, open } = useOpenRow(openKey, onGo);
  // The page the document came with is of the place it was opened at.
  const [givenAt] = useState(openKey);
  const listed = rows.some((x) => x.key === openKey);
  const size = useListWidth();
  const toggledRef = useRef(false);
  const toggle = {
    shut: size.shut,
    onToggle: () => {
      toggledRef.current = true;
      size.set({ shut: !size.shut });
    },
  };
  // The button is drawn anew where it goes to, and keeps the focus.
  useEffect(() => {
    if (toggledRef.current) document.querySelector<HTMLElement>(".sess-browser .list-toggle")?.focus();
    toggledRef.current = false;
  }, [size.shut]);

  useEffect(() => {
    if (!openKey) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const step = { ArrowDown: 1, j: 1, ArrowUp: -1, k: -1 }[e.key];
      if (!step || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      const target = e.target as Element;
      const inPane = paneRef.current?.closest(".sess-read")?.contains(target);
      const inside = inPane || listRef.current?.contains(target);
      if ((target !== document.body && !inside) || target.closest("input, textarea, select")) return;
      // In the pane the arrows scroll the conversation.
      if (e.key.startsWith("Arrow") && inPane) return;
      e.preventDefault();
      const here = rows.findIndex((x) => x.key === openKey);
      const next = rows[here < 0 && step < 0 ? -1 : here + step];
      if (next) open(next);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [openKey, rows, open, listRef, paneRef]);

  // A list with other rows, not the same one read again, starts at its top.
  const { page, sort, search, desc } = d;
  useEffect(() => {
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [page, sort, desc, search]);

  const rowProps: RowProps = (row) => {
    const on = row.key === openKey;
    return {
      className: `req-row${on ? " picked" : ""}`,
      ...{ "data-sess-row": row.key, "data-focus-key": `session:${row.key}` },
      "aria-current": on || undefined,
      ...pressable(() => open(row)),
      // Beside a conversation the list is one stop of the Tab order; the arrows go through it.
      tabIndex: listed && !on ? -1 : 0,
    };
  };

  const close = () => onGo({ sid: null, st: null });
  const onRecords = (of: SessionHead, subagent?: string) =>
    onGo({
      ...(holds(filter, of) ? {} : WHOLE_LOG),
      session: filterValueOf(sid),
      ...(subagent ? { subagent: filterValueOf(subagent) } : {}),
      mode: "records",
      sort: "recent",
      q: null,
      page: null,
      sid: null,
      st: null,
    });

  return (
    <Card
      className={`sess-browser${sid ? " reading" : ""}${sid && size.shut ? " shut" : ""}${d.page > 1 && !sid ? " is-focus" : ""}`}
      head={!sid && head}
    >
      <div className="sess-list" ref={listRef} style={sid ? { width: size.width } : undefined}>
        {sid ? <div className="sess-list-top">{!size.shut && <ListToggle {...toggle} />}</div> : top}
        {table(rowProps)}
        {!sid && end}
        {d.pages > 1 && (
          <Pager
            page={d.page}
            pages={d.pages}
            label={t("Page {page} / {pages} ({total} total)", {
              page: d.page,
              pages: d.pages,
              total: fmtCount(d.shownTotal),
            })}
            onPage={(to) => onGo({ page: to })}
          />
        )}
      </div>
      {sid && !size.shut && <ListSplit list={listRef} size={size} />}
      {sid && (
        <div className="sess-read">
          <button type="button" className="text sess-back" onClick={close}>
            <ArrowLeftIcon />
            {back}
          </button>
          <SessionPanel
            key={openKey}
            id={sid}
            place={place}
            given={given?.id === sid && givenAt === openKey ? given : undefined}
            named={named}
            actions={{
              onClose: close,
              list: toggle,
              onRecords,
              onSession: (to) => onGo({ sid: to, st: null }),
              onKey: (id) => onGo({ callerKey: filterValueOf(id), page: null }),
              onAskAi,
              onCopy,
            }}
            paneRef={paneRef}
          />
        </div>
      )}
    </Card>
  );
}

/** What stands over a list: the figures and the narrow list's sorting, then what the reader should know of it. */
export function ListTop({
  stats,
  sorting,
  notes,
}: {
  stats: React.ReactNode;
  sorting: React.ReactNode;
  notes: readonly (string | false | undefined)[];
}) {
  return (
    <>
      <div className="list-top">
        {stats}
        {sorting}
      </div>
      {notes.map(
        (text) =>
          text && (
            <p key={text} className="sess-note">
              {text}
            </p>
          ),
      )}
    </>
  );
}

/** A row's cost, with a bar of how it compares to the `most` of the list. */
export function CostCell({ cost, most, estimated = false }: { cost: number; most: number; estimated?: boolean }) {
  return (
    <div className="cost-bar-wrap">
      <span
        title={
          estimated
            ? t("magpie's estimate from the transcript, at list prices; this session did not go through the gateway")
            : undefined
        }
      >
        {estimated && "≈ "}
        {fmtMoney(cost)}
      </span>
      <div className="cost-mini-bar">
        <i style={{ width: `${Math.min(100, Math.max(2, (cost / most) * 100)).toFixed(1)}%` }} />
      </div>
    </div>
  );
}

/** The model that cost most, and how many others there were. */
export function ModelsCell({ topModel, modelsCount }: { topModel: string; modelsCount: number }) {
  const others = modelsCount > 1 ? `+${modelsCount - 1}` : "";
  return (
    <span className="brand-inline" title={[topModel, others].filter(Boolean).join(" ")}>
      {topModel && <BrandDot name={topModel} />}
      <span className="mono">{topModel || "—"}</span>
      {others && <span className="faint">{others}</span>}
    </span>
  );
}

/** The largest cost of the rows, which their bars are drawn against. */
export const mostOf = (rows: readonly { cost: number }[]): number => Math.max(0.01, ...rows.map((x) => x.cost));
