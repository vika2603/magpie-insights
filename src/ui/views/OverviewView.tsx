import React, { useEffect, useMemo, useState } from "react";
import { t } from "../../shared/i18n";
import {
  Badge,
  type BarStackBucket,
  BarStackChart,
  BrandDot,
  Card,
  CostDelta,
  ErrCount,
  ExpandCaret,
  type HideTipFn,
  HitRate,
  KindBadge,
  LimitWindow,
  SearchIcon,
  SegGroup,
  type ShowTipFn,
} from "../components/Primitives";
import { OTHER, TREND_DIMS } from "../constants";
import { fmtClock, fmtCompact, fmtCount, fmtMetric, fmtModelList, fmtMoney, fmtMs, fmtPct } from "../format";

export interface OverviewViewProps {
  state: any;
  trendMetric: string;
  trendDim: string;
  keySort: { by: string; desc: boolean };
  onChangeTrend: (next: { metric?: string; dim?: string }) => void;
  onChangeKeySort: (by: string) => void;
  onDrillTime: (time: string, hourly: boolean) => void;
  onGo: (changes: Record<string, any>) => void;
  onOpenSettings: () => void;
  onShowTip: ShowTipFn;
  onHideTip: HideTipFn;
}

function autoTrendDim(f: any): string {
  if (f?.callerKey && !f.model) return "model";
  if (f?.model && !f.callerKey) return "callerKey";
  if (f?.provider && !f.account) return "account";
  if (f?.account && !f.callerKey) return "callerKey";
  if (f?.agent && !f.model) return "model";
  return "callerKey";
}

function deltaText(now: number, prev: number, points = false): string {
  if (points) {
    return t("{delta} 个百分点", { delta: `${now >= prev ? "+" : "−"}${(Math.abs(now - prev) * 100).toFixed(1)}` });
  }
  if (!prev) return now ? t("上一段为 0") : "";
  const r = (now - prev) / prev;
  return `${r >= 0 ? "+" : "−"}${Math.abs(r * 100).toFixed(1)}%`;
}

export function OverviewView({
  state,
  trendMetric,
  trendDim,
  keySort,
  onChangeTrend,
  onChangeKeySort,
  onDrillTime,
  onGo,
  onOpenSettings,
  onShowTip,
  onHideTip,
}: OverviewViewProps) {
  const [keySearch, setKeySearch] = useState("");
  const [hoverSeries, setHoverSeries] = useState<string | null>(null);

  const d = state.data;
  const k = d.kpi;
  const c = d.compare;
  const n = d.counts || { calls: k.calls, errors: k.errors, canceled: k.canceled, retried: null };
  const curDim = trendDim || autoTrendDim(state.filter);

  const groupsOf = (dim: string): any[] =>
    ({
      callerKey: d.keys,
      model: d.models,
      provider: d.providers,
      account: d.accounts,
      agent: d.agents,
    })[dim] || [];

  const { top, rest, slotOf, stacks, labelOf } = useMemo(() => {
    const baseOrder: string[] = d.order?.[curDim] || [];
    const list = groupsOf(curDim);
    const ranked = [...list]
      .filter((x) => (x[trendMetric] || 0) > 0)
      .sort((a, b) => (b[trendMetric] || 0) - (a[trendMetric] || 0));
    const topItems = ranked.slice(0, 8);
    const slotMap = new Map<string, number>();
    const used = new Set<number>();
    for (const x of topItems) {
      const idx = baseOrder.indexOf(x.id);
      if (idx >= 0 && idx < 8 && !used.has(idx)) {
        slotMap.set(x.id, idx);
        used.add(idx);
      }
    }
    let nextSlot = 0;
    for (const x of topItems) {
      if (slotMap.has(x.id)) continue;
      while (used.has(nextSlot)) nextSlot++;
      slotMap.set(x.id, nextSlot);
      used.add(nextSlot);
    }

    const nameMap = new Map<string, string>(list.map((x) => [x.id, x.name]));
    for (const x of state.lists?.[curDim] || []) {
      if (!nameMap.has(x.id)) nameMap.set(x.id, x.name);
    }
    const labelFn = (id: string) => (id === OTHER ? t("其他") : nameMap.get(id) || id.slice(0, 8));

    const stackBuckets: BarStackBucket[] = (d.buckets || []).map((b: any) => {
      const parts: { id: string; slot: number; v: number }[] = [];
      let sum = 0;
      for (const x of topItems) {
        const v = b[curDim]?.[x.id]?.[trendMetric] || 0;
        if (v > 0) {
          parts.push({ id: x.id, slot: slotMap.get(x.id) ?? 0, v });
          sum += v;
        }
      }
      const other = Math.max(0, (b[trendMetric] || 0) - sum);
      if (other > (b[trendMetric] || 0) * 1e-6 && other > 0) {
        parts.push({ id: OTHER, slot: -1, v: other });
      }
      return { time: b.time, total: b[trendMetric] || 0, parts };
    });

    return {
      top: topItems,
      rest: ranked.slice(8),
      slotOf: slotMap,
      stacks: stackBuckets,
      labelOf: labelFn,
    };
  }, [d, curDim, trendMetric, state.lists]);

  const fmtTrend = (v: number) => {
    if (trendMetric === "cost") return fmtMoney(v);
    if (trendMetric === "tokens") return fmtCompact(v);
    return fmtCount(v);
  };
  const totalTrendVal = d.kpi[trendMetric] || 0;
  const restTrendVal = rest.reduce((s, x) => s + (x[trendMetric] || 0), 0);

  const errColTitle = d.counts ? t("本地账本按尝试计（含重试前失败）；顶部 KPI 为最终请求失败数") : t("失败次数");

  const vsPill = (
    now: number,
    prev: number | null | undefined,
    fmtPrev: string,
    opts: { points?: boolean; higherIsBetter?: boolean; neutral?: boolean } = {},
  ) => {
    if (!c || prev === null || prev === undefined) return null;
    const text = deltaText(now, prev, Boolean(opts.points));
    if (!text) return null;
    const up = now > prev;
    let tone = "neutral";
    if (!opts.neutral && !(Math.abs(now - prev) < 1e-9)) {
      tone = up === Boolean(opts.higherIsBetter) ? "good" : "warn";
    }
    return (
      <div className="kpi-foot">
        <span className={`delta-pill ${tone}`}>{text}</span>
        <span>{t("比{label}（{prev}）", { label: c.label, prev: fmtPrev })}</span>
      </div>
    );
  };

  // 网关 Key 表格排序、搜索与本地即时展开（避免点一行触发整页重载闪屏）
  const [openKeyId, setOpenKeyId] = useState<string>(() => d.open?.id || "");
  useEffect(() => {
    setOpenKeyId(d.open?.id || "");
  }, [d.open?.id, d.keys]);
  const hasExtraCol = Boolean(d.split) || d.days > 1.5;
  const keyColCount = hasExtraCol ? 10 : 9;
  const filteredKeys = useMemo(() => {
    const total = d.kpi.cost || 0;
    const q = keySearch.trim().toLowerCase();
    const rows = (d.keys || [])
      .filter(
        (x: any) =>
          !q ||
          String(x.name || "")
            .toLowerCase()
            .includes(q),
      )
      .map((x: any) => ({ ...x, share: total ? x.cost / total : 0 }));
    rows.sort((a: any, b: any) => {
      const va = a[keySort.by] ?? -1;
      const vb = b[keySort.by] ?? -1;
      return keySort.desc ? vb - va : va - vb;
    });
    return rows;
  }, [d.keys, d.kpi.cost, keySearch, keySort]);

  const eveningCost = (id: string) => {
    if (!d.split) return 0;
    const split = d.buckets.findIndex((b: any) => String(b.time).slice(11, 13) === "00");
    return d.buckets
      .slice(0, split < 0 ? d.buckets.length : split)
      .reduce((s: number, b: any) => s + (b.callerKey?.[id]?.cost || 0), 0);
  };

  const keyCols: [string, string, boolean, string?][] = [
    ["name", t("网关 Key"), false],
    ["cost", t("估算费用"), true],
    ["share", t("占比"), true],
    ...(hasExtraCol
      ? ([["extra", d.split ? t("晚间 / 凌晨") : t("日均费用"), false]] as [string, string, boolean][])
      : []),
    ["calls", t("请求"), true],
    ["avgCost", t("单次均价"), true],
    ["tokens", t("总 Token"), true],
    ["hitRate", t("缓存命中"), true],
    ["errors", t("失败尝试"), true, d.counts ? errColTitle : ""],
    ["top", t("主力模型"), false],
  ];

  let costSub: React.ReactNode;
  if (d.split) {
    costSub = (
      <>
        {t("晚间")} <strong>{fmtMoney(d.split.evening)}</strong> · {t("凌晨后")}{" "}
        <strong>{fmtMoney(d.split.night)}</strong>
      </>
    );
  } else if (d.days > 1.5) {
    costSub = (
      <>
        {t("日均")} <strong>{fmtMoney(k.cost / d.days)}</strong>
      </>
    );
  } else {
    costSub = (
      <>
        {t("单次均价")} <strong>{fmtMoney(k.avgCost)}</strong>
      </>
    );
  }

  const sortArrow = (id: string) => {
    if (keySort.by !== id) return "";
    return keySort.desc ? " ↓" : " ↑";
  };

  const modelsShown = (d.models || []).filter((x: any) => x.calls).slice(0, 20);
  const providersShown = (d.providers || []).filter((x: any) => x.calls);

  return (
    <>
      {d.alerts?.length > 0 && (
        <div className="alerts">
          {d.alerts.map((a: any, idx: number) => (
            <div key={idx} className={`alert-item ${a.level}`} style={{ cursor: "pointer" }} onClick={() => onGo(a.to)}>
              {a.text} →
            </div>
          ))}
        </div>
      )}

      <div className="kpis">
        <Card className="kpi-card">
          <div className="kpi-head">
            <span className="kpi-label">{t("估算费用")}</span>
          </div>
          <div className="kpi-value">{fmtMoney(k.cost)}</div>
          <div className="kpi-sub">{costSub}</div>
          {k.unpriced > 0 && (
            <div className="kpi-sub" style={{ marginTop: 3 }}>
              <span className="warn-text">{t("{n} 次未定价未计入", { n: fmtCount(k.unpriced) })}</span>
            </div>
          )}
          {c && vsPill(k.cost, c.kpi.cost, fmtMoney(c.kpi.cost), { higherIsBetter: false })}
        </Card>

        <Card className="kpi-card">
          <div className="kpi-head">
            <span className="kpi-label">{t("有效请求")}</span>
            {d.counts && (
              <span className="faint" style={{ fontSize: 10.5 }}>
                {t("活跃 Key {n}", {
                  n: `${fmtCount(d.activeKeys)}${d.totalKeys ? `/${fmtCount(d.totalKeys)}` : ""}`,
                })}
              </span>
            )}
          </div>
          <div className="kpi-value">{fmtCount(n.calls)}</div>
          <div className="kpi-sub">
            {t("失败")} <strong className={n.errors ? "bad" : undefined}>{fmtCount(n.errors)}</strong> · {t("中断")}{" "}
            <strong>{fmtCount(n.canceled)}</strong> · {t("重试")} <strong>{fmtCount(n.retried)}</strong>
            <span
              className={k.rejected ? "warn-text" : ""}
              style={{ cursor: "pointer" }}
              onClick={() => onGo({ view: "anomalies", kind: "rejected" })}
            >
              {" "}
              · {t("拦截 {n}", { n: fmtCount(k.rejected) })}
            </span>
          </div>
          {!d.counts && (
            <div className="kpi-sub" style={{ marginTop: 3 }}>
              {t("按尝试计（含重试）")}
            </div>
          )}
          {c && vsPill(k.calls, c.kpi.calls, fmtCount(c.kpi.calls), { neutral: true })}
        </Card>

        <Card className="kpi-card">
          <div className="kpi-head">
            <span className="kpi-label">{t("总 Token")}</span>
            {k.overheadShare !== null && (
              <span className="faint" style={{ fontSize: 10.5 }}>
                {t("系统+工具 {pct}", { pct: fmtPct(k.overheadShare, 0) })}
              </span>
            )}
          </div>
          <div className="kpi-value">{fmtCompact(k.tokens)}</div>
          <div className="kpi-sub">
            {t("入")} <strong>{fmtCompact(k.input)}</strong> · {t("出")} <strong>{fmtCompact(k.output)}</strong> ·{" "}
            {t("缓存读")} <strong>{fmtCompact(k.cacheRead)}</strong> · {t("写")}{" "}
            <strong>{fmtCompact(k.cacheWrite)}</strong>
          </div>
          {d.bigWrite && (
            <div className="kpi-sub" style={{ marginTop: 3 }}>
              {t("峰值缓存写")} <strong>{fmtCompact(d.bigWrite.tokens)}</strong>
            </div>
          )}
          {c && vsPill(k.tokens, c.kpi.tokens, fmtCompact(c.kpi.tokens), { neutral: true })}
        </Card>

        <Card className="kpi-card">
          <div className="kpi-head">
            <span className="kpi-label">{t("缓存命中率")}</span>
          </div>
          <div className="kpi-value">
            <HitRate value={k.hitRate} />
          </div>
          <div className="kpi-sub">
            {t("缓存读 ÷ 总输入")} · {t("单次均价")} <strong>{fmtMoney(k.avgCost)}</strong>
          </div>
          {c &&
            k.hitRate !== null &&
            c.kpi.hitRate !== null &&
            vsPill(k.hitRate, c.kpi.hitRate, fmtPct(c.kpi.hitRate), {
              points: true,
              higherIsBetter: true,
            })}
        </Card>

        <Card className="kpi-card">
          <div className="kpi-head">
            <span className="kpi-label">{t("首字延迟")}</span>
            <span className="faint" style={{ fontSize: 10.5 }}>
              {t("仅成功请求")}
            </span>
          </div>
          <div className="kpi-value">{fmtMs(k.avgTtft)}</div>
          <div className="kpi-sub">
            {t("平均耗时")} <strong>{fmtMs(k.avgMs)}</strong> · {t("输出")} <strong>{fmtMetric("tps", k.tps)}</strong>
          </div>
          {c &&
            k.avgTtft !== null &&
            c.kpi.avgTtft !== null &&
            vsPill(k.avgTtft, c.kpi.avgTtft, fmtMs(c.kpi.avgTtft), { higherIsBetter: false })}
        </Card>
      </div>

      <Card
        head={
          <>
            <b>{t("用量趋势与分布")}</b>
            <span className="plan">{t("点柱子下钻时段，悬停右侧项高亮对应柱段")}</span>
            <span className="grow" />
            <SegGroup
              items={[
                ["cost", t("费用")],
                ["calls", t("请求")],
                ["tokens", "Token"],
              ]}
              current={trendMetric}
              onSelect={(v) => onChangeTrend({ metric: v })}
            />
            <SegGroup
              items={TREND_DIMS.map(([id, name]) => [id, t(name)] as [string, string])}
              current={curDim}
              onSelect={(v) => onChangeTrend({ dim: v })}
            />
          </>
        }
      >
        <div className="trend-split">
          <div>
            <BarStackChart
              id="trend"
              height={300}
              stacks={stacks}
              metric={trendMetric}
              hourly={d.bucket === "hour"}
              label={labelOf}
              drillable={(d.buckets || []).length > 1}
              highlightSeries={hoverSeries}
              onDrill={onDrillTime}
              onShowTip={onShowTip}
              onHideTip={onHideTip}
            />
          </div>
          <div className="ranking" id="trend-ranking" onMouseLeave={() => setHoverSeries(null)}>
            {top.length === 0 ? (
              <span className="faint">{t("没有数据")}</span>
            ) : (
              <>
                {top.map((x) => {
                  const slot = slotOf.get(x.id) ?? 0;
                  const val = x[trendMetric] || 0;
                  const share = totalTrendVal ? val / totalTrendVal : 0;
                  const seriesCol = `var(--s${slot + 1})`;
                  return (
                    <div
                      key={x.id}
                      className="quota"
                      data-series={x.id}
                      style={{ cursor: "pointer" }}
                      onMouseEnter={() => setHoverSeries(x.id)}
                      onClick={() => onGo({ [curDim]: x.id })}
                    >
                      <div
                        className="quota-labels"
                        title={`${fmtMoney(x.cost)} · ${t("{n} 次请求", { n: fmtCount(x.calls) })} · ${fmtCompact(x.tokens)} Token${x.errors ? ` · ${t("{n} 次失败尝试", { n: fmtCount(x.errors) })}` : ""}`}
                      >
                        <span className="quota-name">
                          <i className="dot" style={{ background: seriesCol }} />
                          <span style={{ color: "var(--fg)", fontWeight: 500 }}>{x.name}</span>
                          {x.extra && (
                            <>
                              {" "}
                              <span className="faint">{x.extra}</span>
                            </>
                          )}
                        </span>
                        <span className="quota-n">
                          {fmtTrend(val)} <span className="faint">{fmtPct(share, 0)}</span>
                        </span>
                      </div>
                      <div className="quota-track">
                        <i style={{ width: `${share * 100}%`, background: seriesCol }} />
                      </div>
                    </div>
                  );
                })}
                {rest.length > 0 && restTrendVal > 0 && (
                  <div className="quota other" data-series={OTHER} onMouseEnter={() => setHoverSeries(OTHER)}>
                    <div className="quota-labels">
                      <span className="quota-name">
                        <i className="dot" style={{ background: "var(--other)" }} />
                        {t("其他 {n} 项", { n: rest.length })}
                      </span>
                      <span className="quota-n">
                        {fmtTrend(restTrendVal)}{" "}
                        <span className="faint">{fmtPct(totalTrendVal ? restTrendVal / totalTrendVal : 0, 0)}</span>
                      </span>
                    </div>
                    <div className="quota-track">
                      <i
                        style={{
                          width: `${(totalTrendVal ? restTrendVal / totalTrendVal : 0) * 100}%`,
                          background: "var(--other)",
                        }}
                      />
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      </Card>

      {d.key ? (
        <KeyDetailSection keyDetail={d.key} onGo={onGo} onOpenSettings={onOpenSettings} />
      ) : (
        <Card
          head={
            <>
              <b>{t("网关 Key 用量排行")}</b>
              <span className="plan" id="key-count">
                {t("{shown} / {total} 个 · 点一行展开明细", {
                  shown: fmtCount(filteredKeys.length),
                  total: fmtCount((d.keys || []).length),
                })}
              </span>
              <span className="grow" />
              <label className="search-box">
                <SearchIcon />
                <input
                  type="search"
                  id="key-search"
                  placeholder={t("搜索 Key 名称")}
                  value={keySearch}
                  onChange={(e) => setKeySearch(e.target.value)}
                />
              </label>
            </>
          }
        >
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  {keyCols.map(([id, name, sortable, title]) => (
                    <th
                      key={id}
                      className={`${id === "name" || id === "top" ? "" : "n"}${sortable ? " sortable" : ""}`}
                      title={title || undefined}
                      onClick={sortable ? () => onChangeKeySort(id) : undefined}
                    >
                      {name}
                      {sortArrow(id)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody id="key-tbody">
                {filteredKeys.length === 0 ? (
                  <tr>
                    <td colSpan={keyColCount} className="faint">
                      {t("没有匹配的网关 Key")}
                    </td>
                  </tr>
                ) : (
                  filteredKeys.map((x: any) => {
                    const breakdown = d.keyBreakdowns?.[x.id] || (d.open?.id === x.id ? d.open : null);
                    const open = openKeyId === x.id && Boolean(breakdown);
                    const ev = eveningCost(x.id);
                    const extra = d.split ? `${fmtMoney(ev)} / ${fmtMoney(x.cost - ev)}` : fmtMoney(x.cost / d.days);
                    return (
                      <React.Fragment key={x.id}>
                        <tr
                          className={open ? "picked" : ""}
                          style={{ cursor: "pointer" }}
                          onClick={() => {
                            if (d.keyBreakdowns?.[x.id]) {
                              setOpenKeyId(open ? "" : x.id);
                            } else {
                              onGo({ open: open ? null : x.id });
                            }
                          }}
                        >
                          <td>
                            <ExpandCaret open={open} />
                            {x.name} {x.deleted && <Badge kind="off">{t("已删")}</Badge>}
                            {x.rejected > 0 && (
                              <>
                                {" "}
                                <Badge kind="off">{t("拦截 {n}", { n: fmtCount(x.rejected) })}</Badge>
                              </>
                            )}
                          </td>
                          <td className="n cost-strong">
                            {fmtMoney(x.cost)}
                            <CostDelta now={x.cost} prev={x.prevCost} />
                          </td>
                          <td className="n share-cell">
                            <div className="quota-track">
                              <i style={{ width: `${x.share * 100}%` }} />
                            </div>
                            {fmtPct(x.share)}
                          </td>
                          {hasExtraCol && <td className="n">{extra}</td>}
                          <td className="n">{fmtCount(x.calls)}</td>
                          <td className="n">{fmtMoney(x.avgCost)}</td>
                          <td className="n">{fmtCompact(x.tokens)}</td>
                          <td className="n">
                            <HitRate value={x.hitRate} />
                          </td>
                          <td className="n">
                            <ErrCount n={x.errors} />
                          </td>
                          <td>
                            {x.topModel ? (
                              <span className="brand-inline">
                                <BrandDot name={x.topModel.model} />
                                <span className="mono">{x.topModel.model}</span>
                                <span className="faint">{fmtPct(x.topModel.share, 0)}</span>
                              </span>
                            ) : (
                              <span className="zero-muted">—</span>
                            )}
                          </td>
                        </tr>
                        {open && (
                          <tr className="sub">
                            <td colSpan={keyColCount}>
                              <KeyBreakdownPanel breakdown={breakdown} onGo={onGo} />
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      <div className="cols">
        <Card
          head={
            <>
              <b>{t("模型")}</b>
              <span className="plan">{t("按费用前 20 个，点一行只看该模型")}</span>
              <span className="grow" />
              <button
                type="button"
                className="text"
                onClick={() => onGo({ view: "requests", mode: "records", sort: "cost" })}
              >
                {t("看最贵请求 →")}
              </button>
            </>
          }
        >
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th>{t("模型")}</th>
                  <th className="n">{t("估算费用")}</th>
                  <th className="n">{t("请求")}</th>
                  <th className="n">{t("单次均价")}</th>
                  <th className="n">Token</th>
                  <th className="n">{t("缓存命中")}</th>
                  <th className="n" title={errColTitle}>
                    {t("失败尝试")}
                  </th>
                </tr>
              </thead>
              <tbody>
                {modelsShown.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="faint">
                      {t("没有数据")}
                    </td>
                  </tr>
                ) : (
                  modelsShown.map((x: any) => (
                    <tr key={x.id} style={{ cursor: "pointer" }} onClick={() => onGo({ model: x.id })}>
                      <td className="mono">{x.name}</td>
                      <td className="n">
                        {fmtMoney(x.cost)}
                        <CostDelta now={x.cost} prev={x.prevCost} />
                      </td>
                      <td className="n">{fmtCount(x.calls)}</td>
                      <td className="n">{fmtMoney(x.avgCost)}</td>
                      <td className="n">{fmtCompact(x.tokens)}</td>
                      <td className="n">{fmtPct(x.hitRate)}</td>
                      <td className="n">
                        <ErrCount n={x.errors} />
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </Card>

        <Card
          head={
            <>
              <b>{t("供应商")}</b>
              <span className="plan">{t("点一行只看该供应商")}</span>
              <span className="grow" />
              <button type="button" className="text" onClick={() => onGo({ view: "requests", mode: "sessions" })}>
                {t("看高耗会话 →")}
              </button>
            </>
          }
        >
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th>{t("供应商")}</th>
                  <th className="n">{t("估算费用")}</th>
                  <th className="n">{t("请求")}</th>
                  <th className="n">Token</th>
                  <th className="n" title={errColTitle}>
                    {t("失败尝试")}
                  </th>
                </tr>
              </thead>
              <tbody>
                {providersShown.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="faint">
                      {t("没有数据")}
                    </td>
                  </tr>
                ) : (
                  providersShown.map((x: any) => (
                    <tr key={x.id} style={{ cursor: "pointer" }} onClick={() => onGo({ provider: x.id })}>
                      <td>{x.name}</td>
                      <td className="n">{fmtMoney(x.cost)}</td>
                      <td className="n">{fmtCount(x.calls)}</td>
                      <td className="n">{fmtCompact(x.tokens)}</td>
                      <td className="n">
                        <ErrCount n={x.errors} />
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </Card>
      </div>
    </>
  );
}

function activeSpan(b: any): string {
  if (!b.first) return "—";
  if (b.bucket === "hour") {
    return t("{from} 至 {to} 时段", { from: fmtClock(b.first), to: fmtClock(b.last).slice(6) });
  }
  return t("{from} 至 {to}", { from: b.first.slice(5, 10), to: b.last.slice(5, 10) });
}

function KeyBreakdownPanel({ breakdown: b, onGo }: { breakdown: any; onGo: (changes: Record<string, any>) => void }) {
  return (
    <div className="sub-panel">
      <div className="acct-stats first inline">
        <span>{t("活跃时段 {span}", { span: activeSpan(b) })}</span>
        {(b.providers || []).map((p: any) => (
          <span key={p.name} className="chip">
            {p.name} {fmtMoney(p.cost)} · {t("{n} 次", { n: fmtCount(p.calls) })}
          </span>
        ))}
        {b.agents?.length > 0 && (
          <span>
            {t("Agent：{list}", {
              list: b.agents
                .slice(0, 3)
                .map((p: any) => `${p.name} ${fmtPct(p.share, 0)}`)
                .join(t("、")),
            })}
          </span>
        )}
        <span className="grow" />
        <button
          type="button"
          className="text"
          onClick={() => onGo({ view: "requests", callerKey: b.id, open: null, mode: "sessions" })}
        >
          {t("看会话明细")}
        </button>
        <button type="button" className="text action" onClick={() => onGo({ callerKey: b.id, open: null })}>
          {t("仅筛选此 Key")}
        </button>
      </div>
      <table>
        <thead>
          <tr>
            <th>{t("模型")}</th>
            <th className="n">{t("估算费用")}</th>
            <th className="n">{t("占该 Key")}</th>
            <th className="n">{t("请求")}</th>
            <th className="n">Token</th>
            <th className="n">{t("缓存命中")}</th>
            <th className="n">{t("失败尝试")}</th>
          </tr>
        </thead>
        <tbody>
          {b.models?.length ? (
            b.models.map((m: any) => (
              <tr
                key={m.id}
                style={{ cursor: "pointer" }}
                onClick={() => onGo({ callerKey: b.id, model: m.id, open: null })}
              >
                <td className="mono">{m.id}</td>
                <td className="n">{fmtMoney(m.cost)}</td>
                <td className="n">{fmtPct(m.share)}</td>
                <td className="n">{fmtCount(m.calls)}</td>
                <td className="n">{fmtCompact(m.tokens)}</td>
                <td className="n">{fmtPct(m.hitRate)}</td>
                <td className="n">
                  <ErrCount n={m.errors} />
                </td>
              </tr>
            ))
          ) : (
            <tr>
              <td colSpan={7} className="faint">
                {t("无模型明细")}
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

function KeyDetailSection({
  keyDetail: k,
  onGo,
  onOpenSettings,
}: {
  keyDetail: any;
  onGo: (changes: Record<string, any>) => void;
  onOpenSettings: () => void;
}) {
  const cfg = k.config;
  const costLimits = cfg ? (cfg.limits || []).filter((l: any) => l.costLimit) : [];

  let settingsBody: React.ReactNode;
  if (!k.hasAdmin) {
    settingsBody = (
      <div className="quota-reset">
        <span>
          {t("配置管理 Key 后即可显示这个 Key 的限额和设置。")}{" "}
          <button type="button" className="text action" onClick={onOpenSettings}>
            {t("去设置 →")}
          </button>
        </span>
      </div>
    );
  } else if (k.configError) {
    settingsBody = <div className="bad">{t("读取网关 Key 失败：{error}", { error: k.configError })}</div>;
  } else if (!cfg) {
    settingsBody = (
      <div className="quota-reset">
        <span>{t("magpie 里已经没有这个 Key（已删除），只有历史用量。")}</span>
      </div>
    );
  } else {
    settingsBody = (
      <>
        <div className="subscription-account">
          <span className="user mono">{cfg.masked}</span>
          {cfg.off && <Badge kind="off">{t("已停用")}</Badge>}
          {cfg.admin && <Badge kind="ctx">{t("可管理")}</Badge>}
        </div>
        {costLimits.length > 0 ? (
          <div className="quota-windows">
            {costLimits.map((l: any, i: number) => (
              <LimitWindow key={i} limit={l} />
            ))}
          </div>
        ) : (
          <div className="quota-reset">
            <span>{t("没有费用限额")}</span>
          </div>
        )}
        <div className="acct-stats">
          <span>
            <b>{fmtMoney(cfg.spend.today?.cost)}</b>
            {t("今日")}
          </span>
          <span>
            <b>{fmtMoney(cfg.spend.month?.cost)}</b>
            {t("本月")}
          </span>
          <span>
            <b>{fmtMoney(cfg.spend.total?.cost)}</b>
            {t("累计")}
          </span>
          <span>
            <b>{cfg.maxConcurrency ?? "—"}</b>
            {t("并发上限")}
          </span>
        </div>
        <div className="quota-reset">
          <span>{t("可用账号：{list}", { list: cfg.accounts.length ? cfg.accounts.join(t("、")) : t("全部") })}</span>
        </div>
        <div className="quota-reset">
          <span>{t("可用模型：{list}", { list: fmtModelList(cfg.models, t("全部")) })}</span>
        </div>
      </>
    );
  }

  return (
    <>
      <div className="cols">
        <Card
          head={
            <>
              <b>{t("用到的账号")}</b>
              <span className="plan">{t("占比为这个 Key 在该账号上的费用占该账号总费用")}</span>
              <span className="grow" />
              <button type="button" className="text" onClick={() => onGo({ view: "requests", mode: "sessions" })}>
                {t("看会话 →")}
              </button>
            </>
          }
        >
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th>{t("账号")}</th>
                  <th>{t("供应商")}</th>
                  <th className="n">{t("估算费用")}</th>
                  <th className="n">{t("占比")}</th>
                  <th className="n">{t("请求")}</th>
                  <th className="n">{t("失败尝试")}</th>
                </tr>
              </thead>
              <tbody>
                {k.accounts?.length ? (
                  k.accounts.map((a: any) => (
                    <tr
                      key={a.id}
                      style={{ cursor: "pointer" }}
                      onClick={() => onGo({ view: "accounts", account: a.id, callerKey: null })}
                    >
                      <td>{a.account}</td>
                      <td>{a.providerName}</td>
                      <td className="n">{fmtMoney(a.cost)}</td>
                      <td className="n share-cell">
                        <div className="quota-track">
                          <i
                            style={{
                              width: `${a.accountCost ? (a.cost / a.accountCost) * 100 : 0}%`,
                            }}
                          />
                        </div>
                        {fmtPct(a.accountCost ? a.cost / a.accountCost : 0)}
                      </td>
                      <td className="n">{fmtCount(a.calls)}</td>
                      <td className="n">
                        <ErrCount n={a.errors} />
                      </td>
                    </tr>
                  ))
                ) : (
                  <tr>
                    <td colSpan={6} className="faint">
                      {t("这段时间没有用到上游账号")}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </Card>

        <Card head={<b>{t("设置与限额")}</b>}>{settingsBody}</Card>
      </div>

      {k.failedTotal > 0 && (
        <Card
          head={
            <>
              <b>{t("最近失败")}</b>
              <span className="plan">{t("共 {n} 个", { n: fmtCount(k.failedTotal) })}</span>
              <span className="grow" />
              <button type="button" className="text" onClick={() => onGo({ view: "anomalies" })}>
                {t("查看全部")}
              </button>
            </>
          }
        >
          <div className="scroll">
            <table>
              <tbody>
                {(k.failed || []).map((e: any, idx: number) => (
                  <tr key={idx}>
                    <td className="n faint">{fmtClock(e.t)}</td>
                    <td>
                      <KindBadge kind={e.kind} />
                    </td>
                    <td className="n">{e.status || "—"}</td>
                    <td className="mono">{e.model}</td>
                    <td>
                      <div className="msg">{e.message || <span className="faint">—</span>}</div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </>
  );
}
