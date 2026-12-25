// magpie's record of one request's routing, as the page shows it: who it was tried on, whom it was weighed on before
// that, and whether it stayed with who answered its conversation last.
import type { RequestRoute } from "../shared/requestRoute.ts";
import { type AccountLookup, traceAccount } from "./lookup.ts";
import { ApiError, type RouteRecord, type RouteRecordSeat } from "./magpie.ts";
import { cleanMessage } from "./views/common.ts";

interface RouteSource {
  routeRecord(id: number, at: number): Promise<{ route?: RouteRecord | null }>;
}

/** An account as the page names it. magpie gives its provider within the model, and its id within the pin. */
function seatOf(lookup: AccountLookup | null, s: RouteRecordSeat) {
  const full = s.model || "";
  const cut = full.indexOf("/");
  const provider = cut > 0 ? full.slice(0, cut) : "";
  const pin = s.account?.startsWith(`${provider}/`) ? s.account.slice(provider.length + 1) : "";
  const written = s.who || s.name || provider;
  return {
    ...traceAccount(lookup, provider, pin || s.who || "", written),
    provider: s.name || provider,
    model: full.slice(cut + 1),
  };
}

const weighed = (lookup: AccountLookup | null, s: RouteRecordSeat) => ({
  ...seatOf(lookup, s),
  used: typeof s.used === "number" ? Math.round(s.used) : null,
  ...(s.rest?.until ? { restUntil: s.rest.until } : {}),
  ...(s.why ? { left: s.why } : {}),
});

/** The routing of request `id`, made at `at` ms; `gone` when magpie has no record of it any more. */
export async function requestRoute(
  magpie: RouteSource,
  lookup: AccountLookup | null,
  { id, at }: { id: number; at: number },
): Promise<RequestRoute> {
  let route: RouteRecord | null | undefined;
  try {
    ({ route } = await magpie.routeRecord(id, at));
  } catch (e) {
    if (!(e instanceof ApiError) || e.status !== 404) throw e;
  }
  if (!route) return { gone: true, tries: [], order: [], left: [] };
  return {
    ...(route.affinity ? { kept: { kept: Boolean(route.affinity.kept), why: route.affinity.why || "" } } : {}),
    tries: (route.tries || []).map((x) => ({
      ...seatOf(lookup, x),
      ok: Boolean(x.done) && !x.fail && !x.error && (x.status || 200) < 400,
      status: x.status || 0,
      error: x.error || x.fail ? cleanMessage(x.error || x.fail || "") : "",
      ms: x.ms || 0,
    })),
    order: (route.order || []).map((s) => weighed(lookup, s)),
    left: (route.left || []).map((s) => weighed(lookup, s)),
  };
}
