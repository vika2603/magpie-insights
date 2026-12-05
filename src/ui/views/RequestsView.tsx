import React, { useEffect, useState } from "react";
import { accountForAi } from "../../shared/accountNames";
import { MESSAGE_CHARS } from "../../shared/constants";
import { filterValueName, filterValueOf, optionsOf } from "../../shared/filters";
import { t } from "../../shared/i18n";
import type { LoadedPage } from "../../shared/types";
import type { LiveRoute } from "../../shared/views";
import { accountLabel, accountTip, pageNames } from "../accountNames";
import { AccountName } from "../components/AccountName";
import { SegGroup } from "../components/Controls";
import { CopyIcon, ExpandCaret, SearchIcon, SparkleIcon } from "../components/Icons";
import { Badge, BrandDot, Card, CardNote, ErrCount, HitRate, imeKey, pressable } from "../components/Primitives";
import { SessionPanel, useSessionRows } from "../components/SessionPanel";
import { EmptyRow, Pager, PhoneFigs, TableScroll, Th } from "../components/Table";
import { PROMPT_PART_COLORS, RECORD_SORT_ITEMS, SESSION_SORT_ITEMS } from "../constants";
import { fmtClock, fmtCompact, fmtCount, fmtDuration, fmtMoney, fmtMs, fmtPct, fmtUntil } from "../format";
import { usePoll } from "../poll";
import type { UrlChanges } from "../urlState";

export interface RequestsViewProps {
  state: LoadedPage<"requests">;
  onGo: (changes: UrlChanges) => void;
  onAskAi: (prompt: string) => void;
  onCopy: (text: string, btn: HTMLElement | null, what: string) => void;
  /** Fetches the view again in place, as live traffic does while it is shown. */
  onRefresh: () => Promise<void>;
}

const LIVE_POLL_MS = 5000;

function PromptBar({ prompt }: { prompt: LivePrompt }) {
  if (!prompt.parts.length || !prompt.tokens) return null;
  const total = prompt.parts.reduce((s, x) => s + (x.tokens || 0), 0) || prompt.tokens;
  return (
    <div className="prompt-bar">
      {prompt.parts
        .filter((x) => x.tokens > 0)
        .map((x, idx) => {
          const pctW = Math.max(1, (x.tokens / total) * 100);
          const col = PROMPT_PART_COLORS[x.kind] || "var(--other)";
          return (
            <i
              key={x.kind + idx}
              style={{ width: `${pctW.toFixed(1)}%`, background: col }}
              title={`${x.kind}: ${fmtCompact(x.tokens)} (${Math.round((x.tokens / total) * 100)}%)`}
            />
          );
        })}
    </div>
  );
}

type LivePrompt = NonNullable<LiveRoute["prompt"]>;

function dotClass(kind: string): string {
  switch (kind) {
    case "ok":
      return "ok-dot";
    case "error":
      return "err-dot";
    case "rejected":
      return "warn-dot";
    default:
      return "muted-dot";
  }
}

function LiveTokCell({ route: r }: { route: LiveRoute }) {
  if (r.prompt) {
    return (
      <>
        <div>{t("{n} tok", { n: fmtCompact(r.prompt.tokens) })}</div>
        <PromptBar prompt={r.prompt} />
      </>
    );
  }
  if (r.estTok) return <div className="faint">{t("Est. {n}", { n: fmtCompact(r.estTok) })}</div>;
  return <span className="faint">—</span>;
}

function LiveMsCell({ route: r }: { route: LiveRoute }) {
  if (r.ms) return <>{fmtMs(r.ms)}</>;
  if (!r.done) return <span className="faint">{t("Running")}</span>;
  return <>—</>;
}

function LiveRouteDetail({
  route: r,
  onGo,
  onAskAi,
}: {
  route: LiveRoute;
  onGo: (changes: UrlChanges) => void;
  onAskAi: (prompt: string) => void;
}) {
  const promptTotal = r.prompt?.parts.length
    ? r.prompt.parts.reduce((s, x) => s + (x.tokens || 0), 0) || r.prompt.tokens || 1
    : 1;
  const promptTops = (r.prompt?.parts || []).filter((x) => x.topItems.length);
  const askPrompt = t(
    "Help me analyze this live-routed request: Key={key}, model={model}, folder={folder}, session={session}, status={status}. Use get_live_trace together with the local request records to explain whether the routing decision is reasonable and whether the prompt can be compressed.",
    {
      key: r.keyName || t("None"),
      model: r.model,
      folder: r.folder || t("None"),
      session: r.session || t("None"),
      status: r.done ? r.status || t("Done") : t("In progress"),
    },
  );
  let promptSummary = "";
  if (r.prompt) {
    const tokens = fmtCompact(r.prompt.tokens);
    const turns = fmtCount(r.prompt.turns);
    promptSummary = r.prompt.window
      ? t(" ({tokens} total / {window} window · turns: {turns})", {
          tokens,
          window: fmtCompact(r.prompt.window),
          turns,
        })
      : t(" ({tokens} total · turns: {turns})", { tokens, turns });
  }

  return (
    <div className="req-detail">
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
        <span className="mono">{r.model}</span>
        <span className="faint">
          {r.done
            ? `${t("Status {status}", { status: r.status || 200 })}${r.ms ? ` · ${fmtMs(r.ms)}` : ""}`
            : t("In progress")}
          {r.tries ? ` · ${t("Attempts: {n}", { n: r.tries })}` : ""}
        </span>
        {r.session && (
          <>
            <span>
              {t("Session")} <code className="mono">{String(r.session).slice(0, 12)}</code>
            </span>
            <button
              type="button"
              className="text"
              onClick={() => onGo({ session: r.session, mode: "records", page: null })}
            >
              {t("View all requests in this session")}
            </button>
          </>
        )}
        {r.movedTo && <span className="faint">{t("Rewritten to {model}", { model: r.movedTo })}</span>}
        <span className="grow" />
        <button
          type="button"
          className="text icon-btn"
          title={t("Ask AI to diagnose")}
          aria-label={t("Ask AI to diagnose")}
          onClick={() => onAskAi(askPrompt)}
        >
          <SparkleIcon />
        </button>
      </div>

      {r.error && <div className="req-detail-err">{r.error}</div>}

      <div className="live-grid">
        <div className="live-box">
          <b>{t("Selected account")}</b>
          <div className="live-list">
            {r.picked ? (
              <div className="live-item">
                <AccountName className="k" id={r.picked.accountId} raw={r.picked.account} />
                <span className="v">
                  {r.picked.used !== null ? t("{pct}% used", { pct: r.picked.used }) : ""}
                  {r.picked.pace !== null ? ` · ${t("Speed {pace}", { pace: r.picked.pace })}` : ""}
                  {r.picked.renews
                    ? ` · ${Date.parse(r.picked.renews) > Date.now() ? t("Resets {time}", { time: fmtUntil(r.picked.renews) }) : fmtUntil(r.picked.renews)}`
                    : ""}
                </span>
              </div>
            ) : (
              <span className="faint">{t("No routing decision recorded")}</span>
            )}
          </div>
        </div>

        <div className="live-box">
          <b>{t("Skipped candidate accounts ({n})", { n: fmtCount(r.skipped.length) })}</b>
          <div className="live-list">
            {r.skipped.length ? (
              r.skipped.map((l, idx) => (
                <div key={idx} className="live-item">
                  <AccountName className="k" id={l.accountId} raw={l.account} />
                  <span className="v">
                    {l.held ? t("In use") : ""}
                    {l.used !== null ? `${l.held ? " · " : ""}${t("{pct}% used", { pct: l.used })}` : ""}
                    {l.pace !== null ? ` · ${t("Speed {pace}", { pace: l.pace })}` : ""}
                  </span>
                </div>
              ))
            ) : (
              <span className="faint">{t("No skipped accounts")}</span>
            )}
          </div>
        </div>
      </div>

      <div className="live-box">
        <b>
          {t("Prompt token breakdown")}
          {promptSummary}
        </b>
        {r.prompt?.parts.length ? (
          <>
            <div className="prompt-legend">
              {r.prompt.parts
                .filter((x) => x.tokens > 0)
                .map((x, idx) => (
                  <span key={x.kind + idx}>
                    <i className="dot" style={{ background: PROMPT_PART_COLORS[x.kind] || "var(--other)" }} />
                    {x.kind} <b>{fmtCompact(x.tokens)}</b> ({Math.round((x.tokens / promptTotal) * 100)}%)
                  </span>
                ))}
            </div>
            {promptTops.length > 0 && (
              <div className="live-list" style={{ marginTop: 6 }}>
                {promptTops.map((x, idx) => (
                  <div key={x.kind + idx} className="live-item">
                    <span className="k">
                      <b>{x.kind}</b>
                      {t(": {items}", {
                        items: x.topItems
                          .slice(0, 4)
                          .map((it) => `${it.name}(${fmtCompact(it.tokens)})`)
                          .join(t(", ")),
                      })}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </>
        ) : (
          <span className="faint">{t("No detailed prompt breakdown captured for this request")}</span>
        )}
      </div>
    </div>
  );
}

export function RequestsView({ state, onGo, onAskAi, onCopy, onRefresh }: RequestsViewProps) {
  const d = state.data;
  usePoll(d.mode === "live", LIVE_POLL_MS, onRefresh);
  const k = d.kpi;
  const [searchInput, setSearchInput] = useState(d.search);
  const [openReqKey, setOpenReqKey] = useState("");
  const [openLiveId, setOpenLiveId] = useState("");
  const sess = useSessionRows();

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
          ["sessions", t("High-cost sessions: {n}", { n: fmtCount(d.sessionCount) })],
          ["records", t("Requests: {n}", { n: fmtCount(d.totalRecords) })],
          ["live", liveLabel],
        ]}
        current={d.mode}
        onSelect={(id) => onGo({ mode: id, sort: null, page: null })}
      />
      {d.mode !== "live" && (
        <SegGroup
          className="sortby"
          label={t("Sort by")}
          items={sortList.map(([id, name]): [string, string] => [id, t(name)])}
          current={d.sort}
          onSelect={(id) => onGo({ sort: id, page: null })}
        />
      )}
      <span className="grow" />
      <label className="search-box">
        <SearchIcon />
        <input
          type="search"
          id="req-search"
          placeholder={t("Model, session, folder or key")}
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
      {d.search && (
        <button type="button" className="text" onClick={() => onGo({ q: null, page: null })}>
          {t("Clear search")}
        </button>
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

  if (d.mode === "sessions") {
    const maxSessCost = Math.max(0.01, ...d.sessions.map((x) => x.cost || 0));
    // The column a phone shows beside each session (.phone-list): the one the sessions rank by, else, ranked by recent
    // activity, whose time is under the session's id, the cost.
    const ranked = d.sort === "calls" || d.sort === "maxContext" ? d.sort : "cost";
    const keep = (col: string) => (col === ranked ? " phone-keep" : "");
    return (
      <>
        {bar}
        <Card
          className={d.page > 1 ? "is-focus" : ""}
          head={
            <>
              <b>{t("High-cost session ranking")}</b>
              <CardNote text={t("In this range, by session; click a row to read its conversation")} />
            </>
          }
        >
          {stats}
          <TableScroll className="phone-list">
            <table>
              <thead>
                <tr>
                  <th>{t("Session & folder")}</th>
                  <th>{t("Key & agent")}</th>
                  <Th label={t("Model")} full={t("Primary model")} />
                  <th className={`n${keep("calls")}`}>{t("Turns")}</th>
                  <Th className={`n${keep("cost")}`} label={t("Cost")} full={t("Total cost")} />
                  <Th className="n" label={t("Cost/turn")} full={t("Avg cost per turn")} />
                  <Th className={`n${keep("maxContext")}`} label={t("Context")} full={t("Peak context")} />
                  <th className="n opt-col">{t("Cache hit")}</th>
                  <th className="n opt-col">{t("Failed")}</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {d.sessions.length ? (
                  d.sessions.map((s) => {
                    const ask = t(
                      "Help me break down high-cost session {id} (Key={key}, primary model={model}{folder}, total cost={cost}, turns={calls}, peak context={context}), explain why it used so much, and check whether cache hit rate and context can be optimized.",
                      {
                        id: s.id,
                        key: s.keyName,
                        model: s.topModel,
                        folder: s.folder ? t(", folder={folder}", { folder: s.folder }) : "",
                        cost: fmtMoney(s.cost),
                        calls: s.calls,
                        context: fmtCompact(s.maxContext),
                      },
                    );
                    const costRatio = Math.min(100, Math.max(2, ((s.cost || 0) / maxSessCost) * 100));
                    const open = sess.open === s.id;
                    const figs: [string, string, React.ReactNode, boolean?][] = [
                      ["key", t("Key & agent"), s.agent ? `${s.keyName} · ${s.agent}` : s.keyName, true],
                      [
                        "model",
                        t("Model"),
                        s.modelsCount > 1 ? `${s.topModel} +${s.modelsCount - 1}` : s.topModel,
                        true,
                      ],
                      ["calls", t("Turns"), fmtCount(s.calls)],
                      ["cost", t("Cost"), fmtMoney(s.cost)],
                      ["avgCost", t("Cost/turn"), fmtMoney(s.avgCost)],
                      ["maxContext", t("Context"), fmtCompact(s.maxContext)],
                      ["hitRate", t("Cache hit"), <HitRate key="hit" value={s.hitRate} />],
                      ["errors", t("Failed"), <ErrCount key="err" n={s.errors} />],
                    ];
                    return (
                      <React.Fragment key={s.id}>
                        <tr className={`req-row${open ? " picked" : ""}`} {...sess.rowProps(s.id)}>
                          <td className="sess-cell">
                            <ExpandCaret open={open} />
                            <span className="cut">
                              <span className="sess-id" title={s.id}>
                                {s.id}
                              </span>
                              {s.folder && (
                                <>
                                  {" "}
                                  <span className="folder-tag" title={s.folder}>
                                    {s.folder}
                                  </span>
                                </>
                              )}
                            </span>
                            <div className="faint">
                              {fmtDuration(s.durationMs)} · {fmtClock(s.last)}
                            </div>
                          </td>
                          <td className="cell-name">
                            <span className="cut">
                              <span className="clip" title={s.keyName}>
                                {s.keyName}
                              </span>
                            </span>
                            {s.agent && <div className="faint">{s.agent}</div>}
                          </td>
                          <td>
                            <span className="cut">
                              <span
                                className="brand-inline"
                                title={s.modelsCount > 1 ? `${s.topModel} +${s.modelsCount - 1}` : s.topModel}
                              >
                                <BrandDot name={s.topModel} />
                                <span className="mono">{s.topModel}</span>
                                {s.modelsCount > 1 && <span className="faint">+{s.modelsCount - 1}</span>}
                              </span>
                            </span>
                          </td>
                          <td className={`n${keep("calls")}`}>
                            {fmtCount(s.calls)}
                            {s.errors > 0 && (
                              <div className="tok-sub narrow-only bad">
                                {t("{n} failed", { n: fmtCount(s.errors) })}
                              </div>
                            )}
                          </td>
                          <td className={`n cost-strong${keep("cost")}`}>
                            <div className="cost-bar-wrap">
                              <span>{fmtMoney(s.cost)}</span>
                              <div className="cost-mini-bar">
                                <i style={{ width: `${costRatio.toFixed(1)}%` }} />
                              </div>
                            </div>
                          </td>
                          <td className="n">{fmtMoney(s.avgCost)}</td>
                          <td className={`n${keep("maxContext")}`}>
                            {fmtCompact(s.maxContext)}
                            {s.maxContext >= 500000 && (
                              <>
                                {" "}
                                <Badge kind="warn">{t("Extra long")}</Badge>
                              </>
                            )}
                          </td>
                          <td className="n opt-col">
                            <HitRate value={s.hitRate} />
                            {s.calls >= 10 && s.hitRate !== null && s.hitRate < 0.75 && (
                              <>
                                {" "}
                                <Badge kind="warn">{t("Low cache hit")}</Badge>
                              </>
                            )}
                          </td>
                          <td className="n opt-col">
                            <ErrCount n={s.errors} />
                          </td>
                          <td className="n">
                            <button
                              type="button"
                              className="text icon-btn"
                              title={t("Break down with AI")}
                              aria-label={t("Break down with AI")}
                              onClick={(e) => {
                                e.stopPropagation();
                                onAskAi(ask);
                              }}
                            >
                              <SparkleIcon />
                            </button>
                          </td>
                        </tr>
                        {open && (
                          <tr className="sub">
                            <td colSpan={10}>
                              <PhoneFigs
                                items={figs
                                  .filter(([col]) => col !== ranked)
                                  .map(([, name, value, wide]) => [name, value, wide])}
                              >
                                <button type="button" className="text action" onClick={() => onAskAi(ask)}>
                                  <SparkleIcon />
                                  {t("Break down with AI")}
                                </button>
                              </PhoneFigs>
                              <SessionPanel
                                id={s.id}
                                rowKey={s.id}
                                onClose={sess.close}
                                onRecords={() =>
                                  onGo({ session: filterValueOf(s.id), mode: "records", sort: "recent", page: null })
                                }
                              />
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    );
                  })
                ) : (
                  <EmptyRow cols={10} hint={t("Pick a longer range or clear the filters.")}>
                    {t("No requests with a session ID in this time range")}
                  </EmptyRow>
                )}
              </tbody>
            </table>
          </TableScroll>
          {d.noSessionCalls > 0 && (
            <div className="quota-reset">
              <span>
                {t('Additional requests without a session ID: {n} ({cost}). View under "Requests".', {
                  n: fmtCount(d.noSessionCalls),
                  cost: fmtMoney(d.noSessionCost),
                })}
              </span>
            </div>
          )}
          {pager}
        </Card>
      </>
    );
  }

  const dotOf = (kind: string) => <i className={dotClass(kind)} />;
  // A phone shows each request's time, status and key, and in a column of its own (.phone-rank) the one figure the log
  // is sorted by, which the other columns hold among others; sorted by time, the cost.
  type RecordRow = (typeof d.records)[number];
  let rank: [string, (r: RecordRow) => string, string?] = [t("Cost"), (r) => (r.unpriced ? "—" : fmtMoney(r.cost))];
  if (d.sort === "ms") rank = [t("Duration"), (r) => fmtMs(r.ms)];
  else if (d.sort === "ttft") rank = [t("TTFT"), (r) => fmtMs(r.ttft)];
  else if (d.sort === "cw") rank = [t("write"), (r) => fmtCompact(r.cw), t("Cache write")];
  else if (d.sort === "in") rank = [t("Input"), (r) => fmtCompact(r.in)];
  const ranked = d.sort === "recent" || d.sort === "cost" ? "cost" : "";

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
                <th className="n time-col">{t("Time")}</th>
                <th className="n phone-keep">{t("Status")}</th>
                <th className="phone-keep">{t("Gateway key")}</th>
                <th>{t("Model & error")}</th>
                <Th className="opt-col" label={t("Provider")} full={t("Provider & account")} />
                <Th className="n" label={t("Tokens")} full={t("Token details")} />
                <th className="n">{t("Cost")}</th>
                <th className="n opt-col">{t("TTFT / duration")}</th>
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
                                  className="sess-id inline-link"
                                  title={r.session}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onGo({ session: r.session, mode: "records", page: null });
                                  }}
                                >
                                  {r.session}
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
                                    <b>{t("Session")}</b> <code className="mono">{r.session}</code>{" "}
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
