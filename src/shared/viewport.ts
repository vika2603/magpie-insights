// 共享的「整页共视视野」提取器（零 DOM 依赖）：
// - 前端悬浮共视窗用它实时展示「正在共视」预览，并随 POST ai-chat 发送；
// - 服务端在沙箱 iframe 导航回退（coai=1&run=1）或客户端未附带快照时直接调用，
//   确保任何访问路径（桌面端 / Web 代理 / Cloudflare Access）都能拿到完整整页共视上下文。
import { msg, t } from "./i18n.ts";

export interface ViewportSuggestion {
  title: string;
  prompt: string;
}

export interface ViewportContext {
  view: string;
  viewName: string;
  label: string;
  pills: string[];
  summary: string;
  suggestions: ViewportSuggestion[];
}

const DIM_NAMES: Record<string, string> = {
  key: "网关 Key",
  callerKey: "网关 Key",
  model: "模型",
  provider: "供应商",
  account: "账号",
  agent: "Agent",
  session: "会话",
  day: "日期",
  hour: "时段",
  weekday: "星期",
};

const VIEW_NAMES: Record<string, string> = {
  overview: msg("总览"),
  analysis: msg("多维分析"),
  requests: msg("明细与会话"),
  accounts: msg("账号与限额"),
  anomalies: msg("失败与重试"),
  ai: msg("AI 助手"),
};

const METRIC_NAMES: Record<string, string> = {
  cost: "估算费用",
  calls: "请求数",
  tokens: "总 Token",
  input: "输入 Token",
  output: "输出 Token",
  cacheRead: "缓存读",
  cacheWrite: "缓存写",
  hitRate: "缓存命中率",
  avgCost: "单次均价",
  avgTtft: "首字延迟",
  avgMs: "平均耗时",
  tps: "输出速率",
  errors: "失败尝试",
};

const FILTER_KEYS = ["key", "model", "provider", "account", "agent", "session"] as const;

function fmtMoney(v: number | null | undefined): string {
  if (v === null || v === undefined || Number.isNaN(v)) return "—";
  if (v === 0) return "$0";
  if (Math.abs(v) < 0.01) return `$${v.toFixed(4)}`;
  return `$${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function fmtCount(v: number | null | undefined): string {
  if (v === null || v === undefined || Number.isNaN(v)) return "—";
  return Math.round(v).toLocaleString("en-US");
}

function fmtCompact(v: number | null | undefined): string {
  if (v === null || v === undefined || Number.isNaN(v)) return "—";
  const a = Math.abs(v);
  if (a >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (a >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
  return String(Math.round(v));
}

function fmtPct(v: number | null | undefined, digits = 1): string {
  if (v === null || v === undefined || Number.isNaN(v)) return "—";
  return `${(v * 100).toFixed(digits)}%`;
}

function fmtMs(v: number | null | undefined): string {
  if (v === null || v === undefined || Number.isNaN(v)) return "—";
  if (v >= 1000) return `${(v / 1000).toFixed(v >= 10000 ? 0 : 1)} 秒`;
  return `${Math.round(v)}ms`;
}

function fmtMetric(metric: string, v: number | null | undefined): string {
  if (metric === "cost" || metric === "avgCost") return fmtMoney(v);
  if (metric === "hitRate") return fmtPct(v);
  if (metric === "avgTtft" || metric === "avgMs") return fmtMs(v);
  if (metric === "tps") return v === null || v === undefined ? "—" : `${Math.round(v)} tok/s`;
  if (metric === "calls" || metric === "errors") return fmtCount(v);
  return fmtCompact(v);
}

function fmtClock(ms: number | null | undefined): string {
  if (!ms) return "—";
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function fmtUntil(ms: number | null | undefined): string {
  if (!ms) return "";
  const left = Math.max(0, Math.round((ms - Date.now()) / 1000));
  if (left < 60) return `${left}秒`;
  if (left < 3600) return `${Math.round(left / 60)}分钟`;
  return `${(left / 3600).toFixed(1)}小时`;
}

function fmtRangeName(f: any): string {
  if (!f) return t("今日");
  const r = f.range || "today";
  if (r === "tonight") return t("今晚");
  if (r === "today") return t("今日");
  if (r === "24h") return t("24 小时");
  if (r === "yesterday") return t("昨天");
  if (r === "7d") return t("7 天");
  if (r === "30d") return t("30 天");
  if (r === "all") return t("全部");
  if (r === "hours") return t("最近 {n} 小时", { n: f.hours || 6 });
  if (r === "custom") {
    const a = f.fromAt ? `${f.from} ${f.fromAt}` : f.from || "";
    const b = f.toAt ? `${f.to} ${f.toAt}` : f.to || "";
    return a === b ? a : t("{from} 至 {to}", { from: a, to: b });
  }
  return r;
}

function filterLabelOf(state: any, key: string): string {
  const val = state?.filter?.[key];
  if (!val) return "";
  if (key === "session") return String(val).slice(0, 12);
  const list = state?.lists?.[key] || [];
  return list.find((x: any) => x.id === val)?.name || String(val);
}

function dimLabel(d: any, id: string | undefined): string {
  if (!id) return "无";
  return d?.dims?.[id] || (DIM_NAMES as Record<string, string>)[id] || id;
}

export function buildViewportContext(state: any): ViewportContext {
  const view = String(state?.view || "overview");
  const viewName = t(VIEW_NAMES[view] || msg("总览"));
  const f = state?.filter || {};
  const d = state?.data || {};
  const rangeText = fmtRangeName(f);

  const pills: string[] = [viewName];
  if (!(view === "requests" && d.mode === "live")) {
    pills.push(rangeText);
  }
  const activeFilters: string[] = [];
  for (const k of FILTER_KEYS) {
    if (!f[k]) continue;
    const valName = filterLabelOf(state, k);
    activeFilters.push(`${(DIM_NAMES as Record<string, string>)[k] || k}=${valName}`);
    if (pills.length < 5) pills.push(valName);
  }

  const lines: string[] = [
    `当前页面：${viewName}（view=${view}）`,
    `时间范围：${rangeText}`,
    activeFilters.length ? `生效筛选：${activeFilters.join("，")}` : "生效筛选：无（全局范围）",
  ];

  let suggestions: ViewportSuggestion[] = [];

  if (view === "overview" && d.kpi) {
    const k = d.kpi;
    const n = d.counts || k;
    lines.push(
      `\n【核心 KPI】`,
      `- 估算费用：${fmtMoney(k.cost)}（单次均价 ${fmtMoney(k.avgCost)}${k.unpriced ? `，${fmtCount(k.unpriced)} 次未定价未计入` : ""}）`,
      `- 有效请求：${fmtCount(n.calls)}（失败 ${fmtCount(n.errors)}，中断 ${fmtCount(n.canceled)}，重试 ${fmtCount(n.retried)}，本地拦截 ${fmtCount(k.rejected)}，活跃 Key ${fmtCount(d.activeKeys)}/${fmtCount(d.totalKeys || 0)}）`,
      `- 总 Token：${fmtCompact(k.tokens)}（入 ${fmtCompact(k.input)} / 出 ${fmtCompact(k.output)} / 缓存读 ${fmtCompact(k.cacheRead)} / 缓存写 ${fmtCompact(k.cacheWrite)}${k.overheadShare !== null && k.overheadShare !== undefined ? `，系统+工具占 ${fmtPct(k.overheadShare, 0)}` : ""}${d.bigWrite ? `，最大单次缓存写 ${fmtCompact(d.bigWrite.tokens)}` : ""}）`,
      `- 缓存命中率：${fmtPct(k.hitRate)} · 首字延迟：${fmtMs(k.avgTtft)}（平均耗时 ${fmtMs(k.avgMs)}，输出 ${fmtMetric("tps", k.tps)}）`,
    );
    if (d.compare?.kpi) {
      lines.push(
        `- 对比${d.compare.label}：费用 ${fmtMoney(d.compare.kpi.cost)}，请求 ${fmtCount(d.compare.kpi.calls)}，Token ${fmtCompact(d.compare.kpi.tokens)}，命中率 ${fmtPct(d.compare.kpi.hitRate)}，首字 ${fmtMs(d.compare.kpi.avgTtft)}`,
      );
    }
    if (Array.isArray(d.alerts) && d.alerts.length) {
      lines.push(`\n【顶部预警】`);
      for (const a of d.alerts) lines.push(`- [${a.level}] ${a.text}`);
    }
    if (Array.isArray(d.series) && d.series.length) {
      const nonZero = d.series.filter((b: any) => (b.cost || 0) > 0 || (b.calls || 0) > 0);
      const peak = [...nonZero].sort((a: any, b: any) => (b.cost || 0) - (a.cost || 0)).slice(0, 5);
      if (peak.length) {
        lines.push(
          `\n【趋势高点（按${d.bucket === "hour" ? "小时" : "天"}，共 ${nonZero.length} 个有流量桶）】`,
          ...peak.map(
            (b: any) => `- ${b.time}：${fmtMoney(b.cost)} · ${fmtCount(b.calls)}次 · ${fmtCompact(b.tokens)} tok`,
          ),
        );
      }
    }
    if (Array.isArray(d.keys) && d.keys.length) {
      lines.push(`\n【网关 Key 用量排行（共 ${d.keys.length} 个，列前 15 个）】`);
      for (const x of d.keys.slice(0, 15)) {
        const share = k.cost > 0 ? fmtPct(x.cost / k.cost) : "—";
        const delta = x.prevCost !== undefined && x.prevCost !== null ? `，上周期 ${fmtMoney(x.prevCost)}` : "";
        const topM = x.mainModel ? `，主力 ${x.mainModel}(${fmtPct(x.mainModelShare, 0)})` : "";
        lines.push(
          `- ${x.name}：${fmtMoney(x.cost)}（占${share}${delta}）· ${fmtCount(x.calls)}次 · 均价 ${fmtMoney(x.avgCost)} · 命中 ${fmtPct(x.hitRate)} · 失败 ${fmtCount(x.errors)}${x.rejected ? ` · 拦截 ${fmtCount(x.rejected)}` : ""}${topM}`,
        );
      }
    }
    if (d.open?.id) {
      lines.push(`\n【当前展开的 Key 明细：${d.open.name || d.open.id}】`);
      if (Array.isArray(d.open.models) && d.open.models.length) {
        lines.push(
          `- 模型拆解：${d.open.models
            .slice(0, 6)
            .map((m: any) => `${m.name} ${fmtMoney(m.cost)}/${fmtCount(m.calls)}次`)
            .join("；")}`,
        );
      }
      if (Array.isArray(d.open.accounts) && d.open.accounts.length) {
        lines.push(
          `- 使用账号：${d.open.accounts
            .slice(0, 6)
            .map((a: any) => `${a.name} ${fmtMoney(a.cost)}/${fmtCount(a.calls)}次`)
            .join("；")}`,
        );
      }
    }
    const dimRanks = d.rank || {};
    if (Array.isArray(dimRanks.model) && dimRanks.model.length) {
      lines.push(`\n【模型费用前 8】`);
      lines.push(
        dimRanks.model
          .slice(0, 8)
          .map((m: any) => `${m.name} ${fmtMoney(m.cost)}`)
          .join(" · "),
      );
    }
    if (Array.isArray(dimRanks.provider) && dimRanks.provider.length) {
      lines.push(
        `【供应商费用】${dimRanks.provider
          .slice(0, 8)
          .map((p: any) => `${p.name} ${fmtMoney(p.cost)}`)
          .join(" · ")}`,
      );
    }
    suggestions = [
      {
        title: t("解释眼前费用与波动"),
        prompt: t("结合我当前看到的总览数据，说明费用主要烧在谁身上、比上周期为何波动？"),
      },
      {
        title: t("找出效率偏低的地方"),
        prompt: t("看下当前屏幕里的缓存命中率、失败和拦截，有哪些明显可以优化的地方？"),
      },
      { title: t("给高耗 Key 提限额建议"), prompt: t("按当前排名前几的网关 Key 消耗情况，帮我评估预算限额方案。") },
    ];
  } else if (view === "analysis") {
    const metric = d.metric || "cost";
    const rowLabel = dimLabel(d, d.rowDim);
    const colLabel = dimLabel(d, d.colDim);
    lines.push(
      `\n【多维透视配置】`,
      `- 行维度：${rowLabel}（${d.rowDim || "-"}） · 列维度：${colLabel}${d.colDim ? `（${d.colDim}）` : ""} · 指标：${METRIC_NAMES[metric] || metric}（${metric}）`,
    );
    const cols: any[] = Array.isArray(d.columns) ? d.columns : [];
    const rows: any[] = Array.isArray(d.rows) ? d.rows : [];
    if (d.total) {
      lines.push(
        `- 矩阵总计：费用 ${fmtMoney(d.total.cost)} · 请求 ${fmtCount(d.total.calls)} · Token ${fmtCompact(d.total.tokens)} · 命中 ${fmtPct(d.total.hitRate)} · 首字 ${fmtMs(d.total.avgTtft)}`,
      );
    }
    if (cols.length && rows.length) {
      lines.push(`\n【透视矩阵（列：${cols.map((c: any) => c.name).join(" | ")}，共 ${rows.length} 行，列前 16 行）】`);
      for (const r of rows.slice(0, 16)) {
        const rs = r.stat || {};
        const cellsObj = r.cells || {};
        const cellPairs: string[] = [];
        for (const c of cols) {
          const st = cellsObj[c.id];
          if (!st || (!st.calls && !st.cost && !st.rejected)) continue;
          const val = fmtMetric(metric, st[metric]);
          const extra = metric === "cost" && st.calls ? `/${fmtCount(st.calls)}次` : "";
          cellPairs.push(`${c.name}=${val}${extra}`);
        }
        lines.push(
          `- ${r.name} [行合计 ${fmtMoney(rs.cost)}/${fmtCount(rs.calls)}次, 命中${fmtPct(rs.hitRate)}, 失败${fmtCount(rs.errors)}]: ${cellPairs.slice(0, 8).join(", ") || "无调用"}`,
        );
      }
      const colTotals = cols
        .filter((c: any) => c.stat && (c.stat.cost || c.stat.calls))
        .map((c: any) => `${c.name}=${fmtMetric(metric, c.stat[metric])}`);
      if (colTotals.length) {
        lines.push(`- 列合计：${colTotals.join(" · ")}`);
      }
    } else if (rows.length) {
      lines.push(`\n【单维效率排行（共 ${rows.length} 行，列前 20 行）】`);
      for (const r of rows.slice(0, 20)) {
        const s = r.stat || {};
        lines.push(
          `- ${r.name}：费用 ${fmtMoney(s.cost)} · 请求 ${fmtCount(s.calls)} · 均价 ${fmtMoney(s.avgCost)} · 命中 ${fmtPct(s.hitRate)} · 首字 ${fmtMs(s.avgTtft)} · 失败 ${fmtCount(s.errors)}`,
        );
      }
    }
    if (d.cell && typeof d.cell === "object") {
      const c = d.cell;
      lines.push(
        `\n【当前选中的透视格：${c.rowName || c.row}${c.colName ? ` × ${c.colName}` : ""}】`,
        `- 费用 ${fmtMoney(c.cost)} · 请求 ${fmtCount(c.calls)} · Token ${fmtCompact(c.tokens)} · 命中 ${fmtPct(c.hitRate)} · 首字 ${fmtMs(c.avgTtft)} · 失败 ${fmtCount(c.errors)}`,
      );
      if (c.parts?.account?.length) {
        lines.push(
          `- 涉及账号：${c.parts.account
            .slice(0, 6)
            .map((a: any) => `${a.name} ${fmtMoney(a.cost)}/${fmtCount(a.calls)}次`)
            .join("；")}`,
        );
      }
    }
    suggestions = [
      { title: t("解读当前透视分布"), prompt: t("帮我解读我眼前这张多维透视表，哪些组合最烧钱或最异常？") },
      { title: t("对比模型性价比"), prompt: t("结合当前范围下各模型的单次均价、缓存命中和延迟，给出选型优化建议。") },
      { title: t("下钻最异常的格子"), prompt: t("帮我排查当前透视表里最值得关注的异常组合，并用数据解释原因。") },
    ];
  } else if (view === "requests") {
    const mode = d.mode || "sessions";
    let modeLabel: string;
    switch (mode) {
      case "live":
        modeLabel = "实时流量与路由透视";
        break;
      case "records":
        modeLabel = "逐条请求明细";
        break;
      default:
        modeLabel = "高耗会话排行";
    }
    lines.push(`当前子视图：${modeLabel}`);
    if (d.search) lines.push(`搜索词：${d.search}`);
    if (d.kpi) {
      lines.push(
        `- 汇总：费用 ${fmtMoney(d.kpi.cost)} · 请求 ${fmtCount(d.totalRecords ?? d.kpi.calls)} · 会话 ${fmtCount(d.sessionCount)} · 命中 ${fmtPct(d.kpi.hitRate)} · 首字 ${fmtMs(d.kpi.avgTtft)}`,
      );
    }
    if (mode === "live" && d.live) {
      const inF: any[] = d.live.inFlight || [];
      const cds: any[] = d.live.cooldowns || [];
      const routes: any[] = d.live.routes || [];
      lines.push(
        `\n【实时运行态势】进行中 ${inF.length} 条 · 冷却中账号 ${cds.length} 个 · 近期路由样本 ${routes.length} 条`,
      );
      if (inF.length) {
        lines.push(`- 进行中请求：`);
        for (const r of inF.slice(0, 10)) {
          lines.push(
            `  · ${r.keyName || "-"} · ${r.model || "-"} · ${r.provider || ""}/${r.account || ""} · ${r.folder || ""} · 已耗时 ${fmtMs(r.ms)}`,
          );
        }
      }
      if (cds.length) {
        lines.push(
          `- 冷却账号：${cds.map((c: any) => `${c.account}(${c.provider}, 剩${fmtUntil(c.until)}, ${c.reason || ""})`).join("；")}`,
        );
      }
      if (routes.length) {
        lines.push(`- 近期路由样本（前 10 条）：`);
        for (const r of routes.slice(0, 10)) {
          lines.push(
            `  · ${fmtClock(r.t)} ${r.keyName || "-"} · ${r.model || "-"} → ${r.account || "-"} · status=${r.status || "-"} · prompt=${fmtCompact(r.promptTokens)} ${r.folder ? `(${r.folder})` : ""}`,
          );
        }
      }
      suggestions = [
        {
          title: t("诊断当前实时路由"),
          prompt: t("看下我眼前这些实时流量和选号决策，有没有路由倾斜、频繁排队或 Prompt 膨胀？"),
        },
        { title: t("检查冷却中的账号"), prompt: t("解释当前处于冷却状态的账号原因，需要我调整账号组或限流吗？") },
        {
          title: t("拆解最大 Prompt 构成"),
          prompt: t("用 get_live_trace 帮我拆解当前最大 Prompt 的 tools/memory/files 占比与压缩建议。"),
        },
      ];
    } else if (mode === "sessions" && Array.isArray(d.sessions)) {
      lines.push(
        `\n【当前页高耗会话（第 ${d.page || 1}/${d.pages || 1} 页，共 ${d.shownTotal ?? d.sessions.length} 个）】`,
      );
      for (const s of d.sessions.slice(0, 18)) {
        lines.push(
          `- ${String(s.id).slice(0, 12)} | Key=${s.keyName} | ${s.topModel}${s.agent ? `/${s.agent}` : ""}${s.folder ? ` | 目录=${s.folder}` : ""} | ${fmtMoney(s.cost)} · ${fmtCount(s.calls)}轮 · 峰值上下文 ${fmtCompact(s.maxContext)} · 缓存写 ${fmtCompact(s.cacheWrite)} · 命中 ${fmtPct(s.hitRate)}${s.errors ? ` · 失败 ${s.errors}` : ""}`,
        );
      }
      suggestions = [
        {
          title: t("拆解排名前 3 高耗会话"),
          prompt: t("帮我分析眼前排名前 3 的高耗会话为什么烧这么多钱，上下文和缓存能否优化？"),
        },
        { title: t("定位超长上下文来源"), prompt: t("看下当前列表里峰值上下文超长的会话，是否需要压缩或切模型？") },
        { title: t("按项目目录看消耗"), prompt: t("结合会话关联的项目目录，总结哪些工程最消耗额度。") },
      ];
    } else if (Array.isArray(d.records)) {
      lines.push(
        `\n【当前页逐条请求明细（第 ${d.page || 1}/${d.pages || 1} 页，共 ${d.shownTotal ?? d.records.length} 条）】`,
      );
      for (const r of d.records.slice(0, 18)) {
        lines.push(
          `- ${fmtClock(r.t)} | Key=${r.keyName} | ${r.model} | ${r.provider}${r.account ? `/${r.account}` : ""} | ${fmtMoney(r.cost)} · 入${fmtCompact(r.input)}/出${fmtCompact(r.output)}/读${fmtCompact(r.cacheRead)}/写${fmtCompact(r.cacheWrite)} · 首字${fmtMs(r.ttft)}/总${fmtMs(r.ms)} · 状态${r.status || "-"}${r.err ? ` (${String(r.err).slice(0, 60)})` : ""}`,
        );
      }
      suggestions = [
        {
          title: t("分析当前筛选出的请求"),
          prompt: t("结合我当前筛选出的逐条请求明细，找出耗时高、费用高或失败的共同特征。"),
        },
        { title: t("检查缓存写异常"), prompt: t("这些请求里缓存写偏大或命中率低的原因是什么？") },
        { title: t("总结这批调用特征"), prompt: t("帮我总结当前条件下这批请求的调用特征与优化建议。") },
      ];
    }
  } else if (view === "accounts") {
    const accs: any[] = d.accounts || [];
    const tight = accs.filter((a) => (a.quota?.used ?? 0) >= 65 || a.cooldownUntil || a.recentErrors >= 3);
    lines.push(`\n【上游账号总览（共 ${accs.length} 个，压力/预警/报错 ${tight.length} 个）】`);
    for (const a of accs) {
      let stateTag = "";
      if (a.removed) stateTag = "[已移除]";
      else if (a.disabled) stateTag = "[已停用]";
      let qStr: string;
      if (a.quota) {
        qStr = `${a.quota.name}已用${a.quota.used}%${a.quota.resetAt ? `(重置:${a.quota.resetAt})` : ""}`;
      } else if (a.balance !== undefined && a.balance !== null) {
        qStr = `余额:${a.balance}`;
      } else {
        qStr = "无额度窗";
      }
      const cdStr = a.cooldownUntil ? ` · 冷却至${fmtUntil(a.cooldownUntil)}` : "";
      const errStr = a.recentErrors ? ` · 近1h报错${a.recentErrors}` : "";
      const shares =
        Array.isArray(a.keys) && a.keys.length
          ? ` · Key归因: ${a.keys
              .slice(0, 4)
              .map((k: any) => `${k.name}(${fmtPct(k.share, 0)})`)
              .join(",")}`
          : "";
      lines.push(
        `- ${a.alias || a.account}${a.alias && a.account && a.alias !== a.account ? `(${a.account})` : ""} [${a.providerName}${a.plan ? `/${a.plan}` : ""}]${stateTag}：费用 ${fmtMoney(a.cost)} · ${fmtCount(a.calls)}次 · 命中 ${fmtPct(a.hitRate)} · 失败 ${fmtCount(a.errors)} · ${qStr}${cdStr}${errStr}${shares}`,
      );
    }
    if (Array.isArray(d.keyLimits) && d.keyLimits.length) {
      lines.push(`\n【网关 Key 限额与消耗（共 ${d.keyLimits.length} 个）】`);
      for (const kl of d.keyLimits.slice(0, 15)) {
        const lims =
          Array.isArray(kl.limits) && kl.limits.length
            ? kl.limits
                .map((w: any) => `${w.label}:${fmtMoney(w.used)}/${fmtMoney(w.limit)}(${Math.round(w.pct || 0)}%)`)
                .join(",")
            : "未设限额";
        lines.push(
          `- ${kl.name}${kl.disabled ? "[已停用]" : ""}：本时段 ${fmtMoney(kl.cost)}/${fmtCount(kl.calls)}次 · ${lims}`,
        );
      }
    }
    if (Array.isArray(d.idleKeys) && d.idleKeys.length) {
      lines.push(
        `\n【本时段零调用的 Key（${d.idleKeys.length} 个）】${d.idleKeys
          .slice(0, 15)
          .map((x: any) => x.name || x)
          .join("、")}`,
      );
    }
    suggestions = [
      {
        title: t("给快满账号做分流方案"),
        prompt: t("看我眼前这些账号的水位和 Key 归因，帮我给快打满的账号设计分流或窗口限额方案。"),
      },
      { title: t("排查报错/冷却账号"), prompt: t("分析当前有近 1h 报错或冷却中的账号，建议怎么处理？") },
      { title: t("核对限额与闲置 Key"), prompt: t("顺便检查下本时段限额紧张或零调用的网关 Key。") },
    ];
  } else if (view === "anomalies") {
    const cnt = d.counts || {};
    lines.push(
      `\n【失败与重试汇总（当前分类：${d.kind || "problems"}）】`,
      `- 需处理 ${fmtCount(cnt.problems)}（上游失败 ${fmtCount(cnt.error)}，本地拦截 ${fmtCount(cnt.rejected)}），客户端中断 ${fmtCount(cnt.canceled)}，重试 ${fmtCount(cnt.retried)}（救回 ${fmtCount(cnt.retriedOk)}）`,
      `- 总尝试 ${fmtCount(d.requests)} · 尝试失败率 ${fmtPct(d.failureRate)}${d.finalFailureRate !== null && d.finalFailureRate !== undefined ? ` · 最终失败率 ${fmtPct(d.finalFailureRate)}` : ""}`,
    );
    const groups: any[] = (d.groups || []).slice(0, 15);
    if (groups.length) {
      lines.push(`\n【问题归因组（共 ${d.groupTotal || groups.length} 组，列前 ${groups.length} 组）】`);
      for (const g of groups) {
        const accs = (g.accounts?.top || []).map((a: any) => `${a.name}(${a.count})`).join(",");
        const keys = (g.keys?.top || []).map((k: any) => `${k.name}(${k.count})`).join(",");
        lines.push(
          `- [${g.kind}/${g.status || "-"}${g.active ? "/近1h活跃" : ""}] ${g.provider || "-"} · ${fmtCount(g.count)}次 · ${String(g.message || "").slice(0, 100)}${accs ? ` · 账号:${accs}` : ""}${keys ? ` · Key:${keys}` : ""}`,
        );
      }
    }
    if (d.group) {
      const sel = d.group;
      lines.push(
        `\n【当前展开的故障组详情】`,
        `- [${sel.kind}/${sel.status || "-"}] ${sel.provider || "-"} · ${fmtCount(sel.count)}次 · ${String(sel.message || "").slice(0, 160)}`,
      );
      if (sel.samples?.length) {
        lines.push(
          `- 最新样例：\n` +
            sel.samples
              .slice(0, 3)
              .map(
                (s: any) =>
                  `  · ${fmtClock(s.t)} Key=${s.keyName} ${s.model} ${s.provider}/${s.account} (${s.status}) ${String(s.message || "").slice(0, 100)}`,
              )
              .join("\n"),
        );
      }
    }
    if (Array.isArray(d.events) && d.events.length) {
      lines.push(`\n【当前页最近异常事件（前 8 条）】`);
      for (const ev of d.events.slice(0, 8)) {
        lines.push(
          `- ${fmtClock(ev.t)} [${ev.kind}/${ev.status || "-"}] Key=${ev.keyName} · ${ev.model} · ${ev.provider}${ev.account ? `/${ev.account}` : ""} · ${String(ev.message || "").slice(0, 90)}`,
        );
      }
    }
    suggestions = [
      { title: t("归因眼前最严重的报错"), prompt: t("帮我优先定位我眼前这些活跃故障的根因，区分可忽略重试与真故障。") },
      { title: t("给出立刻止血方案"), prompt: t("针对当前影响最大的报错或本地拦截，给出可直接执行的配置修复卡片。") },
      {
        title: t("检查失败集中账号/Key"),
        prompt: t("这些失败主要集中在哪些账号或 Key 上？是否需要停用或调整 Fallback？"),
      },
    ];
  } else {
    suggestions = [
      { title: t("今日全面巡检"), prompt: t("帮我做一次今日全面巡检：费用异常、快满账号和活跃故障。") },
      { title: t("检查实时路由状态"), prompt: t("查看当前实时进行中请求、冷却中账号与近期路由决策。") },
      { title: t("评估高耗 Key 限额"), prompt: t("检查今天消耗最高且未设限额的网关 Key，给出限额建议。") },
    ];
  }

  return {
    view,
    viewName,
    label: pills.join(" · "),
    pills,
    summary: lines.join("\n").slice(0, 7500),
    suggestions,
  };
}
