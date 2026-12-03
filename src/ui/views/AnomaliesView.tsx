import React, { useEffect, useMemo, useState } from "react";
import { t } from "../../shared/i18n";
import {
  Badge,
  type BarStackBucket,
  BarStackChart,
  Card,
  ExpandCaret,
  type HideTipFn,
  KindBadge,
  MiniSpark,
  SegGroup,
  type ShowTipFn,
} from "../components/Primitives";
import { INITIAL_PROBLEMS, KIND_NOTE, KIND_SLOT, KINDS } from "../constants";
import { fmtAgo, fmtClock, fmtCount, fmtNames, fmtPct, kindColor } from "../format";

const kindName = (kind: string) => (KINDS[kind] ? t(KINDS[kind]) : kind);

export interface AnomaliesViewProps {
  state: any;
  problemSort: string;
  showAllProblems: boolean;
  onChangeProblemSort: (sort: string) => void;
  onToggleAllProblems: () => void;
  onGo: (changes: Record<string, any>) => void;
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
  onAskAi,
  onShowTip,
  onHideTip,
}: AnomaliesViewProps) {
  const d = state.data;
  const c = d.counts;

  const failStacks: BarStackBucket[] = useMemo(() => {
    const kinds = ["error", "rejected", "canceled"];
    return (d.trend || []).map((b: any) => {
      const parts = kinds.filter((k) => b[k]).map((k) => ({ id: k, slot: KIND_SLOT[k], v: b[k] }));
      return {
        time: b.time,
        total: parts.reduce((a, x) => a + x.v, 0),
        parts,
      };
    });
  }, [d.trend]);

  const sortedGroups = useMemo(() => {
    const list = [...(d.groups || [])];
    if (problemSort === "last") {
      list.sort((a, b) => (a.last < b.last ? 1 : -1));
    }
    return list;
  }, [d.groups, problemSort]);

  const [openGroupId, setOpenGroupId] = useState<string>(() => d.group?.id || "");
  useEffect(() => {
    setOpenGroupId(d.group?.id || "");
  }, [d.group?.id, d.groups]);

  const pickedIdx = openGroupId ? sortedGroups.findIndex((g) => g.id === openGroupId) : -1;
  const limit = showAllProblems || pickedIdx >= INITIAL_PROBLEMS ? sortedGroups.length : INITIAL_PROBLEMS;
  const visibleGroups = sortedGroups.slice(0, limit);

  const scopeNames = (x: any, label: string) => (x?.n ? `${label} ${fmtNames(x)}` : "");

  const legendKinds = ["error", "rejected", "canceled"];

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
            ["problems", t("需要处理 {n}", { n: fmtCount(c.problems) })],
            ["error", t("上游失败 {n}", { n: fmtCount(c.error) })],
            ["rejected", t("本地拦截 {n}", { n: fmtCount(c.rejected) })],
            ["canceled", t("客户端中断 {n}", { n: fmtCount(c.canceled) })],
            ["retried", t("重试 {n}", { n: fmtCount(c.retried) })],
          ]}
          current={d.kind}
          onSelect={(id) => onGo({ kind: id, group: null, page: null })}
        />
      </div>

      <Card
        head={
          <>
            <b>{t("失败走势")}</b>
            <span className="grow" />
            <div className="legend inline">
              {legendKinds.map((k) => (
                <span key={k}>
                  <i className="dot" style={{ background: kindColor(k) }} />
                  {kindName(k)}
                  <b>{fmtCount(c[k])}</b>
                </span>
              ))}
            </div>
          </>
        }
      >
        <div className="acct-stats first cols-auto">
          {d.finalErrors !== null && (
            <span>
              <b className={d.finalFailureRate >= 0.02 ? "bad" : undefined}>{fmtCount(d.finalErrors)}</b>
              {t("最终失败（影响调用方，{pct} / {n} 请求）", {
                pct: fmtPct(d.finalFailureRate, 2),
                n: fmtCount(d.finalCalls),
              })}
            </span>
          )}
          <span>
            <b className={d.failureRate >= 0.05 ? "bad" : undefined}>{fmtPct(d.failureRate, 2)}</b>
            {t("上游失败尝试（{n} / {total} 次）", { n: fmtCount(c.error), total: fmtCount(d.requests) })}
          </span>
          <span>
            <b>{fmtCount(c.rejected)}</b>
            {t("本地拦截")}
          </span>
          <span>
            <b>{fmtCount(c.canceled)}</b>
            {t("客户端中断")}
          </span>
          <span>
            <b>{fmtCount(c.retried)}</b>
            {c.retriedOk !== null && c.retried
              ? t("重试，其中 {n} 次最终成功", { n: fmtCount(c.retriedOk) })
              : t("重试")}
          </span>
        </div>

        <BarStackChart
          id="fail-trend"
          height={150}
          stacks={failStacks}
          metric="calls"
          hourly={d.bucket === "hour"}
          label={kindName}
          onShowTip={onShowTip}
          onHideTip={onHideTip}
        />
      </Card>

      <Card
        head={
          <>
            <b>{d.kind === "retried" ? t("重试的结果") : t("问题")}</b>
            <span className="plan">
              {t("{note}；同一原因归为一组，点一组看影响范围和样例", {
                note: KIND_NOTE[d.kind] ? t(KIND_NOTE[d.kind]) : "",
              })}
            </span>
            <span className="grow" />
            <SegGroup
              items={[
                ["count", t("按次数")],
                ["last", t("按最近发生")],
              ]}
              current={problemSort}
              onSelect={onChangeProblemSort}
            />
          </>
        }
      >
        <div className="scroll">
          <table className="problems">
            <thead>
              <tr>
                <th>{t("类型")}</th>
                <th>{t("原因与影响范围")}</th>
                <th className="n">{t("走势")}</th>
                <th className="n">{t("次数")}</th>
                <th className="n">{t("最近发生")}</th>
              </tr>
            </thead>
            <tbody>
              {visibleGroups.length > 0 ? (
                visibleGroups.map((g: any) => {
                  const detail = d.groupDetails?.[g.id] || (d.group?.id === g.id ? d.group : null);
                  const open = openGroupId === g.id && Boolean(detail);
                  const scope = [
                    g.provider,
                    scopeNames(g.accounts, t("账号")),
                    scopeNames(g.keys, "Key"),
                    scopeNames(g.models, t("模型")),
                  ]
                    .filter(Boolean)
                    .join(" · ");
                  return (
                    <React.Fragment key={g.id}>
                      <tr
                        className={`problem${open ? " picked is-focus" : ""}`}
                        style={{ cursor: "pointer" }}
                        onClick={() => {
                          if (d.groupDetails?.[g.id]) {
                            setOpenGroupId(open ? "" : g.id);
                          } else {
                            onGo({ group: open ? null : g.id, page: null });
                          }
                        }}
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
                          <div className="scope">{scope || " "}</div>
                        </td>
                        <td className="n">
                          <MiniSpark values={g.series || []} color={kindColor(g.kind)} />
                        </td>
                        <td className="n">
                          <b>{fmtCount(g.count)}</b>
                        </td>
                        <td className="n when">
                          {g.active && <Badge kind="danger">{t("进行中")}</Badge>}
                          <div>{fmtAgo(g.last)}</div>
                          <div className="faint">{fmtClock(g.last)}</div>
                        </td>
                      </tr>
                      {open && (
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
                <tr>
                  <td colSpan={5} className="faint">
                    {t("这段时间没有这类请求")}
                  </td>
                </tr>
              )}
              {sortedGroups.length > INITIAL_PROBLEMS && (
                <tr>
                  <td colSpan={5}>
                    <button type="button" className="text" onClick={onToggleAllProblems}>
                      {limit >= sortedGroups.length
                        ? t("收起到前 15 组")
                        : t("展开全部 {n} 组问题", { n: sortedGroups.length })}
                    </button>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {d.groupTotal > (d.groups || []).length && (
          <div className="quota-reset">
            <span>
              {t("只列出次数最多的 {n} 组，共 {total} 组", { n: d.groups.length, total: fmtCount(d.groupTotal) })}
            </span>
          </div>
        )}
      </Card>

      <Card
        id="records-card"
        className={d.page > 1 ? "is-focus" : ""}
        head={
          <>
            <b>{t("逐条记录")}</b>
            {d.group && (
              <span className="chip">
                {t("只看选中的一组")}
                <button
                  type="button"
                  className="x"
                  title={t("看全部")}
                  onClick={() => onGo({ group: null, page: null })}
                >
                  ×
                </button>
              </span>
            )}
            <span className="plan">{t("{n} 条，按时间倒序", { n: fmtCount(d.shownTotal) })}</span>
          </>
        }
      >
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th className="n">{t("时间")}</th>
                <th>{t("类型与状态码")}</th>
                <th>{t("网关 Key")}</th>
                <th>{t("模型")}</th>
                <th>{t("供应商与上游账号")}</th>
                <th>Agent</th>
                <th className="n">{t("耗时")}</th>
                <th>{t("报错内容")}</th>
              </tr>
            </thead>
            <tbody>
              {d.events?.length ? (
                d.events.map((e: any, idx: number) => (
                  <tr key={idx}>
                    <td className="n faint">{fmtClock(e.t)}</td>
                    <td>
                      <KindBadge kind={e.kind} /> <span className="faint">{e.status || ""}</span>
                    </td>
                    <td>{e.keyName}</td>
                    <td className="mono">
                      {e.model}
                      {e.requested && <div className="faint">{t("请求 {model}", { model: e.requested })}</div>}
                    </td>
                    <td>
                      {e.provider || <span className="faint">—</span>}
                      {e.account && <div className="faint">{e.account}</div>}
                    </td>
                    <td>{e.agent}</td>
                    <td className="n">{e.ms ? `${(e.ms / 1000).toFixed(1)}s` : "—"}</td>
                    <td>
                      <div className="msg">{e.message || <span className="faint">—</span>}</div>
                    </td>
                  </tr>
                ))
              ) : (
                <tr>
                  <td colSpan={8} className="faint">
                    {t("没有记录")}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {d.pages > 1 && (
          <div className="pager">
            {d.page > 1 && (
              <button type="button" className="text action" onClick={() => onGo({ page: d.page - 1 })}>
                {t("上一页")}
              </button>
            )}
            <span>{t("第 {page} / {pages} 页", { page: d.page, pages: d.pages })}</span>
            {d.page < d.pages && (
              <button type="button" className="text action" onClick={() => onGo({ page: d.page + 1 })}>
                {t("下一页")}
              </button>
            )}
          </div>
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
  group: any;
  onGo: (changes: Record<string, any>) => void;
  onAskAi: (prompt: string) => void;
  onJumpRecords: () => void;
}) {
  const dims: [string, string][] = [
    ["account", t("上游账号")],
    ["callerKey", t("网关 Key")],
    ["model", t("模型")],
    ["agent", "Agent"],
  ];
  const askErr = t(
    "帮我排查这组故障：类型={kind}、状态码={status}、供应商={provider}、次数={count}、报错={message}，请查清是否已被重试救回还是影响了调用方，并给出根因和处理方案（如需改 magpie 配置请生成待确认卡片）。",
    {
      kind: kindName(g.kind),
      status: g.status || t("无"),
      provider: g.provider || t("无"),
      count: g.count,
      message: g.message,
    },
  );

  return (
    <div className="sub-panel">
      <div className="acct-stats first inline">
        <span>{t("首次 {time}", { time: fmtClock(g.first) })}</span>
        <span>{t("最近 {time}", { time: fmtClock(g.last) })}</span>
        <span>{t("共 {n} 次", { n: fmtCount(g.count) })}</span>
        <span className="grow" />
        <button type="button" className="text action" onClick={() => onAskAi(askErr)}>
          {t("问 AI 排障")}
        </button>
        <button type="button" className="text action" onClick={onJumpRecords}>
          {t("查看全部 {n} 条记录 ↓", { n: fmtCount(g.count) })}
        </button>
      </div>
      {g.message?.length > 110 && <div className="msg full">{g.message}</div>}
      <div className="parts">
        {dims.map(([dim, label]) => {
          const list = g.parts?.[dim] || [];
          if (!list.length) return null;
          return (
            <div key={dim} className="ranking">
              <div className="label">{label}</div>
              {list.map((x: any) => (
                <div
                  key={x.id}
                  className="quota"
                  style={{ cursor: "pointer" }}
                  title={t("按这一项筛选")}
                  onClick={() => onGo({ [dim]: x.id, group: null, page: null })}
                >
                  <div className="quota-labels">
                    <span className={`quota-name${dim === "model" ? " mono" : ""}`}>
                      {x.name}
                      {x.extra && (
                        <>
                          {" "}
                          <span className="faint">{x.extra}</span>
                        </>
                      )}
                    </span>
                    <span className="quota-n">{t("{n} 次", { n: fmtCount(x.count) })}</span>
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
      {g.samples?.length > 0 && (
        <>
          <div className="sample-head">
            <span className="label">{t("最近样例")}</span>
          </div>
          <div className="scroll">
            <table className="sample-table">
              <tbody>
                {g.samples.map((e: any, idx: number) => (
                  <tr key={idx}>
                    <td className="n faint">{fmtClock(e.t)}</td>
                    <td>{e.keyName}</td>
                    <td className="mono">{e.model}</td>
                    <td>{e.account || e.provider || "—"}</td>
                    <td className="n">{e.ms ? `${(e.ms / 1000).toFixed(1)}s` : "—"}</td>
                    <td>
                      <div className="msg">{e.message || "—"}</div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}
