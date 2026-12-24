import React, { useEffect, useState } from "react";
import { accountForAi } from "../../shared/accountNames";
import { MESSAGE_CHARS, type RecordColumn } from "../../shared/constants";
import { filterValueName, optionsOf } from "../../shared/filters";
import { t } from "../../shared/i18n";
import type { LoadedPage } from "../../shared/types";
import type { LiveRoute } from "../../shared/views";
import { accountLabel, accountTip, pageNames } from "../accountNames";
import { AccountName } from "../components/AccountName";
import { SegGroup } from "../components/Controls";
import { CopyIcon, ExpandCaret, SearchIcon, SparkleIcon } from "../components/Icons";
import { AnsweredBy, Badge, Card, CardNote, HitRate, imeKey, pressable } from "../components/Primitives";
import { EmptyRow, Pager, PhoneFigs, SortTh, sortedBy, TableScroll, Th } from "../components/Table";
import { RECORD_SORT_ITEMS, SESSION_SORT_ITEMS } from "../constants";
import { fmtClock, fmtCompact, fmtCount, fmtMoney, fmtMs, fmtPct, fmtUntil } from "../format";
import { usePoll } from "../poll";
import type { UrlChanges } from "../urlState";
import { dotClass, LiveMsCell, LiveRouteDetail, LiveTokCell } from "./LiveRoutes";
import { SessionsBrowser } from "./SessionsBrowser";

export interface RequestsViewProps {
  state: LoadedPage<"requests">;
  /** The session open beside the sessions list, or "", and the time of the request it is opened at. */
  sid: string;
  sessionAt: string;
  /** The words a search of the sessions under way looks for, or "". */
  searching: string;
  onGo: (changes: UrlChanges, opts?: { replace?: boolean }) => void;
  onAskAi: (prompt: string) => void;
  onCopy: (text: string, btn: HTMLElement | null, what: string) => void;
  /** Fetches the view again in place, as live traffic does while it is shown. */
  onRefresh: () => Promise<void>;
}

const LIVE_POLL_MS = 5000;

/** What the log sorts by as a request's input. */
const INPUT_NAME = () => t("Input, with what was read from and written to the cache");

export function RequestsView({
  state,
  sid,
  sessionAt,
  searching,
  onGo,
  onAskAi,
  onCopy,
  onRefresh,
}: RequestsViewProps) {
  const d = state.data;
  usePoll(d.mode === "live", LIVE_POLL_MS, onRefresh);
  const k = d.kpi;
  const [searchInput, setSearchInput] = useState(d.search);
  const [openReqKey, setOpenReqKey] = useState("");
  const [openLiveId, setOpenLiveId] = useState("");

  useEffect(() => {
    setSearchInput(d.search);
  }, [d.search]);

  const liveLabel =
    d.liveCount > 0 ? t("Live traffic · {n} in progress", { n: fmtCount(d.liveCount) }) : t("Live traffic");
  const sortList = d.mode === "sessions" ? SESSION_SORT_ITEMS : RECORD_SORT_ITEMS;

  const bar = (
    <div className="req-bar">
      <SegGroup
        items={[
          ["sessions", t("Sessions: {n}", { n: fmtCount(d.sessionTotal) })],
          ["records", t("Requests: {n}", { n: fmtCount(d.totalRecords) })],
          ["live", liveLabel],
        ]}
        current={d.mode}
        onSelect={(id) => onGo({ mode: id, sort: null, page: null, sid: null, st: null })}
      />
      {d.mode !== "live" && (
        // Narrow tables leave out columns, and with them their headers, which sort a wide one.
        <SegGroup
          className="sortby narrow-sort"
          label={t("Sort by")}
          items={sortList.map(([id, name]): [string, string] => [id, t(name)])}
          current={d.desc ? d.sort : ""}
          onSelect={(id) => onGo({ sort: id, page: null })}
        />
      )}
      <span className="grow" />
      <label className="search-box">
        <SearchIcon />
        <input
          type="search"
          id="req-search"
          placeholder={
            d.mode === "sessions" ? t("Search titles and conversations") : t("Model, session, folder or key")
          }
          value={searchInput}
          onChange={(e) => setSearchInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !imeKey(e.nativeEvent)) {
              e.preventDefault();
              onGo({ q: searchInput.trim() || null, page: null });
            }
          }}
        />
      </label>
      {searching ? (
        <span className="req-searching" role="status">
          <i className="ai-spinner" aria-hidden="true" />
          {t("Searching titles and conversations…")}
        </span>
      ) : (
        d.search && (
          <button type="button" className="text" onClick={() => onGo({ q: null, page: null })}>
            {t("Clear search")}
          </button>
        )
      )}
    </div>
  );

  if (d.mode === "live") {
    const lv = d.live;
    if (!lv.available) {
      return (
        <>
          {bar}
          <Card head={<b>{t("Live traffic")}</b>}>
            <div className="quota-reset">
              <span>{t("Unable to read /v1/magpie/trace (make sure magpie is running and up to date).")}</span>
            </div>
          </Card>
        </>
      );
    }

    // Named as the records name them. The trace sends an agent's id only, the same id the agent filter lists by
    // name, and leaves a request without a gateway key unnamed.
    const agentName = filterValueName(state.lists, "agent", null);
    const keyName = (r: LiveRoute): string => {
      if (r.keyName) return r.keyName;
      if (!r.keyId) return t("(no gateway key)");
      return optionsOf(state.lists, "callerKey").find((x) => x.id === r.keyId)?.name || r.keyId.slice(0, 8);
    };

    const renderStatus = (r: LiveRoute) => {
      if (!r.done) return <Badge kind="warn">{t("In progress")}</Badge>;
      if (r.canceled) return <Badge kind="off">{t("Interrupted {status}", { status: r.status || 499 })}</Badge>;
      if (r.status >= 400 || r.error)
        return <Badge kind="danger">{t("Failed {status}", { status: r.status || "" })}</Badge>;
      return (
        <>
          <i className="ok-dot" />
          {r.status || 200}
        </>
      );
    };

    return (
      <>
        {bar}
        <Card
          head={
            <>
              <b>{t("Live traffic & routing inspector")}</b>
              <CardNote
                text={t(
                  "From /v1/magpie/trace (zero model usage); click any row to expand routing decision and prompt breakdown",
                )}
              />
            </>
          }
        >
          <div className="acct-stats first inline" style={{ marginBottom: 10 }}>
            <span>
              <b>
                {lv.inFlight.length > 0 && <i className="live-pulse" aria-hidden="true" />}
                {fmtCount(lv.inFlight.length)}
              </b>
              {t("In-progress requests")}
            </span>
            <span>
              <b>{fmtCount(lv.cooldowns.length)}</b>
              {t("Cooling-down accounts")}
            </span>
            <span>
              <b>
                {fmtCount(lv.routes.length)} / {fmtCount(lv.totalRoutes)}
              </b>
              {t("Recent routing samples")}
            </span>
            <span className="cooldowns" style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              {lv.cooldowns.length ? (
                lv.cooldowns.map((c, idx) => (
                  <span
                    key={idx}
                    className="acct-chip"
                    title={`${accountTip(c.accountId, c.account)} · ${fmtUntil(c.until)} · ${t("Cooldown until {time}", { time: fmtClock(c.until) })}`}
                  >
                    <span className="v">{accountLabel(c.accountId, c.account)}</span>
                    <span className="when">· {fmtUntil(c.until)}</span>
                  </span>
                ))
              ) : (
                <span className="faint">{t("No accounts currently cooling down")}</span>
              )}
            </span>
            <span className="grow" />
            <button type="button" className="text action" onClick={() => onGo({ sync: 1 })}>
              {t("Refresh live snapshot")}
            </button>
          </div>

          <TableScroll className="live-table" names={false}>
            <table>
              <thead>
                <tr>
                  <th className="n time-col">{t("Time")}</th>
                  <th className="n">{t("Status")}</th>
                  <th>{t("Key & agent")}</th>
                  <th>{t("Model & folder")}</th>
                  <Th label={t("Routing")} full={t("Routing decision")} />
                  <Th className="n" label={t("Prompt")} full={t("Prompt breakdown")} />
                  <th className="n">{t("Duration")}</th>
                </tr>
              </thead>
              <tbody>
                {lv.routes.length ? (
                  lv.routes.map((r, idx) => {
                    const rid = String(r.id || r.time || idx);
                    const open = openLiveId === rid;
                    const pickedNote = [
                      r.picked?.used != null ? t("{pct}% used", { pct: r.picked.used }) : "",
                      r.skipped.length ? t("Skipped: {n}", { n: r.skipped.length }) : "",
                    ]
                      .filter(Boolean)
                      .join(" · ");
                    return (
                      <React.Fragment key={rid}>
                        <tr
                          className={`req-row${open ? " picked" : ""}`}
                          aria-expanded={open}
                          {...pressable(() => setOpenLiveId(open ? "" : rid))}
                        >
                          <td className="n faint time-col">
                            <ExpandCaret open={open} />
                            {fmtClock(r.time)}
                          </td>
                          <td className="n">{renderStatus(r)}</td>
                          <td>
                            <div className="clip" title={keyName(r)}>
                              {keyName(r)}
                            </div>
                            {r.agent && (
                              <div className="faint clip" title={agentName(r.agent)}>
                                {agentName(r.agent)}
                              </div>
                            )}
                          </td>
                          <td className="mono live-shrink">
                            <div className="clip" title={r.model}>
                              {r.model}
                            </div>
                            {r.folder && (
                              <div>
                                <span className="folder-tag" title={r.folder}>
                                  {r.folder}
                                </span>
                              </div>
                            )}
                          </td>
                          <td className="live-shrink">
                            {r.picked ? (
                              <>
                                <AccountName className="clip" id={r.picked.accountId} raw={r.picked.account} block />
                                <div className="faint clip" title={pickedNote}>
                                  {pickedNote}
                                </div>
                              </>
                            ) : (
                              <span className="faint">—</span>
                            )}
                          </td>
                          <td className="n tok-cell">
                            <LiveTokCell route={r} />
                          </td>
                          <td className="n">
                            <LiveMsCell route={r} />
                          </td>
                        </tr>
                        {open && (
                          <tr className="sub">
                            <td colSpan={7}>
                              <LiveRouteDetail route={r} onGo={onGo} onAskAi={onAskAi} />
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    );
                  })
                ) : (
                  <EmptyRow cols={7}>{t("No live routing samples match the current filters")}</EmptyRow>
                )}
              </tbody>
            </table>
          </TableScroll>
        </Card>
      </>
    );
  }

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
    <div className="acct-stats first inline" style={{ marginBottom: 10 }}>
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
          {t("System + tool prompt share")}
        </span>
      )}
    </div>
  );

  if (d.mode === "sessions")
    return (
      <>
        {bar}
        <SessionsBrowser
          data={d}
          filter={state.filter}
          stats={stats}
          sid={sid}
          at={sessionAt}
          given={state.session}
          onGo={onGo}
          onAskAi={onAskAi}
          onCopy={onCopy}
        />
      </>
    );

  /** The session of a request, open at the question the request belongs to, beside every session there is. */
  const openAt = (session: string, time: string) =>
    onGo({ mode: "sessions", sid: session, st: time, session: null, q: null, sort: null, page: null });

  const dotOf = (kind: string) => <i className={dotClass(kind)} />;
  // A phone shows each request's time, status and key, and in a column of its own (.phone-rank) the one figure the log
  // is sorted by, which the other columns hold among others; sorted by time, the cost.
  type RecordRow = (typeof d.records)[number];
  let rank: [string, (r: RecordRow) => string, string?] = [t("Cost"), (r) => (r.unpriced ? "—" : fmtMoney(r.cost))];
  if (d.sort === "ms") rank = [t("Duration"), (r) => fmtMs(r.ms)];
  else if (d.sort === "ttft") rank = [t("TTFT"), (r) => fmtMs(r.ttft)];
  else if (d.sort === "cw") rank = [t("write"), (r) => fmtCompact(r.cw), t("Cache write")];
  else if (d.sort === "in") rank = [t("Input"), (r) => fmtCompact(r.in + r.cr + r.cw), INPUT_NAME()];
  const ranked = rank[2] || ["ms", "ttft"].includes(d.sort) ? "" : "cost";
  const sorted = (by: RecordColumn) => sortedBy(d, by, onGo);

  return (
    <>
      {bar}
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
        {stats}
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
              {d.records.length ? (
                d.records.map((r, idx) => {
                  const rk = `${r.t}|${r.routeId || idx}`;
                  const open = openReqKey === rk;
                  const ask = t(
                    "Help me troubleshoot this request: time={time}, status={status}, Key={key}, model={model}, account={account}, cost={cost}{session}{error}.",
                    {
                      time: r.t,
                      status: r.status,
                      key: r.keyName,
                      model: r.model,
                      account: r.account ? accountForAi(pageNames(), r.accountId, r.account) : r.provider,
                      cost: r.unpriced ? t("no price known") : fmtMoney(r.cost),
                      session: r.session ? t(", session={session}", { session: r.session }) : "",
                      error: r.message ? t(", error={error}", { error: r.message.slice(0, MESSAGE_CHARS) }) : "",
                    },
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
                          <div>{fmtMs(r.ttft)}</div>
                          <div className="tok-sub">{t("Total {time}", { time: fmtMs(r.ms) })}</div>
                        </td>
                        <td>
                          {r.stop ? <span className="stop-tag">{r.stop}</span> : <span className="faint">—</span>}
                          {r.session && (
                            <div>
                              <span className="cut">
                                <button
                                  type="button"
                                  className={r.title ? "sess-name inline-link" : "sess-id inline-link"}
                                  title={r.title ? `${r.title}\n${r.session}` : r.session}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onGo({ session: r.session, mode: "records", page: null });
                                  }}
                                >
                                  {r.title || r.session}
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
                                    ["ms", t("TTFT / duration"), `${fmtMs(r.ttft)} / ${fmtMs(r.ms)}`],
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
                              <div
                                style={{
                                  display: "flex",
                                  flexWrap: "wrap",
                                  alignItems: "center",
                                  gap: 10,
                                }}
                              >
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
                                {r.session && (
                                  <button type="button" className="text action" onClick={() => openAt(r.session, r.t)}>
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
                            </div>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })
              ) : (
                <EmptyRow cols={10}>{t("No matching request records")}</EmptyRow>
              )}
            </tbody>
          </table>
        </TableScroll>
        {pager}
      </Card>
    </>
  );
}
