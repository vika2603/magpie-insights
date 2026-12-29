// Page URL parameters that are not view data, and the view an address opens. The service's view cache
// and the page's view cache both key a view by the remaining parameters (`viewDataKey`), so they agree
// on when two URLs show the same data.
import { DEFAULT_VIEW, FILTERS, VIEW_IDS, type ViewId } from "./constants.ts";
import type { FilterState } from "./types.ts";

/**
 * Parameters only Usage reads: its data parameters `open` (an expanded key row) and `trend` (a split by another
 * dimension), its page-only `tm`, `td` (trend metric and dimension) and `ks` (key sort), and every filter.
 */
const USAGE_PARAMS: readonly string[] = ["open", "trend", "tm", "td", "ks", ...FILTERS];

/**
 * The view an address opens, read alike by the service and the page. Usage's addresses named it `overview` before it
 * had its own id, so an `overview` address (or one without a view) that carries a parameter of Usage opens Usage. A
 * view that does not exist opens the default.
 */
export function resolveView(q: URLSearchParams): ViewId {
  const asked = q.get("view") || "overview";
  if (asked === "overview" && USAGE_PARAMS.some((k) => q.get(k))) return "usage";
  return (VIEW_IDS as readonly string[]).includes(asked) ? (asked as ViewId) : DEFAULT_VIEW;
}

/** The range of `f` as the page's address names it; null for N whole days, which it has no name for. */
export function rangeParams(f: FilterState): Record<string, string> | null {
  if (f.range === "days") return null;
  if (f.range === "hours") return { period: "hours", hours: String(f.hours) };
  if (f.range !== "custom") return { period: f.range };
  const { from = "", to = "", fromAt = "", toAt = "" } = f;
  return { period: "custom", from, to, ...(fromAt ? { fromAt } : {}), ...(toAt ? { toAt } : {}) };
}

/**
 * magpie's appearance and language, whether the page loads its script from the service (`ext`,
 * src/server/page.ts), and the origin of magpie's window in a browser (`_o`, src/ui/magpieBridge.ts),
 * carried on every page URL.
 */
export const APPEARANCE_PARAMS = ["theme", "tk", "bc", "lang", "ext", "_o"] as const;

/**
 * Page-only state: per-view memory (`m`), scroll (`y`), the tab-switch marker, the place among the
 * page's steps (`hist`, src/ui/navHistory.ts), and controls that sort or show data the page already
 * has (trend metric and split, analysis cells as values or shares, its unfolded causes, key sort, account state, the
 * failures view's open cause, resolved items and the item a link points at, the hub's unfolded needs-you strip, the
 * accounts view's open row, sort, key tab and disabled accounts, the AI page's folded conversation list, and the session
 * open in the requests view, which is read by itself, with the time of the request it is opened at).
 */
export const UI_PARAMS = [
  "m",
  "y",
  "tab",
  "hist",
  "tm",
  "td",
  "share",
  "why",
  "ks",
  "as",
  "fo",
  "fr",
  "fi",
  "nm",
  "row",
  "asort",
  "ktab",
  "off",
  "sb",
  "sid",
  "st",
] as const;

/**
 * AI dock and assistant state, and the action card an address points at (`card`, as the hub links to an AI change);
 * only the AI view reads them, and it is never cached.
 */
const AI_PARAMS = ["coai", "thread", "am", "shareVision", "showPacket", "card"] as const;

/** Asks a page document for its entrance, as page/boot.js does; the page takes it out of its address. */
export const ENTER_PARAM = "enter";

/**
 * Request mechanics: `ls`, `dv`, `av` and `nv` are the versions of the filter option lists, the date
 * picker's days, the AI models and threads and the account names the page has (a view leaves each
 * out while it is current), `lv` and `mv` the ledger and magpie versions of the shown view (the
 * `version` operation), `export` asks a page document for its view's full table, and `nf` is still
 * sent by pages of earlier builds.
 */
const TRANSPORT_PARAMS = [
  "format",
  "token",
  "ls",
  "dv",
  "av",
  "nv",
  "lv",
  "mv",
  "sync",
  "export",
  "nf",
  ENTER_PARAM,
] as const;

const NON_DATA = new Set<string>([...APPEARANCE_PARAMS, ...UI_PARAMS, ...AI_PARAMS, ...TRANSPORT_PARAMS]);

function isDataParam(name: string): boolean {
  return !NON_DATA.has(name);
}

/** `view` plus the data parameters in a stable order. */
export function viewDataKey(q: URLSearchParams, view: string = resolveView(q)): string {
  const pairs: [string, string][] = [];
  for (const [k, v] of q) if (k !== "view" && isDataParam(k)) pairs.push([k, v]);
  pairs.sort((a, b) => {
    if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
    if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
    return 0;
  });
  return [`view=${view}`, ...pairs.map(([k, v]) => `${k}=${v}`)].join("&");
}
