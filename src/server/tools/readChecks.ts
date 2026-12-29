// The read tool on the model checks: which model each account was last found to answer with.
import { accountForAi } from "../../shared/accountNames.ts";
import { type Check, namedOther, sameWay } from "../../shared/fingerprint.ts";
import { msg, t } from "../../shared/i18n.ts";
import { currentNames } from "../lookup.ts";
import { defineReadTool } from "./read.ts";
import { toolSchema } from "./types.ts";

const MAX_CHECKS = 40;

const same = (a: Check, b: Check): boolean =>
  a.detector === b.detector && a.model === b.model && a.account === b.account && sameWay(a, b);

interface ChecksResult {
  checks: { verdict: string }[];
  [field: string]: unknown;
}

export const MODEL_CHECKS_TOOL = defineReadTool({
  name: "get_model_checks",
  kind: "read",
  label: msg("Read the model checks"),
  schema: toolSchema(
    "get_model_checks",
    "Read the results of the page's model checks, which ask an account for a model and tell from the habits of its answers which model it is: the newest of each model, account, effort and speed, and the schedule the user set. Verdicts: match; differs (at least 3 rounds like another model); suspect (like another model, but after too few rounds to say so, or like one the reference library can hardly tell from it); unsure; unusable (no usable answers); failed; stopped. upstreamNamed is another model that the upstream itself named in its answers. They are statistical judgements, not proof. It starts no check, as one costs tokens: the user does that on the Model checks view.",
    {
      type: "object",
      properties: { model: { type: "string", description: "Only the checks of models whose name contains this" } },
    },
  ),
  async execute(args, { checks: source, magpie }): Promise<ChecksResult> {
    const [answer, names] = await Promise.all([source?.answer(), currentNames(magpie)]);
    const wanted = String(args.model ?? "")
      .trim()
      .toLowerCase()
      .replace(/^.*\//, "");
    const newest = (answer?.checks ?? []).filter(
      (c, i, all) => c.model.includes(wanted) && all.findIndex((x) => same(x, c)) === i,
    );
    const { schedule } = answer ?? {};
    return {
      running: answer?.running ?? false,
      schedule: schedule
        ? {
            everyHours: schedule.everyHours,
            models: schedule.models,
            accounts: schedule.accounts,
            next: schedule.nextAt,
            last: schedule.lastAt,
            ...(schedule.error ? { error: schedule.error } : {}),
          }
        : null,
      checks: newest.slice(0, MAX_CHECKS).map((c) => ({
        model: c.model,
        provider: c.owner?.provider,
        account: c.owner ? accountForAi(names, c.owner.id, c.owner.name) : c.account,
        ...(c.effort ? { effort: c.effort } : {}),
        ...(c.fast ? { fast: true } : {}),
        askedThrough: c.via,
        detector: c.detector,
        verdict: c.reading?.verdict ?? c.state,
        fitPct: c.reading?.fit == null ? undefined : Math.round(c.reading.fit * 100),
        mostLike: c.reading?.candidates[0]?.name,
        upstreamNamed: namedOther(c) || undefined,
        tiersServed: Object.keys(c.recorded?.tiers ?? {}).join(", ") || undefined,
        rounds: c.rounds.length,
        at: c.at,
        ...(c.error ? { error: c.error } : {}),
      })),
      ...(newest.length > MAX_CHECKS ? { notShown: newest.length - MAX_CHECKS } : {}),
    };
  },
  summarize: ({ checks }) =>
    t("{n} {n:check|checks} · {differs} {differs:does|do} not fit", {
      n: checks.length,
      differs: checks.filter((c) => c.verdict === "differs").length,
    }),
  shownIn: async () => ({ to: { view: "checks" } }),
});
