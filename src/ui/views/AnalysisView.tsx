import React, { useMemo } from "react";
import { t } from "../../shared/i18n";
import {
  Badge,
  type BarStackBucket,
  BarStackChart,
  Card,
  ChevronIcon,
  ErrCount,
  type HideTipFn,
  SegGroup,
  type ShowTipFn,
} from "../components/Primitives";
import { ADDITIVE, EFFICIENCY, METRICS, MONO_DIMS, OTHER, PRESETS } from "../constants";
import { filterOf, flagsOf, fmtCompact, fmtCount, fmtMetric, fmtMoney, fmtMs, fmtPct } from "../format";

export interface AnalysisViewProps {
  state: any;
  cellMetric: string;
  onChangeCellMetric: (metric: string) => void;
  onGo: (changes: Record<string, any>) => void;
  onOpenPicker: (name: string, btn: HTMLElement) => void;
  onShowTip: ShowTipFn;
  onHideTip: HideTipFn;
}

export function AnalysisView({
  state,
  cellMetric,
  onChangeCellMetric,
  onGo,
  onOpenPicker,
  onShowTip,
  onHideTip,
}: AnalysisViewProps) {
  const d = state.data;
  const m: string = d.metric;
  const metricLabel = METRICS.find(([id]) => id === m)?.[1];
  const mName = metricLabel ? t(metricLabel) : m;
  const preset = PRESETS.find(([r, c]) => r === d.rowDim && c === d.colDim);
  const pickedRow = d.cell && !d.cell.col ? d.cell.row : "";
  const pickedCell = d.cell?.col ? `${d.cell.row}\u001f${d.cell.col}` : "";

  const maxHeat = useMemo(() => {
    if (!d.colDim) return 0;
    let mx = 0;
    for (const r of d.rows || []) {
      for (const c of d.columns || []) {
        const v = r.cells?.[c.id]?.[m] || 0;
        if (v > mx) mx = v;
      }
    }
    return mx;
  }, [d.colDim, d.rows, d.columns, m]);

  const rowNameNode = (r: any) => (
    <>
      <span className={MONO_DIMS.includes(d.rowDim) && r.id !== OTHER ? "mono" : undefined}>{r.name}</span>
      {r.extra && (
        <>
          {" "}
          <span className="faint">{r.extra}</span>
        </>
      )}
    </>
  );

  const head = (
    <>
      <b>
        {d.dims[d.rowDim]}
        {d.colDim ? ` × ${d.dims[d.colDim]}` : ""}
      </b>
      <span className="grow" />
      <span className="faint">{t("行")}</span>
      <button
        type="button"
        className="text action"
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => onOpenPicker("rows", e.currentTarget)}
      >
        {d.dims[d.rowDim]}
        <ChevronIcon />
      </button>
      <span className="faint">{t("列")}</span>
      <button
        type="button"
        className="text action"
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => onOpenPicker("cols", e.currentTarget)}
      >
        {d.colDim ? d.dims[d.colDim] : t("不拆分")}
        <ChevronIcon />
      </button>
      {d.colDim && (
        <>
          <span className="faint">{t("指标")}</span>
          <button
            type="button"
            className="text action"
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => onOpenPicker("metric", e.currentTarget)}
          >
            {mName}
            <ChevronIcon />
          </button>
        </>
      )}
    </>
  );

  const effCard = (title: string, withPickers = false) => (
    <Card
      head={
        withPickers ? (
          head
        ) : (
          <>
            <b>{title}</b>
            <span className="plan">{t("单次均价 ≥ $0.2、缓存命中率低于 78%、失败率 ≥ 5% 时标出；点一行看明细")}</span>
          </>
        )
      }
    >
      {withPickers && (
        <div className="quota-reset">
          <span>{t("单次均价 ≥ $0.2、缓存命中率低于 78%、失败率 ≥ 5% 时标出；点一行看明细")}</span>
        </div>
      )}
      <div className="scroll">
        <table>
          <thead>
            <tr>
              <th>{d.dims[d.rowDim]}</th>
              {EFFICIENCY.map(([k, label]) => (
                <th key={k} className="n">
                  {t(label)}
                </th>
              ))}
              <th>{t("提示")}</th>
            </tr>
          </thead>
          <tbody>
            {d.rows?.length ? (
              d.rows.map((r: any) => (
                <tr
                  key={r.id}
                  className={pickedRow === r.id ? "picked" : ""}
                  style={{ cursor: "pointer" }}
                  onClick={() => onGo({ cell: pickedRow === r.id ? null : r.id })}
                >
                  <td>{rowNameNode(r)}</td>
                  {EFFICIENCY.map(([k]) => (
                    <td key={k} className="n">
                      {k === "errors" ? <ErrCount n={r.stat.errors} /> : fmtMetric(k, r.stat[k])}
                    </td>
                  ))}
                  <td>
                    {r.id !== OTHER &&
                      flagsOf(r.stat).map((flag) => (
                        <React.Fragment key={flag}>
                          <Badge>{flag}</Badge>{" "}
                        </React.Fragment>
                      ))}
                  </td>
                </tr>
              ))
            ) : (
              <tr>
                <td colSpan={EFFICIENCY.length + 2} className="faint">
                  {t("这段时间没有请求")}
                </td>
              </tr>
            )}
          </tbody>
          <tfoot>
            <tr>
              <td>{t("合计")}</td>
              {EFFICIENCY.map(([k]) => (
                <td key={k} className="n">
                  {fmtMetric(k, d.total[k])}
                </td>
              ))}
              <td />
            </tr>
          </tfoot>
        </table>
      </div>
    </Card>
  );

  return (
    <>
      <div className="section">
        <SegGroup
          items={PRESETS.map(([r, c, name]) => [`${r}|${c}`, t(name)] as [string, string])}
          current={preset ? `${preset[0]}|${preset[1]}` : ""}
          onSelect={(id) => {
            const [rows, cols] = id.split("|");
            onGo({ rows, cols, cell: null });
          }}
        />
      </div>

      {!d.colDim ? (
        <>
          {effCard(t("明细与效率"), true)}
          {d.cell && (
            <CellDetailCard
              cell={d.cell}
              rowDim={d.rowDim}
              colDim={d.colDim}
              cellMetric={cellMetric}
              onChangeCellMetric={onChangeCellMetric}
              onGo={onGo}
              onShowTip={onShowTip}
              onHideTip={onHideTip}
            />
          )}
        </>
      ) : (
        <>
          <Card head={head}>
            <div className="quota-reset">
              <span>
                {t("行按{metric}取前 40 个，{cols}颜色越深数值越大，点格子看明细。", {
                  metric: ["hitRate", "avgCost", "avgTtft", "avgMs", "tps"].includes(m) ? t("费用") : mName,
                  cols: (d.columns || []).some((c: any) => c.id === OTHER) ? t("列取前 8 个，其余合为「其他」；") : "",
                })}
                {t("请求按尝试计，换账号重试的请求会多算。")}
              </span>
            </div>
            <div className="scroll">
              <table onMouseLeave={onHideTip}>
                <thead>
                  <tr>
                    <th>{d.dims[d.rowDim]}</th>
                    {(d.columns || []).map((c: any) => (
                      <th key={c.id} className={`n${MONO_DIMS.includes(d.colDim) && c.id !== OTHER ? " mono" : ""}`}>
                        {c.name}
                        {c.extra && <div className="faint">{c.extra}</div>}
                      </th>
                    ))}
                    <th className="n">{t("行合计")}</th>
                  </tr>
                </thead>
                <tbody>
                  {d.rows?.length ? (
                    d.rows.map((r: any) => (
                      <tr key={r.id} className={pickedRow === r.id ? "picked" : ""}>
                        <td>
                          <a
                            style={{ cursor: "pointer" }}
                            onClick={() => onGo({ cell: pickedRow === r.id ? null : r.id })}
                          >
                            {rowNameNode(r)}
                          </a>
                        </td>
                        {(d.columns || []).map((c: any) => {
                          const x = r.cells?.[c.id];
                          if (!x || !(x.calls || x.rejected)) {
                            return (
                              <td key={c.id} className="n heat faint">
                                —
                              </td>
                            );
                          }
                          const v = x[m];
                          const alpha = maxHeat > 0 && v ? 6 + Math.round((v / maxHeat) * 44) : 0;
                          const id = `${r.id}\u001f${c.id}`;
                          const tipContent = (
                            <>
                              <b>
                                {r.name} · {c.name}
                              </b>
                              <div>
                                <span>{t("费用")}</span> {fmtMoney(x.cost)}
                              </div>
                              <div>
                                <span>{t("请求")}</span> {fmtCount(x.calls)}
                              </div>
                              <div>
                                <span>Token</span> {fmtCompact(x.tokens)}
                              </div>
                              <div>
                                <span>{t("缓存命中")}</span> {fmtPct(x.hitRate)}
                              </div>
                              <div>
                                <span>{t("首字延迟")}</span> {fmtMs(x.avgTtft)}
                              </div>
                              <div>
                                <span>{t("失败尝试")}</span> {fmtCount(x.errors)}
                              </div>
                              {x.rejected > 0 && (
                                <div>
                                  <span>{t("本地拦截")}</span> {fmtCount(x.rejected)}
                                </div>
                              )}
                              {ADDITIVE.includes(m) && r.stat[m] > 0 && (
                                <div>
                                  <span>{t("占这一行的{metric}", { metric: mName })}</span>{" "}
                                  {fmtPct(Math.min(1, v / r.stat[m]))}
                                </div>
                              )}
                              <div>
                                <span>{t("点击查看明细")}</span>
                              </div>
                            </>
                          );
                          return (
                            <td
                              key={c.id}
                              className={`n heat${id === pickedCell ? " picked-cell" : ""}`}
                              style={{
                                background: `color-mix(in srgb, var(--seq) ${alpha}%, transparent)`,
                                cursor: "pointer",
                              }}
                              onMouseMove={(e) => onShowTip(tipContent, e)}
                              onMouseLeave={onHideTip}
                              onClick={() => onGo({ cell: id === pickedCell ? null : id })}
                            >
                              {fmtMetric(m, v)}
                              <small>{heatCellSubText(x, m)}</small>
                            </td>
                          );
                        })}
                        <td className="n heat">
                          <b>{fmtMetric(m, r.stat[m])}</b>
                          <small>
                            {m === "cost" ? t("{n} 次", { n: fmtCount(r.stat.calls) }) : fmtMoney(r.stat.cost)}
                          </small>
                        </td>
                      </tr>
                    ))
                  ) : (
                    <tr>
                      <td colSpan={(d.columns || []).length + 2} className="faint">
                        {t("这段时间没有请求")}
                      </td>
                    </tr>
                  )}
                </tbody>
                <tfoot>
                  <tr>
                    <td>{t("列合计")}</td>
                    {(d.columns || []).map((c: any) => (
                      <td key={c.id} className="n">
                        {fmtMetric(m, c.stat[m])}
                      </td>
                    ))}
                    <td className="n">{fmtMetric(m, d.total[m])}</td>
                  </tr>
                </tfoot>
              </table>
            </div>
          </Card>

          {d.cell && (
            <CellDetailCard
              cell={d.cell}
              rowDim={d.rowDim}
              colDim={d.colDim}
              cellMetric={cellMetric}
              onChangeCellMetric={onChangeCellMetric}
              onGo={onGo}
              onShowTip={onShowTip}
              onHideTip={onHideTip}
            />
          )}

          {effCard(t("效率与缓存健康度"))}
        </>
      )}
    </>
  );
}

function heatCellSubText(x: any, m: string): string {
  if (!x.calls) return t("拦截 {n} 次", { n: fmtCount(x.rejected) });
  return m === "cost" ? t("{n} 次", { n: fmtCount(x.calls) }) : fmtMoney(x.cost);
}

function CellDetailCard({
  cell: c,
  rowDim,
  colDim,
  cellMetric,
  onChangeCellMetric,
  onGo,
  onShowTip,
  onHideTip,
}: {
  cell: any;
  rowDim: string;
  colDim: string;
  cellMetric: string;
  onChangeCellMetric: (metric: string) => void;
  onGo: (changes: Record<string, any>) => void;
  onShowTip: ShowTipFn;
  onHideTip: HideTipFn;
}) {
  const fr = filterOf(rowDim, c.row);
  const fc = colDim && c.col ? filterOf(colDim, c.col) : null;
  const parts: [string, string][] = (
    [
      ["provider", t("供应商")],
      ["account", t("上游账号")],
      ["agent", "Agent"],
      ["model", t("模型")],
    ] as [string, string][]
  ).filter(([k]) => k !== rowDim && k !== colDim && c.parts?.[k]?.length);

  const stacks: BarStackBucket[] = (c.series || []).map((b: any) => ({
    time: b.time,
    total: b[cellMetric] || 0,
    parts: b[cellMetric] ? [{ id: "v", slot: 0, v: b[cellMetric] }] : [],
  }));

  return (
    <Card
      className="is-focus"
      head={
        <>
          <b>
            {c.rowName}
            {c.colName ? ` · ${c.colName}` : ""}
          </b>
          <span className="grow" />
          {fr && (
            <button
              type="button"
              className="text"
              onClick={() =>
                onGo({
                  view: "requests",
                  ...fr,
                  ...(fc || {}),
                  cell: null,
                  mode: "records",
                  sort: "cost",
                })
              }
            >
              {t("看逐条请求")}
            </button>
          )}
          {fr && (
            <button type="button" className="text action" onClick={() => onGo({ view: "overview", ...fr, cell: null })}>
              {t("在总览中筛选这一行")}
            </button>
          )}
          {fr && fc && (
            <button
              type="button"
              className="text action"
              onClick={() => onGo({ view: "overview", ...fr, ...fc, cell: null })}
            >
              {t("在总览中筛选这一格")}
            </button>
          )}
          <button type="button" className="text" onClick={() => onGo({ cell: null })}>
            {t("关闭")}
          </button>
        </>
      }
    >
      <div className="acct-stats first">
        <span>
          <b>{fmtMoney(c.cost)}</b>
          {t("估算费用")}
        </span>
        <span>
          <b>{fmtCount(c.calls)}</b>
          {t("请求")}
        </span>
        <span>
          <b>{fmtMoney(c.avgCost)}</b>
          {t("单次均价")}
        </span>
        <span>
          <b>{fmtCompact(c.tokens)}</b>
          {t("总 Token")}
        </span>
        <span>
          <b>{fmtPct(c.hitRate)}</b>
          {t("缓存命中")}
        </span>
        <span>
          <b>{fmtMs(c.avgTtft)}</b>
          {t("首字延迟")}
        </span>
        <span>
          <b>{fmtMetric("tps", c.tps)}</b>
          {t("输出速度")}
        </span>
        <span>
          <b>{fmtCount(c.errors)}</b>
          {t("失败尝试")}
        </span>
      </div>

      <SegGroup
        items={[
          ["cost", t("费用")],
          ["calls", t("请求")],
          ["tokens", "Token"],
        ]}
        current={cellMetric}
        onSelect={onChangeCellMetric}
      />

      <BarStackChart
        id="cell-trend"
        height={180}
        stacks={stacks}
        metric={cellMetric}
        hourly={c.bucket === "hour"}
        label={() => ""}
        onShowTip={onShowTip}
        onHideTip={onHideTip}
      />

      {parts.length > 0 && (
        <div className="parts">
          {parts.map(([k, label]) => (
            <div key={k} className="ranking">
              <div className="label">{label}</div>
              {(c.parts[k] || []).map((p: any) => (
                <div
                  key={p.id}
                  className="quota"
                  style={{ cursor: "pointer" }}
                  title={t("筛选这一项")}
                  onClick={() => onGo({ [k]: p.id, cell: null })}
                >
                  <div className="quota-labels">
                    <span className={`quota-name${k === "model" ? " mono" : ""}`}>
                      {p.name}
                      {p.extra && (
                        <>
                          {" "}
                          <span className="faint">{p.extra}</span>
                        </>
                      )}
                    </span>
                    <span className="quota-n">
                      {fmtMoney(p.cost)} · {t("{n} 次", { n: fmtCount(p.calls) })}
                    </span>
                  </div>
                  <div className="quota-track">
                    <i
                      style={{
                        width: `${c.cost ? Math.min(100, (p.cost / c.cost) * 100) : 0}%`,
                      }}
                    />
                  </div>
                </div>
              ))}
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}
