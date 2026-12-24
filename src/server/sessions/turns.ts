// A session's requests as the ledger has them, and what they say of the session as a whole.
import type { CauseId } from "../../shared/causes.ts";
import { DAY } from "../../shared/constants.ts";
import { filterValueOf } from "../../shared/filters.ts";
import type { SessionHead, SessionTurn } from "../../shared/session.ts";
import type { Ledger, RowTable } from "../ledger.ts";
import { UNPRICED } from "../ledger.ts";
import { DIMENSIONS, isProbe, select, upKeyLabel } from "../stats.ts";
import { localStamp, maskKeys } from "../util.ts";
import { classify } from "../views/attention.ts";
import { recordKind } from "../views/requests.ts";

/** A request of the session with what joining, the header and the AI's tool need besides what the page gets. */
export interface LedgerTurn extends SessionTurn {
  time: number;
  agent: string;
  agentName: string;
  handedOn: boolean;
  keyName: string;
  /** The cause of a failed, blocked or cancelled request (views/attention.ts classify); "" for an answered one. */
  cause: CauseId | "";
}

function turnOf(tb: RowTable, i: number): LedgerTurn {
  const kind = recordKind(tb, i);
  return {
    at: 0,
    time: tb.t[i],
    t: localStamp(tb.t[i], tb.clock),
    kind,
    status: tb.status[i],
    requested: tb.req.at(i),
    model: tb.model.at(i),
    account: tb.account.at(i) || upKeyLabel(tb, i) || tb.providerName.at(i) || tb.provider.at(i),
    accountId: DIMENSIONS.account.id(tb, i),
    in: tb.in[i],
    out: tb.out[i],
    cr: tb.cr[i],
    cw: tb.cw[i],
    reasoning: tb.reasoning[i],
    cost: tb.cost[i],
    ...((tb.flags[i] & UNPRICED) !== 0 ? { unpriced: true } : {}),
    ms: tb.ms[i],
    ttft: tb.ttft[i],
    stop: tb.stop.at(i),
    error: maskKeys(tb.err.at(i)).slice(0, 1200),
    subagent: tb.subagent.at(i),
    upBytes: tb.upBytes[i],
    upSys: tb.upSys[i],
    upTools: tb.upTools[i],
    agent: tb.agent.at(i),
    agentName: tb.agentName.at(i),
    handedOn: tb.handedOn[i] === 1,
    keyName: DIMENSIONS.callerKey.name(tb, i),
    cause: kind === "ok" ? "" : classify(tb, i),
  };
}

/**
 * Every request of session `id` the ledger keeps, oldest first. A rolled-up day holds entries instead of its rows,
 * so its rows are read from its saved segment.
 */
export function sessionTurns(ledger: Ledger, id: string): LedgerTurn[] {
  const filters = { session: filterValueOf(id) };
  const out: LedgerTurn[] = [];
  const disk = new Set<number>();
  // Without windows the table is left as it is, and is read before anything else may move its rows.
  const tb = ledger.rowsFor([]);
  const { idx } = select(tb, { start: Number.NEGATIVE_INFINITY, end: Number.POSITIVE_INFINITY }, filters);
  for (let k = 0; k < idx.length; k++) {
    const i = idx[k];
    const d = Math.floor(tb.t[i] / DAY);
    if (ledger.frozen.has(d)) disk.add(d);
    else if (!isProbe(tb, i)) out.push(turnOf(tb, i));
  }
  for (const d of disk) {
    const day = ledger.dayRows(d);
    if (!day) continue;
    const rows = select(day, { start: d * DAY, end: (d + 1) * DAY }, filters);
    for (let k = 0; k < rows.idx.length; k++) if (!isProbe(day, rows.idx[k])) out.push(turnOf(day, rows.idx[k]));
  }
  out.sort((a, b) => a.time - b.time);
  out.forEach((x, k) => {
    x.at = k;
  });
  return out;
}

export const mostOf = (values: string[]): string => {
  const n = new Map<string, number>();
  for (const v of values) if (v) n.set(v, (n.get(v) || 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1])[0]?.[0] || "";
};

/** Models that served `turns`, the costliest first. */
export function modelsByCost(turns: LedgerTurn[]): string[] {
  const costs = new Map<string, number>();
  for (const x of turns) {
    const m = x.model || x.requested;
    if (m) costs.set(m, (costs.get(m) || 0) + x.cost);
  }
  return [...costs].sort((a, b) => b[1] - a[1]).map(([m]) => m);
}

export function headOf(turns: LedgerTurn[], folder: string): SessionHead {
  const first = turns[0].time;
  const last = turns[turns.length - 1].time;
  return {
    agent: mostOf(turns.map((x) => x.agentName || x.agent)),
    folder,
    title: "",
    models: modelsByCost(turns),
    cost: turns.reduce((s, x) => s + x.cost, 0),
    calls: turns.filter((x) => !x.handedOn && x.kind !== "rejected").length,
    errors: turns.filter((x) => x.kind === "error").length,
    first: turns[0].t,
    last: turns[turns.length - 1].t,
    durationMs: last - first,
  };
}

/** The turn as the page gets it. */
export function sent(x: LedgerTurn): SessionTurn {
  const { time: _t, agent: _a, agentName: _n, handedOn: _h, keyName: _k, cause: _c, ...rest } = x;
  return rest;
}
