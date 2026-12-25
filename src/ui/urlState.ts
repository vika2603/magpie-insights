// The page's state lives in its URL: a reload, a navigation-mode page load and the service all
// read the same parameters. Kept current with history.replaceState where the frame allows it.
import { SHARES, type Share } from "../shared/analysisTable";
import { isCause } from "../shared/causes";
import { API_DIMS, type ApiDim, FILTERS, PERIOD_NAMES, TREND_METRICS, type TrendMetric } from "../shared/constants";
import { formatFilterValue, parseFilterValue } from "../shared/filters";
import { APPEARANCE_PARAMS, rangeParams, resolveView, UI_PARAMS } from "../shared/params";
import type { FilterState, ViewLink } from "../shared/types";
import { ACCOUNT_SORTS, type AccountSort, KEY_TABS, type KeyTab } from "./accountsOrder";
import { ACCT_STATES, RANGE_PARAMS } from "./constants";

/** Parameters to set in the page URL; null, undefined or "" removes one. */
export type UrlChanges = Record<string, string | number | null | undefined>;

export { TREND_METRICS, type TrendMetric };

/** Columns the gateway key table sorts by. */
export const KEY_SORTS = ["cost", "share", "calls", "avgCost", "tokens", "hitRate", "errors"] as const;
export type KeySort = (typeof KEY_SORTS)[number];

const oneOf = <T extends string>(list: readonly T[], v: string): v is T => (list as readonly string[]).includes(v);

/** Controls that only sort or show data the page already has. */
export interface LocalUi {
  trendMetric: TrendMetric;
  trendDim: ApiDim | "";
  share: Share;
  /** The analysis's list of what made up the change is unfolded. */
  causesOpen: boolean;
  keySort: { by: KeySort; desc: boolean };
  /** The failures view's open cause panel, a cause id or "". */
  failOpen: string;
  /** The failures view shows its recently resolved items. */
  failResolved: boolean;
  /** The failures view's needs-you item to bring into view (`Attention.id`), as the hub links to it; or "". */
  failItem: string;
  /** The hub's needs-you strip shows every item, not only the first three. */
  needsAll: boolean;
  acctState: string;
  /** The accounts view's open row, `a:<account id>` or `k:<key id>`; `row` in the URL, as Usage's `open` is data. */
  open: string;
  acctSort: AccountSort;
  keyTab: KeyTab;
  /** The accounts view's disabled and removed accounts are shown. */
  showOff: boolean;
  /** The AI page's conversation list is folded away. */
  sideFolded: boolean;
  /** The session open in the requests view, by its id, or "". */
  session: string;
  /** The time of the request that session is opened at, or "" for its start. */
  sessionAt: string;
}

export const DEFAULT_LOCAL_UI: LocalUi = {
  trendMetric: "cost",
  trendDim: "",
  share: "value",
  causesOpen: false,
  keySort: { by: "cost", desc: true },
  failOpen: "",
  failResolved: false,
  failItem: "",
  needsAll: false,
  acctState: "all",
  open: "",
  acctSort: "urgent",
  keyTab: "limited",
  showOff: false,
  sideFolded: false,
  session: "",
  sessionAt: "",
};

/** Each control's URL parameter and how its value is written there. */
const LOCAL_UI_PARAMS: { [K in keyof LocalUi]: [name: string, text: (value: LocalUi[K]) => string] } = {
  trendMetric: ["tm", (v) => v],
  trendDim: ["td", (v) => v],
  share: ["share", (v) => v],
  causesOpen: ["why", (v) => (v ? "1" : "")],
  keySort: ["ks", (v) => `${v.by}:${v.desc ? "d" : "a"}`],
  failOpen: ["fo", (v) => v],
  failResolved: ["fr", (v) => (v ? "1" : "")],
  failItem: ["fi", (v) => v],
  needsAll: ["nm", (v) => (v ? "1" : "")],
  acctState: ["as", (v) => v],
  open: ["row", (v) => v],
  acctSort: ["asort", (v) => v],
  keyTab: ["ktab", (v) => v],
  showOff: ["off", (v) => (v ? "1" : "")],
  sideFolded: ["sb", (v) => (v ? "0" : "")],
  session: ["sid", (v) => v],
  sessionAt: ["st", (v) => v],
};

const localUiText = <K extends keyof LocalUi>(key: K, value: LocalUi[K]): string => LOCAL_UI_PARAMS[key][1](value);

export function readLocalUi(q: URLSearchParams): LocalUi {
  const d = DEFAULT_LOCAL_UI;
  const get = (key: keyof LocalUi): string => q.get(LOCAL_UI_PARAMS[key][0]) || "";
  const tm = get("trendMetric");
  const td = get("trendDim");
  const share = get("share");
  const [by, dir] = get("keySort").split(":");
  const as = get("acctState");
  const open = get("open");
  const asort = get("acctSort");
  const ktab = get("keyTab");
  const fo = get("failOpen");
  return {
    trendMetric: oneOf(TREND_METRICS, tm) ? tm : d.trendMetric,
    trendDim: oneOf(API_DIMS, td) ? td : d.trendDim,
    share: oneOf(SHARES, share) ? share : d.share,
    causesOpen: get("causesOpen") === "1",
    keySort: oneOf(KEY_SORTS, by) ? { by, desc: dir !== "a" } : d.keySort,
    failOpen: isCause(fo) ? fo : d.failOpen,
    failResolved: get("failResolved") === "1",
    failItem: get("failItem"),
    needsAll: get("needsAll") === "1",
    acctState: ACCT_STATES.some(([id]) => id === as) ? as : d.acctState,
    open: /^[ak]:./.test(open) ? open : d.open,
    acctSort: oneOf(ACCOUNT_SORTS, asort) ? asort : d.acctSort,
    keyTab: oneOf(KEY_TABS, ktab) ? ktab : d.keyTab,
    showOff: get("showOff") === "1",
    sideFolded: get("sideFolded") === "0",
    session: get("session"),
    sessionAt: get("sessionAt"),
  };
}

/** The URL parameters of changed controls; a control back at its default leaves the URL. */
export function localUiChanges(patch: Partial<LocalUi>): UrlChanges {
  const out: UrlChanges = {};
  for (const key of Object.keys(patch) as (keyof LocalUi)[]) {
    const value = patch[key];
    if (value === undefined) continue;
    const text = localUiText(key, value);
    out[LOCAL_UI_PARAMS[key][0]] = text === localUiText(key, DEFAULT_LOCAL_UI[key]) ? null : text;
  }
  return out;
}

export function writeUrl(q: URLSearchParams): void {
  try {
    // The entry's state holds its place among the page's steps (navHistory.ts).
    window.history.replaceState(window.history.state, "", `?${q}`);
  } catch {
    /* some sandboxed frames refuse it; the state still travels with the next navigation */
  }
}

const set = (q: URLSearchParams, changes: UrlChanges): void => {
  for (const [k, v] of Object.entries(changes)) {
    if (v === null || v === undefined || v === "") q.delete(k);
    else q.set(k, String(v));
  }
};

export interface HrefContext {
  view: string;
  /** Thread of the open dock on a data view, carried along as `coai=1&thread=…`. */
  dock: { open: boolean; thread: string };
  model: string;
}

/** Controls of the page as a whole, which every view's address carries: the AI page's folded conversation list. */
const PAGE_UI_PARAMS = ["sb"];

/**
 * The page URL after `changes`. Leaving a view remembers its own parameters in `m`; a tab click
 * (`tab`) brings back the target view's, any other view change carries range and filters over.
 */
export function nextHref(current: URLSearchParams, ctx: HrefContext, changes: UrlChanges): string {
  const keepDock = (q: URLSearchParams, target: string): void => {
    if (target === "ai" || "coai" in changes || !ctx.dock.open) return;
    q.set("coai", "1");
    if (ctx.dock.thread && !q.has("thread")) q.set("thread", ctx.dock.thread);
  };
  if (!changes.view || changes.view === ctx.view) {
    const q = new URLSearchParams(current);
    set(q, changes);
    keepDock(q, ctx.view);
    // Other data starts at its list's first page; a change of the page's own controls leaves the list where it is.
    const other = Object.keys(changes).some((k) => !(UI_PARAMS as readonly string[]).includes(k));
    if (other && !("page" in changes)) q.delete("page");
    return `?${q}`;
  }
  const { tab, ...rest } = changes;
  let memory: Record<string, string> = {};
  try {
    memory = JSON.parse(current.get("m") || "{}");
  } catch {
    /* a hand-edited URL */
  }
  // A memory under `overview` from before Usage had its own id goes where its address opens (resolveView).
  if (memory.overview && !memory.usage && resolveView(new URLSearchParams(memory.overview)) === "usage") {
    memory.usage = memory.overview;
    delete memory.overview;
  }
  const own = new URLSearchParams();
  const pageWide = new Set<string>([...APPEARANCE_PARAMS, ...PAGE_UI_PARAMS, "view", "m"]);
  for (const [k, v] of current) if (!pageWide.has(k)) own.set(k, v);
  if (window.scrollY) own.set("y", String(Math.round(window.scrollY)));
  else own.delete("y");
  memory[ctx.view] = own.toString();

  const target = String(changes.view);
  const q = new URLSearchParams(tab ? memory[target] || "" : "");
  if (!tab) {
    for (const k of [...RANGE_PARAMS, ...FILTERS]) if (current.has(k)) q.set(k, current.get(k)!);
  } else if (!memory[target] && target !== "ai") {
    for (const k of RANGE_PARAMS) if (current.has(k)) q.set(k, current.get(k)!);
  }
  set(q, rest);
  keepDock(q, target);
  if (ctx.model && !("am" in rest)) q.set("am", ctx.model);
  for (const k of [...APPEARANCE_PARAMS, ...PAGE_UI_PARAMS]) if (current.has(k)) q.set(k, current.get(k)!);
  q.set("view", target);
  delete memory[target];
  if (Object.keys(memory).length) q.set("m", JSON.stringify(memory));
  return `?${q}`;
}

/** Parameters an address keeps when a link opens another view or other data: the dock's and those of every view. */
const LINK_KEEPS = new Set<string>([...APPEARANCE_PARAMS, ...PAGE_UI_PARAMS, "m", "hist", "coai", "thread", "am"]);

/** The changes that show what `link` names and nothing the page at `current` was narrowed to. */
export function linkChanges({ to, later }: ViewLink, current: URLSearchParams, now = Date.now()): UrlChanges {
  const out: UrlChanges = {};
  for (const k of current.keys()) if (!LINK_KEEPS.has(k)) out[k] = null;
  if (!later || now < later.until) return { ...out, ...to };
  const rest = Object.entries(to).filter(([k]) => !RANGE_PARAMS.includes(k));
  return { ...out, ...Object.fromEntries(rest), ...later.range };
}

/** Versions of the filter lists (`ls`), days (`dv`), AI meta (`av`) and account names (`nv`) the page has; see TRANSPORT_PARAMS. */
export interface HeldVersions {
  ls?: string;
  dv?: string;
  av?: string;
  nv?: string;
}

/**
 * Query of a `format=json` request for the page at `search`; the transport adds format, token and lang.
 * The answer leaves out each part whose version in `held` is current.
 */
export function jsonParams(search: string, held: HeldVersions = {}): URLSearchParams {
  const q = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  for (const k of [...APPEARANCE_PARAMS, ...UI_PARAMS]) q.delete(k);
  for (const [k, v] of Object.entries(held)) if (v !== undefined) q.set(k, v);
  return q;
}

/**
 * The range and filters a page URL asks for, read as the service's parseFilter reads them, to show a choice
 * while its view loads. A custom range the service turns down shows as asked until the view arrives.
 */
export function requestedFilter(q: URLSearchParams): FilterState {
  const period = q.get("period") || "today";
  let f: FilterState;
  if (period === "custom" || period === "day") {
    const from = (period === "day" ? q.get("day") : q.get("from")) || "";
    const to = (period === "day" ? q.get("day") : q.get("to")) || "";
    f = { range: "custom", from, to, fromAt: q.get("fromAt") || "", toAt: q.get("toAt") || "" };
  } else if (period === "hours") {
    f = { range: "hours", hours: Number(q.get("hours")) || 0 };
  } else {
    f = { range: Object.hasOwn(PERIOD_NAMES, period) ? (period as keyof typeof PERIOD_NAMES) : "today" };
  }
  for (const k of FILTERS) {
    const spec = parseFilterValue(q.get(k));
    if (spec) f[k] = formatFilterValue(spec.values, spec.exclude);
  }
  return f;
}

/** The range and filters of a view as a page URL asks for them: requestedFilter the other way round. */
export function filterParams(f: FilterState): URLSearchParams {
  const q = new URLSearchParams(rangeParams(f) ?? {});
  for (const k of FILTERS) if (f[k]) q.set(k, f[k]);
  return q;
}

/** Range and filters an AI question is scoped to: only when the page has a filter or `scoped`. */
export function scopeParams(q: URLSearchParams): URLSearchParams {
  const out = new URLSearchParams();
  if (q.has("scoped") || FILTERS.some((k) => q.has(k))) {
    for (const k of [...RANGE_PARAMS, ...FILTERS]) if (q.has(k)) out.set(k, q.get(k)!);
    out.set("scoped", "1");
  }
  return out;
}
