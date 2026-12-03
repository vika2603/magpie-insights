// Data for the page's views. Statistics are computed on the local ledger, so any time range and
// dimension combination is answered locally. magpie is still asked for what the ledger lacks:
// per-request counts (requests, failures, cancels, retries; each ledger row is one attempt),
// quotas and their history, the account list, gateway-key settings and limits (admin key), and
// retried request details.

export { buildAccountLookup } from "../lookup.ts";
export { accounts } from "./accounts.ts";
export type { AnalysisOptions } from "./analysis.ts";
export { analysis } from "./analysis.ts";
export type { AnomaliesOptions } from "./anomalies.ts";
export { anomalies, causeOf, cleanMessage, KINDS, kindOf } from "./anomalies.ts";
export { pace, quotaBurn } from "./common.ts";
export { filterOptions, filtersOf, parseFilter } from "./filter.ts";
export { overview, previousWindow } from "./overview.ts";
export { buildCopyPacket } from "./packet.ts";
export type { RequestsOptions } from "./requests.ts";
export { buildLiveTrace, requestsView } from "./requests.ts";
export type * from "./types.ts";
