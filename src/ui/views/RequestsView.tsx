import React, { useEffect, useState } from "react";
import { t } from "../../shared/i18n";
import { Badge, BrandDot, Card, ErrCount, ExpandCaret, HitRate, SearchIcon, SegGroup } from "../components/Primitives";
import { PROMPT_PART_COLORS, RECORD_SORTS, SESSION_SORTS } from "../constants";
import { fmtClock, fmtCompact, fmtCount, fmtDuration, fmtMoney, fmtMs, fmtPct, fmtUntil } from "../format";

export interface RequestsViewProps {
  state: any;
  onGo: (changes: Record<string, any>) => void;
  onAskAi: (prompt: string) => void;
  onCopy: (text: string, btn: HTMLElement | null, what: string) => void;
}

function PromptBar({ prompt }: { prompt: any }) {
  if (!prompt?.parts?.length || !prompt.tokens) return null;
  const total = prompt.parts.reduce((s: number, x: any) => s + (x.tokens || 0), 0) || prompt.tokens;
  return (
    <div className="prompt-bar">
      {prompt.parts
        .filter((x: any) => x.tokens > 0)
        .map((x: any, idx: number) => {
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

function LiveTokCell({ route: r }: { route: any }) {
  if (r.prompt) {
    return (
      <>
        <div>{fmtCompact(r.prompt.tokens)} tok</div>
        <PromptBar prompt={r.prompt} />
      </>
    );
  }
  if (r.estTok) return <div className="faint">{t("预估 {n}", { n: fmtCompact(r.estTok) })}</div>;
  return <span className="faint">—</span>;
}

function LiveMsCell({ route: r }: { route: any }) {
  if (r.ms) return <>{fmtMs(r.ms)}</>;
  if (!r.done) return <span className="faint">{t("运行中")}</span>;
  return <>—</>;
}

function LiveRouteDetail({
  route: r,
  onGo,
  onAskAi,
}: {
  route: any;
  onGo: (changes: Record<string, any>) => void;
  onAskAi: (prompt: string) => void;
}) {
  const promptTotal = r.prompt?.parts?.length
    ? r.prompt.parts.reduce((s: number, x: any) => s + (x.tokens || 0), 0) || r.prompt.tokens || 1
    : 1;
  const promptTops = (r.prompt?.parts || []).filter((x: any) => x.topItems?.length);
  const askPrompt = t(
    "帮我分析这条实时路由请求：Key={key}、模型={model}、目录={folder}、会话={session}、状态={status}，请用 get_live_trace 结合账本说明路由选号是否合理、Prompt 有没有可压缩空间。",
    {
      key: r.keyName || t("无"),
      model: r.model,
      folder: r.folder || t("无"),
      session: r.session || t("无"),
      status: r.done ? r.status || t("完成") : t("进行中"),
    },
  );
  let promptSummary = "";
  if (r.prompt) {
    const tokens = fmtCompact(r.prompt.tokens);
    const turns = fmtCount(r.prompt.turns);
    promptSummary = r.prompt.window
      ? t("（共 {tokens} / 窗口 {window} · {turns} 轮）", { tokens, window: fmtCompact(r.prompt.window), turns })
      : t("（共 {tokens} · {turns} 轮）", { tokens, turns });
  }

  return (
    <div className="req-detail">
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
        <span className="mono">{r.model}</span>
        <span className="faint">
          {r.done
            ? `${t("状态 {status}", { status: r.status || 200 })}${r.ms ? ` · ${fmtMs(r.ms)}` : ""}`
            : t("进行中")}
          {r.tries ? ` · ${t("尝试 {n} 次", { n: r.tries })}` : ""}
        </span>
        {r.session && (
          <>
            <span>
              {t("会话")} <code className="mono">{String(r.session).slice(0, 12)}</code>
            </span>
            <button
              type="button"
              className="text"
              onClick={() => onGo({ session: r.session, mode: "records", page: null })}
            >
              {t("看该会话全部请求")}
            </button>
          </>
        )}
        {r.movedTo && <span className="faint">{t("实际改写至 {model}", { model: r.movedTo })}</span>}
        <span className="grow" />
        <button type="button" className="text action" onClick={() => onAskAi(askPrompt)}>
          {t("问 AI 诊断")}
        </button>
      </div>

      {r.error && <div className="req-detail-err">{r.error}</div>}

      <div className="live-grid">
        <div className="live-box">
          <b>{t("选中账号")}</b>
          <div className="live-list">
            {r.picked ? (
              <div className="live-item">
                <span className="k">{r.picked.account}</span>
                <span className="v">
                  {r.picked.used !== null ? t("已用 {pct}%", { pct: r.picked.used }) : ""}
                  {r.picked.pace !== null ? ` · ${t("速率 {pace}", { pace: r.picked.pace })}` : ""}
                  {r.picked.renews
                    ? ` · ${Date.parse(r.picked.renews) > Date.now() ? t("{time}重置", { time: fmtUntil(r.picked.renews) }) : fmtUntil(r.picked.renews)}`
                    : ""}
                </span>
              </div>
            ) : (
              <span className="faint">{t("无路由选号记录")}</span>
            )}
          </div>
        </div>

        <div className="live-box">
          <b>{t("跳过的候选账号（{n}）", { n: fmtCount(r.skipped?.length || 0) })}</b>
          <div className="live-list">
            {r.skipped?.length ? (
              r.skipped.map((l: any, idx: number) => (
                <div key={idx} className="live-item">
                  <span className="k">{l.account}</span>
                  <span className="v">
                    {l.held ? t("占用中") : ""}
                    {l.used !== null ? `${l.held ? " · " : ""}${t("已用 {pct}%", { pct: l.used })}` : ""}
                    {l.pace !== null ? ` · ${t("速率 {pace}", { pace: l.pace })}` : ""}
                  </span>
                </div>
              ))
            ) : (
              <span className="faint">{t("无跳过账号")}</span>
            )}
          </div>
        </div>
      </div>

      <div className="live-box">
        <b>
          {t("Prompt Token 构成")}
          {promptSummary}
        </b>
        {r.prompt?.parts?.length ? (
          <>
            <div className="prompt-legend">
              {r.prompt.parts
                .filter((x: any) => x.tokens > 0)
                .map((x: any, idx: number) => (
                  <span key={x.kind + idx}>
                    <i className="dot" style={{ background: PROMPT_PART_COLORS[x.kind] || "var(--other)" }} />
                    {x.kind} <b>{fmtCompact(x.tokens)}</b> ({Math.round((x.tokens / promptTotal) * 100)}%)
                  </span>
                ))}
            </div>
            {promptTops.length > 0 && (
              <div className="live-list" style={{ marginTop: 6 }}>
                {promptTops.map((x: any, idx: number) => (
                  <div key={x.kind + idx} className="live-item">
                    <span className="k">
                      <b>{x.kind}</b>
                      {t("：{items}", {
                        items: x.topItems
                          .slice(0, 4)
                          .map((it: any) => `${it.name}(${fmtCompact(it.tokens)})`)
                          .join(t("、")),
                      })}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </>
        ) : (
          <span className="faint">{t("该请求未采集 Prompt 逐项拆解")}</span>
        )}
      </div>
    </div>
  );
}

export function RequestsView({ state, onGo, onAskAi, onCopy }: RequestsViewProps) {
  const d = state.data;
  const k = d.kpi;
  const [searchInput, setSearchInput] = useState(d.search || "");
  const [openReqKey, setOpenReqKey] = useState("");
  const [openLiveId, setOpenLiveId] = useState("");

  useEffect(() => {
    setSearchInput(d.search || "");
  }, [d.search]);

  const liveLabel = d.liveCount > 0 ? t("实时流量 · {n} 进行中", { n: fmtCount(d.liveCount) }) : t("实时流量");
  const sortList = d.mode === "sessions" ? SESSION_SORTS : RECORD_SORTS;

  const bar = (
    <div className="req-bar">
      <SegGroup
        items={[
          ["sessions", t("高耗会话 {n}", { n: fmtCount(d.sessionCount) })],
          ["records", t("逐条请求 {n}", { n: fmtCount(d.totalRecords) })],
          ["live", liveLabel],
        ]}
        current={d.mode}
        onSelect={(id) => onGo({ mode: id, sort: null, page: null })}
      />
      {d.mode !== "live" && (
        <div className="sort-pills" role="group" aria-label={t("排序方式")}>
          {sortList.map(([id, name]) => (
            <button
              key={id}
              type="button"
              className={d.sort === id ? "on" : ""}
              aria-pressed={d.sort === id}
              onClick={() => onGo({ sort: id, page: null })}
            >
              {t(name)}
            </button>
          ))}
        </div>
      )}
      <span className="grow" />
      <label className="search-box">
        <SearchIcon />
        <input
          type="search"
          id="req-search"
          placeholder={t("搜索模型 / 会话 / 目录 / Key")}
          value={searchInput}
          onChange={(e) => setSearchInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              onGo({ q: searchInput.trim() || null, page: null });
            }
          }}
        />
      </label>
      {d.search && (
        <button type="button" className="text" onClick={() => onGo({ q: null, page: null })}>
          {t("清空搜索")}
        </button>
      )}
    </div>
  );

  if (d.mode === "live") {
    const lv = d.live || {};
    if (!lv.available) {
      return (
        <>
          {bar}
          <Card head={<b>{t("实时流量")}</b>}>
            <div className="quota-reset">
              <span>{t("无法读取 /v1/magpie/trace（确认 magpie 正在运行且为最新版本）。")}</span>
            </div>
          </Card>
        </>
      );
    }

    const renderStatus = (r: any) => {
      if (!r.done) return <Badge kind="warn">{t("进行中")}</Badge>;
      if (r.canceled) return <Badge kind="off">{t("中断 {status}", { status: r.status || 499 })}</Badge>;
      if (r.status >= 400 || r.error)
        return <Badge kind="danger">{t("失败 {status}", { status: r.status || "" })}</Badge>;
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
              <b>{t("实时流量与路由透视")}</b>
              <span className="plan">
                {t("来自 /v1/magpie/trace（零模型消耗），点任意一行展开选号决策与 Prompt 拆解")}
              </span>
            </>
          }
        >
          <div className="acct-stats first inline" style={{ marginBottom: 10 }}>
            <span>
              <b>
                {(lv.inFlight?.length || 0) > 0 && <i className="live-pulse" aria-hidden="true" />}
                {fmtCount(lv.inFlight?.length || 0)}
              </b>
              {t("进行中请求")}
            </span>
            <span>
              <b>{fmtCount(lv.cooldowns?.length || 0)}</b>
              {t("冷却中账号")}
            </span>
            <span>
              <b>
                {fmtCount(lv.routes?.length || 0)} / {fmtCount(lv.totalRoutes || 0)}
              </b>
              {t("近期路由样本")}
            </span>
            <span style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              {lv.cooldowns?.length ? (
                lv.cooldowns.map((c: any, idx: number) => (
                  <Badge key={idx} kind="warn" title={t("冷却至 {time}", { time: fmtClock(c.until) })}>
                    {c.account} · {fmtUntil(c.until)}
                  </Badge>
                ))
              ) : (
                <span className="faint">{t("当前无冷却中账号")}</span>
              )}
            </span>
            <span className="grow" />
            <button type="button" className="text action" onClick={() => onGo({ sync: 1 })}>
              {t("刷新实时快照")}
            </button>
          </div>

          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th className="n">{t("时间")}</th>
                  <th className="n">{t("状态")}</th>
                  <th>Key / Agent</th>
                  <th>{t("模型与目录")}</th>
                  <th>{t("路由选号")}</th>
                  <th className="n">{t("Prompt 构成")}</th>
                  <th className="n">{t("耗时")}</th>
                </tr>
              </thead>
              <tbody>
                {lv.routes?.length ? (
                  lv.routes.map((r: any, idx: number) => {
                    const rid = String(r.id || r.time || idx);
                    const open = openLiveId === rid;
                    return (
                      <React.Fragment key={rid}>
                        <tr
                          className={`req-row${open ? " picked" : ""}`}
                          style={{ cursor: "pointer" }}
                          onClick={() => setOpenLiveId(open ? "" : rid)}
                        >
                          <td className="n faint">
                            <ExpandCaret open={open} />
                            {fmtClock(r.time)}
                          </td>
                          <td className="n">{renderStatus(r)}</td>
                          <td>
                            {r.keyName || "—"}
                            {r.agent && <div className="faint">{r.agent}</div>}
                          </td>
                          <td className="mono">
                            {r.model}
                            {r.folder && (
                              <div>
                                <span className="folder-tag" title={r.folder}>
                                  {r.folder}
                                </span>
                              </div>
                            )}
                          </td>
                          <td>
                            {r.picked ? (
                              <>
                                <div>{r.picked.account}</div>
                                <div className="faint">
                                  {r.picked.used !== null ? t("已用 {pct}%", { pct: r.picked.used }) : ""}
                                  {r.skipped?.length ? ` · ${t("跳过 {n}", { n: r.skipped.length })}` : ""}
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
                  <tr>
                    <td colSpan={7} className="faint">
                      {t("当前条件下没有实时路由样本")}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </Card>
      </>
    );
  }

  const pager = d.pages > 1 && (
    <div className="pager">
      {d.page > 1 && (
        <button type="button" className="text action" onClick={() => onGo({ page: d.page - 1 })}>
          {t("上一页")}
        </button>
      )}
      <span>
        {t("第 {page} / {pages} 页（共 {total} 条）", { page: d.page, pages: d.pages, total: fmtCount(d.shownTotal) })}
      </span>
      {d.page < d.pages && (
        <button type="button" className="text action" onClick={() => onGo({ page: d.page + 1 })}>
          {t("下一页")}
        </button>
      )}
    </div>
  );

  const stats = (
    <div className="acct-stats first inline" style={{ marginBottom: 10 }}>
      <span className="stat-cost">
        <b>{fmtMoney(k.cost)}</b>
        {t("匹配费用")}
      </span>
      <span>
        <b>{fmtCount(k.calls)}</b>
        {t("有效尝试")}
      </span>
      <span>
        <b>{fmtCompact(k.tokens)}</b>
        {t("总 Token")}
      </span>
      <span>
        <b>
          <HitRate value={k.hitRate} />
        </b>
        {t("缓存命中")}
      </span>
      <span>
        <b>{fmtMs(k.avgTtft)}</b>
        {t("首字延迟")}
      </span>
      {k.overheadShare !== null && (
        <span>
          <b>{fmtPct(k.overheadShare, 0)}</b>
          {t("系统+工具 Prompt 占比")}
        </span>
      )}
    </div>
  );

  if (d.mode === "sessions") {
    const maxSessCost = Math.max(0.01, ...(d.sessions || []).map((x: any) => Number(x.cost) || 0));
    return (
      <>
        {bar}
        <Card
          className={d.page > 1 ? "is-focus" : ""}
          head={
            <>
              <b>{t("高耗会话排行")}</b>
              <span className="plan">{t("按会话聚合，点一行查看该对话的全部逐条请求")}</span>
            </>
          }
        >
          {stats}
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th>{t("会话与目录")}</th>
                  <th>{t("网关 Key")}</th>
                  <th>Agent</th>
                  <th>{t("主力模型")}</th>
                  <th className="n">{t("轮次")}</th>
                  <th className="n">{t("累计费用")}</th>
                  <th className="n">{t("单轮均价")}</th>
                  <th className="n">{t("峰值上下文")}</th>
                  <th className="n">{t("缓存命中")}</th>
                  <th className="n">{t("失败")}</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {d.sessions?.length ? (
                  d.sessions.map((s: any) => {
                    const ask = t(
                      "请拆解高耗会话 {id}（Key={key}、主力模型={model}{folder}、累计 {cost}、{calls} 轮、峰值上下文 {context}），分析为什么消耗这么多、缓存命中与上下文有没有优化空间。",
                      {
                        id: s.id,
                        key: s.keyName,
                        model: s.topModel,
                        folder: s.folder ? t("、目录={folder}", { folder: s.folder }) : "",
                        cost: fmtMoney(s.cost),
                        calls: s.calls,
                        context: fmtCompact(s.maxContext),
                      },
                    );
                    const costRatio = Math.min(100, Math.max(2, ((s.cost || 0) / maxSessCost) * 100));
                    return (
                      <tr
                        key={s.id}
                        style={{ cursor: "pointer" }}
                        onClick={() => onGo({ session: s.id, mode: "records", sort: "recent", page: null })}
                      >
                        <td>
                          <span className="sess-id" title={s.id}>
                            {String(s.id).slice(0, 10)}
                          </span>
                          {s.folder && (
                            <>
                              {" "}
                              <span className="folder-tag" title={s.folder}>
                                {s.folder}
                              </span>
                            </>
                          )}
                          <div className="faint">
                            {fmtDuration(s.durationMs)} · {fmtClock(s.last)}
                          </div>
                        </td>
                        <td>{s.keyName}</td>
                        <td>{s.agent}</td>
                        <td>
                          <span className="brand-inline">
                            <BrandDot name={s.topModel} />
                            <span className="mono">{s.topModel}</span>
                            {s.modelsCount > 1 && <span className="faint">+{s.modelsCount - 1}</span>}
                          </span>
                        </td>
                        <td className="n">{fmtCount(s.calls)}</td>
                        <td className="n cost-strong">
                          <div className="cost-bar-wrap">
                            <span>{fmtMoney(s.cost)}</span>
                            <div className="cost-mini-bar">
                              <i style={{ width: `${costRatio.toFixed(1)}%` }} />
                            </div>
                          </div>
                        </td>
                        <td className="n">{fmtMoney(s.avgCost)}</td>
                        <td className="n">
                          {fmtCompact(s.maxContext)}
                          {s.maxContext >= 500000 && (
                            <>
                              {" "}
                              <Badge kind="warn">{t("超长")}</Badge>
                            </>
                          )}
                        </td>
                        <td className="n">
                          <HitRate value={s.hitRate} />
                          {s.calls >= 10 && s.hitRate !== null && s.hitRate < 0.75 && (
                            <>
                              {" "}
                              <Badge kind="warn">{t("低命中")}</Badge>
                            </>
                          )}
                        </td>
                        <td className="n">
                          <ErrCount n={s.errors} />
                        </td>
                        <td className="n">
                          <button
                            type="button"
                            className="text"
                            onClick={(e) => {
                              e.stopPropagation();
                              onAskAi(ask);
                            }}
                          >
                            {t("AI 拆解")}
                          </button>
                        </td>
                      </tr>
                    );
                  })
                ) : (
                  <tr>
                    <td colSpan={11} className="faint">
                      {t("这段时间没有携带会话 ID 的请求")}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          {d.noSessionCalls > 0 && (
            <div className="quota-reset">
              <span>
                {t("另有 {n} 条请求（{cost}）未携带会话 ID，可在「逐条请求」中查看。", {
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

  return (
    <>
      {bar}
      <Card
        className={d.page > 1 ? "is-focus" : ""}
        head={
          <>
            <b>{t("逐条请求明细")}</b>
            <span className="plan">{t("{n} 条，点任意一行展开完整报错与详情", { n: fmtCount(d.shownTotal) })}</span>
          </>
        }
      >
        {stats}
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th className="n">{t("时间")}</th>
                <th className="n">{t("状态")}</th>
                <th>{t("网关 Key")}</th>
                <th>{t("模型与报错")}</th>
                <th>{t("供应商与账号")}</th>
                <th className="n">{t("Token 明细")}</th>
                <th className="n">{t("费用")}</th>
                <th className="n">{t("首字 / 耗时")}</th>
                <th>{t("结束 / 会话")}</th>
              </tr>
            </thead>
            <tbody>
              {d.records?.length ? (
                d.records.map((r: any, idx: number) => {
                  const rk = `${r.t}|${r.routeId || idx}`;
                  const open = openReqKey === rk;
                  const ask = t(
                    "帮我排查这条请求：时间={time}、状态={status}、Key={key}、模型={model}、账号={account}、费用={cost}{session}{error}。",
                    {
                      time: r.t,
                      status: r.status,
                      key: r.keyName,
                      model: r.model,
                      account: r.account || r.provider,
                      cost: fmtMoney(r.cost),
                      session: r.session ? t("、会话={session}", { session: r.session }) : "",
                      error: r.message ? t("、报错={error}", { error: r.message }) : "",
                    },
                  );
                  return (
                    <React.Fragment key={rk}>
                      <tr
                        className={`req-row${open ? " picked" : ""}`}
                        style={{ cursor: "pointer" }}
                        onClick={() => setOpenReqKey(open ? "" : rk)}
                      >
                        <td className="n faint">
                          <ExpandCaret open={open} />
                          {fmtClock(r.t)}
                        </td>
                        <td className="n">
                          {dotOf(r.kind)}
                          {r.status || "—"}
                        </td>
                        <td>{r.keyName}</td>
                        <td className="mono">
                          {r.model}
                          {r.requested && <div className="faint">{t("请求 {model}", { model: r.requested })}</div>}
                          {r.message && <div className="msg bad">{r.message}</div>}
                        </td>
                        <td>
                          {r.provider || <span className="faint">—</span>}
                          {r.account && <div className="faint">{r.account}</div>}
                        </td>
                        <td className="n tok-cell">
                          <div>
                            {t("入 {input} · 出 {output}", { input: fmtCompact(r.in), output: fmtCompact(r.out) })}
                          </div>
                          <div className="tok-sub">
                            {t("读 {read} · 写 {write}", { read: fmtCompact(r.cr), write: fmtCompact(r.cw) })}
                            {r.overhead !== null ? ` · sys ${fmtPct(r.overhead, 0)}` : ""}
                          </div>
                        </td>
                        <td className="n">
                          <b>{fmtMoney(r.cost)}</b>
                        </td>
                        <td className="n tok-cell">
                          <div>{fmtMs(r.ttft)}</div>
                          <div className="tok-sub">{t("总 {time}", { time: fmtMs(r.ms) })}</div>
                        </td>
                        <td>
                          {r.stop ? <span className="stop-tag">{r.stop}</span> : <span className="faint">—</span>}
                          {r.session && (
                            <div>
                              <a
                                className="sess-id"
                                style={{ cursor: "pointer" }}
                                title={r.session}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onGo({ session: r.session, mode: "records", page: null });
                                }}
                              >
                                {String(r.session).slice(0, 8)}
                              </a>
                            </div>
                          )}
                        </td>
                      </tr>
                      {open && (
                        <tr className="sub">
                          <td colSpan={9}>
                            <div className="req-detail">
                              <div
                                style={{
                                  display: "flex",
                                  flexWrap: "wrap",
                                  alignItems: "center",
                                  gap: 10,
                                }}
                              >
                                <span>
                                  <b>{t("路由号")}</b> {r.routeId || "—"}
                                </span>
                                <span>
                                  <b>Agent</b> {r.agent || "—"}
                                </span>
                                {r.requested && (
                                  <span>
                                    <b>{t("原始请求模型")}</b> <code className="mono">{r.requested}</code>
                                  </span>
                                )}
                                {r.reasoning > 0 && (
                                  <span>
                                    <b>{t("推理 Token")}</b> {fmtCompact(r.reasoning)}
                                  </span>
                                )}
                                {r.overhead !== null && (
                                  <span>
                                    <b>{t("系统+工具占比")}</b> {fmtPct(r.overhead, 1)}
                                  </span>
                                )}
                                {r.session && (
                                  <span>
                                    <b>{t("会话")}</b> <code className="mono">{r.session}</code>{" "}
                                    <button
                                      type="button"
                                      className="text"
                                      onClick={(e) => onCopy(r.session, e.currentTarget, t("会话 ID"))}
                                    >
                                      {t("复制")}
                                    </button>
                                  </span>
                                )}
                                <span className="grow" />
                                <button type="button" className="text action" onClick={() => onAskAi(ask)}>
                                  {t("问 AI 分析")}
                                </button>
                              </div>
                              {r.fullMessage && <div className="req-detail-err">{r.fullMessage}</div>}
                            </div>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })
              ) : (
                <tr>
                  <td colSpan={9} className="faint">
                    {t("没有匹配的请求记录")}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {pager}
      </Card>
    </>
  );
}
