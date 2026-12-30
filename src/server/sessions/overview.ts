// What a session was charged for: its context request by request, its cost by kind of token and by model, and what it
// paid to send again what a cache had held.
import type { LossCause } from "../../shared/cacheLoss.ts";
import { NONE_KEY } from "../../shared/constants.ts";
import type { SessionOverview } from "../../shared/session.ts";
import { paidFor, pricesOf, type Turn } from "../cacheLoss.ts";
import { chargedAt } from "../rates.ts";
import { isCall, type LedgerTurn, modelsByCost } from "./turns.ts";

/** Points of the context's chart. */
const CONTEXT_POINTS = 240;
/** The cost is given by kind of token where the prices account for this share of it. */
const PRICED = 0.9;

const chargeOf = (x: LedgerTurn): Turn => ({
  // All of one session, whatever its requests name.
  session: "session",
  subagent: x.subagent,
  agent: x.agentName || x.agent,
  key: x.key === NONE_KEY ? "" : x.keyName,
  account: x.accountId,
  model: `${x.provider}/${x.model}`,
  day: "",
  t: x.time,
  end: x.end,
  input: x.in,
  output: x.out,
  read: x.cr,
  written: x.cw,
  cost: x.unpriced ? 0 : x.cost,
  failed: x.kind !== "ok" || x.handedOn,
  turn: !x.purpose,
  counted: true,
});

/** The largest context of each run of neighbours, as many runs as the chart has points, with what was lost in it. */
function contextOf(
  turns: readonly LedgerTurn[],
  charges: readonly Turn[],
  lost: ReadonlyMap<Turn, number>,
): SessionOverview["context"] {
  const said = turns
    .map((x, k) => ({ t: x.t, tokens: x.in + x.cr + x.cw, lost: lost.get(charges[k]) ?? 0, on: charges[k] }))
    .filter((x) => x.tokens > 0 && x.on.turn && !x.on.failed && !x.on.subagent);
  const run = Math.max(1, Math.ceil(said.length / CONTEXT_POINTS));
  const out: SessionOverview["context"] = [];
  for (let k = 0; k < said.length; k += run) {
    const some = said.slice(k, k + run);
    const top = some.reduce((a, b) => (b.tokens > a.tokens ? b : a));
    const sum = some.reduce((s, x) => s + x.lost, 0);
    out.push({ t: top.t, tokens: top.tokens, ...(sum > 0 ? { lost: sum } : {}) });
  }
  return out;
}

export function overviewOf(turns: LedgerTurn[]): Omit<SessionOverview, "id"> {
  const charges = turns.map(chargeOf);
  const prices = pricesOf(charges);
  const parts = { read: 0, written: 0, input: 0, output: 0 };
  let cost = 0;
  let known = 0;
  for (const r of charges) {
    if (!(r.cost > 0)) continue;
    cost += r.cost;
    const at = chargedAt(prices.get(r.model) ?? [], r);
    if (!at) continue;
    const of = {
      read: r.read * at.rates.read,
      written: r.written * at.write * at.rates.input,
      input: r.input * at.rates.input,
      output: r.output * at.rates.output,
    };
    const sum = of.read + of.written + of.input + of.output;
    if (!sum) continue;
    known += r.cost;
    // The parts of a request come to what it cost, though its price is worked out.
    for (const k of ["read", "written", "input", "output"] as const) parts[k] += (of[k] / sum) * r.cost;
  }

  const lost = new Map<Turn, number>();
  const causes = new Map<LossCause, { cause: LossCause; cost: number; requests: number }>();
  // Whether the last account still served others is not looked for: here it is only told that the session changed it.
  for (const { r, missed } of paidFor(charges, prices, () => false)) {
    if (!missed) continue;
    lost.set(r, missed.lost);
    const c = causes.get(missed.cause) ?? { cause: missed.cause, cost: 0, requests: 0 };
    causes.set(missed.cause, c);
    c.cost += missed.lost;
    c.requests++;
  }
  const byCause = [...causes.values()].sort((a, b) => b.cost - a.cost);

  return {
    context: contextOf(turns, charges, lost),
    parts: cost > 0 && known >= PRICED * cost ? parts : null,
    models: modelsByCost(turns).map((model) => {
      const its = turns.filter((x) => (x.model || x.requested) === model);
      return { model, cost: its.reduce((s, x) => s + x.cost, 0), requests: its.filter(isCall).length };
    }),
    loss: {
      cost: byCause.reduce((s, c) => s + c.cost, 0),
      requests: byCause.reduce((s, c) => s + c.requests, 0),
      causes: byCause,
    },
  };
}
