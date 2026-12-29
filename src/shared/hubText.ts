// How the hub's needs-you items and events read, and where each leads, in the page's language: the AI snapshot
// (viewport.ts) writes them, and the hub's page shows them. Window and limit names come as magpie sends them unless the
// caller passes the page's names for them.
import type { AccountNames } from "./accountNames.ts";
import { forecastText } from "./accountState.ts";
import { attentionWho, CAUSES, countsText, itemWhenText } from "./causes.ts";
import { fmtClock, fmtCount } from "./format.ts";
import type { HubEvent, HubFailures, HubScope, NeedItem } from "./hub.ts";
import { msg, t } from "./i18n.ts";

/** The AI's quick prompt of a full checkup, which the hub's quiet strip puts in the AI dock unsent. */
export const CHECKUP_PROMPT = msg(
  "Run a full checkup for today: find out what is driving cost spikes, which accounts are nearing their limits or cooling down, which active failures need attention, and whether the configuration points at anything that is off or gone, then give me prioritized recommendations. If anything can be adjusted directly via magpie configuration (such as setting limits on high-usage keys or rebalancing accounts), also prepare the pending actions for me to confirm.",
);

export interface HubTextOptions {
  names?: AccountNames | null;
  now?: number;
  /** A quota window's name as shown; magpie's own by default. */
  windowName?: (name: string) => string;
  /** A gateway key limit's period as shown ("day", "week"…); magpie's own by default. */
  periodName?: (period: string) => string;
  /** Who an item or event is about; hubWho by default. */
  who?: (scope: HubScope, model: string) => string;
  /** A reset's or a cooldown's end as shown; fmtClock by default. */
  clock?: (iso: string | null | undefined) => string;
}

const same = (s: string): string => s;
const msOf = (iso: string | null | undefined): number | null => {
  const v = Date.parse(iso || "");
  return Number.isFinite(v) ? v : null;
};

/** Who an item or event is about: an account with its provider and alias, a gateway key, a thread or a model. */
export function hubWho(scope: HubScope, names: AccountNames | null | undefined, model = ""): string {
  if (scope.kind === "account" || scope.kind === "key")
    return attentionWho({ scope: { ...scope, kind: scope.kind }, model }, names);
  return scope.name;
}

/** A needs-you item in a line. */
export function needText(
  x: NeedItem,
  { names, now = Date.now(), windowName = same, periodName = same, who: whoOf, clock = fmtClock }: HubTextOptions = {},
): string {
  const who = whoOf ? whoOf(x.scope, x.model || "") : hubWho(x.scope, names, x.model);
  const window = windowName(x.window || "");
  const period = periodName(x.window || "");
  const at = msOf(x.at);
  const when = at === null ? "" : forecastText(Math.max(at, now), now);
  const name = x.scope.name;
  switch (x.kind) {
    case "cause": {
      const short = x.cause ? t(CAUSES[x.cause].short) : "";
      const state =
        x.ongoing || !x.first || !x.last
          ? t("Still happening")
          : itemWhenText({ ongoing: false, first: x.first, last: x.last }, { now });
      return `${who} ${short} · ${state}`;
    }
    case "usedUp":
      return t("{who}: {window} used up, resets {reset}", { who, window, reset: clock(x.reset) });
    case "runsOut":
      return t("{who}: {window} runs out in {when}", { who, window, when });
    case "failedTries":
      return t("{who}: {n} failed {n:try|tries} in the last hour", { who, n: x.n ?? 0 });
    case "cooling":
      return t("{who} cooling down until {time}", { who, time: clock(x.at) });
    case "nearLimit":
      return t("{who}: {window} {pct}% used", { who, window, pct: Math.round(x.pct ?? 0) });
    case "keySpent":
      return t("Gateway key {name}: {period} limit used up, resets {reset}", {
        name,
        period,
        reset: clock(x.reset),
      });
    case "keyRunsOut":
      return t("Gateway key {name}: {period} limit runs out in {when}", { name, period, when });
    case "keyNear":
      return t("Gateway key {name}: {period} limit {pct}% used", { name, period, pct: Math.round(x.pct ?? 0) });
    case "otherModel":
      return t("{who}: {model} answers like {like}", { who, model: x.model ?? "", like: x.like ?? "" });
    case "aiCards":
      return t("AI: {n} {n:change waits|changes wait} for you · {title}", { n: x.n ?? 0, title: name });
    case "errors": {
      const { failed = 0, rescued = 0 } = x.failures ?? {};
      const cause = x.cause ? t(CAUSES[x.cause].label) : "";
      return [name, cause, countsText({ failed, rescued, blocked: 0, canceled: 0 })].filter(Boolean).join(" · ");
    }
    case "event":
      return x.event ? eventText(x.event, { names, windowName, periodName, who: whoOf }) : name;
  }
}

/** What to do about an item, or why nothing has to be done; "" where the item says it all. */
export function needAdvice(x: NeedItem, { clock = fmtClock }: HubTextOptions = {}): string {
  const reset = x.reset ? clock(x.reset) : "";
  if (x.spare && x.kind !== "cause")
    return t("{n} other {n:account|accounts} of this provider can serve: nothing to do", {
      n: x.spare,
    });
  switch (x.kind) {
    case "cause":
      // Failures shows the address to appeal to; a line here cannot.
      if (x.cause === "blocked") return t("Switch it off or remove it; open it for how to appeal");
      return x.cause ? t(CAUSES[x.cause].action) : "";
    case "usedUp":
      return t("No other account here has room: wait, or use another provider");
    case "runsOut":
      return reset
        ? t("No other account here has room; once used up, it is back {reset}", { reset })
        : t("No other account here has room");
    case "cooling":
      return t("It comes back by itself");
    case "failedTries":
      return t("Open it to see the errors");
    case "keySpent":
      return t("Its requests are blocked until then; raise the limit in magpie to go on sooner");
    case "keyRunsOut":
      return t("Raise the limit in magpie, or its requests are blocked once it is used up");
    case "otherModel":
      return t("Check it again, or stop using this account for the model");
    case "aiCards":
      return t("Open the chat to confirm or cancel");
    default:
      return "";
  }
}

/** An event in a line, without its time. */
export function eventText(
  e: HubEvent,
  { names, windowName = same, periodName = same, who: whoOf }: HubTextOptions = {},
): string {
  const who = whoOf ? whoOf(e.scope, e.model || "") : hubWho(e.scope, names, e.model);
  const cause = e.cause ? t(CAUSES[e.cause].label) : "";
  const window = windowName(e.window || "");
  const name = e.scope.name;
  switch (e.kind) {
    case "itemOpened": {
      let note = "";
      if (e.closed === "off") note = ` · ${t("now switched off")}`;
      else if (e.closed === "removed") note = ` · ${t("now removed")}`;
      return `${who} ${cause}${note}`;
    }
    case "itemRecovered":
      return t("{who} is working again", { who });
    case "itemQuiet":
      return t("{who}: no {cause} for 24 h", { who, cause });
    case "quotaOut":
      return t("{who}: {window} used up", { who, window });
    case "quotaBack":
      return t("{who}: {window} available again", { who, window });
    case "rateLimited":
      return e.n === 1
        ? t("{who} rate-limited once", { who })
        : t("{who} rate-limited {n} times", { who, n: e.n ?? 0 });
    case "keyLimitHit":
      return t("Gateway key {name}: {period} limit reached, requests blocked", {
        name,
        period: periodName(e.window || ""),
      });
    case "keyLimitReset":
      return t("Gateway key {name}: {period} limit reset", { name, period: periodName(e.window || "") });
    case "newModel":
      return e.models
        ? t("First requests to {n} models: {models}", { n: e.models.length, models: e.models.join(t(", ")) })
        : t("First request to {model}", { model: name });
    case "answeredByOther":
      return t("{n} {n:request|requests} to {model} answered by {served}", {
        n: fmtCount(e.n ?? 0),
        model: name,
        served: e.served || "",
      });
    case "aiChange": {
      const title = e.action?.title || "";
      return e.action?.status === "failed"
        ? t("AI change failed: {title}", { title })
        : t("AI changed: {title}", { title });
    }
  }
}

/** The range's requests another model answered, with the pair of models with the most when it is not all of them. */
export function answeredByOtherText(x: NonNullable<HubFailures["answeredByOther"]>): string {
  const pair = `${x.model} → ${x.served}`;
  return x.most === x.requests
    ? t("Answered by another model {n}: {pair}", { n: fmtCount(x.requests), pair })
    : t("Answered by another model {n}, most often {pair}", { n: fmtCount(x.requests), pair });
}

/** A page address's view and parameters; a filter may have several values (EventLink). */
export type HubLink = Record<string, string>;
export type EventLink = Record<string, string | string[]>;

/** Where an item leads: the Failures item or message, the Accounts row (by account or key), the AI thread or the event's. */
export function needLink(x: NeedItem): EventLink {
  if (x.kind === "errors") return { view: "anomalies", period: "24h", msg: x.failures?.msg || "", records: "1" };
  if (x.event) return eventLink(x.event);
  if (x.kind === "cause") return { view: "anomalies", fi: x.id };
  if (x.kind === "aiCards") return { view: "ai", thread: x.scope.id };
  if (x.kind === "otherModel") return { view: "checks" };
  return { view: "accounts", row: `${x.scope.kind === "key" ? "k" : "a"}:${x.scope.id}` };
}

/** Where an event leads: the Failures item, the Accounts row, the cause, Usage of the model, its requests, or the AI card. */
export function eventLink(e: HubEvent): EventLink {
  switch (e.kind) {
    case "itemOpened":
    case "itemQuiet":
      return { view: "anomalies", fi: e.attentionId || "" };
    case "rateLimited":
      return { view: "anomalies", fo: "limitHit" };
    case "newModel":
      return { view: "usage", model: e.models ?? e.scope.id };
    case "answeredByOther": {
      const { day = "", served = "" } = e;
      return { view: "requests", mode: "records", period: "custom", from: day, to: day, model: e.scope.id, served };
    }
    case "aiChange":
      return { view: "ai", thread: e.scope.id, ...(e.action ? { card: e.action.id } : {}) };
    default:
      return { view: "accounts", row: `${e.scope.kind === "key" ? "k" : "a"}:${e.scope.id}` };
  }
}
