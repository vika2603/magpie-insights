// The render_chart tool: the model describes a chart as plain data, which is validated and
// normalized here. No HTML or script from the model ever reaches the page.

import type { VisualKind, VisualTone } from "../../shared/constants.ts";
import { VISUAL_KINDS, VISUAL_TONES } from "../../shared/constants.ts";
import { msg } from "../../shared/i18n.ts";
import type { VisualDataPoint, VisualPayload } from "../../shared/types.ts";
import type { ChartToolSpec, ToolArgs } from "./types.ts";
import { toolSchema } from "./types.ts";

const isKind = (v: string): v is VisualKind => (VISUAL_KINDS as readonly string[]).includes(v);
const isTone = (v: unknown): v is VisualTone =>
  typeof v === "string" && (VISUAL_TONES as readonly string[]).includes(v);

const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object";

/** A finite number clamped into [min, max], or null when missing or not numeric. */
function numberIn(v: unknown, min = -Infinity, max = Infinity): number | null {
  if (v === undefined || v === null || !Number.isFinite(Number(v))) return null;
  return Math.max(min, Math.min(max, Number(v)));
}

function chartItem(x: unknown): VisualDataPoint | null {
  const o = isRecord(x) ? x : {};
  const label = String(o.label ?? "")
    .trim()
    .slice(0, 60);
  if (!label) return null;
  return {
    label,
    value: numberIn(o.value),
    pct: numberIn(o.pct, 0, 100),
    elapsedPct: numberIn(o.elapsedPct, 0, 100),
    valueText: String(o.valueText ?? "")
      .trim()
      .slice(0, 40),
    sub: String(o.sub ?? "")
      .trim()
      .slice(0, 80),
    tone: isTone(o.tone) ? o.tone : "default",
  };
}

/** Validates and normalizes a chart from the model; throws with a readable message when invalid. */
export function buildChartView(args: ToolArgs = {}): VisualPayload {
  const kind = String(args.kind || "").trim();
  if (!isKind(kind)) throw new Error(`不支持的图表类型：${kind}`);
  const title = String(args.title || "")
    .trim()
    .slice(0, 80);
  if (!title) throw new Error("图表缺少 title");
  const subtitle = String(args.subtitle || "")
    .trim()
    .slice(0, 140);
  const unit = String(args.unit || "")
    .trim()
    .slice(0, 16);
  const rawItems: unknown[] = Array.isArray(args.items) ? args.items : [];
  const items = rawItems
    .slice(0, 16)
    .map(chartItem)
    .filter((x): x is VisualDataPoint => x !== null);
  if (!items.length) throw new Error("图表 items 不能为空");
  return { role: "visual", kind, title, subtitle, unit, items };
}

export const CHART_TOOL: ChartToolSpec = {
  name: "render_chart",
  kind: "chart",
  label: msg("绘制数据图表"),
  schema: toolSchema(
    "render_chart",
    "绘制清晰的数据图表并嵌入回复中，让排行、占比、趋势、额度消耗和核心指标一目了然。支持 5 种形态：kpis（核心指标组）、bar（横向排行条形图）、donut（占比环形图）、trend（时间序列柱图）、progress（账号额度/预算进度条）。仅传入工具查到的真实数据；若用户明确要求纯文本或指定格式，则遵守用户要求，否则默认积极用图表替代大段数字罗列。",
    {
      type: "object",
      properties: {
        kind: { type: "string", enum: [...VISUAL_KINDS], description: "图表类型" },
        title: { type: "string", description: "图表标题（简短明确）" },
        subtitle: { type: "string", description: "可选副标题或时间范围说明" },
        unit: {
          type: "string",
          description: "数值单位，如 usd（自动显示 $）、tokens（自动缩写 K/M）、pct（%）、count（次）、ms",
        },
        items: {
          type: "array",
          description:
            "数据项列表（最多 12 条）。kpis 用 label/valueText/sub/tone；bar/donut/trend 用 label/value/valueText/sub/tone；progress 用 label/pct(0-100)/elapsedPct(可选)/valueText/sub/tone",
          items: {
            type: "object",
            properties: {
              label: { type: "string", description: "名称（账号优先写别名如 5 · 12-30，Key 写名称）" },
              value: { type: "number", description: "数值（bar/donut/trend 必填）" },
              pct: { type: "number", description: "已用百分比 0~100（progress 必填）" },
              elapsedPct: { type: "number", description: "时间进度百分比 0~100（progress 可选，用于画参考竖线）" },
              valueText: {
                type: "string",
                description: "直接显示的格式化值（如 '$436.90'、'84%'，kpis 必填，其他类型可选覆盖默认格式）",
              },
              sub: { type: "string", description: "简短补充说明（如 '较昨 +1190%'、'剩余 16% · 3.4 天后重置'）" },
              tone: { type: "string", enum: [...VISUAL_TONES], description: "状态强调色（可选）" },
            },
            required: ["label"],
          },
        },
      },
      required: ["kind", "title", "items"],
    },
  ),
  build: buildChartView,
  summarize: (result) => `${result.kind} · ${result.title}`,
};
