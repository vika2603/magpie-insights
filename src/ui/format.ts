import { currentLang, localeTag, t } from "../shared/i18n";
import { EFFICIENCY, FILTERS, KIND_SLOT, KINDS, METRICS, OTHER, PERIODS, VIEWS } from "./constants";

export const VIS_COLORS = [
  "var(--s1)",
  "var(--s2)",
  "var(--s3)",
  "var(--s4)",
  "var(--s5)",
  "var(--s6)",
  "var(--s7)",
  "var(--s8)",
] as const;

export function fmtCount(n: number | null | undefined): string {
  if (n === null || n === undefined) return "—";
  return Math.round(Number(n) || 0).toLocaleString("en-US");
}

export function fmtCompact(n: number | null | undefined): string {
  const v = Number(n) || 0;
  const a = Math.abs(v);
  if (a >= 1e9) return `${(v / 1e9).toFixed(2).replace(/\.00$/, "")}B`;
  if (a >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (a >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
  return String(Math.round(v));
}

export function fmtMoney(n: number | null | undefined): string {
  const v = Number(n) || 0;
  if (v === 0) return "$0";
  const a = Math.abs(v);
  if (a < 0.01) return `$${v.toFixed(4)}`;
  return `$${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function fmtPct(v: number | null | undefined, digits = 1): string {
  if (v === null || v === undefined) return "—";
  return `${(v * 100).toFixed(digits)}%`;
}

export function fmtClock(iso: string | null | undefined): string {
  return iso ? String(iso).slice(5, 16).replace("T", " ") : "";
}

export function fmtAgo(iso: string | null | undefined): string {
  if (!iso) return "";
  const msVal = Date.now() - Date.parse(iso);
  if (!Number.isFinite(msVal)) return "";
  const d = msVal / 86400000;
  if (msVal < 60000) return t("刚刚");
  if (msVal < 3600000) return t("{n} 分钟前", { n: Math.round(msVal / 60000) });
  if (d < 1) return t("{n} 小时前", { n: Math.round(msVal / 3600000) });
  return t("{n} 天前", { n: Math.floor(d) });
}

export function fmtUntil(iso: string | null | undefined): string {
  if (!iso) return "";
  const msVal = Date.parse(iso) - Date.now();
  if (!Number.isFinite(msVal)) return "";
  if (msVal <= 0) return t("已重置");
  const h = msVal / 3600000;
  if (h < 1) return t("{n} 分钟后", { n: Math.max(1, Math.round(msVal / 60000)) });
  if (h < 48) return t("{n} 小时后", { n: h.toFixed(h < 10 ? 1 : 0) });
  return t("{n} 天后", { n: Math.round(h / 24) });
}

export function fmtMs(n: number | null | undefined): string {
  if (n === null || n === undefined) return "—";
  const v = Number(n) || 0;
  return v >= 1000 ? t("{n} 秒", { n: (v / 1000).toFixed(v >= 10000 ? 0 : 1) }) : t("{n} 毫秒", { n: Math.round(v) });
}

export function fmtMsShort(n: number | null | undefined): string {
  const v = Number(n) || 0;
  if (!v) return "—";
  return v >= 1000 ? `${(v / 1000).toFixed(1)}s` : `${Math.round(v)}ms`;
}

export function fmtDuration(v: number | null | undefined): string {
  if (!v || v < 1000) return t("<1 秒");
  if (v < 60000) return t("{n} 秒", { n: Math.round(v / 1000) });
  if (v < 3600000) return t("{n} 分钟", { n: Math.round(v / 60000) });
  return t("{n} 小时", { n: (v / 3600000).toFixed(1) });
}

export function fmtMetric(m: string, v: number | null | undefined): string {
  if (v === null || v === undefined) return "—";
  if (m === "cost" || m === "avgCost") return fmtMoney(v);
  if (m === "hitRate") return fmtPct(v);
  if (m === "avgTtft" || m === "avgMs") return fmtMs(v);
  if (m === "tps") return t("{n} token/秒", { n: v.toFixed(0) });
  if (m === "tokens" || m === "avgOutput") return fmtCompact(v);
  if (m === "readWrite") return v.toFixed(1);
  return fmtCount(v);
}

export function fmtChartVal(val: number | null | undefined, unit?: string, valueText?: string): string {
  if (valueText) return valueText;
  if (val === null || val === undefined || !Number.isFinite(Number(val))) return "—";
  const v = Number(val);
  if (unit === "usd" || unit === "$") return fmtMoney(v);
  if (unit === "tokens" || unit === "tok") return fmtCompact(v);
  if (unit === "pct" || unit === "%") return `${Math.round(v * 10) / 10}%`;
  if (unit === "ms") return fmtMsShort(v);
  if (unit === "count") return fmtCount(v);
  return unit ? `${fmtCount(v)} ${unit}` : fmtCount(v);
}

/** A calendar date (YYYY-MM-DD) without the year: "12-03" in Chinese, "Dec 3" in English. */
function fmtMonthDay(date: string): string {
  if (currentLang() !== "en") return date.slice(5);
  return new Date(`${date}T00:00:00`).toLocaleDateString(localeTag(), { month: "short", day: "numeric" });
}

export function fmtDayName(date: string): string {
  const day = new Date(`${date}T00:00:00`);
  if (currentLang() === "en") {
    return day.toLocaleDateString(localeTag(), { weekday: "short", month: "short", day: "numeric" });
  }
  return `${date.slice(5)} ${day.toLocaleDateString(localeTag(), { weekday: "short" })}`;
}

export function dayKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function fmtRangeName(filter?: Record<string, any> | null): string {
  const f = filter || {};
  if (f.range === "hours") return t("最近 {n} 小时", { n: f.hours });
  if (f.range === "custom" && f.from && f.to) {
    const a = `${fmtMonthDay(String(f.from))}${f.fromAt ? ` ${f.fromAt}` : ""}`;
    const b = `${fmtMonthDay(String(f.to))}${f.toAt ? ` ${f.toAt}` : ""}`;
    return f.from === f.to && !f.fromAt && !f.toAt ? fmtDayName(f.from) : t("{from} 至 {to}", { from: a, to: b });
  }
  const label = PERIODS.find(([id]) => id === f.range)?.[1];
  return label ? t(label) : t("今日");
}

export function periodName(p?: string): string {
  const map: Record<string, string> = {
    day: t("日限额"),
    week: t("周限额"),
    month: t("月限额"),
    total: t("总限额"),
  };
  return (p && map[p]) || p || "";
}

export function kindColor(k: string): string {
  const slot = KIND_SLOT[k];
  return slot < 0 ? "var(--other)" : `var(--s${(slot ?? 0) + 1})`;
}

export function flagsOf(s: any): string[] {
  const out: string[] = [];
  if (s.calls >= 10 && s.avgCost >= 0.2) out.push(t("单次偏贵"));
  if (s.calls >= 10 && s.hitRate !== null && s.hitRate < 0.78) out.push(t("命中偏低"));
  if (s.calls >= 10 && s.errors / s.calls >= 0.05) out.push(t("失败偏高"));
  return out;
}

export function filterOf(dim: string, id: string): Record<string, any> | null {
  if (!id || id === OTHER) return null;
  if ((FILTERS as readonly string[]).includes(dim)) return { [dim]: id };
  if (dim === "day") return { period: "custom", from: id, to: id, fromAt: null, toAt: null, hours: null };
  if (dim === "hour") {
    const day = id.slice(0, 10);
    const h = Number(id.slice(11, 13));
    return {
      period: "custom",
      from: day,
      to: day,
      fromAt: `${String(h).padStart(2, "0")}:00`,
      toAt: h === 23 ? null : `${String(h + 1).padStart(2, "0")}:00`,
      hours: null,
    };
  }
  return null;
}

/** Model allow-list text: null/undefined means unrestricted, an empty list means nothing is allowed. */
export function fmtModelList(models: string[] | null | undefined, allText: string): string {
  if (!models) return allText;
  return models.length ? models.join(", ") : t("不可用模型");
}

/** Separator between names in running text. */
export function listSep(): string {
  return currentLang() === "en" ? ", " : "、";
}

/** Names of the top entries of a ranked list, noting the full count when there are more. */
export function fmtNames(x: { top: { name: string }[]; n: number }): string {
  const names = x.top.map((item) => item.name).join(listSep());
  return x.n > x.top.length ? t("{names} 等 {n} 个", { names, n: x.n }) : names;
}

export function niceStep(raw: number): number {
  if (!(raw > 0)) return 1;
  const p = 10 ** Math.floor(Math.log10(raw));
  const f = raw / p;
  let m = 10;
  if (f <= 1) m = 1;
  else if (f <= 2) m = 2;
  else if (f <= 2.5) m = 2.5;
  else if (f <= 5) m = 5;
  return m * p;
}

export function exportTableData(state: any): { head: string[]; rows: string[][] } {
  const d = state.data;
  if (state.view === "analysis") {
    const m = d.metric;
    if (!d.colDim) {
      return {
        head: [d.dims[d.rowDim], ...EFFICIENCY.map(([, label]) => t(label))],
        rows: d.rows.map((r: any) => [r.name, ...EFFICIENCY.map(([k]) => fmtMetric(k, r.stat[k]))]),
      };
    }
    return {
      head: [d.dims[d.rowDim], ...d.columns.map((c: any) => c.name), t("合计")],
      rows: d.rows.map((r: any) => [
        r.name,
        ...d.columns.map((c: any) => (r.cells[c.id] ? fmtMetric(m, r.cells[c.id][m]) : "")),
        fmtMetric(m, r.stat[m]),
      ]),
    };
  }
  if (state.view === "requests") {
    if (d.mode === "sessions") {
      return {
        head: [
          t("会话"),
          t("网关 Key"),
          "Agent",
          t("主力模型"),
          t("轮次"),
          t("累计费用"),
          t("单轮均价"),
          t("峰值上下文"),
          t("缓存命中"),
          t("失败"),
          t("最近活跃"),
        ],
        rows: (d.sessions || []).map((s: any) => [
          s.id,
          s.keyName,
          s.agent,
          s.topModel,
          fmtCount(s.calls),
          fmtMoney(s.cost),
          fmtMoney(s.avgCost),
          fmtCompact(s.maxContext),
          fmtPct(s.hitRate),
          fmtCount(s.errors),
          fmtClock(s.last),
        ]),
      };
    }
    return {
      head: [
        t("时间"),
        t("状态"),
        t("网关 Key"),
        t("模型"),
        t("供应商"),
        t("账号"),
        t("输入"),
        t("输出"),
        t("缓存读"),
        t("缓存写"),
        t("费用"),
        t("首字"),
        t("总耗时"),
        t("结束原因"),
        t("会话"),
      ],
      rows: (d.records || []).map((r: any) => [
        fmtClock(r.t),
        String(r.status || ""),
        r.keyName,
        r.model,
        r.provider,
        r.account,
        fmtCompact(r.in),
        fmtCompact(r.out),
        fmtCompact(r.cr),
        fmtCompact(r.cw),
        fmtMoney(r.cost),
        fmtMs(r.ttft),
        fmtMs(r.ms),
        r.stop || "",
        r.session || "",
      ]),
    };
  }
  if (state.view === "accounts") {
    return {
      head: [
        t("供应商"),
        t("账号"),
        t("别名"),
        t("状态"),
        t("估算费用"),
        t("请求"),
        t("失败"),
        t("缓存命中"),
        t("额度"),
      ],
      rows: d.accounts.map((a: any) => {
        let stateLabel = t("启用");
        if (a.cooldownUntil) stateLabel = t("冷却中");
        else if (a.state === "disabled") stateLabel = t("已停用");
        else if (a.state === "removed") stateLabel = t("已移除");
        return [
          a.providerName,
          a.account,
          a.alias || "",
          stateLabel,
          fmtMoney(a.cost),
          fmtCount(a.calls),
          fmtCount(a.errors),
          fmtPct(a.hitRate),
          a.quota ? t("{name} 已用 {used}%", { name: a.quota.name, used: a.quota.used }) : "",
        ];
      }),
    };
  }
  if (state.view === "anomalies") {
    return {
      head: [
        t("类型"),
        t("状态码"),
        t("供应商"),
        t("原因"),
        t("次数"),
        t("首次"),
        t("最近"),
        t("上游账号"),
        t("网关 Key"),
        t("模型"),
      ],
      rows: d.groups.map((g: any) => [
        KINDS[g.kind] ? t(KINDS[g.kind]) : g.kind,
        String(g.status || ""),
        g.provider,
        g.message,
        fmtCount(g.count),
        fmtClock(g.first),
        fmtClock(g.last),
        fmtNames(g.accounts),
        fmtNames(g.keys),
        fmtNames(g.models),
      ]),
    };
  }
  return {
    head: [
      t("网关 Key"),
      t("估算费用"),
      t("占比"),
      t("请求"),
      t("单次均价"),
      t("总 Token"),
      t("缓存命中"),
      t("失败尝试"),
      t("主力模型"),
    ],
    rows: d.keys.map((k: any) => [
      k.name,
      fmtMoney(k.cost),
      fmtPct(d.kpi.cost ? k.cost / d.kpi.cost : 0),
      fmtCount(k.calls),
      fmtMoney(k.avgCost),
      fmtCompact(k.tokens),
      fmtPct(k.hitRate),
      fmtCount(k.errors),
      k.topModel ? `${k.topModel.model} ${fmtPct(k.topModel.share, 0)}` : "",
    ]),
  };
}

export function buildExportString(state: any, format: "md" | "csv"): { text: string; what: string } {
  const { head, rows } = exportTableData(state);
  const label = (table: readonly [string, string][], id: string) => {
    const found = table.find(([key]) => key === id)?.[1];
    return found ? t(found) : "";
  };
  const what =
    state.view === "analysis"
      ? `${state.data.dims[state.data.rowDim]}${state.data.colDim ? ` × ${state.data.dims[state.data.colDim]} · ${label(METRICS, state.data.metric)}` : ""}`
      : label(VIEWS, state.view);
  const title = `${what} · ${fmtRangeName(state.filter)}`;
  if (format === "csv") {
    const cell = (v: string) => (/[",\n]/.test(v) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
    return {
      text: [head, ...rows].map((r) => r.map(cell).join(",")).join("\n"),
      what: " CSV",
    };
  }
  const line = (r: string[]) => `| ${r.map((v) => String(v).replace(/\|/g, "\\|").replace(/\n/g, " ")).join(" | ")} |`;
  return {
    text: [`### ${title}`, "", line(head), line(head.map(() => "---")), ...rows.map(line)].join("\n"),
    what: " Markdown",
  };
}
