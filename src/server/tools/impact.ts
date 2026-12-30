// What a planned change would have met in recent traffic, from the plugin's own usage records: a key's spend against
// a new limit, its peak of requests at once against a new cap, and the requests a change would leave out. Reads only
// the last 7 or 30 days through the ledger's view reader.

import { requestsText } from "../../shared/causes.ts";
import { DAY, HOUR } from "../../shared/constants.ts";
import { fmtCount, fmtMoney } from "../../shared/format.ts";
import { t } from "../../shared/i18n.ts";
import type { ActionImpactLine, ActionTone } from "../../shared/types.ts";
import type { LedgerReader, RowTable } from "../ledger.ts";
import { isRequest, isUsage } from "../stats.ts";
import { joinNames, tokensText, usd } from "./change.ts";

/** What to measure for a change. Account names are lowercased "provider/account", as the usage records name them. */
export type ImpactQuery =
  /** A key's spend or tokens per period against a new cap; `models` limits the count to those models. */
  | { kind: "limit"; key: string; period: string; cost?: number; tokens?: number; models?: string[] }
  /** A key's requests at once against a new cap. */
  | { kind: "concurrency"; key: string; cap: number }
  /** The models a key used that a new list (model ids or patterns such as claude/*) leaves out; [] allows none. */
  | { kind: "models"; key: string; allow: string[] }
  /** Traffic of `keys` through accounts a change leaves out: those not in `allow` (null: any) or in `deny`. */
  | { kind: "accounts"; keys: string[]; allow: string[] | null; deny: string[] }
  /** Every model request of a key, which read-only access stops. */
  | { kind: "key"; key: string }
  /** Requests that asked for a model id, such as a routing group's group/<id>. */
  | { kind: "asked"; model: string }
  /** Requests a provider served, `name` as the card names it. */
  | { kind: "provider"; provider: string; name: string };

type Reader = Pick<LedgerReader, "rowsFor">;

interface Span {
  tb: RowTable;
  from: number;
  to: number;
}

/** The items of the last `days` days: a range of the table, which stays valid only until the ledger is read again. */
function lastDays(ledger: Reader, days: number, now: number): Span {
  const start = now - days * DAY;
  const tb = ledger.rowsFor([{ start, end: now }]);
  return { tb, from: tb.lowerBound(start), to: tb.lowerBound(now) };
}

/** The ids of `keys` in the table's key column; a key no row has is left out. */
function keyIds(tb: RowTable, keys: readonly string[]): Set<number> {
  const ids = new Set<number>();
  for (const k of keys) {
    const id = tb.key.index.get(k);
    if (id !== undefined) ids.add(id);
  }
  return ids;
}

/** Whether a model pattern from magpie (provider/model, provider/*, group/<id>) names any of `ids`. */
function matches(pattern: string, ids: readonly string[]): boolean {
  const p = pattern.toLowerCase();
  if (!p.includes("*")) return ids.includes(p);
  const re = new RegExp(`^${p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);
  return ids.some((id) => re.test(id));
}

/** The model ids a row answers to: the served provider/model, then the model or group the agent asked for. */
function modelIds(tb: RowTable, i: number): string[] {
  const served = `${tb.provider.at(i)}/${tb.model.at(i)}`.toLowerCase();
  const asked = tb.req.at(i).toLowerCase();
  return asked && asked !== served ? [served, asked] : [served];
}

/** Tokens a key limit counts: input, output and cache writes; magpie counts cache reads only when told to. */
const limitTokens = (tb: RowTable, i: number): number => tb.in[i] + tb.out[i] + tb.cw[i];

const line = (tone: ActionTone, text: string): ActionImpactLine => ({ tone, text });

const join = (a: string, b: string): string => t("{a}; {b}", { a, b });

/** A number of requests: "1 request", "3 requests". */

const noTraffic = (days: number): ActionImpactLine =>
  line("ok", t("No traffic from this key in the last {days} {days:day|days}", { days }));

/** "a (12), b (3) and 2 more", most first. */
function topList(counts: Map<string, number>, max = 3): string {
  const top = [...counts].sort((a, b) => b[1] - a[1]);
  const shown = joinNames(top.slice(0, max).map(([name, n]) => `${name} (${fmtCount(n)})`));
  return top.length > max ? t("{list} and {n} more", { list: shown, n: top.length - max }) : shown;
}

interface Period {
  /** One period, ms. */
  span: number;
  /** Days measured: whole periods within the last 7 or 30 days. */
  days: number;
  unit: "day" | "week" | "month" | "d" | "h";
  n: number;
}

function periodOf(period: string): Period {
  if (period === "day") return { span: DAY, days: 7, unit: "day", n: 1 };
  if (period === "week") return { span: 7 * DAY, days: 28, unit: "week", n: 1 };
  if (period === "month") return { span: 30 * DAY, days: 30, unit: "month", n: 1 };
  const m = /^(\d+)([dh])$/.exec(period);
  const n = Math.max(1, Number(m?.[1]) || 1);
  if (m?.[2] === "h") return { span: n * HOUR, days: 7, unit: "h", n };
  if (n > 30) return { span: 30 * DAY, days: 30, unit: "month", n };
  const days = n <= 7 ? 7 : 30;
  return { span: n * DAY, days, unit: "d", n };
}

/** A key's use in each period, oldest first, against `cap`. */
function limitLine(
  sums: number[],
  cap: number,
  fmt: (v: number) => string,
  fmtCap: (v: number) => string,
  p: Period,
): ActionImpactLine {
  const total = sums.reduce((a, b) => a + b, 0);
  if (!total) return noTraffic(p.days);
  const limit = fmtCap(cap);
  if (p.unit === "month") {
    const ratio = total / cap;
    const text = join(
      t("Last 30 days: {total} in all", { total: fmt(total) }),
      t("{pct} of {limit}", { pct: `${Math.round(ratio * 100)}%`, limit }),
    );
    if (ratio > 1) return line("danger", text);
    return line(ratio > 0.8 ? "warn" : "ok", text);
  }
  const blocks = sums.length;
  const over = sums.filter((s) => s > cap).length;
  const avg = fmt(total / blocks);
  const { n } = p;
  let head = t("Last 7 days: {avg} a day on average", { avg });
  if (p.unit === "week") head = t("Last 4 weeks: {avg} a week on average", { avg });
  else if (p.unit === "h") head = t("Last 7 days: {avg} per {n} {n:hour|hours} on average", { avg, n });
  else if (p.unit === "d" && p.days === 7) head = t("Last 7 days: {avg} per {n} {n:day|days} on average", { avg, n });
  else if (p.unit === "d") head = t("Last 30 days: {avg} per {n} {n:day|days} on average", { avg, n });
  if (!over) return line("ok", join(head, t("never over {limit}", { limit })));
  let tail = t("{over} of {blocks} {blocks:period|periods} over {limit}", { over, blocks, limit });
  if (p.unit === "day") tail = t("{over} of {blocks} {blocks:day|days} over {limit}", { over, blocks, limit });
  else if (p.unit === "week") tail = t("{over} of {blocks} {blocks:week|weeks} over {limit}", { over, blocks, limit });
  return line(over * 2 >= blocks ? "danger" : "warn", join(head, tail));
}

function limitImpact(q: Extract<ImpactQuery, { kind: "limit" }>, ledger: Reader, now: number): ActionImpactLine[] {
  const p = periodOf(q.period);
  const blocks = Math.max(1, Math.floor((p.days * DAY) / p.span));
  const cost = new Array<number>(blocks).fill(0);
  const tokens = new Array<number>(blocks).fill(0);
  const models = q.models?.length ? q.models : null;
  const { tb, from, to } = lastDays(ledger, p.days, now);
  const ids = keyIds(tb, [q.key]);
  for (let i = from; i < to; i++) {
    if (!ids.has(tb.key.ids[i]) || !isUsage(tb, i)) continue;
    if (models && !models.some((m) => matches(m, modelIds(tb, i)))) continue;
    const b = blocks - 1 - Math.floor((now - 1 - tb.t[i]) / p.span);
    if (b < 0) continue;
    cost[b] += tb.cost[i];
    tokens[b] += limitTokens(tb, i);
  }
  const out: ActionImpactLine[] = [];
  if (q.cost) out.push(limitLine(cost, q.cost, fmtMoney, usd, p));
  if (q.tokens) out.push(limitLine(tokens, q.tokens, tokensText, tokensText, p));
  // A key without traffic says so once, not once per cap.
  return out.length === 2 && out[0].text === out[1].text ? [out[0]] : out;
}

/** The most of a key's requests in flight at once over 7 days, and for how long more than `cap` were. */
function concurrencyImpact(
  q: Extract<ImpactQuery, { kind: "concurrency" }>,
  ledger: Reader,
  now: number,
): ActionImpactLine[] {
  const { tb, from, to } = lastDays(ledger, 7, now);
  const ids = keyIds(tb, [q.key]);
  const starts: number[] = [];
  const ends: number[] = [];
  for (let i = from; i < to; i++) {
    // Rows read from agents' session files never passed magpie's gateway; a row without a duration overlaps nothing.
    if (!ids.has(tb.key.ids[i]) || !isRequest(tb, i) || tb.source.ids[i] !== 0 || tb.ms[i] <= 0) continue;
    starts.push(tb.t[i]);
    ends.push(tb.t[i] + tb.ms[i]);
  }
  if (!starts.length) return [noTraffic(7)];
  starts.sort((a, b) => a - b);
  ends.sort((a, b) => a - b);
  let live = 0;
  let peak = 0;
  let aboveMs = 0;
  let since = 0;
  for (let s = 0, e = 0; s < starts.length; ) {
    // An end at the moment of a start goes first: back-to-back requests do not overlap.
    const isStart = starts[s] < ends[e];
    const at = isStart ? starts[s++] : ends[e++];
    const wasAbove = live > q.cap;
    live += isStart ? 1 : -1;
    if (!wasAbove && live > q.cap) since = at;
    else if (wasAbove && live <= q.cap) aboveMs += at - since;
    peak = Math.max(peak, live);
  }
  // The requests still in flight after the last start end one by one.
  if (live > q.cap) aboveMs += ends[ends.length - 1 - q.cap] - since;
  if (peak <= q.cap)
    return [
      line(
        "ok",
        t("Last 7 days: at most {requests} at once, within {cap}", { requests: requestsText(peak), cap: q.cap }),
      ),
    ];
  return [
    line(
      "warn",
      t("Last 7 days: up to {requests} at once; {minutes} min above {cap}, when the extra ones would wait", {
        requests: requestsText(peak),
        minutes: Math.max(1, Math.ceil(aboveMs / 60000)),
        cap: q.cap,
      }),
    ),
  ];
}

function modelsImpact(q: Extract<ImpactQuery, { kind: "models" }>, ledger: Reader, now: number): ActionImpactLine[] {
  const { tb, from, to } = lastDays(ledger, 7, now);
  const ids = keyIds(tb, [q.key]);
  const left = new Map<string, number>();
  let all = 0;
  let out = 0;
  for (let i = from; i < to; i++) {
    if (!ids.has(tb.key.ids[i]) || !isRequest(tb, i)) continue;
    const n = tb.weight(i);
    all += n;
    const models = modelIds(tb, i);
    if (q.allow.some((m) => matches(m, models))) continue;
    out += n;
    const name = `${tb.provider.at(i)}/${tb.model.at(i)}`;
    left.set(name, (left.get(name) ?? 0) + n);
  }
  if (!all) return [noTraffic(7)];
  if (!out) return [line("ok", t("Every model the key used in the last 7 days stays allowed"))];
  return [
    line(
      out * 2 >= all ? "danger" : "warn",
      t("Last 7 days: {requests} used models the new list leaves out: {models}", {
        requests: requestsText(out),
        models: topList(left),
      }),
    ),
  ];
}

function accountsImpact(
  q: Extract<ImpactQuery, { kind: "accounts" }>,
  ledger: Reader,
  now: number,
): ActionImpactLine[] {
  const { tb, from, to } = lastDays(ledger, 7, now);
  const ids = keyIds(tb, q.keys);
  const left = new Map<string, number>();
  let all = 0;
  let out = 0;
  let cost = 0;
  for (let i = from; i < to; i++) {
    if (!ids.has(tb.key.ids[i]) || !isUsage(tb, i)) continue;
    const n = isRequest(tb, i) ? tb.weight(i) : 0;
    all += n;
    const name = `${tb.provider.at(i)}/${tb.account.at(i)}`;
    const acc = name.toLowerCase();
    if ((!q.allow || q.allow.includes(acc)) && !q.deny.includes(acc)) continue;
    out += n;
    cost += tb.cost[i];
    if (n) left.set(name, (left.get(name) ?? 0) + n);
  }
  if (!all)
    return [
      q.keys.length === 1
        ? noTraffic(7)
        : line("ok", t("No traffic in the last 7 days from the keys this change affects")),
    ];
  if (!out) return [line("ok", t("No traffic in the last 7 days went through the accounts this change leaves out"))];
  return [
    line(
      out * 2 >= all ? "danger" : "warn",
      t("Last 7 days: {requests} ({cost}) went through accounts this change leaves out: {accounts}", {
        requests: requestsText(out),
        cost: fmtMoney(cost),
        accounts: topList(left),
      }),
    ),
  ];
}

function keyImpact(q: Extract<ImpactQuery, { kind: "key" }>, ledger: Reader, now: number): ActionImpactLine[] {
  const { tb, from, to } = lastDays(ledger, 7, now);
  const ids = keyIds(tb, [q.key]);
  let n = 0;
  let cost = 0;
  for (let i = from; i < to; i++) {
    if (!ids.has(tb.key.ids[i]) || !isUsage(tb, i)) continue;
    if (isRequest(tb, i)) n += tb.weight(i);
    cost += tb.cost[i];
  }
  if (!n) return [noTraffic(7)];
  return [
    line(
      "danger",
      t("Last 7 days: {requests} to models ({cost}); a read-only key can make none of them", {
        requests: requestsText(n),
        cost: fmtMoney(cost),
      }),
    ),
  ];
}

function askedImpact(q: Extract<ImpactQuery, { kind: "asked" }>, ledger: Reader, now: number): ActionImpactLine[] {
  const { tb, from, to } = lastDays(ledger, 7, now);
  const model = q.model.toLowerCase();
  let n = 0;
  let cost = 0;
  for (let i = from; i < to; i++) {
    if (!isUsage(tb, i) || tb.req.at(i).toLowerCase() !== model) continue;
    if (isRequest(tb, i)) n += tb.weight(i);
    cost += tb.cost[i];
  }
  if (!n) return [line("ok", t("No request asked for {model} in the last 7 days", { model: q.model }))];
  return [
    line(
      "warn",
      t("Last 7 days: {requests} ({cost}) asked for {model}", {
        requests: requestsText(n),
        cost: fmtMoney(cost),
        model: q.model,
      }),
    ),
  ];
}

function providerImpact(
  q: Extract<ImpactQuery, { kind: "provider" }>,
  ledger: Reader,
  now: number,
): ActionImpactLine[] {
  const { tb, from, to } = lastDays(ledger, 7, now);
  const id = tb.provider.index.get(q.provider);
  let n = 0;
  let cost = 0;
  if (id !== undefined)
    for (let i = from; i < to; i++) {
      if (tb.provider.ids[i] !== id || !isUsage(tb, i)) continue;
      if (isRequest(tb, i)) n += tb.weight(i);
      cost += tb.cost[i];
    }
  if (!n) return [line("ok", t("No request went through {provider} in the last 7 days", { provider: q.name }))];
  return [
    line(
      "warn",
      t("Last 7 days: {requests} ({cost}) went through {provider}", {
        requests: requestsText(n),
        cost: fmtMoney(cost),
        provider: q.name,
      }),
    ),
  ];
}

/** The impact lines of a change on the last 7 or 30 days of traffic. */
export function changeImpact(q: ImpactQuery, ledger: Reader, now = Date.now()): ActionImpactLine[] {
  switch (q.kind) {
    case "limit":
      return limitImpact(q, ledger, now);
    case "concurrency":
      return concurrencyImpact(q, ledger, now);
    case "models":
      return modelsImpact(q, ledger, now);
    case "accounts":
      return accountsImpact(q, ledger, now);
    case "key":
      return keyImpact(q, ledger, now);
    case "asked":
      return askedImpact(q, ledger, now);
    case "provider":
      return providerImpact(q, ledger, now);
  }
}
