// Plain-text diagnostic packet for the "copy diagnostics" button: aggregated statistics as JSON
// for pasting into any AI chat. Built locally without calling a model.

import { accountForAi, listedForAi } from "../../shared/accountNames.ts";
import { t } from "../../shared/i18n.ts";
import { currentNames } from "../lookup.ts";
import { activeCooldowns, pctNum, round } from "../util.ts";
import { accounts } from "./accounts.ts";
import { anomalies } from "./anomalies.ts";
import { attentionForAi, causeForAi } from "./attention.ts";
import { fetchTrace } from "./common.ts";
import { failedLastHour, hubNeeds, needForAi } from "./hub.ts";
import { requestsView } from "./requests.ts";
import type { ViewContext } from "./types.ts";
import { usage } from "./usage.ts";

export async function buildCopyPacket(ctx: ViewContext): Promise<string> {
  const [ov, ac, an, sess, tr, needs, names] = await Promise.all([
    usage(ctx),
    accounts(ctx),
    anomalies(ctx),
    requestsView(ctx, { mode: "sessions", sort: "cost" }),
    fetchTrace(ctx.magpie, ctx.ledger),
    hubNeeds(ctx),
    currentNames(ctx.magpie),
  ]);
  const sessions = sess.mode === "sessions" ? sess.sessions : [];
  const now = Date.now();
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
    needs: needs.map((x) => needForAi(x, names)),
    failedRequestsLastHour: failedLastHour(ctx),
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
    // Those with neither use nor a quota say nothing the reader could compare.
    accounts: ac.accounts
      .filter((a) => a.tries || a.windows.length || a.attention)
      .slice(0, 14)
      .map((a) => ({
        provider: a.providerName,
        account: listedForAi(names, a),
        state: a.state,
        cooldownUntil: a.cooldownUntil || null,
        costUsd: round(a.cost, 2),
        quota: a.quota
          ? {
              name: a.quota.name,
              used: a.quota.used,
              etaAt: a.quota.etaAt || null,
              // A run-out time that passed while the window still rose is given as the build's time: due now.
              runsOutNow: Boolean(a.quota.etaAt) && Date.parse(a.quota.etaAt || "") <= now,
              etaUntil: a.quota.etaUntil || null,
              etaPaceHours: a.quota.etaAt && a.quota.etaBasis ? Math.round(a.quota.etaBasis * 100) / 100 : null,
            }
          : null,
      })),
    needsYou: an.now.open.map((a) => attentionForAi(a, names)),
    failureCauses: an.causes.slice(0, 10).map((g) => causeForAi(g, an.now.open, names)),
    cooldownAccounts: Object.fromEntries(
      Object.entries(activeCooldowns(tr?.lifted)).map(([k, until]) => {
        // magpie names a cooling account provider@user.
        const at = k.indexOf("@");
        return [at > 0 ? accountForAi(names, `${k.slice(0, at)}/${k.slice(at + 1)}`, k) : k, until];
      }),
    ),
  };
  const intro = t(
    "Here is the aggregated stats summary (JSON) from the magpie gateway. Please analyze anomalies, cost-saving opportunities, account scheduling, and failures that need attention:",
  );
  return `${intro}\n\n\`\`\`json\n${JSON.stringify(pkt, null, 2)}\n\`\`\``;
}
