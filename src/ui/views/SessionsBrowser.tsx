// The sessions list and, beside it, the conversation of the session open (`sid` in the address). From 1000px of width
// the list narrows to a column and each side scrolls by itself; narrower, the conversation takes the page
// (session-list.css). Up and Down go from session to session, and Esc closes the one open (useShortcuts.ts).
import type React from "react";
import { Fragment, useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { NONE_KEY, type SessionColumn } from "../../shared/constants";
import { filterValueOf } from "../../shared/filters";
import { t } from "../../shared/i18n";
import { type NoTextReason, type SessionHead, type SessionPage, termsOf } from "../../shared/session";
import type { FilterState } from "../../shared/types";
import type { IndexProgress, SessionPassage, SessionRow, SessionsData } from "../../shared/views";
import { ArrowLeftIcon } from "../components/Icons";
import { BrandDot, Card, CardNote, ErrCount, HitRate, pressable } from "../components/Primitives";
import { folderName, type SessionNamed, sessionName } from "../components/SessionHead";
import { SessionPanel } from "../components/SessionPanel";
import { EmptyRow, Pager, SortTh, sortedBy, TableScroll } from "../components/Table";
import type { SessionPlace } from "../components/useSession";
import { firstDay, fmtAgo, fmtClock, fmtCompact, fmtCount, fmtDayName, fmtMoney, lastDay, magpieDate } from "../format";
import { patternOf } from "../foundWords";
import { stopRestore } from "../scrollRestore";
import { useTicking } from "../ticker";
import type { UrlChanges } from "../urlState";
import "../styles/session-list.css";

/** A session is marked active for this long after its last activity. */
const ACTIVE_MS = 2 * 60_000;
const HOUR_MS = 3600_000;
const COLS = 10;

export interface SessionsBrowserProps {
  data: SessionsData;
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

/** The day over a part of the list. */
function dayText(day: string): string {
  if (day === magpieDate()) return t("Today");
  if (day === magpieDate(Date.now() - 24 * HOUR_MS)) return t("Yesterday");
  return day ? fmtDayName(day) : t("Time unknown");
}

/** When a session was last active: how long ago within the hour, else the time, with its date unless `day` is above it. */
function LastActive({ s, dated }: { s: SessionRow; dated: boolean }) {
  const text = useTicking((now) => {
    if (!s.lastMs) return "—";
    if (now - s.lastMs < HOUR_MS) return fmtAgo(s.last);
    return dated ? fmtClock(s.last) : fmtClock(s.last).slice(6);
  });
  return <span title={fmtClock(s.last)}>{text}</span>;
}

function ActiveDot({ at }: { at: number }) {
  const active = useTicking((now) => now - at < ACTIVE_MS);
  return active ? <i className="live-pulse" role="img" aria-label={t("Active now")} title={t("Active now")} /> : null;
}

/*
 * What a wide list has columns for, the agent and the folder, a narrower one says under the session's title, or in the
 * name of one without a title (session-list.css: .as-agent, .as-folder).
 */
function SessionName({ s }: { s: SessionRow }) {
  const folder = folderName(s.folder);
  return (
    <div className="sess-title" title={`${sessionName(s)}\n${s.id}`}>
      <ActiveDot at={s.lastMs} />
      {s.title ? (
        <span>{s.title}</span>
      ) : (
        <span className="bare">
          {s.agent && <span className="as-agent">{s.agent} · </span>}
          {folder && <span className="as-folder">{folder} · </span>}
          {s.id.slice(0, 8)}
        </span>
      )}
    </div>
  );
}

function SessionFacts({ s, dated }: { s: SessionRow; dated: boolean }) {
  const key = s.keyId && s.keyId !== NONE_KEY ? s.keyName : "";
  const agent = s.title ? s.agent : "";
  // Each comes with the dot before it, so the first to get a column is last.
  const facts = [
    ["", key],
    ["as-agent", agent],
    ["as-folder", s.title && folderName(s.folder)],
  ].filter(([, text]) => text);
  return (
    <div className="sess-facts">
      <span className="wide" title={[facts.map(([, text]) => text).join(" · "), s.folder].filter(Boolean).join("\n")}>
        {facts.map(([className, text], i) => (
          <span key={className} className={className}>
            {i > 0 && " · "}
            {text}
          </span>
        ))}
      </span>
      <span className="narrow">
        {agent && `${agent} · `}
        <LastActive s={s} dated={dated} />
      </span>
    </div>
  );
}

/** Where in the conversation the words searched were said, each of them marked. */
function Passage({ said, search }: { said: SessionPassage; search: string }) {
  const text = `${said.before}${said.match}${said.after}`;
  const terms = termsOf(search);
  const marks = terms.length ? [...text.matchAll(patternOf(terms))] : [];
  let from = 0;
  return (
    <div className="sess-passage" title={text}>
      {marks.map((m) => {
        const before = text.slice(from, m.index);
        from = m.index + m[0].length;
        return (
          <Fragment key={m.index}>
            {before}
            <mark>{m[0]}</mark>
          </Fragment>
        );
      })}
      {text.slice(from)}
    </div>
  );
}

function CostCell({ s, most }: { s: SessionRow; most: number }) {
  return (
    <div className="cost-bar-wrap">
      <span
        title={
          s.estimated
            ? t("magpie's estimate from the transcript, at list prices; this session did not go through the gateway")
            : undefined
        }
      >
        {s.estimated && "≈ "}
        {fmtMoney(s.cost)}
      </span>
      <div className="cost-mini-bar">
        <i style={{ width: `${Math.min(100, Math.max(2, (s.cost / most) * 100)).toFixed(1)}%` }} />
      </div>
    </div>
  );
}

/** Why the sessions have no titles, or those without requests are missing. */
function whyText(why: NoTextReason): string {
  if (why === "off")
    return t('Titles and conversations are hidden: "Show conversation content" is off in the plugin settings.');
  if (why === "remote")
    return t(
      "This magpie runs on another machine, where Insights cannot read its sessions: only those with requests are listed, without titles.",
    );
  return t("magpie's own list of sessions could not be read: only those with requests are listed, without titles.");
}

/** What a search has looked through so far, while magpie indexes what was said. */
function indexingText({ done, total }: IndexProgress): string {
  if (!total) return t("magpie is indexing what was said in the sessions, which it does once.");
  return t(
    "magpie is indexing what was said in the sessions, which it does once: {n} of {total} searched so far, the newest first.",
    { n: fmtCount(done), total: fmtCount(total) },
  );
}

/** Where a session found by its words opens: at them, or for a magpie that finds only a phrase, at the passage's. */
function placeOf(s: SessionRow | undefined, search: string, at: string): SessionPlace | undefined {
  if (at) return { time: at };
  if (!s?.passage) return undefined;
  return { find: [...new Set([search, s.passage.match].map((x) => x.replace(/^-+/, "").trim()))].filter(Boolean) };
}

const WHOLE_LOG: UrlChanges = { period: "all", day: null, from: null, to: null, fromAt: null, toAt: null, hours: null };

/** Whether range `f` surely holds all of a session's requests, by magpie's days. */
function holds(f: FilterState | undefined, head: SessionHead): boolean {
  if (!f || f.range === "all") return true;
  const [from, to] = [head.first, head.last].map((x) => magpieDate(Date.parse(x)));
  // A range that starts or ends within a day may cut that day's requests.
  const cutStart = ["24h", "hours", "tonight"].includes(f.range || "") || f.fromAt;
  return (cutStart ? from > firstDay(f) : from >= firstDay(f)) && (f.toAt ? to < lastDay(f) : to <= lastDay(f));
}

const rowOf = (id: string) => document.querySelector<HTMLElement>(`[data-sess-row="${CSS.escape(id)}"]`);
const headerBottom = (): number => document.querySelector("header.bar")?.getBoundingClientRect().bottom || 0;

/**
 * Opens a session, and keeps the reader's place as the list narrows and widens: the row picked stays where it is on
 * screen as far as the list can scroll, and the list comes back as it was left, at the session last open.
 */
function useOpenSession(sid: string, onGo: SessionsBrowserProps["onGo"]) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const paneRef = useRef<HTMLDivElement | null>(null);
  const shownRef = useRef("");
  // Whether the reader was in the conversation as another session was opened, whose own then takes the keys.
  const insideRef = useRef(false);
  // The window's scroll position before the first session opened, and where the row picked was on screen.
  const leftRef = useRef<{ y: number; rowTop: number } | null>(null);

  const open = useCallback(
    (id: string) => {
      if (id === sid) {
        paneRef.current?.focus({ preventScroll: true });
        return;
      }
      if (!sid) leftRef.current = { y: window.scrollY, rowTop: rowOf(id)?.getBoundingClientRect().top ?? 0 };
      insideRef.current = paneRef.current?.contains(document.activeElement) ?? false;
      // Back closes the pane, whichever sessions were read in it.
      onGo({ sid: id, st: null }, { replace: Boolean(sid) });
    },
    [sid, onGo],
  );

  useLayoutEffect(() => {
    const was = shownRef.current;
    shownRef.current = sid;
    const row = rowOf(sid || was);
    const left = leftRef.current;
    if (!sid) {
      leftRef.current = null;
      if (!was) return;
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
    if (!list?.getClientRects().length) {
      if (was !== sid && left) paneRef.current?.focus({ preventScroll: true });
      return;
    }
    if (!row) return;
    if (!was && left) list.scrollTop += row.getBoundingClientRect().top - left.rowTop;
    row.scrollIntoView({ block: was || left ? "nearest" : "center" });
    const active = document.activeElement;
    if (insideRef.current) paneRef.current?.focus({ preventScroll: true });
    else if (left && (active === document.body || list.contains(active))) row.focus({ preventScroll: true });
  }, [sid]);

  return { listRef, paneRef, open };
}

export function SessionsBrowser({
  data: d,
  filter,
  stats,
  sorting,
  sid,
  at,
  given,
  onGo,
  onAskAi,
  onCopy,
}: SessionsBrowserProps) {
  const { listRef, paneRef, open } = useOpenSession(sid, onGo);
  const rows = d.sessions;
  // The figure a narrow list keeps: that of the column it is sorted by, else the cost.
  const ranked = (["calls", "maxContext", "hitRate", "errors"] as const).find((c) => c === d.sort) ?? "cost";
  const figure = (col: string, leaves = "") => `n ${col === ranked ? "ranked" : leaves}`.trimEnd();
  const byDay = d.sort === "recent";
  const goesOn = byDay && d.desc;
  const most = Math.max(0.01, ...rows.map((s) => s.cost));
  const picked = rows.find((s) => s.id === sid);
  const named: SessionNamed = picked ?? { id: sid, title: "", agent: "", folder: "" };

  useEffect(() => {
    if (!sid) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const step = { ArrowDown: 1, j: 1, ArrowUp: -1, k: -1 }[e.key];
      if (!step || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      const target = e.target as Element;
      const inPane = paneRef.current?.parentElement?.contains(target);
      const inside = inPane || listRef.current?.contains(target);
      if ((target !== document.body && !inside) || target.closest("input, textarea, select")) return;
      // In the pane the arrows scroll the conversation.
      if (e.key.startsWith("Arrow") && inPane) return;
      e.preventDefault();
      const here = rows.findIndex((s) => s.id === sid);
      const next = rows[here < 0 && step < 0 ? -1 : here + step];
      if (next) open(next.id);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [sid, rows, open, listRef, paneRef]);

  // A list with other sessions, not the same one read again, starts at its top.
  useEffect(() => {
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [d.page, d.sort, d.desc, d.search]);

  const notes = [
    d.why && whyText(d.why),
    d.said &&
      !d.said.searched &&
      !d.why &&
      t("What was said could not be searched; these have the words in their title or facts."),
    d.said?.indexing && indexingText(d.said.indexing),
    d.said?.more && t("magpie gives the {n} newest passages of a search; add a word to reach older ones.", { n: 100 }),
  ].filter((x): x is string => Boolean(x));

  const sorted = (by: SessionColumn) => sortedBy(d, by, onGo);
  const close = () => onGo({ sid: null, st: null });
  const onRecords = (head: SessionHead) =>
    onGo({
      ...(holds(filter, head) ? {} : WHOLE_LOG),
      session: filterValueOf(sid),
      mode: "records",
      sort: "recent",
      q: null,
      page: null,
      sid: null,
      st: null,
    });

  const headings = (s: SessionRow, prev: SessionRow | undefined) => {
    if (!byDay) return null;
    const crossed = s.earlier && !prev?.earlier;
    return (
      <>
        {crossed && (
          <tr className="sess-earlier">
            <th colSpan={COLS} scope="colgroup">
              <span>{t("Earlier than this range")}</span>
            </th>
          </tr>
        )}
        {(crossed || s.day !== prev?.day) && (
          <tr className="sess-day">
            <th colSpan={COLS} scope="colgroup">
              {dayText(s.day)}
            </th>
          </tr>
        )}
      </>
    );
  };

  const empty = d.search ? (
    <EmptyRow cols={COLS} hint={t("Every word has to be in the session. Try fewer words, or clear the filters.")}>
      {t("No session has these words")}
    </EmptyRow>
  ) : (
    <EmptyRow cols={COLS} hint={t("Choose a longer range or clear the filters.")}>
      {t("No sessions match")}
    </EmptyRow>
  );

  return (
    <Card
      className={`sess-browser${sid ? " reading" : ""}${d.page > 1 && !sid ? " is-focus" : ""}`}
      head={
        !sid &&
        (d.search ? (
          <>
            <b>{t('Sessions with "{words}"', { words: d.search })}</b>
            {d.shownTotal > 0 && (
              <CardNote
                text={t("{n} found, whatever the range; figures are of all their requests", {
                  n: fmtCount(d.shownTotal),
                })}
              />
            )}
          </>
        ) : (
          <>
            <b>{t("Sessions list")}</b>
            <CardNote
              text={
                goesOn
                  ? t("Figures are of this range, and for sessions before it of all their requests")
                  : t("Sessions of this range, with their figures in it")
              }
            />
          </>
        ))
      }
    >
      <div className="sess-list" ref={listRef}>
        {!sid && (
          <>
            <div className="list-top">
              {!d.search && stats}
              {sorting}
            </div>
            {notes.map((text) => (
              <p key={text} className="sess-note">
                {text}
              </p>
            ))}
          </>
        )}
        <TableScroll className="sess-table" names={false}>
          <table>
            <thead>
              <tr>
                <SortTh label={t("Session")} {...sorted("title")} />
                <SortTh className="agent-col" label={t("Agent")} {...sorted("agent")} />
                <SortTh className="folder-col" label={t("Folder")} {...sorted("folder")} />
                <SortTh className="mid-col" label={t("Model")} full={t("Primary model")} {...sorted("model")} />
                <SortTh className={figure("calls")} label={t("Requests")} {...sorted("calls")} />
                <SortTh className={figure("cost")} label={t("Cost")} {...sorted("cost")} />
                <SortTh
                  className={figure("maxContext", "mid-col")}
                  label={t("Context")}
                  full={t("Peak context")}
                  {...sorted("maxContext")}
                />
                <SortTh className={figure("hitRate", "opt-col")} label={t("Cache hit")} {...sorted("hitRate")} />
                <SortTh className={figure("errors", "opt-col")} label={t("Failed")} {...sorted("errors")} />
                <SortTh className="n" label={t("Last active")} {...sorted("recent")} />
              </tr>
            </thead>
            <tbody>
              {rows.map((s, i) => {
                const on = s.id === sid;
                return (
                  <Fragment key={s.id}>
                    {headings(s, rows[i - 1])}
                    <tr
                      className={`req-row${on ? " picked" : ""}`}
                      data-sess-row={s.id}
                      data-focus-key={`session:${s.id}`}
                      aria-current={on || undefined}
                      {...pressable(() => open(s.id))}
                      // Beside a conversation the list is one stop of the Tab order; the arrows go through it.
                      tabIndex={picked && !on ? -1 : 0}
                    >
                      <td>
                        <div className="sess-cell">
                          <SessionName s={s} />
                          <SessionFacts s={s} dated={!byDay} />
                          {s.passage && <Passage said={s.passage} search={d.search} />}
                        </div>
                      </td>
                      <td className="agent-col">{s.agent || "—"}</td>
                      <td className="folder-col">
                        <span className="clip" title={s.folder}>
                          {folderName(s.folder) || "—"}
                        </span>
                      </td>
                      <td className="mid-col">
                        <span
                          className="brand-inline"
                          title={s.modelsCount > 1 ? `${s.topModel} +${s.modelsCount - 1}` : s.topModel}
                        >
                          {s.topModel && <BrandDot name={s.topModel} />}
                          <span className="mono">{s.topModel || "—"}</span>
                          {s.modelsCount > 1 && <span className="faint">+{s.modelsCount - 1}</span>}
                        </span>
                      </td>
                      <td className={figure("calls")}>{s.calls === null ? "—" : fmtCount(s.calls)}</td>
                      <td className={`cost-strong ${figure("cost")}`}>
                        <CostCell s={s} most={most} />
                      </td>
                      <td className={figure("maxContext", "mid-col")}>
                        {s.maxContext === null ? "—" : fmtCompact(s.maxContext)}
                      </td>
                      <td className={figure("hitRate", "opt-col")}>
                        <HitRate value={s.hitRate} />
                      </td>
                      <td className={figure("errors", "opt-col")}>
                        <ErrCount n={s.errors} />
                      </td>
                      <td className="n faint">
                        <LastActive s={s} dated={!byDay} />
                      </td>
                    </tr>
                  </Fragment>
                );
              })}
              {!rows.length && empty}
            </tbody>
          </table>
        </TableScroll>
        {!sid && !d.search && d.noSessionCalls > 0 && (
          <p className="sess-note">
            {t('Additional requests without a session ID: {n} ({cost}). View under "Requests".', {
              n: fmtCount(d.noSessionCalls),
              cost: fmtMoney(d.noSessionCost),
            })}
          </p>
        )}
        {d.pages > 1 && (
          <Pager
            page={d.page}
            pages={d.pages}
            label={t("Page {page} / {pages} ({total} total)", {
              page: d.page,
              pages: d.pages,
              total: fmtCount(d.shownTotal),
            })}
            onPage={(page) => onGo({ page })}
          />
        )}
      </div>
      {sid && (
        <div className="sess-read">
          <button type="button" className="text sess-back" onClick={close}>
            <ArrowLeftIcon />
            {t("All sessions")}
          </button>
          <SessionPanel
            key={sid}
            id={sid}
            place={placeOf(picked, d.search, at)}
            given={given?.id === sid ? given : undefined}
            named={named}
            actions={{ onClose: close, onRecords, onAskAi, onCopy }}
            paneRef={paneRef}
          />
        </div>
      )}
    </Card>
  );
}
