import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AnomalyKind } from "../../shared/constants";
import { INITIAL_GROUPS } from "../../shared/constants";
import { filterValueOf } from "../../shared/filters";
import { t } from "../../shared/i18n";
import type { LoadedPage } from "../../shared/types";
import type {
  AnomaliesData,
  AnomalyGroupBrief,
  AnomalyGroupDetail,
  AnomalyGroupParts,
  AnomalyTrendPoint,
  TopTally,
} from "../../shared/views";
import { type BarStackBucket, BarStackChart } from "../components/Charts";
import { SegGroup } from "../components/Controls";
import { ArrowIcon, ExpandCaret, SparkleIcon } from "../components/Icons";
import { MiniSpark } from "../components/Meters";
import {
  Badge,
  Card,
  CardNote,
  type HideTipFn,
  KindBadge,
  kindLabel,
  pressable,
  type ShowTipFn,
} from "../components/Primitives";
import { EmptyRow, Pager, TableScroll, Th } from "../components/Table";
import { KIND_NOTE, KIND_SLOT } from "../constants";
import { fmtAgo, fmtClock, fmtCount, fmtMs, fmtNames, fmtPct, fmtRangeName, kindColor } from "../format";
import type { UrlChanges } from "../urlState";

type TrendKind = keyof Omit<AnomalyTrendPoint, "time" | "calls">;

/** The kinds each tab's chart stacks: those its count adds up. */
const TREND_KINDS: Record<AnomalyKind, readonly TrendKind[]> = {
  problems: ["error", "rejected"],
  error: ["error"],
  rejected: ["rejected"],
  canceled: ["canceled"],
  retried: ["retried"],
};

export interface AnomaliesViewProps {
  state: LoadedPage<"anomalies">;
  problemSort: string;
  showAllProblems: boolean;
  onChangeProblemSort: (sort: string) => void;
  onToggleAllProblems: () => void;
  onGo: (changes: UrlChanges) => void;
  /** Parts of a group the view data does not have; null when they did not arrive or the group opens by navigation. */
  onLoadGroupParts: (id: string) => Promise<AnomalyGroupParts | null>;
  onAskAi: (prompt: string) => void;
  onShowTip: ShowTipFn;
  onHideTip: HideTipFn;
}

export function AnomaliesView({
  state,
  problemSort,
  showAllProblems,
  onChangeProblemSort,
  onToggleAllProblems,
  onGo,
  onLoadGroupParts,
  onAskAi,
  onShowTip,
  onHideTip,
}: AnomaliesViewProps) {
  const d = state.data;
  const c = d.counts;
  const trendKinds = TREND_KINDS[d.kind];

  const stacks: BarStackBucket[] = useMemo(
    () =>
      d.trend.map((b) => {
        const parts = trendKinds.filter((k) => b[k]).map((k) => ({ id: k, slot: KIND_SLOT[k], v: b[k] }));
        return { time: b.time, total: parts.reduce((a, x) => a + x.v, 0), parts };
      }),
    [d.trend, trendKinds],
  );

  const sortedGroups = useMemo(() => {
    const list = [...d.groups];
    if (problemSort === "last") {
      list.sort((a, b) => (a.last < b.last ? 1 : -1));
    }
    return list;
  }, [d.groups, problemSort]);

  // A group the address names opens; new data leaves the open group open while it is listed.
  const [openGroupId, setOpenGroupId] = useState<string>(() => d.group?.id || "");
  const urlGroup = d.group?.id || "";
  useEffect(() => {
    if (urlGroup) setOpenGroupId(urlGroup);
  }, [urlGroup]);

  // The open group's parts as last shown. New data sends parts only for the groups listed first, so a group that a
  // poll moves out of them keeps these until its parts are fetched again. A closed group's count only for the data
  // they came with.
  const [held, setHeld] = useState<{ id: string; of: AnomaliesData; parts: AnomalyGroupParts } | null>(null);
  const [pendingId, setPendingId] = useState("");
  const dataRef = useRef(d);
  dataRef.current = d;
  const partsOf = (id: string): AnomalyGroupParts | undefined =>
    sentParts(d, id) || (held?.id === id && (held.of === d || id === openGroupId) ? held.parts : undefined);

  useEffect(() => {
    if (!openGroupId) return;
    if (!d.groups.some((g) => g.id === openGroupId)) {
      setOpenGroupId("");
      return;
    }
    const sent = sentParts(d, openGroupId);
    if (sent) {
      setHeld((h) => (h?.id === openGroupId && h.parts === sent ? h : { id: openGroupId, of: d, parts: sent }));
      return;
    }
    if (held?.id === openGroupId && held.of === d) return;
    const id = openGroupId;
    let current = true;
    void onLoadGroupParts(id).then((parts) => {
      if (current && parts) setHeld({ id, of: d, parts });
    });
    return () => {
      current = false;
    };
  }, [d, held, openGroupId, onLoadGroupParts]);

  // The page's address as far as the data goes: a poll keeps it, a navigation changes it.
  const place = JSON.stringify([state.filter, d.kind, d.page, d.records, urlGroup]);
  // Rows the list keeps at this address: a group opened past the first ones keeps its row there once closed, until
  // Collapse to top 15 or another address.
  const [reach, setReach] = useState({ place, rows: 0 });
  const kept = reach.place === place ? reach.rows : 0;
  // Room under the view, so that closing a group near the page's end does not pull the page up under the reader.
  // It is always just what keeps the reader's place reachable: how far the window's bottom lies past the page's end
  // without it, or none. So it gives way as the page grows or the reader scrolls up, and goes with another address.
  const spaceRef = useRef<HTMLDivElement | null>(null);
  const [space, setSpace] = useState({ place, px: 0 });
  const spacePx = space.place === place ? space.px : 0;
  /** Sets the room to what the reader's place needs once `leaving` px more of the page are gone. */
  const fitSpace = (leaving = 0) => {
    const page = document.documentElement.scrollHeight - (spaceRef.current?.offsetHeight ?? 0) - leaving;
    const px = Math.max(0, Math.ceil(window.scrollY + window.innerHeight - page));
    setSpace((s) => (s.place === place && s.px === px ? s : { place, px }));
  };
  const fitSpaceRef = useRef(fitSpace);
  fitSpaceRef.current = fitSpace;
  // With no room, the browser already keeps the page as long as the reader's place needs.
  useLayoutEffect(() => {
    if (spacePx) fitSpaceRef.current();
  });
  useEffect(() => {
    if (!spacePx) return;
    const fit = () => fitSpaceRef.current();
    window.addEventListener("scroll", fit, { passive: true });
    window.addEventListener("resize", fit);
    return () => {
      window.removeEventListener("scroll", fit);
      window.removeEventListener("resize", fit);
    };
  }, [spacePx]);

  const closeGroup = () => {
    // Measured before the panel leaves: once the page is shorter, the browser has already moved the reader.
    fitSpace(document.querySelector<HTMLElement>("table.problems tr.sub")?.offsetHeight ?? 0);
    setOpenGroupId("");
  };

  const toggleGroup = async (g: AnomalyGroupBrief, open: boolean) => {
    if (open) {
      closeGroup();
      return;
    }
    if (partsOf(g.id)) {
      setOpenGroupId(g.id);
      return;
    }
    if (pendingId === g.id) return;
    setPendingId(g.id);
    const parts = await onLoadGroupParts(g.id);
    setPendingId((p) => (p === g.id ? "" : p));
    if (!parts || dataRef.current !== d) return;
    setHeld({ id: g.id, of: d, parts });
    setOpenGroupId(g.id);
  };

  // The list reaches as far as an open group listed after the first ones, and as far as it reached at this address.
  const openIdx = openGroupId && partsOf(openGroupId) ? sortedGroups.findIndex((g) => g.id === openGroupId) : -1;
  const limit = showAllProblems ? sortedGroups.length : Math.max(INITIAL_GROUPS, kept, openIdx + 1);
  const visibleGroups = sortedGroups.slice(0, limit);
  useEffect(() => {
    if (!showAllProblems && openIdx + 1 > kept) setReach({ place, rows: openIdx + 1 });
  }, [kept, openIdx, place, showAllProblems]);

  const collapseGroups = () => {
    if (openIdx >= INITIAL_GROUPS) setOpenGroupId("");
    setReach({ place, rows: 0 });
    if (showAllProblems) onToggleAllProblems();
  };

  const scopeNames = (x: TopTally, label: string) => (x.n ? `${label} ${fmtNames(x)}` : "");

  // An address that opens the records for a group or a later page shows the records, not the open group's row.
  const recordsFocus = d.records && (Boolean(d.group) || d.page > 1);

  const jumpRecords = (gid: string) => {
    if (d.records && d.group?.id === gid) {
      document.getElementById("records-card")?.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
    onGo({ group: gid, records: 1, page: null });
  };

  return (
    <>
      <div className="section">
        <KindTabs>
          <SegGroup
            items={[
              ["problems", t("Action needed: {n}", { n: fmtCount(c.problems) })],
              ["error", t("Upstream failures: {n}", { n: fmtCount(c.error) })],
              ["rejected", t("Local rejections: {n}", { n: fmtCount(c.rejected) })],
              ["canceled", t("Client cancellations: {n}", { n: fmtCount(c.canceled) })],
              ["retried", t("Retries: {n}", { n: fmtCount(c.retried) })],
            ]}
            current={d.kind}
            onSelect={(id) => onGo({ kind: id, group: null, page: null })}
          />
        </KindTabs>
      </div>

      <Card
        head={
          <>
            <b>{d.kind === "retried" ? t("Retry trend") : t("Failure trend")}</b>
            {trendKinds.length > 1 && (
              <div className="legend inline">
                {trendKinds.map((k) => (
                  <span key={k}>
                    <i className="dot" style={{ background: kindColor(k) }} />
                    {kindLabel(k)}
                  </span>
                ))}
              </div>
            )}
            <span className="grow" />
            <span className="fl-rates">
              <span title={t("Failed requests ({n} / {total})", { n: fmtCount(c.error), total: fmtCount(d.requests) })}>
                {t("Failure rate")}{" "}
                <b className={(d.failureRate ?? 0) >= 0.02 ? "bad" : undefined}>{fmtPct(d.failureRate, 2)}</b>
              </span>
              <span>
                {t("Tries handed on to the next account")} <b>{fmtCount(c.handedOn)}</b>
              </span>
            </span>
          </>
        }
      >
        <BarStackChart
          id="fail-trend"
          height={120}
          stacks={stacks}
          metric="calls"
          hourly={d.bucket === "hour"}
          label={kindLabel}
          empty={trendEmpty(d)}
          imageTitle={`${d.kind === "retried" ? t("Retry trend") : t("Failure trend")} · ${fmtRangeName(state.filter)}`}
          onShowTip={onShowTip}
          onHideTip={onHideTip}
        />
      </Card>

      <Card
        head={
          <>
            <b>{d.kind === "retried" ? t("Retry outcomes") : t("Issue")}</b>
            <CardNote
              text={t("{note}; grouped by reason, click a group to view impact and samples", {
                note: KIND_NOTE[d.kind] ? t(KIND_NOTE[d.kind]) : "",
              })}
            />
            <span className="grow" />
            <SegGroup
              items={[
                ["count", t("By count")],
                ["last", t("By last seen")],
              ]}
              current={problemSort}
              onSelect={onChangeProblemSort}
            />
          </>
        }
      >
        <TableScroll>
          <table className="problems">
            <thead>
              <tr>
                <th>
                  <span className="fl-wide">{t("Type")}</span>
                </th>
                <th>{t("Reason & impact")}</th>
                <th className="n fl-wide-col">{t("Trend")}</th>
                <th className="n">{t("Count")}</th>
                <th className="n">{t("Last seen")}</th>
              </tr>
            </thead>
            <tbody>
              {visibleGroups.length > 0 ? (
                visibleGroups.map((g) => {
                  const parts = partsOf(g.id);
                  const detail: AnomalyGroupDetail | null = parts ? { ...g, ...parts } : null;
                  const open = openGroupId === g.id && Boolean(detail);
                  const scope = [
                    g.provider,
                    scopeNames(g.accounts, t("Account")),
                    scopeNames(g.keys, t("Key")),
                    scopeNames(g.models, t("Model")),
                  ]
                    .filter(Boolean)
                    .join(" · ");
                  // the scope line also holds the status, and on Action needed the kind, where a narrow table leaves
                  // out the Type column
                  const scopeTitle = [
                    `${d.kind === "problems" ? `${kindLabel(g.kind)} ` : ""}${g.status || "—"}`,
                    scope,
                  ]
                    .filter(Boolean)
                    .join(" · ");
                  return (
                    <React.Fragment key={g.id}>
                      <tr
                        className={`problem${open ? ` picked${recordsFocus ? "" : " is-focus"}` : ""}`}
                        aria-expanded={open}
                        aria-busy={pendingId === g.id || undefined}
                        {...pressable(() => void toggleGroup(g, open))}
                      >
                        <td className="kind">
                          <ExpandCaret open={open} />
                          <span className="fl-wide">
                            <KindBadge kind={g.kind} />
                            <span className="faint"> {g.status || "—"}</span>
                          </span>
                        </td>
                        <td className="cause">
                          <div className="line" title={g.message}>
                            {g.message}
                          </div>
                          <div className="scope" title={scopeTitle}>
                            <span className="fl-narrow">
                              {d.kind === "problems" && (
                                <>
                                  <KindBadge kind={g.kind} />{" "}
                                </>
                              )}
                              {g.status || "—"}
                              {scope ? " · " : ""}
                            </span>
                            {scope || " "}
                          </div>
                        </td>
                        <td className="n fl-wide-col">
                          <MiniSpark values={g.series} color={kindColor(g.kind)} />
                        </td>
                        <td className="n">
                          <b>{fmtCount(g.count)}</b>
                        </td>
                        <td className="n when">
                          {g.active && <Badge kind="danger">{t("In progress")}</Badge>}
                          <div>{fmtAgo(g.last)}</div>
                          <div className="faint">{fmtClock(g.last)}</div>
                        </td>
                      </tr>
                      {open && detail && (
                        <tr className="sub">
                          <td colSpan={5}>
                            <GroupDetailPanel
                              group={detail}
                              onGo={onGo}
                              onAskAi={onAskAi}
                              onJumpRecords={() => jumpRecords(g.id)}
                            />
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })
              ) : (
                <EmptyRow cols={5} hint={t("Pick a longer range or clear the filters.")}>
                  {t("No matching requests in this time range")}
                </EmptyRow>
              )}
              {sortedGroups.length > INITIAL_GROUPS && (
                <tr>
                  <td colSpan={5}>
                    {limit < sortedGroups.length && (
                      <button type="button" className="text" onClick={onToggleAllProblems}>
                        {t("Show all issue groups ({n})", { n: sortedGroups.length })}
                      </button>
                    )}
                    {limit > INITIAL_GROUPS && (
                      <button type="button" className="text" onClick={collapseGroups}>
                        {t("Collapse to top 15")}
                      </button>
                    )}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </TableScroll>
        {d.groupTotal > d.groups.length && (
          <div className="quota-reset">
            <span>
              {t("Showing top {n} of {total} by count", { n: d.groups.length, total: fmtCount(d.groupTotal) })}
            </span>
          </div>
        )}
      </Card>

      <Card
        id="records-card"
        className={`fl-records${recordsFocus ? " is-focus" : ""}`}
        head={
          <>
            <button
              type="button"
              className="text fl-fold"
              aria-expanded={d.records}
              onClick={() => onGo({ records: d.records ? null : 1, page: null })}
            >
              <ExpandCaret open={d.records} />
              <b>{t("Individual records")}</b>
            </button>
            {d.group && (
              <span className="chip">
                {t("Show selected group only")}
                <button
                  type="button"
                  className="x"
                  title={t("Show all")}
                  onClick={() => onGo({ group: null, page: null })}
                >
                  ×
                </button>
              </span>
            )}
            {d.records && <CardNote text={t("Newest first; click a record to open its session")} />}
          </>
        }
      >
        {d.records && <RecordsTable data={d} onGo={onGo} />}
      </Card>
      {spacePx > 0 && <div ref={spaceRef} className="fl-space" aria-hidden="true" style={{ height: spacePx }} />}
    </>
  );
}

/** The table width up to which a group's row gives its reason two lines (`@container (max-width: 640px)`, app.css). */
const NARROW_TABLE_PX = 640;

/** The parts of group `id` that came with the view data, if it sent them. */
const sentParts = (d: AnomaliesData, id: string): AnomalyGroupParts | undefined =>
  d.groupParts[id] || (d.group?.id === id ? d.group : undefined);

function trendEmpty(d: AnomaliesData): string {
  if (!d.requests) return t("No requests in this time range");
  return d.kind === "retried" ? t("No retries in this time range") : t("No failures in this time range");
}

/**
 * Marks the sides of the kind tabs' box that have tabs out of view. A tab scrolled into view leaves the box's 2px
 * padding beyond it, which is no tab.
 */
function markEdges(wrap: HTMLElement | null): void {
  const box = wrap?.firstElementChild;
  if (!wrap || !box) return;
  wrap.classList.toggle("more-left", box.scrollLeft > 3);
  wrap.classList.toggle("more-right", box.scrollLeft + box.clientWidth < box.scrollWidth - 3);
}

/**
 * The kind tabs. On a phone they scroll sideways, and a band over each side that has tabs out of view fades them into
 * the page, as TableScroll fades a table's columns.
 */
function KindTabs({ children }: { children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement | null>(null);
  // New counts change the tabs' widths, so every render marks the edges again.
  useLayoutEffect(() => markEdges(ref.current));
  useEffect(() => {
    const wrap = ref.current;
    const box = wrap?.firstElementChild;
    if (!wrap || !box) return;
    const mark = () => markEdges(wrap);
    box.addEventListener("scroll", mark, { passive: true });
    window.addEventListener("resize", mark);
    return () => {
      box.removeEventListener("scroll", mark);
      window.removeEventListener("resize", mark);
    };
  }, []);
  return (
    <div ref={ref} className="fl-kinds">
      {children}
    </div>
  );
}

function RecordsTable({ data: d, onGo }: { data: AnomaliesData; onGo: (changes: UrlChanges) => void }) {
  const openSession = (session: string) =>
    onGo({ view: "requests", mode: "records", session: filterValueOf(session), sort: "recent", page: null });
  return (
    <>
      <TableScroll>
        <table>
          <thead>
            <tr>
              <th className="n">{t("Time")}</th>
              <th>{t("Type & status code")}</th>
              <th>{t("Gateway key")}</th>
              <th>{t("Model")}</th>
              <Th className="opt-col" label={t("Provider")} full={t("Provider & upstream account")} />
              <th className="opt-col">{t("Agent")}</th>
              <th className="n opt-col">{t("Duration")}</th>
              <Th label={t("Error")} full={t("Error message")} />
            </tr>
          </thead>
          <tbody>
            {d.events.length ? (
              d.events.map((e, idx) => {
                const session = e.session;
                return (
                  <tr
                    key={idx}
                    title={session ? t("Open the requests of session {session}", { session }) : undefined}
                    {...(session ? pressable(() => openSession(session)) : {})}
                  >
                    <td className="n faint">{fmtClock(e.t)}</td>
                    <td>
                      <KindBadge kind={e.kind} /> <span className="faint">{e.status || ""}</span>
                    </td>
                    <td className="cell-name">
                      <span className="clip" title={e.keyName}>
                        {e.keyName}
                      </span>
                      {e.agent && <div className="faint narrow-only">{e.agent}</div>}
                    </td>
                    <td className="mono">
                      <span className="clip" title={e.model}>
                        {e.model}
                      </span>
                      {e.requested && (
                        <div className="faint clip" title={t("Requested {model}", { model: e.requested })}>
                          {t("Requested {model}", { model: e.requested })}
                        </div>
                      )}
                      {(e.provider || e.account) && (
                        <div className="narrow-only">
                          <span className="faint clip" title={e.account || e.provider}>
                            {e.account || e.provider}
                          </span>
                        </div>
                      )}
                    </td>
                    <td className="opt-col">
                      {e.provider || <span className="faint">—</span>}
                      {e.account && (
                        <div className="faint clip" title={e.account}>
                          {e.account}
                        </div>
                      )}
                    </td>
                    <td className="opt-col">{e.agent}</td>
                    <td className="n opt-col">{e.ms ? fmtMs(e.ms) : "—"}</td>
                    <td>
                      <div className="msg" title={e.message || undefined}>
                        {e.message || <span className="faint">—</span>}
                      </div>
                    </td>
                  </tr>
                );
              })
            ) : (
              <EmptyRow cols={8} hint={t("Pick a longer range or clear the filters.")}>
                {t("No matching requests in this time range")}
              </EmptyRow>
            )}
          </tbody>
        </table>
      </TableScroll>
      {d.pages > 1 && (
        <Pager
          page={d.page}
          pages={d.pages}
          label={t("Page {page} / {pages}", { page: d.page, pages: d.pages })}
          onPage={(page) => onGo({ page })}
        />
      )}
    </>
  );
}

function GroupDetailPanel({
  group: g,
  onGo,
  onAskAi,
  onJumpRecords,
}: {
  group: AnomalyGroupDetail;
  onGo: (changes: UrlChanges) => void;
  onAskAi: (prompt: string) => void;
  onJumpRecords: () => void;
}) {
  const dims: [keyof AnomalyGroupDetail["parts"], string][] = [
    ["account", t("Upstream account")],
    ["callerKey", t("Gateway key")],
    ["model", t("Model")],
    ["agent", t("Agent")],
  ];
  const askErr = t(
    "Help me troubleshoot this failure group: type={kind}, status={status}, provider={provider}, count={count}, error={message}. Check whether retries recovered these requests or if callers were affected, and provide the root cause and fix (if magpie config changes are needed, create pending action cards).",
    {
      kind: kindLabel(g.kind),
      status: g.status || t("None"),
      provider: g.provider || t("None"),
      count: g.count,
      message: g.message,
    },
  );

  // The reason in full where the group's row cuts it: on a narrow table, which gives the row two lines, always.
  const ref = useRef<HTMLDivElement | null>(null);
  const [fullReason, setFullReason] = useState(false);
  useLayoutEffect(() => {
    const line = ref.current?.closest("tr")?.previousElementSibling?.querySelector<HTMLElement>(".cause .line");
    const box = line?.closest<HTMLElement>(".tbl");
    if (!line || !box) return;
    const measure = () =>
      setFullReason(
        box.clientWidth <= NARROW_TABLE_PX ||
          line.scrollWidth > line.clientWidth + 1 ||
          line.scrollHeight > line.clientHeight + 1,
      );
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(line);
    return () => ro.disconnect();
  }, [g.message]);

  return (
    <div ref={ref} className="sub-panel fl-panel">
      {fullReason && <div className="msg full">{g.message}</div>}
      <div className="parts">
        {dims.map(([dim, label]) => {
          const list = g.parts[dim];
          if (!list.length) return null;
          return (
            <div key={dim} className="ranking">
              <div className="label">{label}</div>
              {list.map((x) => (
                <div
                  key={x.id}
                  className="quota"
                  title={t("Filter by this item")}
                  {...pressable(() => onGo({ [dim]: filterValueOf(x.id), group: null, page: null }))}
                >
                  <div className="quota-labels">
                    <span
                      className={`quota-name${dim === "model" ? " mono" : ""}`}
                      title={x.extra ? `${x.name} ${x.extra}` : x.name}
                    >
                      {x.name}
                      {x.extra && (
                        <>
                          {" "}
                          <span className="faint">{x.extra}</span>
                        </>
                      )}
                    </span>
                    <span className="quota-n">{t("×{n}", { n: fmtCount(x.count) })}</span>
                  </div>
                  <div className="quota-track">
                    <i style={{ width: `${Math.min(100, (x.count / g.count) * 100)}%` }} />
                  </div>
                </div>
              ))}
            </div>
          );
        })}
      </div>
      <div className="sample-head">
        <span className="label">{t("Recent samples")}</span>
        <span className="grow" />
        <button
          type="button"
          className="text icon-btn"
          title={t("Ask AI to troubleshoot")}
          aria-label={t("Ask AI to troubleshoot")}
          onClick={() => onAskAi(askErr)}
        >
          <SparkleIcon />
        </button>
        <button type="button" className="text action" onClick={onJumpRecords}>
          {t("View all records")}
          <ArrowIcon dir="down" />
        </button>
      </div>
      {g.samples.length > 0 && (
        <TableScroll>
          <table className="sample-table">
            <tbody>
              {g.samples.map((e, idx) => (
                <tr key={idx}>
                  <td className="n faint">{fmtClock(e.t)}</td>
                  <td className="cell-name">
                    <span className="clip" title={e.keyName}>
                      {e.keyName}
                    </span>
                  </td>
                  <td className="mono">
                    <span className="clip" title={e.model}>
                      {e.model}
                    </span>
                  </td>
                  <td>
                    <span className="clip" title={e.account || e.provider}>
                      {e.account || e.provider || "—"}
                    </span>
                  </td>
                  <td className="n">{e.ms ? fmtMs(e.ms) : "—"}</td>
                  {/* a sample's message where it differs from the group's, which the row above shows */}
                  <td>
                    {e.message !== g.message && (
                      <div className="msg" title={e.message || undefined}>
                        {e.message}
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScroll>
      )}
    </div>
  );
}
