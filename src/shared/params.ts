// Page URL parameters that are not view data. The service's view cache and the page's view cache
// both key a view by the remaining parameters (`viewDataKey`), so they agree on when two URLs show
// the same data.

/**
 * magpie's appearance and language, whether the page loads its script from the service (`ext`,
 * src/server/page.ts), and the origin of magpie's window in a browser (`_o`, src/ui/magpieBridge.ts),
 * carried on every page URL.
 */
export const APPEARANCE_PARAMS = ["theme", "tk", "bc", "lang", "ext", "_o"] as const;

/**
 * Page-only state: per-view memory (`m`), scroll (`y`), the tab-switch marker, the place among the
 * page's steps (`hist`, src/ui/navHistory.ts), and controls that sort or show data the page already
 * has (trend metric and split, analysis cells as values or shares, key sort, account state, the failures view's
 * open cause and resolved items, and the accounts view's open row, sort, key tab and disabled accounts).
 */
export const UI_PARAMS = [
  "m",
  "y",
  "tab",
  "hist",
  "tm",
  "td",
  "share",
  "ks",
  "as",
  "fo",
  "fr",
  "row",
  "asort",
  "ktab",
  "off",
] as const;

/** AI dock and assistant state; only the AI view reads them, and it is never cached. */
const AI_PARAMS = ["coai", "thread", "am", "shareVision", "showPacket"] as const;

/**
 * Request mechanics: `ls`, `dv`, `av` and `nv` are the versions of the filter option lists, the date
 * picker's days, the AI models and threads and the account names the page has (a view leaves each
 * out while it is current), `lv` and `mv` the ledger and magpie versions of the shown view (the
 * `version` operation), `export` asks a page document for its view's full table, and `nf` is still
 * sent by pages of earlier builds.
 */
const TRANSPORT_PARAMS = ["format", "token", "ls", "dv", "av", "nv", "lv", "mv", "sync", "export", "nf"] as const;

const NON_DATA = new Set<string>([...APPEARANCE_PARAMS, ...UI_PARAMS, ...AI_PARAMS, ...TRANSPORT_PARAMS]);

function isDataParam(name: string): boolean {
  return !NON_DATA.has(name);
}

/** `view` plus the data parameters in a stable order. */
export function viewDataKey(q: URLSearchParams, view = q.get("view") || "overview"): string {
  const pairs: [string, string][] = [];
  for (const [k, v] of q) if (k !== "view" && isDataParam(k)) pairs.push([k, v]);
  pairs.sort((a, b) => {
    if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
    if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
    return 0;
  });
  return [`view=${view}`, ...pairs.map(([k, v]) => `${k}=${v}`)].join("&");
}
