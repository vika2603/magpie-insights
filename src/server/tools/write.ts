// Write tools of the AI assistant. A write tool never changes magpie directly: it validates the
// arguments into whitelisted magpie CLI commands and returns a pending action, which runs only
// after the user confirms it on the page.
import crypto from "node:crypto";
import { currentLang, msg, t } from "../../shared/i18n.ts";
import { loadLookup } from "../lookup.ts";
import { maskKeys } from "../util.ts";
import {
  assertPositional,
  findMagpieBin,
  fmtCmd,
  resolveKey,
  runMagpieCli,
  SAFE_AGENTS,
  SAFE_SETTINGS,
} from "./cli.ts";
import type {
  ActionExecContext,
  ActionExecResult,
  PendingActionPlan,
  PlannedCommands,
  ToolArgs,
  WritePlanContext,
  WriteToolSpec,
} from "./types.ts";
import { toolSchema } from "./types.ts";

/** Positional list arguments; each element is checked like a single positional. */
function positionalList(v: unknown, label: string): string[] {
  return (Array.isArray(v) ? v : []).map((x: unknown) => assertPositional(x, label));
}

const single = (title: string, command: string[]): PlannedCommands => ({ title, commands: [command] });

/** Joins names listed in a card title. */
const joinNames = (names: readonly string[]): string => names.join(currentLang() === "en" ? ", " : "、");

const setKeyLimit: WriteToolSpec = {
  name: "set_key_limit",
  kind: "write",
  label: msg("设置网关 Key 预算限额"),
  schema: toolSchema(
    "set_key_limit",
    "为网关 Key 新增预算/Token 限额、绑定订阅账号额度窗口限额（action=account，到达 --stop-at 百分比自动停用该 Key）、关闭、重置或删除限额。提交后等待用户点击确认执行。",
    {
      type: "object",
      properties: {
        keyId: { type: "string", description: "网关 Key 的 ID 或精确名称" },
        action: {
          type: "string",
          enum: ["add", "account", "off", "reset", "remove"],
          description:
            "add 新增周期限额；account 绑定订阅账号窗口；off 关闭全部；reset 重置计数；remove 删除第 index 条",
        },
        period: { type: "string", description: "action=add 时的周期：day、week、month 或如 7d、24h" },
        cost: { type: "number", description: "美元费用上限（可选）" },
        tokens: { type: "integer", description: "Token 上限（可选）" },
        model: { type: "string", description: "只统计指定模型或通配符如 claude/*（可选）" },
        account: { type: "string", description: "action=account 时的订阅账号，格式 provider/account" },
        window: { type: "string", description: "action=account 时的额度窗口名（如 '7 days'、'5 hours'，可选）" },
        stopAt: {
          type: "integer",
          description: "action=account 时的停止百分比 1~100（如 80 表示账号用到 80% 时停该 Key）",
        },
        index: { type: "integer", description: "action=remove/reset 时的序号（从 1 开始，可选）" },
        reason: { type: "string", description: "简短说明为什么要做这个调整" },
      },
      required: ["keyId", "action", "reason"],
    },
  ),
  async plan(args, { magpie }) {
    const k = await resolveKey(args.keyId, magpie);
    assertPositional(k.id, "keyId");
    const act = args.action;
    if (act === "add") {
      const period = String(args.period || "").trim();
      if (!/^(day|week|month|\d+[dh])$/.test(period)) throw new Error(`不支持的限额周期：${period}`);
      if (!(Number(args.cost) > 0) && !(Number(args.tokens) > 0))
        throw new Error("cost 或 tokens 必须至少指定一个正数");
      const cli = ["gateway-key", "limit", k.id, "add", period];
      if (Number(args.cost) > 0) cli.push("--cost", String(args.cost));
      if (Number(args.tokens) > 0) cli.push("--tokens", String(Math.round(Number(args.tokens))));
      if (args.model) cli.push("--model", assertPositional(args.model, "model"));
      const amount = `${args.cost ? ` $${args.cost}` : ""}${args.tokens ? ` ${args.tokens} tokens` : ""}`;
      return single(t("为 Key「{name}」新增 {period} 限额{amount}", { name: k.name, period, amount }), cli);
    }
    if (act === "account") {
      const acc = assertPositional(args.account, "account");
      if (!acc.includes("/")) throw new Error("account 必填，格式为 provider/account");
      const lookup = await loadLookup(magpie);
      const cli = ["gateway-key", "limit", k.id, "add", "account", "--account", acc];
      if (args.window) cli.push("--window", assertPositional(args.window, "window"));
      if (args.stopAt !== undefined && args.stopAt !== "") {
        const stop = Number(args.stopAt);
        if (!Number.isInteger(stop) || stop < 1 || stop > 100) throw new Error("stopAt 应为 1~100 的整数");
        cli.push("--stop-at", String(stop));
      }
      if (args.model) cli.push("--model", assertPositional(args.model, "model"));
      const account = lookup.formatRef(acc);
      return single(
        args.stopAt
          ? t("将 Key「{name}」绑定账号 {account} 窗口限额（{stopAt}% 停）", {
              name: k.name,
              account,
              stopAt: String(args.stopAt),
            })
          : t("将 Key「{name}」绑定账号 {account} 窗口限额", { name: k.name, account }),
        cli,
      );
    }
    if (act === "off")
      return single(t("关闭 Key「{name}」的全部限额", { name: k.name }), ["gateway-key", "limit", k.id, "off"]);
    if (act === "reset") {
      if (
        args.index !== undefined &&
        args.index !== "" &&
        (!Number.isInteger(Number(args.index)) || Number(args.index) < 1)
      ) {
        throw new Error("index 应为从 1 开始的整数");
      }
      return single(t("重置 Key「{name}」的限额已用计数", { name: k.name }), [
        "gateway-key",
        "limit",
        k.id,
        "reset",
        ...(args.index ? [String(args.index)] : []),
      ]);
    }
    if (act === "remove") {
      if (!Number.isInteger(Number(args.index)) || Number(args.index) < 1)
        throw new Error("删除限额需要提供从 1 开始的 index");
      return single(t("删除 Key「{name}」的第 {index} 条限额", { name: k.name, index: String(args.index) }), [
        "gateway-key",
        "limit",
        k.id,
        "remove",
        String(args.index),
      ]);
    }
    throw new Error(`未知限额操作：${act}`);
  },
};

const setKeyAccounts: WriteToolSpec = {
  name: "set_key_accounts",
  kind: "write",
  label: msg("调整网关 Key 可用账号"),
  schema: toolSchema(
    "set_key_accounts",
    "修改网关 Key 允许使用的上游账号或账号组列表（例如 ['all'] 或 ['@shared-light', 'claude/6 · 12-30']）。提交后等待用户确认执行。",
    {
      type: "object",
      properties: {
        keyId: { type: "string", description: "网关 Key 的 ID 或精确名称" },
        accounts: { type: "array", items: { type: "string" }, description: "账号/账号组列表；传 ['all'] 表示不限制" },
        reason: { type: "string", description: "调整原因" },
      },
      required: ["keyId", "accounts", "reason"],
    },
  ),
  async plan(args, { magpie }) {
    const [k, lookup] = await Promise.all([resolveKey(args.keyId, magpie), loadLookup(magpie)]);
    assertPositional(k.id, "keyId");
    const list = positionalList(args.accounts, "accounts");
    if (!list.length) throw new Error("accounts 不能为空");
    const accounts = joinNames(list.map((x) => lookup.formatRef(x)));
    return single(t("调整 Key「{name}」可用账号为：{accounts}", { name: k.name, accounts }), [
      "gateway-key",
      "accounts",
      k.id,
      ...list,
    ]);
  },
};

const setKeyModels: WriteToolSpec = {
  name: "set_key_models",
  kind: "write",
  label: msg("调整网关 Key 可用模型"),
  schema: toolSchema(
    "set_key_models",
    "修改网关 Key 允许调用的模型列表（例如 ['all']、['none'] 或 ['claude/claude-sonnet-5-5', 'claude/claude-haiku-5-5']）。提交后等待用户确认执行。",
    {
      type: "object",
      properties: {
        keyId: { type: "string", description: "网关 Key 的 ID 或精确名称" },
        models: { type: "array", items: { type: "string" }, description: "模型列表" },
        reason: { type: "string", description: "调整原因" },
      },
      required: ["keyId", "models", "reason"],
    },
  ),
  async plan(args, { magpie }) {
    const k = await resolveKey(args.keyId, magpie);
    assertPositional(k.id, "keyId");
    const list = positionalList(args.models, "models");
    if (!list.length) throw new Error("models 不能为空");
    return single(t("调整 Key「{name}」可用模型为：{models}", { name: k.name, models: list.join(", ") }), [
      "gateway-key",
      "models",
      k.id,
      ...list,
    ]);
  },
};

const setKeyConcurrency: WriteToolSpec = {
  name: "set_key_concurrency",
  kind: "write",
  label: msg("调整网关 Key 并发限制"),
  schema: toolSchema(
    "set_key_concurrency",
    "修改网关 Key 的并发请求上限或并发会话上限（可同时设置两项）。提交后等待用户确认执行。",
    {
      type: "object",
      properties: {
        keyId: { type: "string", description: "网关 Key 的 ID 或精确名称" },
        concurrency: { type: "string", description: "最大同时请求数（正整数）或 'off'（可选）" },
        sessions: { type: "string", description: "最大同时会话数（正整数）或 'off'（可选）" },
        reason: { type: "string", description: "调整原因" },
      },
      required: ["keyId", "reason"],
    },
  ),
  async plan(args, { magpie }) {
    const k = await resolveKey(args.keyId, magpie);
    assertPositional(k.id, "keyId");
    const c = args.concurrency !== undefined && args.concurrency !== "" ? String(args.concurrency).trim() : "";
    const s = args.sessions !== undefined && args.sessions !== "" ? String(args.sessions).trim() : "";
    if (!c && !s) throw new Error("concurrency 或 sessions 必须至少提供一个");
    if (c && c !== "off" && !/^\d+$/.test(c)) throw new Error(`无效并发数：${c}`);
    if (s && s !== "off" && !/^\d+$/.test(s)) throw new Error(`无效会话数：${s}`);
    if (c && s) {
      return {
        title: t("调整 Key「{name}」并发上限为 {concurrency}、并发会话上限为 {sessions}", {
          name: k.name,
          concurrency: c,
          sessions: s,
        }),
        commands: [
          ["gateway-key", "concurrency", k.id, c],
          ["gateway-key", "sessions", k.id, s],
        ],
      };
    }
    if (c)
      return single(t("调整 Key「{name}」并发上限为 {concurrency}", { name: k.name, concurrency: c }), [
        "gateway-key",
        "concurrency",
        k.id,
        c,
      ]);
    return single(t("调整 Key「{name}」并发会话上限为 {sessions}", { name: k.name, sessions: s }), [
      "gateway-key",
      "sessions",
      k.id,
      s,
    ]);
  },
};

const manageGatewayKey: WriteToolSpec = {
  name: "manage_gateway_key",
  kind: "write",
  label: msg("管理网关 Key 权限 / 临时 Key"),
  schema: toolSchema(
    "manage_gateway_key",
    "调整已有网关 Key 的只读权限（access）、额度可见性（quotas）、记忆权限（memory），或签发一个带过期时间的短期临时 Key（issue）。提交后等待用户确认执行。",
    {
      type: "object",
      properties: {
        action: { type: "string", enum: ["access", "quotas", "memory", "issue"], description: "操作类型" },
        keyId: { type: "string", description: "已有网关 Key ID/名称（access/quotas/memory 必填）" },
        value: { type: "string", description: "access 传 read-only|full；quotas/memory 传 on|off" },
        ttl: { type: "string", description: "action=issue 时的有效期（如 1h、24h、7d）" },
        name: { type: "string", description: "action=issue 时的名称（可选）" },
        models: { type: "string", description: "action=issue 时的逗号分隔模型范围（可选）" },
        accounts: { type: "string", description: "action=issue 时的逗号分隔账号范围（可选）" },
        cost: { type: "number", description: "action=issue 时的美元预算上限（可选）" },
        readOnly: { type: "boolean", description: "action=issue 时是否只读（可选）" },
        reason: { type: "string", description: "操作原因" },
      },
      required: ["action", "reason"],
    },
  ),
  async plan(args, { magpie }) {
    const act = args.action;
    if (act === "issue") {
      const ttl = String(args.ttl || "").trim();
      if (!/^\d+[mhd]$/.test(ttl)) throw new Error(`无效有效期 ttl（示例：1h、24h、7d）：${ttl}`);
      const cli = ["gateway-key", "issue", "--ttl", ttl];
      if (args.name) cli.push("--name", assertPositional(args.name, "name"));
      if (args.models) cli.push("--models", assertPositional(args.models, "models"));
      if (args.accounts) cli.push("--accounts", assertPositional(args.accounts, "accounts"));
      if (Number(args.cost) > 0) cli.push("--cost", String(args.cost));
      if (args.readOnly) cli.push("--read-only");
      return single(
        args.name
          ? t("签发短期网关 Key（有效期 {ttl} · {name}）", { ttl, name: String(args.name) })
          : t("签发短期网关 Key（有效期 {ttl}）", { ttl }),
        cli,
      );
    }
    if (act === "access" || act === "quotas" || act === "memory") {
      const k = await resolveKey(args.keyId, magpie);
      assertPositional(k.id, "keyId");
      const val = String(args.value || "").trim();
      const ok = act === "access" ? ["read-only", "full"].includes(val) : ["on", "off"].includes(val);
      if (!ok) throw new Error(`${act} 的值无效：${val}`);
      return single(t("设置 Key「{name}」的 {setting} = {value}", { name: k.name, setting: act, value: val }), [
        "gateway-key",
        act,
        k.id,
        val,
      ]);
    }
    throw new Error(`未知网关 Key 操作：${act}`);
  },
};

const manageAccountGroup: WriteToolSpec = {
  name: "manage_account_group",
  kind: "write",
  label: msg("管理账号组"),
  schema: toolSchema(
    "manage_account_group",
    "新增、更新、重命名或删除 magpie 的命名账号组（供网关 Key 通过 @组名 引用）。提交后等待用户确认执行。",
    {
      type: "object",
      properties: {
        action: { type: "string", enum: ["add", "set", "rename", "remove"] },
        name: { type: "string", description: "账号组名称或 ID" },
        newName: { type: "string", description: "action=rename 时的新名称" },
        accounts: {
          type: "array",
          items: { type: "string" },
          description: "action=add/set 时的成员账号列表（如 provider/account）",
        },
        reason: { type: "string", description: "调整原因" },
      },
      required: ["action", "name", "reason"],
    },
  ),
  async plan(args) {
    const act = args.action;
    const gName = assertPositional(args.name, "name");
    if (act === "add" || act === "set") {
      const list = positionalList(args.accounts, "accounts");
      if (!list.length) throw new Error("账号组成员不能为空");
      const title =
        act === "add" ? t("新增账号组「{name}」", { name: gName }) : t("更新账号组「{name}」", { name: gName });
      return single(title, ["gateway-key", "groups", act, gName, ...list]);
    }
    if (act === "rename") {
      const nn = assertPositional(args.newName, "newName");
      return single(t("重命名账号组「{name}」→「{newName}」", { name: gName, newName: nn }), [
        "gateway-key",
        "groups",
        "rename",
        gName,
        nn,
      ]);
    }
    if (act === "remove")
      return single(t("删除账号组「{name}」", { name: gName }), ["gateway-key", "groups", "remove", gName]);
    throw new Error(`未知账号组操作：${act}`);
  },
};

const manageRoutingGroup: WriteToolSpec = {
  name: "manage_routing_group",
  kind: "write",
  label: msg("管理路由组"),
  schema: toolSchema(
    "manage_routing_group",
    "新增、修改或删除 magpie 路由组（models、routing 策略如 smart/order/rotate/usage/pace/fast/cheap/drain、stays 粘性如 auto/session/turn/off/strict、compact 压缩阈值等）。提交后等待用户确认执行。",
    {
      type: "object",
      properties: {
        action: { type: "string", enum: ["add", "set", "rm"] },
        idOrName: { type: "string", description: "路由组 ID（set/rm）或名称（add）" },
        models: { type: "string", description: "逗号分隔的模型列表，或 set 时可用 += / -= 前缀" },
        routing: {
          type: "string",
          description: "路由策略：smart/order/rotate/usage/pace/weight/free/fast/cheap/drain/expiring/fit",
        },
        stays: { type: "string", description: "会话粘性：auto/session/turn/off/strict" },
        compact: { type: "string", description: "压缩阈值如 200k（可选）" },
        note: { type: "string", description: "备注（可选）" },
        reason: { type: "string", description: "调整原因" },
      },
      required: ["action", "idOrName", "reason"],
    },
  ),
  async plan(args) {
    const act = args.action;
    const id = assertPositional(args.idOrName, "idOrName");
    if (act === "rm") return single(t("删除路由组「{id}」", { id }), ["group", "rm", id]);
    if (act === "add" || act === "set") {
      // Properties are passed as key=value, so a model-supplied value cannot become an option.
      const cli = ["group", act, id];
      if (args.models) {
        const m = String(args.models).trim();
        cli.push(m.startsWith("+=") || m.startsWith("-=") ? `models${m}` : `models=${m}`);
      }
      if (args.routing) cli.push(`routing=${assertPositional(args.routing, "routing")}`);
      if (args.stays) cli.push(`stays=${assertPositional(args.stays, "stays")}`);
      if (args.compact) cli.push(`compact=${assertPositional(args.compact, "compact")}`);
      if (args.note !== undefined) cli.push(`note=${String(args.note).replace(/[\0\r\n]/g, " ")}`);
      if (cli.length <= 3) throw new Error("至少需要指定一项要修改的属性（models/routing/stays/compact/note）");
      return single(act === "add" ? t("创建路由组「{id}」", { id }) : t("修改路由组「{id}」", { id }), cli);
    }
    throw new Error(`未知路由组操作：${act}`);
  },
};

const manageAccount: WriteToolSpec = {
  name: "manage_account",
  kind: "write",
  label: msg("操作订阅账号"),
  schema: toolSchema(
    "manage_account",
    "操作订阅账号：设置别名（alias）、切换 Agent 当前登录账号（switch）、执行 WorkBuddy 签到（checkin）或刷新订阅凭据（refresh）。提交后等待用户确认执行。",
    {
      type: "object",
      properties: {
        action: { type: "string", enum: ["alias", "switch", "checkin", "refresh"] },
        agent: { type: "string", description: "alias/switch 时的渠道，如 claude、codex、agy-cli" },
        email: { type: "string", description: "账号邮箱或别名，switch 时也可传 'next'" },
        alias: { type: "string", description: "action=alias 时的新别名；传 '--clear' 清除别名" },
        reason: { type: "string", description: "操作原因" },
      },
      required: ["action", "reason"],
    },
  ),
  async plan(args) {
    const act = args.action;
    if (act === "checkin" || act === "refresh") {
      return single(act === "checkin" ? t("执行 WorkBuddy 账号签到") : t("刷新订阅账号凭据"), ["accounts", act]);
    }
    if (act === "alias") {
      const ag = assertPositional(args.agent, "agent");
      const em = assertPositional(args.email, "email");
      const alRaw = String(args.alias || "").trim();
      // "--clear" is the only option value accepted here.
      const al = alRaw === "--clear" ? "--clear" : assertPositional(alRaw, "alias");
      const title =
        al === "--clear"
          ? t("清除账号 {email} 的别名", { email: em })
          : t("将账号 {email} 别名设为「{alias}」", { email: em, alias: al });
      return single(title, ["accounts", "alias", ag, em, al]);
    }
    if (act === "switch") {
      const ag = assertPositional(args.agent, "agent");
      const em = assertPositional(args.email, "email");
      return single(t("将 {agent} 切换到账号 {email}", { agent: ag, email: em }), ["accounts", "switch", ag, em]);
    }
    throw new Error(`未知账号操作：${act}`);
  },
};

const setProviderFallback: WriteToolSpec = {
  name: "set_provider_fallback",
  kind: "write",
  label: msg("配置供应商 Fallback"),
  schema: toolSchema(
    "set_provider_fallback",
    "为某个供应商配置额度耗尽或故障时的 Fallback 备选模型列表（magpie provider fallback <id> <provider/model>...）。提交后等待用户确认执行。",
    {
      type: "object",
      properties: {
        providerId: {
          type: "string",
          description: "供应商 ID（请先通过 list_magpie_config(section='providers') 查实）",
        },
        fallbacks: {
          type: "array",
          items: { type: "string" },
          description:
            "备选模型列表，如 ['openrouter/anthropic/claude-sonnet-4']；传 ['none'] 或空语义按 magpie CLI 规则",
        },
        reason: { type: "string", description: "调整原因" },
      },
      required: ["providerId", "fallbacks", "reason"],
    },
  ),
  async plan(args) {
    const pid = assertPositional(args.providerId, "providerId");
    const list = positionalList(args.fallbacks, "fallbacks");
    if (!list.length) throw new Error("providerId 和 fallbacks 不能为空");
    return single(t("设置供应商「{provider}」Fallback 为 {fallbacks}", { provider: pid, fallbacks: joinNames(list) }), [
      "provider",
      "fallback",
      pid,
      ...list,
    ]);
  },
};

const setAgentModel: WriteToolSpec = {
  name: "set_agent_model",
  kind: "write",
  label: msg("调整本机 Agent 模型配置"),
  schema: toolSchema(
    "set_agent_model",
    "修改本机已接入 Agent（claude、codex、opencode、pi 等）的模型或单个字段（如 effort）。提交后等待用户确认执行。",
    {
      type: "object",
      properties: {
        agent: { type: "string", description: "Agent 名称，如 claude、codex" },
        model: { type: "string", description: "目标模型（provider/model 或 group/id），与 field 二选一" },
        field: { type: "string", description: "字段名（如 effort、haiku），需配合 value" },
        value: { type: "string", description: "字段值（如 medium、high、default）" },
        reason: { type: "string", description: "调整原因" },
      },
      required: ["agent", "reason"],
    },
  ),
  async plan(args) {
    const ag = String(args.agent || "")
      .trim()
      .toLowerCase();
    if (!SAFE_AGENTS.has(ag)) throw new Error(`不支持的 Agent：${ag}`);
    if (args.field && args.value !== undefined) {
      return single(
        t("设置 {agent} 的 {field} = {value}", { agent: ag, field: String(args.field), value: String(args.value) }),
        [ag, assertPositional(args.field, "field"), assertPositional(args.value, "value")],
      );
    }
    if (args.model)
      return single(t("将 {agent} 的模型切换为 {model}", { agent: ag, model: String(args.model) }), [
        ag,
        assertPositional(args.model, "model"),
      ]);
    throw new Error("需要提供 model，或 field + value");
  },
};

const setMagpieSetting: WriteToolSpec = {
  name: "set_magpie_setting",
  kind: "write",
  label: msg("修改 magpie 设置 / 同步目录"),
  schema: toolSchema(
    "set_magpie_setting",
    "修改 magpie 的通用非敏感设置（如 usageAlert、balanceAlert、resetReminder、currency、dayStart、theme、lang），或执行 sync 刷新模型目录。提交后等待用户确认执行。",
    {
      type: "object",
      properties: {
        action: { type: "string", enum: ["set", "sync"], description: "set 修改设置项，sync 刷新模型目录" },
        key: { type: "string", description: "设置项名（action=set 时必填）" },
        value: { type: "string", description: "设置值（action=set 时必填）" },
        reason: { type: "string", description: "调整原因" },
      },
      required: ["action", "reason"],
    },
  ),
  async plan(args) {
    if (args.action === "sync") return single(t("刷新 magpie 模型目录（sync）"), ["sync"]);
    if (args.action === "set") {
      const k = String(args.key || "").trim();
      if (!SAFE_SETTINGS.has(k)) throw new Error(`设置项「${k}」不在安全白名单内`);
      if (args.value === undefined || args.value === "") throw new Error("缺少设置值 value");
      return single(t("修改 magpie 设置 {key} = {value}", { key: k, value: String(args.value) }), [
        "settings",
        "set",
        k,
        assertPositional(args.value, "value"),
      ]);
    }
    throw new Error(`未知设置操作：${args.action}`);
  },
};

/** In the order of the schemas sent to the model. */
export const WRITE_TOOL_SPECS: readonly WriteToolSpec[] = [
  setKeyLimit,
  setKeyAccounts,
  setKeyModels,
  setKeyConcurrency,
  manageGatewayKey,
  manageAccountGroup,
  manageRoutingGroup,
  manageAccount,
  setProviderFallback,
  setAgentModel,
  setMagpieSetting,
];

const WRITE_BY_NAME = new Map(WRITE_TOOL_SPECS.map((s) => [s.name, s]));

/** Validates a write tool call into a pending action for the user to confirm; nothing runs yet. */
export async function planWriteAction(
  name: string,
  args: ToolArgs = {},
  ctx: WritePlanContext,
): Promise<PendingActionPlan> {
  const spec = WRITE_BY_NAME.get(name);
  if (!spec) throw new Error(`未知写操作工具：${name}`);
  const { title, commands } = await spec.plan(args, ctx);
  return {
    actionId: crypto.randomBytes(4).toString("hex"),
    tool: name,
    title: title || t(spec.label),
    reason: String(args.reason || "").trim(),
    cliArgs: commands[0],
    cliCommands: commands,
    commandPreview: commands.map(fmtCmd).join(" && "),
    status: "pending",
    output: "",
  };
}

/**
 * Runs a confirmed action's commands in order, stopping at the first failure, then clears magpie's
 * response cache so the page shows the change. CLI output is masked before it reaches the page.
 */
export async function executePendingAction(
  action: Pick<PendingActionPlan, "cliArgs" | "cliCommands">,
  { magpie, bin = findMagpieBin() }: ActionExecContext,
): Promise<ActionExecResult> {
  const commands =
    Array.isArray(action.cliCommands) && action.cliCommands.length ? action.cliCommands : [action.cliArgs];
  const outputs: string[] = [];
  for (const cmd of commands) {
    const res = await runMagpieCli(cmd, { bin });
    if (!res.ok) {
      if (outputs.length) magpie.clear?.();
      return {
        ok: false,
        output: maskKeys(outputs.join("\n")),
        error: maskKeys(res.stderr) || t("执行失败"),
      };
    }
    if (res.stdout) outputs.push(maskKeys(res.stdout));
  }
  magpie.clear?.();
  return {
    ok: true,
    output: outputs.join("\n") || t("已生效"),
    error: "",
  };
}
