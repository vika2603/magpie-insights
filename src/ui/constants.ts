import { msg } from "../shared/i18n";

export const PERIODS: readonly [string, string][] = [
  ["tonight", msg("今晚")],
  ["today", msg("今日")],
  ["24h", msg("24 小时")],
  ["yesterday", msg("昨天")],
  ["7d", msg("7 天")],
  ["30d", msg("30 天")],
  ["all", msg("全部")],
];

export const VIEWS: readonly [string, string][] = [
  ["overview", msg("总览")],
  ["analysis", msg("多维分析")],
  ["requests", msg("明细与会话")],
  ["accounts", msg("账号与限额")],
  ["anomalies", msg("失败与重试")],
  ["ai", msg("AI 助手")],
];

export const KINDS: Record<string, string> = {
  rejected: msg("本地拦截"),
  error: msg("上游失败"),
  canceled: msg("客户端中断"),
  retried: msg("重试"),
  ok: msg("成功"),
};

export const FILTERS = [
  "callerKey",
  "model",
  "provider",
  "agent",
  "account",
  "effort",
  "access",
  "status",
  "endpoint",
  "stop",
  "session",
] as const;

export type FilterKey = (typeof FILTERS)[number];

export const VIEW_FILTERS: Record<string, { pick: string[]; more: string[] }> = {
  overview: {
    pick: ["callerKey", "model", "provider", "agent"],
    more: ["account", "effort", "access", "status", "endpoint", "stop"],
  },
  analysis: {
    pick: ["callerKey", "model", "provider", "agent"],
    more: ["account", "effort", "access", "status", "endpoint", "stop"],
  },
  requests: {
    pick: ["callerKey", "model", "provider", "agent"],
    more: ["account", "status", "stop", "effort", "access", "endpoint"],
  },
  accounts: {
    pick: ["callerKey", "provider"],
    more: [],
  },
  anomalies: {
    pick: ["callerKey", "model", "provider", "status"],
    more: ["agent", "account", "endpoint", "stop", "effort", "access"],
  },
};

export const DIM_NAMES: Record<string, string> = {
  callerKey: msg("网关 Key"),
  model: msg("模型"),
  provider: msg("供应商"),
  account: msg("上游账号"),
  agent: msg("Agent"),
  effort: msg("推理强度"),
  access: msg("接入方式"),
  status: msg("状态码"),
  endpoint: msg("接口"),
  stop: msg("结束原因"),
  session: msg("会话"),
};

export const METRICS: readonly [string, string][] = [
  ["cost", msg("估算费用")],
  ["calls", msg("请求")],
  ["tokens", msg("总 Token")],
  ["avgCost", msg("单次均价")],
  ["hitRate", msg("缓存命中率")],
  ["errors", msg("失败")],
  ["rejected", msg("本地拦截")],
  ["avgTtft", msg("首字延迟")],
  ["avgMs", msg("平均耗时")],
  ["tps", msg("输出速度")],
];

export const PRESETS: readonly [string, string, string][] = [
  ["callerKey", "model", msg("Key × 模型")],
  ["model", "day", msg("模型 × 日期")],
  ["account", "callerKey", msg("账号 × Key")],
  ["agent", "provider", msg("Agent × 供应商")],
  ["model", "hourOfDay", msg("模型 × 时段")],
  ["callerKey", "weekday", msg("Key × 星期")],
];

export const TREND_DIMS: readonly [string, string][] = [
  ["callerKey", msg("Key")],
  ["model", msg("模型")],
  ["provider", msg("供应商")],
  ["account", msg("账号")],
  ["agent", msg("Agent")],
];

export const RECORD_SORTS: readonly [string, string][] = [
  ["recent", msg("最新")],
  ["cost", msg("最贵")],
  ["ms", msg("最慢")],
  ["ttft", msg("首字最慢")],
  ["cw", msg("缓存写最大")],
  ["in", msg("输入最大")],
];

export const SESSION_SORTS: readonly [string, string][] = [
  ["cost", msg("按费用")],
  ["calls", msg("按轮次")],
  ["maxContext", msg("按峰值上下文")],
  ["recent", msg("按最近活跃")],
];

export const ACCT_STATES: readonly [string, string][] = [
  ["all", msg("全部账号")],
  ["alert", msg("预警或报错")],
  ["cooldown", msg("冷却中")],
  ["inactive", msg("已停用/移除")],
];

export const ADDITIVE = ["cost", "calls", "tokens", "errors", "rejected"];
export const MONO_DIMS = ["model", "endpoint", "status"];

export const EFFICIENCY: readonly [string, string][] = [
  ["cost", msg("估算费用")],
  ["calls", msg("请求")],
  ["avgCost", msg("单次均价")],
  ["tokens", msg("总 Token")],
  ["hitRate", msg("缓存命中")],
  ["readWrite", msg("缓存读/写比")],
  ["avgOutput", msg("平均单次输出")],
  ["avgTtft", msg("首字延迟")],
  ["tps", msg("输出速度")],
  ["errors", msg("失败尝试")],
];

export const PROMPT_PART_COLORS: Record<string, string> = {
  chat: "var(--s1)",
  files: "var(--s2)",
  results: "var(--s4)",
  tools: "var(--s7)",
  system: "var(--s3)",
  memory: "var(--s5)",
  skills: "var(--s6)",
};

export const KIND_SLOT: Record<string, number> = {
  error: 7,
  rejected: 3,
  canceled: -1,
  retried: 0,
};

export const KIND_NOTE: Record<string, string> = {
  problems: msg("上游失败和本地拦截；客户端中断多为调用方主动停止，单独列出"),
  error: msg("上游返回错误（按单次尝试计）"),
  rejected: msg("网关本地校验或限流拦截的请求，不计入用量和费用"),
  canceled: msg("调用方提前断开（499）或连接中断"),
  retried: msg("magpie 换账号或供应商重试过的请求，按最终结果归并"),
};

export const INITIAL_PROBLEMS = 15;
export const OTHER = "\u0000other";

export const TOKENS = [
  "bg",
  "card",
  "fg",
  "fg-2",
  "muted",
  "faint",
  "line",
  "accent",
  "accent-soft",
  "accent-fg",
  "green",
  "red",
  "amber",
  "font",
  "code",
];

export const PAGE_PARAMS = ["theme", "tk", "bc", "view", "m", "nf", "lang"];
export const RANGE_PARAMS = ["period", "from", "to", "fromAt", "toAt", "hours"];
