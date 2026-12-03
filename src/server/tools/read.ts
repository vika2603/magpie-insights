// Read-only tools of the AI assistant: ledger statistics, costly sessions, magpie's live trace,
// magpie's configuration, its log and local agent sessions. Results are compact JSON for the model;
// everything taken from magpie CLI output is passed through maskKeys.

import { msg } from "../../shared/i18n.ts";
import { loadLookup } from "../lookup.ts";
import { windowOf } from "../stats.ts";
import { activeCooldowns, maskKeys, pctNum, round } from "../util.ts";
import type { ViewContext } from "../views/index.ts";
import { accounts, anomalies, overview, parseFilter, requestsView } from "../views/index.ts";
import { resolveKey, runMagpieCli, SAFE_SETTINGS } from "./cli.ts";
import type { ReadToolSpec, ToolArgs, ToolContext, ToolError } from "./types.ts";
import { toolSchema } from "./types.ts";

/** Infers the result type of a spec from `execute` so `summarize` is checked against it. */
const defineReadTool = <R>(spec: ReadToolSpec<R>): ReadToolSpec<R> => spec;

/**
 * Converts the tool's `period` (a preset, `last:<n>h` or `from..to`) and filters to the page's
 * query string, so the views parse them exactly as they parse the page's filters.
 */
function makeQueryParams(args: ToolArgs = {}): URLSearchParams {
  const q = new URLSearchParams();
  const period = String(args.period || "today").trim();
  const lastHours = period.match(/^last:(\d+)h$/);
  if (period.includes("..")) {
    const [from, to] = period.split("..");
    q.set("period", "custom");
    q.set("from", from);
    q.set("to", to);
  } else if (lastHours) {
    q.set("period", "hours");
    q.set("hours", lastHours[1]);
  } else {
    q.set("period", period);
  }
  for (const k of ["callerKey", "model", "provider", "account", "agent", "status", "session"]) {
    if (args[k]) q.set(k, String(args[k]));
  }
  return q;
}

/** View context for the tool's filters; `callerKey` may be given as a key name. */
async function viewContext(args: ToolArgs, { magpie, ledger }: ToolContext): Promise<ViewContext> {
  const resolved = { ...args };
  if (resolved.callerKey) resolved.callerKey = (await resolveKey(resolved.callerKey, magpie, ledger)).id;
  const { api, ui } = parseFilter(makeQueryParams(resolved));
  return { magpie, ledger, api, ui, win: windowOf(ui) };
}

/** Parses JSON output of the magpie CLI; falls back to truncated text. */
function cliJson(out: string): { data: unknown } | { text: string } {
  try {
    return { data: JSON.parse(out) };
  } catch {
    return { text: out.slice(0, 12000) };
  }
}

const queryUsage = defineReadTool({
  name: "query_usage",
  kind: "read",
  label: msg("查询用量与故障统计"),
  schema: toolSchema(
    "query_usage",
    "查询 magpie 任意时间范围和筛选条件下的用量汇总、环比变化、Top 网关 Key、Top 模型、供应商和故障分组。",
    {
      type: "object",
      properties: {
        period: {
          type: "string",
          description: "时间范围：today、yesterday、24h、7d、30d、all、tonight，或自定义如 2026-12-01..2026-12-03",
        },
        callerKey: { type: "string", description: "按网关 Key ID 或名称筛选（可选）" },
        model: { type: "string", description: "按模型名筛选（可选）" },
        provider: { type: "string", description: "按供应商 ID 筛选（可选）" },
        account: { type: "string", description: "按上游账号筛选，格式 provider/email（可选）" },
        agent: { type: "string", description: "按 Agent ID 筛选（可选）" },
        status: { type: "string", description: "按 HTTP 状态码筛选（可选）" },
      },
    },
  ),
  async execute(args, toolCtx) {
    const ctx = await viewContext(args, toolCtx);
    const [ov, an, lookup] = await Promise.all([
      overview(ctx),
      anomalies(ctx, { kind: "problems" }),
      loadLookup(toolCtx.magpie),
    ]);
    const k = ov.kpi;
    const n = ov.counts;
    return {
      scope: ctx.ui,
      kpi: {
        costUsd: round(k.cost, 2),
        requests: n ? n.calls : k.calls,
        finalErrors: n ? n.errors : null,
        attemptErrors: k.errors,
        canceled: n ? n.canceled : k.canceled,
        retried: n ? n.retried : an.counts.retried,
        retriedOk: an.counts.retriedOk,
        rejected: k.rejected,
        hitRatePct: pctNum(k.hitRate),
        avgCostUsd: round(k.avgCost, 4),
        avgTtftMs: round(k.avgTtft, 0),
        tps: round(k.tps, 1),
        promptOverheadPct: pctNum(k.overheadShare),
      },
      compare: ov.compare
        ? {
            label: ov.compare.label,
            prevCostUsd: round(ov.compare.kpi.cost, 2),
            prevCalls: ov.compare.kpi.calls,
            prevHitRatePct: pctNum(ov.compare.kpi.hitRate),
          }
        : null,
      alerts: (ov.alerts || []).map((a) => a.text),
      bigCacheWrite: ov.bigWrite,
      topKeys: ov.keys.slice(0, 12).map((x) => ({
        id: x.id,
        name: x.name,
        costUsd: round(x.cost, 2),
        prevCostUsd: round(x.prevCost, 2),
        calls: x.calls,
        avgCostUsd: round(x.avgCost, 4),
        hitRatePct: pctNum(x.hitRate),
        attemptErrors: x.errors,
        rejected: x.rejected,
        topModel: x.topModel?.model || null,
      })),
      topModels: ov.models
        .filter((x) => x.calls > 0)
        .slice(0, 12)
        .map((x) => ({
          model: x.name,
          costUsd: round(x.cost, 2),
          prevCostUsd: round(x.prevCost, 2),
          calls: x.calls,
          avgCostUsd: round(x.avgCost, 4),
          hitRatePct: pctNum(x.hitRate),
          attemptErrors: x.errors,
        })),
      topProblems: an.groups.slice(0, 8).map((g) => ({
        kind: g.kind,
        status: g.status,
        provider: g.provider,
        message: g.message.slice(0, 140),
        count: g.count,
        active1h: g.active,
        accounts: g.accounts.top.map((a) => `${lookup.labelFor(g.provider, a.name)}(${a.count})`),
        keys: g.keys.top.map((k2) => `${k2.name}(${k2.count})`),
      })),
    };
  },
  summarize: (res) =>
    `$${res.kpi?.costUsd ?? 0} · ${res.kpi?.requests ?? 0} 次请求 · 最终失败 ${res.kpi?.finalErrors ?? 0}`,
});

const inspectSessions = defineReadTool({
  name: "inspect_sessions",
  kind: "read",
  label: msg("检查会话与请求明细"),
  schema: toolSchema(
    "inspect_sessions",
    "查看高耗会话排行，或按会话 ID 查看单次对话的逐条请求明细（模型、账号、上下文大小、缓存命中、耗时、报错）。",
    {
      type: "object",
      properties: {
        period: { type: "string", description: "时间范围，默认 today" },
        session: { type: "string", description: "指定会话 ID 时返回该会话的逐条请求；留空返回高耗会话排行" },
        callerKey: { type: "string", description: "按网关 Key ID 或名称筛选（可选）" },
        sort: { type: "string", enum: ["cost", "calls", "maxContext", "recent"], description: "排序方式，默认 cost" },
        limit: { type: "integer", description: "返回条数上限（默认 10，最多 25）" },
      },
    },
  ),
  async execute(args, toolCtx) {
    const ctx = await viewContext(args, toolCtx);
    const lim = Math.min(25, Math.max(1, Number(args.limit) || 10));
    if (ctx.ui.session) {
      const session = ctx.ui.session;
      const [r, lookup] = await Promise.all([
        requestsView(ctx, { mode: "records", sort: "recent" }),
        loadLookup(toolCtx.magpie),
      ]);
      const records = r.mode === "records" ? r.records : [];
      return {
        session,
        kpi: {
          costUsd: round(r.kpi.cost, 2),
          calls: r.kpi.calls,
          hitRatePct: pctNum(r.kpi.hitRate),
          promptOverheadPct: pctNum(r.kpi.overheadShare),
        },
        records: records.slice(0, lim).map((x) => ({
          t: x.t,
          status: x.status,
          key: x.keyName,
          model: x.model,
          account: x.account ? lookup.labelFor(x.provider, x.account) : "",
          in: x.in,
          out: x.out,
          cr: x.cr,
          cw: x.cw,
          costUsd: round(x.cost, 4),
          ms: x.ms,
          stop: x.stop,
          err: x.message || undefined,
        })),
      };
    }
    const s = await requestsView(ctx, { mode: "sessions", sort: String(args.sort || "cost") });
    const sessions = s.mode === "sessions" ? s.sessions : [];
    return {
      totalSessions: s.sessionCount,
      noSessionCalls: s.mode === "sessions" ? s.noSessionCalls : 0,
      sessions: sessions.slice(0, lim).map((x) => ({
        id: x.id,
        key: x.keyName,
        agent: x.agent,
        model: x.topModel,
        calls: x.calls,
        costUsd: round(x.cost, 2),
        avgCostUsd: round(x.avgCost, 4),
        maxContext: x.maxContext,
        hitRatePct: pctNum(x.hitRate),
        errors: x.errors,
        last: x.last,
      })),
    };
  },
  summarize: (res) =>
    res.session
      ? `会话 ${res.session.slice(0, 8)} · ${res.records?.length || 0} 条记录`
      : `${res.totalSessions ?? 0} 个会话`,
});

const getLiveTrace = defineReadTool({
  name: "get_live_trace",
  kind: "read",
  label: msg("读取实时流量、路由与 Prompt 拆解"),
  schema: toolSchema(
    "get_live_trace",
    "读取 magpie 实时的 /v1/magpie/trace：查看当前正在运行的请求、活跃冷却账号、近期请求的路由决策（选中账号与跳过原因）、项目目录（folder）以及 Prompt 逐项 Token 拆解（system/tools/skills/memory/files/results/chat）。",
    {
      type: "object",
      properties: {
        includePrompts: { type: "boolean", description: "是否包含近期大请求的 Prompt 构成拆解（默认 true）" },
      },
    },
  ),
  async execute(args, { magpie }) {
    const [tr, lookup] = await Promise.all([
      magpie.trace ? magpie.trace().catch(() => null) : Promise.resolve(null),
      loadLookup(magpie),
    ]);
    if (!tr) return { error: "无法读取 /v1/magpie/trace" };
    const routes = tr.routes || [];
    const inFlight = routes
      .filter((r) => r.done === false)
      .map((r) => ({
        id: r.id,
        time: r.time,
        key: r.callerKeyName,
        agent: r.agent,
        model: r.model,
        folder: r.folder || "",
        account: lookup.labelFor(
          r.provider,
          r.tries?.[r.tries.length - 1]?.id || r.order?.[0]?.who || r.order?.[0]?.id || "",
        ),
        estTok: r.estTok || 0,
      }));
    const recentRoutes = routes
      .slice(-12)
      .reverse()
      .map((r) => {
        const top = r.order?.[0];
        return {
          time: r.time,
          key: r.callerKeyName,
          model: r.model,
          folder: r.folder || "",
          done: r.done,
          group: r.group?.name || null,
          picked: top
            ? {
                account: lookup.labelFor(top.provider || r.provider, top.who || top.id),
                usedPct: top.used,
                pace: round(top.pace, 2),
                renews: top.usedRenews,
              }
            : null,
          skipped: (r.left || []).slice(0, 4).map((l) => ({
            account: lookup.labelFor(l.provider || r.provider, l.who || l.id),
            usedPct: l.used,
            pace: round(l.pace, 2),
            heldBy: l.heldBy || null,
          })),
          tries: (r.tries || []).length,
        };
      });
    const promptBreakdowns =
      args.includePrompts === false
        ? []
        : routes
            .filter((r) => r.prompt?.parts?.length)
            .slice(-6)
            .reverse()
            .map((r) => ({
              key: r.callerKeyName,
              model: r.model,
              folder: r.folder || "",
              session: r.session ? r.session.slice(0, 10) : "",
              totalTokens: r.prompt?.tokens,
              window: r.prompt?.window,
              turns: r.prompt?.turns,
              parts: (r.prompt?.parts || []).map((p) => ({
                kind: p.kind,
                tokens: p.tokens,
                // Copy before sorting: the trace items belong to magpie's cached response.
                topItems: (p.items || [])
                  .slice()
                  .sort((a, b) => (b.tokens || 0) - (a.tokens || 0))
                  .slice(0, 5)
                  .map((it) => ({ name: it.name, tokens: it.tokens })),
              })),
            }));
    const cooldowns: Record<string, string> = {};
    for (const [k, until] of Object.entries(activeCooldowns(tr.lifted))) {
      cooldowns[lookup.labelFor("", k)] = until;
    }
    return {
      now: tr.now,
      cooldownAccounts: cooldowns,
      inFlightCount: inFlight.length,
      inFlight,
      recentRoutes,
      promptBreakdowns,
    };
  },
  summarize: (res) =>
    `进行中 ${res.inFlightCount ?? 0} · 冷却 ${Object.keys(res.cooldownAccounts || {}).length} · Prompt 样本 ${res.promptBreakdowns?.length || 0}`,
});

interface MagpieConfigResult {
  keys?: unknown[];
  accountGroups?: unknown[];
  accounts?: unknown[];
  providers?: string;
  routingGroups?: string;
  agents?: string;
  settings?: string;
}

const listMagpieConfig = defineReadTool({
  name: "list_magpie_config",
  kind: "read",
  label: msg("读取 magpie 当前配置"),
  schema: toolSchema(
    "list_magpie_config",
    "读取 magpie 当前配置：网关 Key（ID、限额、账号范围、模型范围、并发）、账号组、上游账号与额度窗口/触顶预测、供应商及 Fallback、路由组、本机 Agent 配置、通用设置。",
    {
      type: "object",
      properties: {
        section: {
          type: "string",
          enum: ["all", "keys", "accounts", "providers", "groups", "agents", "settings"],
          description: "要查看的配置块，默认 all",
        },
      },
    },
  ),
  async execute(args, toolCtx): Promise<MagpieConfigResult> {
    const { magpie, bin } = toolCtx;
    const sec = args.section || "all";
    const out: MagpieConfigResult = {};
    if (sec === "all" || sec === "keys" || sec === "accounts") {
      const ctx = await viewContext({ period: "today" }, toolCtx);
      const [ac, lookup] = await Promise.all([accounts(ctx), loadLookup(magpie)]);
      if (sec === "all" || sec === "keys") {
        out.keys = (ac.keys || []).map((k) => ({
          id: k.id,
          name: k.name,
          off: k.off,
          admin: k.admin,
          todayCostUsd: round(k.spend?.today?.cost, 2),
          monthCostUsd: round(k.spend?.month?.cost, 2),
          limits: k.limits,
          accounts: k.accounts,
          models: k.models,
          maxConcurrency: k.maxConcurrency,
        }));
        if (magpie.hasAdmin) {
          const ag = await magpie.accountGroups().catch(() => ({ groups: [] }));
          out.accountGroups = (ag.groups || []).map((g) => {
            const members = Array.isArray(g.accounts) ? g.accounts : [];
            return {
              id: g.id,
              name: g.name,
              accounts: members.map((raw) => {
                const info =
                  lookup.byPin.get(String(raw).toLowerCase()) || lookup.byUser.get(String(raw).toLowerCase());
                return info
                  ? {
                      cliRef: info.cliName,
                      alias: info.alias || undefined,
                      email: info.email || undefined,
                      pin: info.pin || raw,
                    }
                  : { cliRef: lookup.formatRef(raw), pin: raw };
              }),
            };
          });
        }
      }
      if (sec === "all" || sec === "accounts") {
        out.accounts = ac.accounts.map((a) => ({
          displayName: a.alias ? `${a.alias} (${a.account})` : a.account,
          cliRef: `${a.provider}/${a.alias || a.account}`,
          alias: a.alias || undefined,
          email: a.account,
          pin: a.pin || undefined,
          provider: a.providerName,
          plan: a.plan,
          state: a.state,
          cooldownUntil: a.cooldownUntil || null,
          recentErrors1h: a.recentErrors,
          todayCostUsd: round(a.cost, 2),
          hitRatePct: pctNum(a.hitRate),
          quota: a.quota,
          windows: a.windows,
        }));
      }
    }
    if (!magpie.remote && bin) {
      const cliText = async (cli: string[]): Promise<{ ok: boolean; text: string }> => {
        const r = await runMagpieCli(cli, { bin });
        return { ok: r.ok, text: maskKeys(r.ok ? r.stdout : r.stderr) };
      };
      if (sec === "all" || sec === "providers") out.providers = (await cliText(["providers"])).text;
      if (sec === "all" || sec === "groups") out.routingGroups = (await cliText(["groups"])).text;
      if (sec === "all" || sec === "agents") out.agents = (await cliText(["ls"])).text;
      if (sec === "settings") {
        const r = await cliText(["settings", "list"]);
        out.settings = r.ok
          ? r.text
              .split("\n")
              .filter((l) => SAFE_SETTINGS.has(l.trim().split(/\s+/)[0]))
              .join("\n")
          : r.text;
      }
    }
    return out;
  },
  summarize: (res) => `Key ${res.keys?.length ?? "—"} · 账号 ${res.accounts?.length ?? "—"}`,
});

const readMagpieLog = defineReadTool({
  name: "read_magpie_log",
  kind: "read",
  label: msg("读取 magpie 近期运行日志"),
  schema: toolSchema(
    "read_magpie_log",
    "读取本机 magpie 最近的运行日志（自动脱敏密钥），用于排查网关报错、上游连接异常或插件问题。",
    {
      type: "object",
      properties: {
        lines: { type: "integer", description: "读取尾部行数（默认 80，范围 10~200）" },
        filter: { type: "string", description: "可选的关键词过滤（不区分大小写）" },
      },
    },
  ),
  async execute(args, { magpie, bin }): Promise<{ lineCount: number; lines: string } | ToolError> {
    if (magpie.remote || !bin) return { error: "仅本机 magpie 支持读取日志" };
    const n = Math.min(200, Math.max(10, Number(args.lines) || 80));
    const r = await runMagpieCli(["log", "-n", String(n)], { bin });
    if (!r.ok) return { error: maskKeys(r.stderr) || "读取日志失败" };
    let lines = maskKeys(r.stdout).split("\n");
    const flt = String(args.filter || "")
      .trim()
      .toLowerCase();
    if (flt) lines = lines.filter((l) => l.toLowerCase().includes(flt));
    return { lineCount: lines.length, lines: lines.slice(-120).join("\n").slice(0, 12000) };
  },
  summarize: (res) => `${res.lineCount ?? 0} 行日志`,
});

type AgentSessionsResult = ({ sessionRef: string } | { days: string }) & ({ data: unknown } | { text: string });

const inspectAgentSessions = defineReadTool({
  name: "inspect_agent_sessions",
  kind: "read",
  label: msg("查本机 Agent 会话目录与内容"),
  schema: toolSchema(
    "inspect_agent_sessions",
    "通过本机 magpie sessions 读取本地 Agent 会话按项目目录的花费列表，或查看指定会话（agent:id）的对话摘要以定位为什么消耗大量 token。",
    {
      type: "object",
      properties: {
        mode: {
          type: "string",
          enum: ["list", "show"],
          description: "list 列出会话与项目目录花费，show 查看某条会话内容",
        },
        days: { type: "string", description: "mode=list 时的天数如 '1'、'7'、'today'（默认 today）" },
        folder: { type: "string", description: "mode=list 时按项目目录关键词过滤（可选）" },
        model: { type: "string", description: "mode=list 时按模型过滤（可选）" },
        sessionRef: { type: "string", description: "mode=show 时的会话标识，格式 <agent>:<id>" },
        find: { type: "string", description: "mode=show 时定位包含该关键词的片段（可选）" },
      },
      required: ["mode"],
    },
  ),
  async execute(args, { magpie, bin }): Promise<AgentSessionsResult | ToolError> {
    if (magpie.remote || !bin) return { error: "仅本机 magpie 支持读取本地 Agent 会话" };
    const mode = args.mode || "list";
    if (mode === "show") {
      const ref = String(args.sessionRef || "").trim();
      if (!ref || !/^[a-z0-9_-]+:[A-Za-z0-9_.:-]+$/.test(ref)) return { error: "sessionRef 格式应为 <agent>:<id>" };
      const cli = ["sessions", "show", ref, "--max-chars", "1500", "--json"];
      if (args.find) cli.push("--find", String(args.find).trim());
      const r = await runMagpieCli(cli, { bin, timeoutMs: 25000 });
      if (!r.ok) return { error: maskKeys(r.stderr) || "读取会话失败" };
      return { sessionRef: ref, ...cliJson(maskKeys(r.stdout)) };
    }
    const days = String(args.days || "today").trim();
    if (!/^(today|all|\d+)$/.test(days)) return { error: `无效 days 参数：${days}` };
    const cli = ["sessions", "--days", days, "--json"];
    if (args.folder) cli.push("--folder", String(args.folder).trim());
    if (args.model) cli.push("--model", String(args.model).trim());
    const r = await runMagpieCli(cli, { bin, timeoutMs: 25000 });
    if (!r.ok) return { error: maskKeys(r.stderr) || "读取会话列表失败" };
    return { days, ...cliJson(maskKeys(r.stdout)) };
  },
  summarize: (res) => ("sessionRef" in res ? `会话 ${res.sessionRef}` : `目录会话（${res.days || "today"}）`),
});

/** In the order of the schemas sent to the model. */
export const READ_TOOL_SPECS: readonly ReadToolSpec[] = [
  queryUsage,
  inspectSessions,
  getLiveTrace,
  listMagpieConfig,
  readMagpieLog,
  inspectAgentSessions,
];
