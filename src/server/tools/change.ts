// How a write action describes its change on the confirmation card: magpie's values before and after it in plain
// words, read when the action is planned and again when it is confirmed, and the rules of its risk.
//
// Risk, from what a change does to traffic, whether it can be undone and whether money is at stake:
// - low: blocks no traffic, raises no spend, and is undone from the card or needs no undo: an alias, a raised cap, a
//   new group, a read-only short-lived key, quota visibility, a display or alert setting, a sync;
// - medium: can block or slow part of the traffic, or lets spend grow: setting, lowering or removing a limit or cap,
//   changing which models or accounts a key may use (every one included), a routing group's members or routing, a
//   fallback, a short-lived key that can spend, an agent's field, a setting that changes how magpie counts usage;
// - high: blocks a class of traffic at once, or deletes what cannot be restored from the card: deleting or replacing a
//   group, a read-only key, a key allowed no model, an agent's model, dropping several limits at once.
// An impact line of tone danger raises the risk to high (see planWriteAction).
import { DAY } from "../../shared/constants.ts";
import { fmtCompact, fmtMoney } from "../../shared/format.ts";
import { currentLang, t } from "../../shared/i18n.ts";
import type { ActionChangeRow, ActionRisk } from "../../shared/types.ts";
import type { LedgerReader } from "../ledger.ts";
import type { AccountLookup, ResolvedKey } from "../lookup.ts";
import type {
  AccountGroupsResponse,
  GatewayKeyLimit,
  GatewayKeyRecord,
  GatewayKeysResponse,
  Magpie,
} from "../magpie.ts";
import { runMagpieCli } from "./cli.ts";
import { parseGroupHead } from "./configCli.ts";
import { capsSomething, findGroup } from "./steps.ts";
import { writeRoute } from "./write/route.ts";

/** A limit as magpie stores it on a key (gateway-keys/limit-key takes the same shape). */
export interface StoredLimit {
  period?: string;
  days?: number;
  hours?: number;
  cost?: number;
  tokens?: number;
  models?: string[];
  account?: string;
  accountWindow?: string;
  usedPct?: number;
  /** Cache reads count toward the limit's tokens (`--cache-reads`). */
  cacheReads?: boolean;
  /**
   * When the limit's usage starts counting. A day, week or month limit has it only once reset, and counts from the
   * start of its period without it; magpie sets it when a total, rolling or account window limit is added. A limit
   * replaced in place keeps it; one removed and added back loses it, and magpie ignores it in a limit it is sent.
   */
  since?: string;
}

/** Each field of a stored limit, as magpie 2026-12 stores one, and the type of its value. */
const LIMIT_FIELDS: Record<keyof StoredLimit, "string" | "number" | "boolean" | "strings"> = {
  period: "string",
  days: "number",
  hours: "number",
  cost: "number",
  tokens: "number",
  models: "strings",
  account: "string",
  accountWindow: "string",
  usedPct: "number",
  cacheReads: "boolean",
  since: "string",
};

const LIMIT_PERIODS = new Set(["day", "week", "month", "total", "days", "hours", "account"]);

/** A text value that may reach the CLI as an option's value: not empty, not read as an option, on one line. */
const safeText = (v: unknown): boolean =>
  typeof v === "string" && v !== "" && !v.startsWith("-") && !/[\0\r\n]/.test(v);

/**
 * `v` as a stored limit, or null when it is not one: every field one magpie stores, of its type, with a known period.
 * A limit from a tool's arguments is checked with it, so nothing else reaches magpie; a limit read from magpie is, before
 * an undo is offered that would send it back.
 */
export function knownLimit(v: unknown): StoredLimit | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  for (const [field, value] of Object.entries(v)) {
    const type = LIMIT_FIELDS[field as keyof StoredLimit];
    if (!type) return null;
    if (value === undefined || value === null) continue;
    if (type === "string" && !safeText(value)) return null;
    if (type === "number" && !(typeof value === "number" && Number.isFinite(value) && value >= 0)) return null;
    if (type === "boolean" && typeof value !== "boolean") return null;
    if (type === "strings" && !(Array.isArray(value) && value.every(safeText))) return null;
  }
  const l = v as StoredLimit;
  return typeof l.period === "string" && LIMIT_PERIODS.has(l.period) ? { ...l } : null;
}

/** A limit's fields that cap something, without its reset time, each emptiness left out and its models in order. */
function limitKey(l: StoredLimit): string {
  const rec = l as Record<string, unknown>;
  const fields = Object.keys(rec)
    .filter((f) => {
      const v = rec[f];
      return f !== "since" && v !== undefined && v !== null && v !== "" && v !== 0 && v !== false;
    })
    .filter((f) => !(Array.isArray(rec[f]) && !(rec[f] as unknown[]).length))
    .sort();
  return JSON.stringify(fields.map((f) => [f, f === "models" ? [...(l.models || [])].sort() : rec[f]]));
}

/** Whether two limits are the same limit: every field that caps something is equal; when each was reset is not. */
export function sameLimit(a: StoredLimit, b: StoredLimit): boolean {
  return limitKey(a) === limitKey(b);
}

/** A limit as magpie takes it in a call: without its reset time, which magpie keeps or drops by itself. */
export function sendableLimit({ since: _, ...l }: StoredLimit): StoredLimit {
  return l;
}

/**
 * A key as magpie's management API lists it. magpie leaves out every field that is empty, so a missing cap is none,
 * a missing list allows everything and a missing switch is off.
 */
export interface KeyRecord extends Omit<GatewayKeyRecord, "limit" | "moreLimits"> {
  limit?: StoredLimit | null;
  moreLimits?: StoredLimit[] | null;
  maxSessions?: number | null;
  readOnly?: boolean;
  quotas?: boolean;
  memory?: boolean;
}

type Reads = Pick<Magpie, "adminRead">;

/** A management API read made now, not from the cache; null when it fails. */
async function freshRead<T>(magpie: Reads, path: string): Promise<T | null> {
  try {
    return await magpie.adminRead<T>(path);
  } catch {
    return null;
  }
}

/** The keys as magpie has them now; null without an admin key or when the read fails. */
export async function freshKeys(magpie: Reads & { hasAdmin: boolean }): Promise<KeyRecord[] | null> {
  if (!magpie.hasAdmin) return null;
  const res = await freshRead<GatewayKeysResponse>(magpie, "gateway-keys");
  return Array.isArray(res?.keys) ? (res.keys as KeyRecord[]) : null;
}

/** How the values before a change are read: magpie's management API with the admin key, else the local magpie CLI. */
export interface ReadContext {
  magpie: Reads & { hasAdmin: boolean; key?: string };
  /** Whether the local magpie CLI can run. */
  cli: boolean;
  bin?: string;
}

/** Whether `ctx` reads through the CLI: on the CLI route of the change (write/route.ts), with the CLI's executable. */
export const readsCli = (ctx: ReadContext): boolean => writeRoute(ctx) === "cli" && Boolean(ctx.bin);

type AccountGroupRecord = NonNullable<AccountGroupsResponse["groups"]>[number];

/**
 * The account groups as magpie has them now; null when they cannot be read. The CLI lists a group's members in a form
 * this plugin does not read, so through it only "no groups at all" is known.
 */
export async function freshGroups(ctx: ReadContext): Promise<AccountGroupRecord[] | null> {
  if (ctx.magpie.hasAdmin) {
    const res = await freshRead<AccountGroupsResponse>(ctx.magpie, "account-groups");
    return Array.isArray(res?.groups) ? res.groups : null;
  }
  if (!readsCli(ctx)) return null;
  const out = await cliRead(ctx.bin, ["gateway-key", "groups"]);
  return out?.startsWith("No account groups") ? [] : null;
}

/** What is known of a key's settings; null where magpie's value could not be read. */
export interface KeyFacts {
  /** The limits that cap something, in magpie's order. */
  limits: StoredLimit[] | null;
  /** What the key used toward each of them. */
  used: GatewayKeyLimit[] | null;
  /** magpie's list: empty allows every model, ["-"] none. */
  models: string[] | null;
  /** Empty allows every account. */
  accounts: string[] | null;
  /** 0 is no cap. */
  maxConcurrency: number | null;
  maxSessions: number | null;
  readOnly: boolean | null;
  quotas: boolean | null;
  memory: boolean | null;
}

export const UNKNOWN_KEY: KeyFacts = {
  limits: null,
  used: null,
  models: null,
  accounts: null,
  maxConcurrency: null,
  maxSessions: null,
  readOnly: null,
  quotas: null,
  memory: null,
};

/** A key's settings from the management API, which leaves out every field that is empty. */
export function factsOfRecord(k: KeyRecord): KeyFacts {
  let used: GatewayKeyLimit[] = [];
  if (k.usedAll?.length) used = k.usedAll;
  else if (k.used) used = [k.used];
  return {
    limits: keyLimits(k),
    used,
    models: k.models ?? [],
    accounts: k.accounts ?? [],
    maxConcurrency: k.maxConcurrency || 0,
    maxSessions: k.maxSessions || 0,
    readOnly: Boolean(k.readOnly),
    quotas: Boolean(k.quotas),
    memory: Boolean(k.memory),
  };
}

/** A key as magpie lists it. */
export interface ListedKey {
  id: string;
  name: string;
  facts: KeyFacts;
  /**
   * magpie's management API refuses to change it, as another key than the one asking with that may manage magpie or
   * use Magpie Memory.
   */
  guarded?: boolean;
}

/** Whether `masked`, as magpie shows a key ("sk-ab…cd"), can be `key`. */
function isMaskOf(masked: string | undefined, key: string | undefined): boolean {
  const [head, tail] = (masked ?? "").split("…");
  return Boolean(key && head && tail && key.startsWith(head) && key.endsWith(tail));
}

const KEY_LIST_COLUMNS = ["ID", "NAME", "STATE", "GATEWAY KEY", "LIMIT", "MODELS", "ACCOUNTS", "ACCESS"];

/**
 * The keys in the table `magpie gateway-key list` prints. Cells are split at runs of two or more spaces rather than at
 * the header's columns, because the key cell is masked shorter than magpie printed it; a row that does not split into
 * every column is left out. Only the values the table shows in full are taken: no limit ("-"), every or no model,
 * every account, and the access; a cell that names models, accounts or limits is left unread, as the table may
 * shorten it.
 */
export function parseKeyList(text: string): ListedKey[] {
  const rows = text
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => l.trim().split(/\s{2,}/));
  if (rows[0]?.join("|") !== KEY_LIST_COLUMNS.join("|")) return [];
  return rows.slice(1).flatMap((cells) => {
    if (cells.length !== KEY_LIST_COLUMNS.length) return [];
    const [id, name, , , limit, models, accounts, access] = cells;
    let modelList: string[] | null = null;
    if (models === "all") modelList = [];
    else if (models === "none") modelList = ["-"];
    let readOnly: boolean | null = null;
    if (access === "full") readOnly = false;
    else if (access === "read-only") readOnly = true;
    const facts: KeyFacts = {
      ...UNKNOWN_KEY,
      limits: limit === "-" ? [] : null,
      used: limit === "-" ? [] : null,
      models: modelList,
      accounts: accounts === "all" ? [] : null,
      readOnly,
    };
    return [{ id, name: name || id, facts }];
  });
}

/** The keys as magpie has them now, by the API or the CLI; null when neither can read them. */
export async function readKeys(ctx: ReadContext): Promise<ListedKey[] | null> {
  if (ctx.magpie.hasAdmin) {
    const keys = await freshKeys(ctx.magpie);
    return (
      keys?.map((k) => ({
        id: k.id,
        name: k.name || k.id,
        facts: factsOfRecord(k),
        guarded: Boolean(k.admin || k.memory) && !isMaskOf(k.masked, ctx.magpie.key),
      })) ?? null
    );
  }
  if (!readsCli(ctx)) return null;
  const out = await cliRead(ctx.bin, ["gateway-key", "list"]);
  return out === null ? null : parseKeyList(out);
}

/** A routing group as `magpie group <id>` shows it: its name, routing, stickiness, own models and patterns. */
export interface ShownRoutingGroup {
  id: string;
  name: string;
  routing: string;
  stays: string;
  /** The models the group names itself, not those a pattern matched. */
  models: string[];
  patterns: string[];
}

/**
 * Reads the CLI's view of one routing group; null when the text is not one. Models a pattern matched are listed among
 * its models, marked "by pattern", and are left out: the group names the pattern, listed under its patterns.
 */
export function parseRoutingGroup(text: string): ShownRoutingGroup | null {
  const lines = text.split("\n");
  const head = parseGroupHead(lines[0] || "");
  if (!head) return null;
  const field = (name: string): string =>
    lines.map((l) => new RegExp(`^\\s+${name}\\s+(\\S+)`).exec(l)?.[1]).find(Boolean) || "";
  const models: string[] = [];
  const patterns: string[] = [];
  let section = "";
  for (const l of lines.slice(1)) {
    // A section's first line starts with its name; the lines after it are indented past the name.
    const label = /^\s+([a-z]+)\s{2,}/.exec(l)?.[1];
    if (label) section = label;
    const rest = label ? l.replace(/^\s+[a-z]+\s+/, "") : l.trim();
    const model = /^\d+\s+(\S+)/.exec(rest);
    const pattern = /^(\S+)\s+\d+\s+models?\b/.exec(rest);
    if (section === "models" && model && !/\bby pattern\s*$/.test(rest)) models.push(model[1]);
    else if (section === "patterns" && pattern) patterns.push(pattern[1]);
  }
  const routing = field("routing");
  const stays = field("stays");
  return routing && stays ? { id: head.id, name: head.name, routing, stays, models, patterns } : null;
}

/**
 * A key named by its id or exact name in the last 7 days of usage records, by its newest row; null when none has it.
 * Older rows are not read, so planning never scans the whole ledger.
 */
export function keyFromRecords(ref: string, ledger: Pick<LedgerReader, "rowsFor">, now: number): ResolvedKey | null {
  const start = now - 7 * DAY;
  const tb = ledger.rowsFor([{ start, end: now }]);
  const byId = tb.key.index.get(ref);
  const byName = tb.keyName.index.get(ref);
  if (byId === undefined && byName === undefined) return null;
  for (let i = tb.lowerBound(now) - 1, from = tb.lowerBound(start); i >= from; i--) {
    if (tb.key.ids[i] !== byId && tb.keyName.ids[i] !== byName) continue;
    const id = tb.key.at(i);
    return id ? { id, name: tb.keyName.at(i) || id } : null;
  }
  return null;
}

/** The trimmed output of a magpie CLI read, or null when it cannot run or fails. */
export async function cliRead(bin: string | undefined, args: string[]): Promise<string | null> {
  if (!bin) return null;
  const res = await runMagpieCli(args, { bin, timeoutMs: 5000 });
  return res.ok ? res.stdout : null;
}

/** Joins names in a card's text. */
export const joinNames = (names: readonly string[]): string => names.join(currentLang() === "en" ? ", " : "、");

/** Sentences of a card's text, one after another. */
export const sentences = (parts: readonly string[]): string =>
  parts.filter(Boolean).join(currentLang() === "en" ? " " : "");

/** A list in a card's text, or None when it is empty. */
export const listText = (list: readonly string[]): string => (list.length ? joinNames(list) : t("None"));

/** A row for a field whose value changes; none when it stays the same. */
export function rowIf(label: string, before: string | null, after: string): ActionChangeRow[] {
  return before === after ? [] : [{ label, before, after }];
}

const RISKS: readonly ActionRisk[] = ["low", "medium", "high"];

export const maxRisk = (...risks: ActionRisk[]): ActionRisk =>
  RISKS[Math.max(0, ...risks.map((r) => RISKS.indexOf(r)))];

/** Whole dollars without cents. */
export const usd = (n: number): string => (Number.isInteger(n) ? `$${n}` : fmtMoney(n));

export const capText = (n: number | null | undefined): string => (n && n > 0 ? String(n) : t("No cap"));

export const onOff = (on: boolean | undefined): string => (on ? t("On") : t("Off"));

/** A key's models as magpie stores them: none listed allows every model, "-" allows none. */
export function modelsText(models: readonly string[] | null | undefined): string {
  if (!models?.length) return t("All models");
  if (models[0] === "-") return t("None (MCP servers only)");
  return joinNames(models);
}

/** A key's or a group's accounts in readable form; none listed on a key allows every account. */
export function accountsText(
  refs: readonly string[] | null | undefined,
  lookup: AccountLookup,
  groupNames: Map<string, string> | null,
): string {
  if (!refs?.length) return t("All accounts");
  return joinNames(refs.map((r) => lookup.formatRef(r, groupNames)));
}

/** A key's limits that cap something, in magpie's order: the numbers limit remove and reset take, from 1. */
export function keyLimits(k: KeyRecord): StoredLimit[] {
  return [k.limit, ...(k.moreLimits || [])].filter(capsSomething);
}

/** A stored limit's period as the CLI names it: day, week, month, account, or 7d and 24h. */
export function periodName(l: StoredLimit): string {
  if (l.period === "days") return `${l.days}d`;
  if (l.period === "hours") return `${l.hours}h`;
  return l.period || "";
}

export function capLabel(period: string, metric: "cost" | "tokens"): string {
  const cost = metric === "cost";
  if (period === "day") return cost ? t("Daily spend limit") : t("Daily token limit");
  if (period === "week") return cost ? t("Weekly spend limit") : t("Weekly token limit");
  if (period === "month") return cost ? t("Monthly spend limit") : t("Monthly token limit");
  if (period === "total") return cost ? t("Total spend limit") : t("Total token limit");
  if (period === "account") return cost ? t("Account window spend limit") : t("Account window token limit");
  const m = /^(\d+)([dh])$/.exec(period);
  if (m?.[2] === "d")
    return cost
      ? t("Spend limit per {n} {n:day|days}", { n: m[1] })
      : t("Token limit per {n} {n:day|days}", { n: m[1] });
  if (m?.[2] === "h")
    return cost
      ? t("Spend limit per {n} {n:hour|hours}", { n: m[1] })
      : t("Token limit per {n} {n:hour|hours}", { n: m[1] });
  return cost ? t("Spend limit per {period}", { period }) : t("Token limit per {period}", { period });
}

export const tokensText = (n: number): string => t("{n} {n:token|tokens}", { n: fmtCompact(n) });

/** "per day", "per 7 days", "in total": a limit's period after its amount. */
export function perPeriod(period: string): string {
  if (period === "day") return t("per day");
  if (period === "week") return t("per week");
  if (period === "month") return t("per month");
  if (period === "total") return t("in total");
  if (period === "account") return t("per account window");
  const m = /^(\d+)([dh])$/.exec(period);
  if (m?.[2] === "d") return t("per {n} {n:day|days}", { n: m[1] });
  if (m?.[2] === "h") return t("per {n} {n:hour|hours}", { n: m[1] });
  return period;
}

/** "$10", "1.0M tokens" or both. */
export function amountText(cost: number | undefined, tokens: number | undefined): string {
  const parts = [cost ? usd(cost) : "", tokens ? tokensText(tokens) : ""].filter(Boolean);
  return parts.length === 2 ? t("{a} and {b}", { a: parts[0], b: parts[1] }) : parts[0] || "";
}

/** A limit in a few words: "$10 per day", or an account window's limit as its row shows it. */
export function limitPhrase(l: StoredLimit): string {
  if (l.period === "account") return accountLimitText(l);
  const phrase = t("{amount} {per}", { amount: amountText(l.cost, l.tokens), per: perPeriod(periodName(l)) });
  return l.models?.length ? `${phrase} · ${l.models.join(", ")}` : phrase;
}

/** Whether two limits are of the one kind magpie keeps a single limit of: one period and models, or one window. */
export function sameKind(a: StoredLimit, b: StoredLimit): boolean {
  const models = (l: StoredLimit) => [...(l.models || [])].sort().join(",");
  if (a.period === "account" || b.period === "account")
    return a.period === b.period && a.account === b.account && a.accountWindow === b.accountWindow;
  return periodName(a) === periodName(b) && models(a) === models(b);
}

/** A label within an English sentence starts in lower case; other languages have no case to change. */
export const inSentence = (label: string): string =>
  currentLang() === "en" ? label.charAt(0).toLowerCase() + label.slice(1) : label;

/** An account window limit in one line: the account, its window, where it stops the key, and its caps. */
function accountLimitText(l: StoredLimit): string {
  return [
    l.account,
    l.accountWindow,
    l.usedPct ? t("stop at {pct}%", { pct: l.usedPct }) : "",
    l.cost ? usd(l.cost) : "",
    l.tokens ? tokensText(l.tokens) : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

/** The fields a limit sets, each with its label: a period's spend and tokens, or an account window. */
function limitFields(l: StoredLimit): { id: string; label: string; value: string }[] {
  if (l.period === "account") return [{ id: "account", label: t("Account window limit"), value: accountLimitText(l) }];
  const period = periodName(l);
  const models = l.models?.length ? l.models.join(", ") : "";
  const label = (metric: "cost" | "tokens") =>
    models ? `${capLabel(period, metric)} · ${models}` : capLabel(period, metric);
  const out: { id: string; label: string; value: string }[] = [];
  if (l.cost) out.push({ id: `${period}|cost|${models}`, label: label("cost"), value: usd(l.cost) });
  if (l.tokens) out.push({ id: `${period}|tokens|${models}`, label: label("tokens"), value: tokensText(l.tokens) });
  return out;
}

/**
 * Rows of a key's limits before and after a change, one per kind of cap: a key may hold several of one kind, which
 * are listed together. Without the limits before (null), the rows of the limits after have no value before.
 */
export function limitRows(before: readonly StoredLimit[] | null, after: readonly StoredLimit[]): ActionChangeRow[] {
  const fields = new Map<string, { label: string; before: string[]; after: string[] }>();
  const add = (list: readonly StoredLimit[], side: "before" | "after") => {
    for (const l of list)
      for (const f of limitFields(l)) {
        const entry = fields.get(f.id) ?? { label: f.label, before: [], after: [] };
        entry[side].push(f.value);
        fields.set(f.id, entry);
      }
  };
  if (before) add(before, "before");
  add(after, "after");
  return [...fields.values()].flatMap((f) => rowIf(f.label, before ? listText(f.before) : null, listText(f.after)));
}

/**
 * The names an account reference can have in the usage records ("provider/account", lowercased): its email, id and
 * alias when the lookup knows it, else the reference itself.
 */
export function accountNames(ref: string, lookup: AccountLookup): string[] {
  const lower = ref.toLowerCase();
  const info = lookup.byPin.get(lower) || lookup.byUser.get(lower);
  if (!info?.provider) return [lower];
  return [info.email, info.id, info.alias].filter(Boolean).map((x) => `${info.provider}/${x}`.toLowerCase());
}

/**
 * The accounts a key's list allows and keeps out, by the names the usage records use; null when a group it names
 * cannot be read. `@group` and `!@group` stand for the group's members, `provider/!account` keeps one out.
 */
export function accountRule(
  refs: readonly string[],
  lookup: AccountLookup,
  groups: readonly { id: string; name: string; accounts?: string[] }[] | null,
): { allow: string[] | null; deny: string[] } | null {
  const allow: string[] = [];
  const deny: string[] = [];
  for (const ref of refs) {
    const negGroup = ref.startsWith("!@");
    if (negGroup || ref.startsWith("@")) {
      const g = groups && findGroup(groups, ref.slice(negGroup ? 2 : 1));
      if (!g) return null;
      for (const a of g.accounts || []) (negGroup ? deny : allow).push(...accountNames(a, lookup));
      continue;
    }
    const neg = /^([^/]+)\/!(.+)$/.exec(ref);
    if (neg) deny.push(...accountNames(`${neg[1]}/${neg[2]}`, lookup));
    else allow.push(...accountNames(ref, lookup));
  }
  return { allow: allow.length ? allow : null, deny };
}
