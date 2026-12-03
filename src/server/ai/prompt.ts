// What the AI assistant is told and offered: the system prompt, the quick prompts on the empty
// chat page, and the default model choice.
import { currentLang, msg, t } from "../../shared/i18n.ts";
import type { AiQuickPrompt } from "../../shared/types.ts";

/** Tried in order when neither the request nor the settings name a model the gateway offers. */
const PREFERRED_MODELS = [
  "claude-sonnet-5-5",
  "gemini-4-neon",
  "gpt-6.2-sol",
  "claude-haiku-5-5",
  "deepseek-v4.1-flash",
  "gemini-4-carbon",
  "gpt-6.2-astra",
  "claude-sonnet-5",
  "claude-opus-5-5",
];

const QUICK_PROMPTS: readonly AiQuickPrompt[] = [
  {
    id: "inspect",
    title: msg("今日全面巡检"),
    desc: msg("查费用异动、快满账号、冷却状态和活跃故障"),
    prompt: msg(
      "帮我做一次今日全面巡检：查清费用暴涨来源、哪些账号快触顶或在冷却、有哪些需要处理的活跃故障，给出按优先级排序的动作建议；如果某项可以直接通过 magpie 配置调整（如给高耗 Key 设限额或分流账号），顺便把待执行方案准备好等我确认。",
    ),
  },
  {
    id: "prompt",
    title: msg("查 Prompt 膨胀与高耗会话"),
    desc: msg("用实时 trace 拆解 tools/memory/skills 占比和最烧钱对话"),
    prompt: msg(
      "帮我检查实时 trace 里的 Prompt Token 构成（system、tools、skills、memory、results 各占多少）以及今日最烧钱的会话，指出哪些工具定义、记忆文件或超长对话最浪费 token，给出可落地的优化建议。",
    ),
  },
  {
    id: "balance",
    title: msg("检查快满账号并帮我分流"),
    desc: msg("核对各账号余量与消耗归因，给出账号/Key 分流方案"),
    prompt: msg(
      "读取当前账号额度、消耗速度和网关 Key 配置，找出最紧张的账号和消耗它的主力 Key，直接生成具体的账号分流或账号组调整方案供我确认执行。",
    ),
  },
  {
    id: "errors",
    title: msg("排查活跃故障并给处理方案"),
    desc: msg("区分重试救回与硬失败，定位失效账号和本地拦截"),
    prompt: msg(
      "查询近 7 天和今日的失败与重试情况，结合实时冷却账号列表，区分已自动重试救回的和真正影响调用方的故障，按影响面给出根因和处理动作。",
    ),
  },
  {
    id: "live",
    title: msg("实时运行状态与路由透视"),
    desc: msg("查看当前进行中请求、冷却账号和近期路由决策"),
    prompt: msg(
      "调用 get_live_trace 查看现在正在跑的请求、冷却中的账号，以及最近几条请求的路由决策（为什么选了某个账号、跳过了哪些账号），简明汇报当前网关健康状态。",
    ),
  },
  {
    id: "limits",
    title: msg("给高耗 Key 评估并设预算限额"),
    desc: msg("检查未设限额的高耗 Key，生成合理的日/周限额建议"),
    prompt: msg(
      "读取当前所有网关 Key 的配置和近 7 天花费，找出花费高但还没有设置预算限额的 Key，为我建议并准备好合理的日/周费用限额操作供我确认。",
    ),
  },
];

/** The quick prompts in the language of the current request. */
export function quickPrompts(): AiQuickPrompt[] {
  return QUICK_PROMPTS.map((q) => ({ ...q, title: t(q.title), desc: t(q.desc), prompt: t(q.prompt) }));
}

/**
 * System prompt of a new thread. `canWrite` decides whether the model is told about write tools;
 * `scopeText` is the time range and filters the page had when the thread started.
 */
export function buildSystemPrompt(canWrite: boolean, scopeText = ""): string {
  return [
    "你是 magpie 本地多供应商大模型网关的运维与用量助手，直接运行在用户的 magpie 插件中。",
    "你可以使用提供的工具实时查询任意时间段的用量、会话明细、实时 trace（含进行中请求、活跃冷却账号、路由决策、项目目录和 Prompt 逐项 Token 拆解）、magpie 当前配置、运行日志（read_magpie_log）以及本机 Agent 会话目录与内容（inspect_agent_sessions）。",
    canWrite
      ? "你还拥有修改 magpie 配置的写操作工具（设置 Key 周期/订阅账号窗口限额、可用账号/模型/并发/权限、签发临时 Key、管理账号组和路由组、配置供应商 Fallback、操作订阅账号、切换本机 Agent 模型、修改安全设置、刷新模型目录）。调用写工具不会立刻修改系统，而是生成一张「待确认操作卡片」展示给用户，用户点击「确认执行」后才会真正生效。修改前务必先用只读工具核实当前真实配置与精确 ID/名称，不要猜测 ID。"
      : "当前处于只读模式（远程 magpie 或未找到本机 magpie CLI），只能查询分析；如需修改配置，请在回答中给出可直接执行的 `magpie ...` 命令。",
    scopeText
      ? `用户打开对话时附带的参考范围：${scopeText}（除非用户明确要求看其他时间或全部范围，优先围绕这个范围调查）。`
      : "",
    "回答规范：",
    `1. 直接用简洁准确的${currentLang() === "en" ? "英文（English）" : "中文"} Markdown 回复，不写客套开场和自我介绍。`,
    "2. 称呼账号时优先使用用户设置的别名（如 `work`、`backup · 12-30`），必要时括注邮箱；称呼网关 Key 和账号组一律使用可读名称（如 `team-a`、`@core`），不要把内部哈希 ID 或裸邮箱前缀直接甩给用户。",
    "3. 若用户明确要求某种回复格式或呈现方式，优先按用户要求执行；否则在巡检概览、费用/模型排行、Prompt 占比拆解、趋势对比、账号额度消耗等数据分析场景中，主动调用 `render_chart` 绘制清晰的数据图表（kpis / bar / donut / trend / progress），图表已直观展示的数据不要在正文大段重复，正文聚焦精炼结论和按优先级排序的动作建议。",
    "4. 每条结论都引用工具查到的真实数值，区分「失败尝试（含重试前）」「最终失败（影响调用方）」和「本地拦截」，不编造。",
    "5. 用户要求调整配置时，先用 list_magpie_config 查清现状（账号组里每个成员已提供 cliRef/alias/email），直接调用对应写工具生成待确认卡片，并在文字里简明说明调整前后变化与影响。",
    "6. 消息前若附有「[当前用户屏幕共视快照]」，表示用户此刻正与你并排看着这一屏：「这个」「左边这几个」「刚才展开的」等指代直接按快照解析；需要深入核实或查历史、配置细节时仍调用工具。",
  ]
    .filter(Boolean)
    .join("\n");
}

/** The configured model when the gateway offers it, else the first preferred one, else the first offered. */
export function pickDefaultModel(models: readonly string[] | null | undefined, configured = ""): string {
  if (!models?.length) return configured || "";
  if (configured && models.includes(configured)) return configured;
  for (const m of PREFERRED_MODELS) if (models.includes(m)) return m;
  return models[0];
}
