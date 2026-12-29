import React, { useState } from "react";
import { accountForAi } from "../../shared/accountNames";
import { MESSAGE_CHARS, type RecordColumn } from "../../shared/constants";
import { optionsOf } from "../../shared/filters";
import { t } from "../../shared/i18n";
import type { LoadedPage } from "../../shared/types";
import type { LiveRoute, RecordRow } from "../../shared/views";
import { accountLabel, pageNames } from "../accountNames";
import { AccountName } from "../components/AccountName";
import { CopyIcon, ExpandCaret, SparkleIcon } from "../components/Icons";
import { AnsweredBy, Card, CardNote, HitRate, pressable } from "../components/Primitives";
import { RequestContent } from "../components/RequestContent";
import { EmptyRow, Pager, PhoneFigs, SortTh, sortedBy, TableScroll, Th } from "../components/Table";
import { fmtClock, fmtCompact, fmtCount, fmtMoney, fmtMs, fmtPct, fmtTtft } from "../format";
import { usePoll } from "../poll";
import type { UrlChanges } from "../urlState";
import { dotClass, PromptBreakdown, RunningRow } from "./LiveRoutes";
import { QuestionsBrowser } from "./QuestionsBrowser";
import { NarrowSort, SessionsBy } from "./RequestsBar";
import { SessionsBrowser } from "./SessionsBrowser";

export interface RequestsViewProps {
  state: LoadedPage<"requests">;
  /** The session open beside the list, or "", and the time of the request it is opened at. */
  sid: string;
  sessionAt: string;
  onGo: (changes: UrlChanges, opts?: { replace?: boolean }) => void;
  onAskAi: (prompt: string) => void;
  onCopy: (text: string, btn: HTMLElement | null, what: string) => void;
  /** Fetches the view again in place, as the newest requests do while they are shown. */
  onRefresh: () => Promise<void>;
}

const LIVE_POLL_MS = 5000;

/** What the log sorts by as a request's input. */
const INPUT_NAME = () => t("Input, with what was read from and written to the cache");

/** What tells each request of the list from the others, also as newer ones come above it. */
function keysOf(records: readonly RecordRow[]): string[] {
  const seen = new Map<string, number>();
  return records.map((r) => {
    const key = [r.t, r.routeId || [r.session, r.model, r.in, r.out].join("/")].join("|");
    const n = seen.get(key) ?? 0;
    seen.set(key, n + 1);
    return n ? `${key}|${n}` : key;
  });
}

export function RequestsView({ state, sid, sessionAt, onGo, onAskAi, onCopy, onRefresh }: RequestsViewProps) {
  const d = state.data;
  usePoll(d.mode === "records" && d.live, LIVE_POLL_MS, onRefresh);
  const k = d.kpi;
  const [openReqKey, setOpenReqKey] = useState("");
  const keys = d.mode === "records" ? keysOf(d.records) : [];

  const pager = d.pages > 1 && (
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
  );

  const stats = (
    <div className="acct-stats first inline">
      <span className="stat-cost">
        <b>{fmtMoney(k.cost)}</b>
        {t("Matched cost")}
      </span>
      <span>
        <b>{fmtCount(k.calls)}</b>
        {t("Valid requests")}
      </span>
      <span>
        <b>{fmtCompact(k.tokens)}</b>
        {t("Total tokens")}
      </span>
      <span>
        <b>
          <HitRate value={k.hitRate} />
        </b>
        {t("Cache hit")}
      </span>
      <span>
        <b>{fmtMs(k.avgTtft)}</b>
        {t("TTFT")}
        {k.p95Ttft != null && ` · ${t("p95 {time}", { time: fmtMs(k.p95Ttft) })}`}
      </span>
      {k.overheadShare !== null && (
        <span>
          <b>{fmtPct(k.overheadShare, 0)}</b>
          {t("System prompt and tools, of the input")}
        </span>
      )}
    </div>
  );

  const sorting = (
    <div className="list-tools">
      <SessionsBy data={d} onGo={onGo} />
      <NarrowSort data={d} onGo={onGo} />
      <button
        type="button"
        className="text"
        title={t("Ask AI what was done in these requests")}
        onClick={() =>
          onAskAi(
            t(
              "What was being done in the requests of this range and these filters? List the conversations, read what was asked in those that matter, and tell me by task what was done and where it stands.",
            ),
          )
        }
      >
        <SparkleIcon />
        <span>{t("What was done here")}</span>
      </button>
    </div>
  );

  const reading = {
    filter: state.filter,
    stats,
    sorting,
    sid,
    at: sessionAt,
    given: state.session,
    onGo,
    onAskAi,
    onCopy,
  };
  if (d.mode === "sessions") return <SessionsBrowser data={d} {...reading} />;
  if (d.mode === "questions") return <QuestionsBrowser data={d} {...reading} />;

  /** The session of a request, open at the question the request belongs to, beside every session there is. */
  const openAt = (session: string, time: string) =>
    onGo({ mode: "sessions", sid: session, st: time, session: null, q: null, sort: null, page: null });

  /** The trace gives a key without a name by its id alone. */
  const keyName = (r: LiveRoute): string =>
    r.keyName || optionsOf(state.lists, "callerKey").find((x) => x.id === r.keyId)?.name || r.keyId.slice(0, 8);

  const dotOf = (kind: string) => <i className={dotClass(kind)} />;
  // A phone shows each request's time, status and key, and in a column of its own (.phone-rank) the one figure the log
  // is sorted by, which the other columns hold among others; sorted by time, the cost.
  type RecordRow = (typeof d.records)[number];
  let rank: [string, (r: RecordRow) => string, string?] = [t("Cost"), (r) => (r.unpriced ? "—" : fmtMoney(r.cost))];
  if (d.sort === "ms") rank = [t("Duration"), (r) => fmtMs(r.ms)];
  else if (d.sort === "ttft") rank = [t("TTFT"), (r) => fmtTtft(r.ttft)];
  else if (d.sort === "cw") rank = [t("write"), (r) => fmtCompact(r.cw), t("Cache write")];
  else if (d.sort === "in") rank = [t("Input"), (r) => fmtCompact(r.in + r.cr + r.cw), INPUT_NAME()];
  const ranked = rank[2] || ["ms", "ttft"].includes(d.sort) ? "" : "cost";
  const sorted = (by: RecordColumn) => sortedBy(d, by, onGo);

  return (
    <Card
      className={d.page > 1 ? "is-focus" : ""}
      head={
        <>
          <b>{t("Request log")}</b>
          <CardNote
            text={t("{n} total; click any row to expand full error and details", { n: fmtCount(d.shownTotal) })}
          />
        </>
      }
    >
      <div className="list-top">
        {stats}
        {sorting}
      </div>
      <TableScroll className="phone-list" names={false}>
        <table>
          <thead>
            <tr>
              <SortTh className="n time-col" label={t("Time")} {...sorted("recent")} />
              <SortTh className="n phone-keep" label={t("Status")} {...sorted("status")} />
              <SortTh className="phone-keep" label={t("Gateway key")} {...sorted("key")} />
              <SortTh label={t("Model & error")} {...sorted("model")} />
              <SortTh
                className="opt-col"
                label={t("Provider")}
                full={t("Provider & account")}
                {...sorted("provider")}
              />
              <SortTh
                className="n"
                parts={[
                  { label: t("Input"), full: INPUT_NAME(), ...sorted("in") },
                  { label: t("write"), full: t("Cache write"), ...sorted("cw") },
                ]}
              />
              <SortTh className="n" label={t("Cost")} {...sorted("cost")} />
              <SortTh
                className="n opt-col"
                parts={[
                  { label: t("TTFT"), ...sorted("ttft") },
                  { label: t("Duration"), ...sorted("ms") },
                ]}
              />
              <th>{t("Ended / session")}</th>
              <Th className="n phone-keep phone-rank" label={rank[0]} full={rank[2]} />
            </tr>
          </thead>
          <tbody>
            {d.running.map((r) => {
              const rk = `running|${r.id || r.time}`;
              return (
                <RunningRow
                  key={rk}
                  route={r}
                  keyName={keyName(r)}
                  open={openReqKey === rk}
                  onToggle={() => setOpenReqKey(openReqKey === rk ? "" : rk)}
                  onOpenSession={() => openAt(r.session, r.time)}
                  onAskAi={onAskAi}
                />
              );
            })}
            {d.records.length
              ? d.records.map((r, idx) => {
                  const rk = keys[idx];
                  const open = openReqKey === rk;
                  const opens = r.session || r.talk;
                  const facts = {
                    route: r.routeId || "—",
                    time: r.t,
                    status: r.status,
                    key: r.keyName,
                    model: r.model,
                    account: r.account ? accountForAi(pageNames(), r.accountId, r.account) : r.provider,
                    cost: r.unpriced ? t("no price known") : fmtMoney(r.cost),
                    session: r.session ? t(", session={session}", { session: r.session }) : "",
                    error: r.message ? t(", error={error}", { error: r.message.slice(0, MESSAGE_CHARS) }) : "",
                  };
                  const ask =
                    r.kind === "ok"
                      ? t(
                          "What was this request doing? Route number={route}, time={time}, status={status}, Key={key}, model={model}, account={account}, cost={cost}{session}{error}. Tell me what it was part of, what it added and what came back.",
                          facts,
                        )
                      : t(
                          "Help me troubleshoot this request: route number={route}, time={time}, status={status}, Key={key}, model={model}, account={account}, cost={cost}{session}{error}.",
                          facts,
                        );
                  return (
                    <React.Fragment key={rk}>
                      <tr
                        className={`req-row${open ? " picked" : ""}`}
                        aria-expanded={open}
                        {...pressable(() => setOpenReqKey(open ? "" : rk))}
                      >
                        <td className="n faint time-col">
                          <ExpandCaret open={open} />
                          {fmtClock(r.t)}
                        </td>
                        <td className="n phone-keep">
                          {dotOf(r.kind)}
                          {r.status || "—"}
                        </td>
                        <td className="cell-name phone-keep">
                          <span className="cut">
                            <span className="clip" title={r.keyName}>
                              {r.keyName}
                            </span>
                          </span>
                        </td>
                        <td className="mono">
                          <span className="cut">
                            <span className="clip" title={r.model}>
                              {r.model}
                            </span>
                          </span>
                          {r.requested && (
                            <div className="faint clip" title={t("Requested {model}", { model: r.requested })}>
                              {t("Requested {model}", { model: r.requested })}
                            </div>
                          )}
                          <AnsweredBy served={r.served} />
                          {(r.provider || r.account) && (
                            <div className="narrow-only">
                              {r.account ? (
                                <AccountName className="faint clip" id={r.accountId} raw={r.account} />
                              ) : (
                                <span className="faint clip" title={r.provider}>
                                  {r.provider}
                                </span>
                              )}
                            </div>
                          )}
                          {r.message && <div className="msg bad">{r.message.slice(0, MESSAGE_CHARS)}</div>}
                        </td>
                        <td className="opt-col">
                          <div className="provider-account">
                            {r.provider || <span className="faint">—</span>}
                            {r.account && (
                              <AccountName className="faint clip" id={r.accountId} raw={r.account} beside block />
                            )}
                          </div>
                        </td>
                        <td className="n tok-cell">
                          <div>
                            {t("in {input} · out {output}", { input: fmtCompact(r.in), output: fmtCompact(r.out) })}
                          </div>
                          <div className="tok-sub">
                            {t("read {read} · write {write}", { read: fmtCompact(r.cr), write: fmtCompact(r.cw) })}
                            {r.overhead !== null ? ` · ${t("sys {pct}", { pct: fmtPct(r.overhead, 0) })}` : ""}
                          </div>
                        </td>
                        <td className="n">
                          {r.unpriced ? (
                            <span className="faint" title={t("magpie knows no price for this model")}>
                              —
                            </span>
                          ) : (
                            <b>{fmtMoney(r.cost)}</b>
                          )}
                          <div className="tok-sub narrow-only">{fmtMs(r.ms)}</div>
                        </td>
                        <td className="n tok-cell opt-col">
                          <div>{fmtTtft(r.ttft)}</div>
                          <div className="tok-sub">{t("Total {time}", { time: fmtMs(r.ms) })}</div>
                        </td>
                        <td>
                          {r.stop ? <span className="stop-tag">{r.stop}</span> : <span className="faint">—</span>}
                          {opens && (
                            <div>
                              <span className="cut">
                                <button
                                  type="button"
                                  className={r.title ? "sess-name inline-link" : "sess-id inline-link"}
                                  title={[r.title, r.session].filter(Boolean).join("\n")}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    openAt(opens, r.t);
                                  }}
                                >
                                  {r.title || opens}
                                </button>
                              </span>
                            </div>
                          )}
                        </td>
                        <td className="n phone-keep phone-rank">{rank[1](r)}</td>
                      </tr>
                      {open && (
                        <tr className="sub">
                          <td colSpan={10}>
                            <div className="req-detail">
                              <PhoneFigs
                                items={(
                                  [
                                    ["model", t("Model"), r.model, true],
                                    [
                                      "provider",
                                      t("Provider & account"),
                                      r.provider || r.account ? (
                                        <>
                                          {r.provider}
                                          {r.provider && r.account && " · "}
                                          {r.account && <AccountName id={r.accountId} raw={r.account} beside />}
                                        </>
                                      ) : (
                                        "—"
                                      ),
                                      true,
                                    ],
                                    [
                                      "tokens",
                                      t("Tokens"),
                                      `${t("in {input} · out {output}", { input: fmtCompact(r.in), output: fmtCompact(r.out) })} · ${t("read {read} · write {write}", { read: fmtCompact(r.cr), write: fmtCompact(r.cw) })}`,
                                      true,
                                    ],
                                    ["cost", t("Cost"), r.unpriced ? "—" : fmtMoney(r.cost)],
                                    ["ms", t("TTFT / duration"), `${fmtTtft(r.ttft)} / ${fmtMs(r.ms)}`],
                                    ["stop", t("Ended"), r.stop || "—"],
                                  ] as [string, string, React.ReactNode, boolean?][]
                                )
                                  .filter(([col]) => col !== ranked)
                                  .map(([, name, value, wide]) => [name, value, wide])}
                              >
                                {r.session && (
                                  <button
                                    type="button"
                                    className="text action"
                                    onClick={() => onGo({ session: r.session, mode: "records", page: null })}
                                  >
                                    {t("View all requests in this session")}
                                  </button>
                                )}
                              </PhoneFigs>
                              <div className="req-facts">
                                <span>
                                  <b>{t("Route number")}</b> {r.routeId || "—"}
                                </span>
                                <span>
                                  <b>{t("Agent")}</b> {r.agent || "—"}
                                </span>
                                {r.account && accountLabel(r.accountId, r.account) !== r.account && (
                                  <span>
                                    <b>{t("Account")}</b> {accountLabel(r.accountId, r.account)}{" "}
                                    <span className="faint">{r.account}</span>
                                  </span>
                                )}
                                {r.requested && (
                                  <span>
                                    <b>{t("Original requested model")}</b> <code className="mono">{r.requested}</code>
                                  </span>
                                )}
                                {r.reasoning > 0 && (
                                  <span>
                                    <b>{t("Reasoning tokens")}</b> {fmtCompact(r.reasoning)}
                                  </span>
                                )}
                                {r.overhead !== null && (
                                  <span>
                                    <b>{t("System + tools share")}</b> {fmtPct(r.overhead, 1)}
                                  </span>
                                )}
                                {r.session && (
                                  <span>
                                    <b>{t("Session")}</b> {r.title && <>{r.title} </>}
                                    <code className="mono">{r.session}</code>{" "}
                                    <button
                                      type="button"
                                      className="text icon-btn"
                                      title={t("Copy")}
                                      aria-label={t("Copy")}
                                      onClick={(e) => onCopy(r.session, e.currentTarget, t("Session ID"))}
                                    >
                                      <CopyIcon />
                                    </button>
                                  </span>
                                )}
                                {opens && (
                                  <button type="button" className="text action" onClick={() => openAt(opens, r.t)}>
                                    {t("Open in the conversation")}
                                  </button>
                                )}
                                <span className="grow" />
                                <button
                                  type="button"
                                  className="text icon-btn"
                                  title={t("Ask AI to analyze")}
                                  aria-label={t("Ask AI to analyze")}
                                  onClick={() => onAskAi(ask)}
                                >
                                  <SparkleIcon />
                                </button>
                              </div>
                              {r.message && <div className="req-detail-err">{r.message}</div>}
                              {r.prompt && <PromptBreakdown prompt={r.prompt} />}
                              <RequestContent route={r.routeId} time={r.t} ms={r.ms} session={r.session} />
                            </div>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })
              : !d.running.length && <EmptyRow cols={10}>{t("No matching request records")}</EmptyRow>}
          </tbody>
        </table>
      </TableScroll>
      {pager}
    </Card>
  );
}
