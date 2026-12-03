// Constants shared by the service and the page. Runs in both Node and the browser, so it must not
// import anything platform-specific.

import { msg } from "./i18n.ts";

/** Default port; must match `magpie.page.service.port` and `magpie.options.port` in package.json and DEFAULT_PORT in page/boot.js. */
export const SERVICE_PORT = 4311;

/** Filterable dimensions; parameter names match magpie's request API where the API supports them. */
export const FILTERS = [
  "callerKey",
  "model",
  "provider",
  "account",
  "agent",
  "effort",
  "access",
  "status",
  "endpoint",
  "stop",
  "session",
] as const;
export type FilterKey = (typeof FILTERS)[number];

/** Filters that magpie's /v1/magpie/usage/requests understands. */
export const API_DIMS = ["callerKey", "model", "provider", "account", "agent"] as const satisfies readonly FilterKey[];
export type ApiDim = (typeof API_DIMS)[number];

/** Dimensions that can split a time series. */
export const SPLITS = API_DIMS;

/** Time-only dimensions available for grouping and pivots in addition to the filters. */
export const TIME_DIMS = ["day", "hour", "hourOfDay", "weekday"] as const;
export type DimensionId = FilterKey | (typeof TIME_DIMS)[number];

export const PERIODS = [
  ["tonight", msg("今晚")],
  ["today", msg("今日")],
  ["24h", msg("24 小时")],
  ["yesterday", msg("昨天")],
  ["7d", msg("7 天")],
  ["30d", msg("30 天")],
  ["all", msg("全部")],
] as const satisfies readonly (readonly [string, string])[];
export type Period = (typeof PERIODS)[number][0];

/** Periods passed to magpie's request API unchanged. */
export const API_PERIODS = ["today", "7d", "30d", "all"] as const satisfies readonly Period[];

/** `range` of a parsed filter: a preset period, the last N hours, or a custom date/time range. */
export type RangeKind = Period | "hours" | "custom";

export const VIEWS = [
  ["overview", msg("总览")],
  ["analysis", msg("多维分析")],
  ["requests", msg("明细与会话")],
  ["accounts", msg("账号与限额")],
  ["anomalies", msg("失败与重试")],
  ["ai", msg("AI 助手")],
] as const satisfies readonly (readonly [string, string])[];
export type ViewId = (typeof VIEWS)[number][0];
export const VIEW_IDS: readonly ViewId[] = VIEWS.map(([id]) => id);

/** Anomaly view tabs. `problems` combines upstream failures and local rejections. */
export const KINDS = ["problems", "error", "rejected", "canceled", "retried"] as const;
export type AnomalyKind = (typeof KINDS)[number];

/** Classification of a single ledger record (see views `kindOf`). */
export type RecordKind = "rejected" | "error" | "canceled" | "retried" | "ok";
export const KIND_LABELS: Record<RecordKind, string> = {
  rejected: msg("本地拦截"),
  error: msg("上游失败"),
  canceled: msg("客户端中断"),
  retried: msg("重试"),
  ok: msg("成功"),
};

export const METRICS = [
  "cost",
  "calls",
  "tokens",
  "errors",
  "rejected",
  "hitRate",
  "avgCost",
  "avgTtft",
  "avgMs",
  "tps",
] as const;
export type Metric = (typeof METRICS)[number];

export const RECORD_SORTS = ["recent", "cost", "ms", "ttft", "cw", "in"] as const;
export type RecordSort = (typeof RECORD_SORTS)[number];

export const SESSION_SORTS = ["cost", "calls", "recent", "maxContext"] as const;
export type SessionSort = (typeof SESSION_SORTS)[number];

export const VISUAL_KINDS = ["kpis", "bar", "donut", "trend", "progress"] as const;
export type VisualKind = (typeof VISUAL_KINDS)[number];

export const VISUAL_TONES = ["default", "ok", "warn", "danger"] as const;
export type VisualTone = (typeof VISUAL_TONES)[number];

/** Gateway-key id used for requests made without a gateway key. */
export const NONE_KEY = "none";

/** Id of the merged "other" row or column in pivots; the NUL prefix cannot collide with real ids. */
export const OTHER = "\u0000other";
