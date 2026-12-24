// The read tool that tells why a figure changed between two periods: the causes the Analysis view shows
// (views/explain.ts), for any range, filters and baseline.

import { accountForAi } from "../../shared/accountNames.ts";
import type { Metric } from "../../shared/constants.ts";
import { METRICS } from "../../shared/constants.ts";
import { msg, t } from "../../shared/i18n.ts";
import { currentNames } from "../lookup.ts";
import { select } from "../stats.ts";
import { modelStamp } from "../util.ts";
import type { BaselineWindow } from "../views/baseline.ts";
import { baselineOf, baselineWindow } from "../views/baseline.ts";
import { oneOf } from "../views/common.ts";
import { explain, explains } from "../views/explain.ts";
import { filtersOf } from "../views/filter.ts";
import type { ViewContext } from "../views/index.ts";
import { viewLink } from "../views/viewLink.ts";
import { defineReadTool, METRIC_UNITS, metricOut, PERIOD_PROPERTY, scopeOf, viewContext } from "./read.ts";
import { ALL_FILTER_PROPERTIES } from "./readRequests.ts";
import { toolSchema } from "./types.ts";

const EXPLAINED = METRICS.filter(explains);

/** The window `against` asks for: previous (the default), week, or whole days from..to; throws for any other. */
function baselineFor(against: string, { ui, win, clock }: ViewContext): BaselineWindow | null {
  if (!against || against === "previous") return baselineWindow({ vs: "" }, ui, win, clock);
  if (against === "week") return baselineWindow({ vs: "week" }, ui, win, clock);
  const [vsFrom = "", vsTo = ""] = against.split("..").map((x) => x.trim());
  const days = baselineOf(new URLSearchParams({ vs: "custom", vsFrom, vsTo }), clock);
  if (days.vs !== "custom")
    throw new Error(
      t("Unknown baseline: {value}. Use previous, week, or whole days up to today as YYYY-MM-DD..YYYY-MM-DD", {
        value: against,
      }),
    );
  return baselineWindow(days, ui, win, clock);
}

export const EXPLAIN_TOOL = defineReadTool({
  name: "explain_change",
  kind: "read",
  label: msg("Find what made a figure change"),
  schema: toolSchema(
    "explain_change",
    "Find why a usage figure differs between two periods. Use it first whenever the user asks why cost, requests, tokens, failures, cache hits, latency or another metric rose, fell or differs, before pivoting by guessed dimensions: it searches every combination of up to three dimensions (model, provider, account, agent, folder, gateway key, effort, purpose and others) for the slices that make up the change. Each cause has its slice, its own metric before and now, its part of the change (change, and shareOfChangePct, negative when it moved against the change and null when the total hardly moved), and its requests before and now; the causes and rest add up to the change. For an average or a rate, a slice's part also counts its share of the requests: many new requests with a low value bring the average down though no request changed (before is null then). To look inside a cause, call it again with the ids of its slice as filters. It says which requests changed, not what the user did or intended.",
    {
      type: "object",
      properties: {
        period: PERIOD_PROPERTY,
        metric: { type: "string", enum: EXPLAINED, description: "The figure that changed, default cost" },
        against: {
          type: "string",
          description:
            "What to compare the period with: previous (default; the period of the same length before it, or the same time yesterday for today), week (the same period a week earlier), or whole days from..to such as 2026-12-01..2026-12-03",
        },
        ...ALL_FILTER_PROPERTIES,
      },
    },
  ),
  async execute(args, toolCtx) {
    const metric = String(args.metric || "cost");
    if (!oneOf<Metric>(EXPLAINED, metric))
      return {
        error: t("No causes can be found for {name}. Use one of: {values}", {
          name: metric,
          values: EXPLAINED.join(", "),
        }),
      };
    const ctx = await viewContext(args, toolCtx);
    const { ui, win, clock, ledger } = ctx;
    const base = baselineFor(String(args.against ?? "").trim(), ctx);
    if (!base)
      return { error: t("The whole history has no period before it: give a shorter period, or days to compare") };
    const filters = filtersOf(ui);
    const tb = ledger.rowsFor([win, base]);
    const found = explain(select(tb, win, filters), select(tb, base, filters), metric, filters);
    if (!found) return { error: t("One of the two periods has no requests with this figure, so there is no change") };
    const names = await currentNames(toolCtx.magpie);
    // Against a total that hardly moved, a part would be a multiple of the change that tells nothing.
    const moved = Math.abs(found.change) >= 0.05 * Math.max(Math.abs(found.before), Math.abs(found.now));
    return {
      scope: scopeOf(ctx),
      against: { label: base.label, start: modelStamp(base.start, clock), end: modelStamp(base.end, clock) },
      metric,
      unit: METRIC_UNITS[metric] || "",
      before: metricOut(metric, found.before),
      now: metricOut(metric, found.now),
      change: metricOut(metric, found.change),
      causes: found.list.map((x) => ({
        slice: x.parts.map(({ dim, id, name, extra }) => ({
          dimension: dim,
          id,
          name: dim === "account" ? accountForAi(names, id, name) : name,
          ...(extra ? { extra } : {}),
        })),
        before: metricOut(metric, x.before),
        now: metricOut(metric, x.now),
        change: metricOut(metric, x.change),
        shareOfChangePct: found.change && moved ? Math.round((x.change / found.change) * 100) : null,
        requestsBefore: x.callsBefore,
        requestsNow: x.callsNow,
        ...(x.overlaps ? { note: "Leaves out the requests it shares with the other causes" } : {}),
      })),
      rest: metricOut(metric, found.rest),
      ...(found.list.length
        ? {}
        : {
            note: "No slice stands out: the requests are alike in every dimension searched, or the change is spread over many slices",
          }),
    };
  },
  summarize: (res) => t("{n} {n:cause|causes} found", { n: res.causes.length }),
  async shownIn(args, toolCtx) {
    const against = String(args.against ?? "").trim();
    const [vsFrom, vsTo] = against.split("..").map((x) => x.trim());
    return viewLink(await viewContext(args, toolCtx), {
      view: "analysis",
      metric: String(args.metric || "cost"),
      why: "1",
      ...(against === "week" ? { vs: "week" } : {}),
      ...(vsTo ? { vs: "custom", vsFrom, vsTo } : {}),
    });
  },
});
