import React, { useEffect, useMemo, useRef, useState } from "react";
import { INITIAL_GROUPS } from "../../shared/constants";
import { filterValueOf } from "../../shared/filters";
import { t } from "../../shared/i18n";
import type { LoadedPage } from "../../shared/types";
import type {
  AnomaliesData,
  AnomalyGroupBrief,
  AnomalyGroupDetail,
  AnomalyGroupParts,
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

/** Kinds the failure trend stacks. */
const TREND_KINDS = ["error", "rejected", "canceled"] as const;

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

  const failStacks: BarStackBucket[] = useMemo(() => {
    return d.trend.map((b) => {
      const parts = TREND_KINDS.filter((k) => b[k]).map((k) => ({ id: k, slot: KIND_SLOT[k], v: b[k] }));
      return {
        time: b.time,
        total: parts.reduce((a, x) => a + x.v, 0),
        parts,
      };
    });
  }, [d.trend]);

  const sortedGroups = useMemo(() => {
    const list = [...d.groups];
    if (problemSort === "last") {
      list.sort((a, b) => (a.last < b.last ? 1 : -1));
    }
    return list;
  }, [d.groups, problemSort]);

  const [openGroupId, setOpenGroupId] = useState<string>(() => d.group?.id || "");
  useEffect(() => {
    setOpenGroupId(d.group?.id || "");
  }, [d.group?.id, d.groups]);

  // Parts asked for on expanding, kept with the data they belong to.
  const [loaded, setLoaded] = useState<{ of: AnomaliesData | null; parts: Record<string, AnomalyGroupParts> }>({
    of: null,
    parts: {},
  });
  const [pendingId, setPendingId] = useState("");
  const dataRef = useRef(d);
  dataRef.current = d;
  const partsOf = (id: string): AnomalyGroupParts | undefined =>
    d.groupParts[id] || (d.group?.id === id ? d.group : undefined) || (loaded.of === d ? loaded.parts[id] : undefined);

  const toggleGroup = async (g: AnomalyGroupBrief, open: boolean) => {
    if (open || partsOf(g.id)) {
      setOpenGroupId(open ? "" : g.id);
      return;
    }
    if (pendingId === g.id) return;
    setPendingId(g.id);
    const parts = await onLoadGroupParts(g.id);
    setPendingId((p) => (p === g.id ? "" : p));
    if (!parts || dataRef.current !== d) return;
    setLoaded((prev) => ({ of: d, parts: { ...(prev.of === d ? prev.parts : {}), [g.id]: parts } }));
    setOpenGroupId(g.id);
  };

  const pickedIdx = openGroupId ? sortedGroups.findIndex((g) => g.id === openGroupId) : -1;
  const limit = showAllProblems || pickedIdx >= INITIAL_GROUPS ? sortedGroups.length : INITIAL_GROUPS;
  const visibleGroups = sortedGroups.slice(0, limit);

  const scopeNames = (x: TopTally, label: string) => (x.n ? `${label} ${fmtNames(x)}` : "");

  const jumpRecords = (gid: string) => {
    if (d.group?.id === gid) {
      document.getElementById("records-card")?.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
    onGo({ group: gid, page: null });
  };

  return (
    <>
      <div className="section">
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
      </div>

      <Card
        head={
          <>
            <b>{t("Failure trend")}</b>
            <span className="grow" />
            <div className="legend inline">
              {TREND_KINDS.map((k) => (
                <span key={k}>
                  <i className="dot" style={{ background: kindColor(k) }} />
                  {kindLabel(k)}
                  <b>{fmtCount(c[k])}</b>
                </span>
              ))}
            </div>
          </>
        }
      >
        <div className="acct-stats first cols-auto">
          <span>
            <b className={(d.failureRate ?? 0) >= 0.02 ? "bad" : undefined}>{fmtPct(d.failureRate, 2)}</b>
            {t("Failed requests ({n} / {total})", { n: fmtCount(c.error), total: fmtCount(d.requests) })}
          </span>
          <span>
            <b>{fmtCount(c.rejected)}</b>
            {t("Local rejection")}
          </span>
          <span>
            <b>{fmtCount(c.canceled)}</b>
            {t("Client cancellation")}
          </span>
          <span>
            <b>{fmtCount(c.retried)}</b>
            {c.retried ? t("Retried, {n} eventually succeeded", { n: fmtCount(c.retriedOk) }) : t("Retry")}
          </span>
          <span>
            <b>{fmtCount(d.tries)}</b>
            {t("Tries upstream, {n} handed on to the next account", { n: fmtCount(c.handedOn) })}
          </span>
        </div>

        <BarStackChart
          id="fail-trend"
          height={150}
          stacks={failStacks}
          metric="calls"
          hourly={d.bucket === "hour"}
          label={kindLabel}
          empty={d.requests ? t("No failures in this time range") : t("No requests in this time range")}
          imageTitle={`${t("Failure trend")} · ${fmtRangeName(state.filter)}`}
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
                <th>{t("Type")}</th>
                <th>{t("Reason & impact")}</th>
                <th className="n">{t("Trend")}</th>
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
                  return (
                    <React.Fragment key={g.id}>
                      <tr
                        className={`problem${open ? " picked is-focus" : ""}`}
                        aria-expanded={open}
                        aria-busy={pendingId === g.id || undefined}
                        {...pressable(() => void toggleGroup(g, open))}
                      >
                        <td className="kind">
                          <ExpandCaret open={open} />
                          <KindBadge kind={g.kind} />
                          <span className="faint"> {g.status || "—"}</span>
                        </td>
                        <td className="cause">
                          <div className="line" title={g.message}>
                            {g.message}
                          </div>
                          <div className="scope" title={scope || undefined}>
                            {scope || " "}
                          </div>
                        </td>
                        <td className="n">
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
                    <button type="button" className="text" onClick={onToggleAllProblems}>
                      {limit >= sortedGroups.length
                        ? t("Collapse to top 15")
                        : t("Show all issue groups ({n})", { n: sortedGroups.length })}
                    </button>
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
        className={d.page > 1 ? "is-focus" : ""}
        head={
          <>
            <b>{t("Individual records")}</b>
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
            <CardNote text={t("Records: {n}, newest first", { n: fmtCount(d.shownTotal) })} />
          </>
        }
      >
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
                d.events.map((e, idx) => (
                  <tr key={idx}>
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
                      <div className="msg">{e.message || <span className="faint">—</span>}</div>
                    </td>
                  </tr>
                ))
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
      </Card>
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

  return (
    <div className="sub-panel">
      <div className="acct-stats first inline">
        <span>{t("First seen {time}", { time: fmtClock(g.first) })}</span>
        <span>{t("Last seen: {time}", { time: fmtClock(g.last) })}</span>
        <span>{t("Total: {n}", { n: fmtCount(g.count) })}</span>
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
          {t("View all records ({n})", { n: fmtCount(g.count) })}
          <ArrowIcon dir="down" />
        </button>
      </div>
      {g.message.length > 110 && <div className="msg full">{g.message}</div>}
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
      {g.samples.length > 0 && (
        <>
          <div className="sample-head">
            <span className="label">{t("Recent samples")}</span>
          </div>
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
                    <td>{e.account || e.provider || "—"}</td>
                    <td className="n">{e.ms ? fmtMs(e.ms) : "—"}</td>
                    <td>
                      <div className="msg">{e.message || "—"}</div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScroll>
        </>
      )}
    </div>
  );
}
