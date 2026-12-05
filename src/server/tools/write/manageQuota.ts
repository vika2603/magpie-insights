// The manage_quota tool: Codex rate-limit reset credits (spending one now, and when magpie may spend them by itself),
// whether a Codex account spends its credits once its allowance is used up, and the quota alerts. Each runs the magpie
// CLI. Reading a card again is inspect_quotas' refresh, which changes no setting.
import { msg, t } from "../../../shared/i18n.ts";
import type { ActionChangeRow, ActionRisk } from "../../../shared/types.ts";
import type { QuotaEntry } from "../../magpie.ts";
import { cliRead, onOff, rowIf } from "../change.ts";
import { assertPositional } from "../cli.ts";
import { matches } from "../readSystem.ts";
import type { ChangeDraft, PlannedSteps, ToolArgs, WritePlanContext, WriteToolSpec } from "../types.ts";
import { toolSchema } from "../types.ts";
import { single } from "./common.ts";

const ACTIONS = ["reset", "auto-reset", "auto-reset-lead", "auto-reset-days", "auto-reset-wait", "credits", "alert"];
const CREDITS = ["on", "first", "last", "off"];

const CREDIT_NAMES: Record<string, string> = {
  on: msg("Spent once the allowance is used up"),
  first: msg("Spent before moving to another account"),
  last: msg("Spent after everything else"),
  off: msg("Never spent"),
};

const CREDIT_EFFECTS: Record<string, string> = {
  on: msg("Once a window is used up, the vendor answers on the account's credits, so the task goes on."),
  first: msg(
    "While the account holds credits, routing keeps it and spends them before moving to an account with room.",
  ),
  last: msg(
    "Once a window is used up, the account is tried after every other account, key and fallback, and then on its credits.",
  ),
  off: msg(
    "Once a window is used up, routing holds the account until the window renews: its requests go to other accounts or are refused.",
  ),
};

const NO_UNDO = msg("magpie's current value couldn't be read, so the card can't undo this.");

/** The Codex account a call names, as magpie's quotas list it. */
async function codexAccount(args: ToolArgs, ctx: WritePlanContext): Promise<QuotaEntry & { user: string }> {
  const want = assertPositional(args.account, "account");
  const { data = [] } = await ctx.magpie.quotas();
  const codex = data.filter((e): e is QuotaEntry & { user: string } => e.provider === "codex" && Boolean(e.user));
  const hit = codex.find((e) => matches(e, want));
  if (!hit)
    throw new Error(
      codex.length
        ? `No Codex account named ${want}. Codex accounts: ${codex.map((e) => e.alias || e.user).join(", ")}`
        : `No Codex account named ${want}: magpie lists no Codex account here.`,
    );
  return hit;
}

const accountName = (e: QuotaEntry & { user: string }): string => (e.alias ? `${e.alias} (${e.user})` : e.user);

/**
 * Whether an account has a policy, from the sentence `magpie quota auto-reset` or `quota credits` prints for all of
 * them: `all` when it says every account has the same, null when it names the account (its setting there is not parsed)
 * or cannot be read.
 */
function policyOf(text: string | null, user: string, all: RegExp, otherwise: string): string | null {
  if (text === null) return null;
  if (all.test(text)) return otherwise;
  return text.toLowerCase().includes(user.toLowerCase()) ? null : otherwise;
}

/** A plan of one CLI step with the card's text; `before` is null when magpie's value couldn't be read. */
function cliPlan(
  title: string,
  cli: string[],
  draft: Omit<ChangeDraft, "basis" | "undo" | "noUndo">,
  before: unknown,
  undo: ToolArgs | null,
): PlannedSteps {
  return single(
    title,
    { cli },
    {
      ...draft,
      basis: before ?? null,
      ...(undo ? { undo: { tool: "manage_quota", args: undo } } : { noUndo: t(NO_UNDO) }),
    },
  );
}

async function planReset(args: ToolArgs, ctx: WritePlanContext): Promise<PlannedSteps> {
  const e = await codexAccount(args, ctx);
  const card = args.card === undefined ? 0 : Number(args.card);
  if (args.card !== undefined && !(Number.isInteger(card) && card >= 1 && card <= 10))
    throw new Error("card must be a whole number from 1 to 10");
  const count = e.resets?.count ?? 0;
  const draft: ChangeDraft = {
    subject: { kind: "account", name: accountName(e) },
    rows: [{ label: t("Reset credits held"), before: String(count), after: String(Math.max(0, count - 1)) }],
    effect: card
      ? t("Spends one reset credit: the account's window number {n} to run out starts again now.", { n: card })
      : t("Spends one reset credit: the account's window that runs out first starts again now."),
    impact: [{ tone: "danger", text: t("This spends a reset credit, which can't be got back.") }],
    risk: "high",
    noUndo: t("A reset credit spent is gone; nothing puts the window back."),
    basis: count,
    ...(count ? {} : { blocked: t("This account holds no reset credit now.") }),
  };
  return single(
    t("Spend a reset credit on Codex account {account}", { account: accountName(e) }),
    { cli: ["quota", "reset", e.user, ...(card ? ["--card", String(card)] : []), "--yes"] },
    draft,
  );
}

async function planAutoReset(args: ToolArgs, ctx: WritePlanContext): Promise<PlannedSteps> {
  if (typeof args.on !== "boolean") throw new Error("on (true or false) is required for auto-reset");
  const part = args.part === undefined ? "" : String(args.part);
  if (part && part !== "week" && part !== "expiring") throw new Error("part must be week or expiring");
  const e = await codexAccount(args, ctx);
  const text = await cliRead(ctx.bin, ["quota", "auto-reset"]);
  const off = policyOf(text, e.user, /^no ChatGPT account uses a reset by itself/i, "off");
  const before = off === null ? null : onOff(false);
  let effect = t("magpie spends none of this account's reset credits by itself.");
  if (args.on && part === "week")
    effect = t(
      "magpie may spend one of this account's reset credits when its weekly window is used up and no other account can take a request, at most one a week.",
    );
  else if (args.on && part === "expiring")
    effect = t("magpie spends this account's reset credit about to expire shortly before it does, so it isn't lost.");
  else if (args.on)
    effect = t(
      "magpie may spend this account's reset credits by itself: one when its weekly window is used up and no other account can take a request (at most one a week), and one about to expire shortly before it does.",
    );
  return cliPlan(
    args.on
      ? t("Let Codex account {account} spend its reset credits by itself", { account: accountName(e) })
      : t("Stop Codex account {account} spending reset credits by itself", { account: accountName(e) }),
    ["quota", "auto-reset", e.user, ...(part ? [part] : []), args.on ? "on" : "off"],
    {
      subject: { kind: "account", name: accountName(e) },
      rows: rowIf(t("Spends reset credits by itself"), before, onOff(args.on)),
      effect,
      risk: args.on ? "medium" : "low",
    },
    off,
    // Only an account known to have it off everywhere is put back as it was.
    off === null ? null : { action: "auto-reset", account: e.user, on: false },
  );
}

/** The value of `magpie quota auto-reset lead|days|wait` now, read from the sentence it prints. */
function globalBefore(what: string, text: string | null): { shown: string; value: string } | null {
  if (text === null) return null;
  if (/\(the default\)/.test(text)) {
    if (what === "lead") return { shown: t("30m (the default)"), value: "default" };
    if (what === "days") return { shown: t("Any (the default)"), value: "default" };
    return { shown: t("Off (the default)"), value: "off" };
  }
  const pattern: Record<string, RegExp> = { lead: /used (\d+[mh]) before/, wait: /(\d+h)/ };
  const m = pattern[what]?.exec(text);
  return m ? { shown: m[1], value: m[1] } : null;
}

const GLOBAL = {
  lead: {
    check: /^(?:\d{1,4}[mh]|default)$/,
    format: "a duration such as 30m or 2h (15m to 24h), or default",
    title: msg("Change when a reset credit about to expire is spent"),
    label: msg("Spent before it expires"),
    effect: msg(
      "A reset credit about to expire is spent this long before it does, for every account; earlier loses what the windows have left then.",
    ),
    risk: "low",
  },
  days: {
    check: /^(?:\d{1,3}-\d{0,3}|default)$/,
    format: "least-most days left, such as 0-7, or 3- for at least 3, or default",
    title: msg("Change which reset credits magpie may spend by itself"),
    label: msg("Days left before it expires"),
    effect: msg(
      "magpie spends a reset credit by itself, for every account, only while its days left before it expires are in this range.",
    ),
    risk: "low",
  },
  wait: {
    check: /^(?:\d{1,3}h|off)$/,
    format: "hours such as 24h (1h to 168h), or off",
    title: msg("Change whether magpie waits for a used-up week that renews soon"),
    label: msg("Wait for a week that renews within"),
    effect: msg(
      "magpie spends no reset credit for a used-up week that renews within this time: requests are refused, or go on the account's credits, until it does.",
    ),
    risk: "medium",
  },
} as const;

async function planGlobal(what: keyof typeof GLOBAL, args: ToolArgs, ctx: WritePlanContext): Promise<PlannedSteps> {
  const g = GLOBAL[what];
  const value = String(args.value ?? "").trim();
  if (!g.check.test(value)) throw new Error(`value for auto-reset-${what} must be ${g.format}`);
  const before = globalBefore(what, await cliRead(ctx.bin, ["quota", "auto-reset", what]));
  return cliPlan(
    t(g.title),
    ["quota", "auto-reset", what, value],
    {
      subject: { kind: "setting", name: t("Codex reset credits") },
      rows: rowIf(t(g.label), before ? before.shown : null, value),
      effect: t(g.effect),
      risk: g.risk as ActionRisk,
    },
    before?.value,
    before ? { action: `auto-reset-${what}`, value: before.value } : null,
  );
}

async function planCredits(args: ToolArgs, ctx: WritePlanContext): Promise<PlannedSteps> {
  const value = String(args.value ?? "").trim();
  if (!CREDITS.includes(value)) throw new Error(`value for credits must be one of ${CREDITS.join(", ")}`);
  const e = await codexAccount(args, ctx);
  const was = policyOf(await cliRead(ctx.bin, ["quota", "credits"]), e.user, /^every ChatGPT account spends/i, "on");
  return cliPlan(
    t("Set how Codex account {account} spends its credits", { account: accountName(e) }),
    ["quota", "credits", e.user, value],
    {
      subject: { kind: "account", name: accountName(e) },
      rows: rowIf(t("Credits"), was === null ? null : t(CREDIT_NAMES[was]), t(CREDIT_NAMES[value])),
      effect: t(CREDIT_EFFECTS[value]),
      risk: "medium",
    },
    was,
    was === null ? null : { action: "credits", account: e.user, value: was },
  );
}

/** A threshold of `quota alert`: a number, or off. */
function threshold(v: unknown, name: string, max: number): string | null {
  if (v === undefined || v === null || v === "") return null;
  const n = v === "off" ? 0 : Number(v);
  if (!Number.isFinite(n) || n < 0 || n > max)
    throw new Error(`${name} must be a number above 0 and up to ${max}, or off (0 is off too)`);
  // 0 is no alert, as magpie's settings keep it.
  return n === 0 ? "off" : String(n);
}

async function planAlert(args: ToolArgs, ctx: WritePlanContext): Promise<PlannedSteps> {
  const percent = threshold(args.percent, "percent", 100);
  const balance = threshold(args.balance, "balance", 1e9);
  if (percent === null && balance === null) throw new Error("alert needs percent, balance or both");
  const [usage, money] = await Promise.all([
    cliRead(ctx.bin, ["settings", "get", "usageAlert", "--json"]),
    cliRead(ctx.bin, ["settings", "get", "balanceAlert", "--json"]),
  ]);
  const num = (s: string | null): string | null => {
    const n = s === null ? Number.NaN : Number(s);
    if (!Number.isFinite(n)) return null;
    return n > 0 ? String(n) : "off";
  };
  const was = { percent: num(usage), balance: num(money) };
  const shown = (v: string | null, unit: string): string | null => {
    if (v === null) return null;
    return v === "off" ? t("Off") : `${v}${unit}`;
  };
  const rows: ActionChangeRow[] = [
    ...(percent === null ? [] : rowIf(t("Usage alert"), shown(was.percent, "%"), shown(percent, "%") ?? "")),
    ...(balance === null ? [] : rowIf(t("Balance alert"), shown(was.balance, ""), shown(balance, "") ?? "")),
  ];
  const known = (percent === null || was.percent !== null) && (balance === null || was.balance !== null);
  return cliPlan(
    t("Change magpie's quota alerts"),
    ["quota", "alert", ...(percent === null ? [] : [percent]), ...(balance === null ? [] : ["--balance", balance])],
    {
      subject: { kind: "setting", name: t("Quota alerts") },
      rows,
      effect: t(
        "The magpie app notifies when any subscription window reaches this share used, once each time the window runs, and when a balance falls to this amount.",
      ),
      risk: "low",
    },
    was,
    known
      ? {
          action: "alert",
          ...(percent === null ? {} : { percent: was.percent }),
          ...(balance === null ? {} : { balance: was.balance }),
        }
      : null,
  );
}

export const manageQuota: WriteToolSpec = {
  name: "manage_quota",
  kind: "write",
  label: msg("Manage reset credits, credits and quota alerts"),
  schema: toolSchema(
    "manage_quota",
    "Act on subscription quotas: reset spends one of a Codex account's rate-limit reset credits now, starting its windows again (cannot be undone); auto-reset lets magpie spend an account's reset credits by itself (part week or expiring for one of the two times); auto-reset-lead, auto-reset-days and auto-reset-wait tune when, for every account; credits sets whether a Codex account spends its credits once its allowance is used up (on, first, last, off); alert sets the usage and balance alerts. Read the current state with inspect_quotas first. After submission, it waits for the user to confirm before running.",
    {
      type: "object",
      properties: {
        action: { type: "string", enum: ACTIONS },
        account: {
          type: "string",
          description: "For reset, auto-reset and credits: the Codex account, by alias or email",
        },
        card: {
          type: "integer",
          description: "For reset: the nth window to run out (2 is the one after the soonest); default the soonest",
        },
        on: { type: "boolean", description: "For auto-reset" },
        part: { type: "string", enum: ["week", "expiring"], description: "For auto-reset: only one of its two times" },
        value: {
          type: "string",
          description:
            "For credits: on, first, last or off. For auto-reset-lead: 30m, 2h… or default. For auto-reset-days: 0-7, 3-… or default. For auto-reset-wait: 24h… or off",
        },
        percent: { type: "string", description: "For alert: share used (1 to 100) that alerts, or off" },
        balance: { type: "string", description: "For alert: balance at or under which it alerts, or off" },
        reason: { type: "string", description: "Reason for the action" },
      },
      required: ["action", "reason"],
    },
  ),
  async plan(args, ctx) {
    switch (args.action) {
      case "reset":
        return planReset(args, ctx);
      case "auto-reset":
        return planAutoReset(args, ctx);
      case "auto-reset-lead":
        return planGlobal("lead", args, ctx);
      case "auto-reset-days":
        return planGlobal("days", args, ctx);
      case "auto-reset-wait":
        return planGlobal("wait", args, ctx);
      case "credits":
        return planCredits(args, ctx);
      case "alert":
        return planAlert(args, ctx);
      default:
        throw new Error(`Unknown action: ${String(args.action)}. Use one of ${ACTIONS.join(", ")}`);
    }
  },
};
