// Plain-text diagnostic packet for the "copy diagnostics" button: aggregated statistics as JSON
// for pasting into any AI chat. Built locally without calling a model.
import { t } from "../../shared/i18n.ts";
import { activeCooldowns, pctNum, round } from "../util.ts";
import { accounts } from "./accounts.ts";
import { anomalies } from "./anomalies.ts";
import { fetchTrace } from "./common.ts";
import { overview } from "./overview.ts";
import { requestsView } from "./requests.ts";
import type { ViewContext } from "./types.ts";

export async function buildCopyPacket(ctx: ViewContext): Promise<string> {
  const [ov, ac, an, sess, tr] = await Promise.all([
    overview(ctx),
    accounts(ctx),
    anomalies(ctx, { kind: "problems" }),
    requestsView(ctx, { mode: "sessions", sort: "cost" }),
    fetchTrace(ctx.magpie, ctx.ledger),
  ]);
  const sessions = sess.mode === "sessions" ? sess.sessions : [];
  const pkt = {
    scope: ctx.ui,
    kpi: {
      costUsd: round(ov.kpi.cost, 2),
      requests: ov.kpi.calls,
      failedRequests: ov.kpi.errors,
      retriedRequests: ov.kpi.retried,
      retriedRequestsAnswered: ov.kpi.retriedOk,
      failedTriesRetried: ov.kpi.handedOn,
      rejected: ov.kpi.rejected,
      hitRatePct: pctNum(ov.kpi.hitRate),
      avgCostUsd: round(ov.kpi.avgCost, 4),
    },
    alerts: ov.alerts.map((a) => a.text),
    topKeys: ov.keys.slice(0, 10).map((x) => ({
      name: x.name,
      costUsd: round(x.cost, 2),
      prevCostUsd: round(x.prevCost, 2),
      calls: x.calls,
      hitRatePct: pctNum(x.hitRate),
      topModel: x.topModel?.model || null,
    })),
    topModels: ov.models
      .filter((x) => x.calls > 0)
      .slice(0, 10)
      .map((x) => ({ model: x.name, costUsd: round(x.cost, 2), calls: x.calls, avgCostUsd: round(x.avgCost, 4) })),
    topSessions: sessions.slice(0, 8).map((s) => ({
      id: s.id.slice(0, 10),
      key: s.keyName,
      model: s.topModel,
      calls: s.calls,
      costUsd: round(s.cost, 2),
      maxContext: s.maxContext,
    })),
    accounts: ac.accounts.slice(0, 14).map((a) => ({
      provider: a.providerName,
      account: a.alias ? `${a.alias} (${a.account})` : a.account,
      state: a.state,
      cooldownUntil: a.cooldownUntil || null,
      costUsd: round(a.cost, 2),
      quota: a.quota ? { name: a.quota.name, used: a.quota.used, etaAt: a.quota.etaAt || null } : null,
    })),
    topProblems: an.groups.slice(0, 8).map((g) => ({
      kind: g.kind,
      status: g.status,
      provider: g.provider,
      message: g.message.slice(0, 140),
      count: g.count,
      active: g.active,
    })),
    cooldownAccounts: activeCooldowns(tr?.lifted),
  };
  const intro = t(
    "Here is the aggregated stats summary (JSON) from the magpie gateway. Please analyze anomalies, cost-saving opportunities, account scheduling, and failures that need attention:",
  );
  return `${intro}\n\n\`\`\`json\n${JSON.stringify(pkt, null, 2)}\n\`\`\``;
}
