// A session's requests as the ledger has them, and what they say of the session as a whole.
import type { CauseId } from "../../shared/causes.ts";
import { NONE_KEY } from "../../shared/constants.ts";
import { filterValueOf, formatFilterValue } from "../../shared/filters.ts";
import type { SessionAgents, SessionHead, SessionQuestions, SessionTurn } from "../../shared/session.ts";
import type { TimeWindow } from "../../shared/types.ts";
import type { Ledger, RowTable } from "../ledger.ts";
import { UNPRICED } from "../ledger.ts";
import { answeredByOther, DIMENSIONS, EVERY, eachRow, type Filters, isProbe, upKeyLabel } from "../stats.ts";
import { type DayClock, localStamp, maskKeys } from "../util.ts";
import { classify } from "../views/attention.ts";
import { recordKind } from "../views/requests.ts";
import { folderName } from "../views/sessions.ts";
import { type Asked, questionFinder } from "./asked.ts";
import type { MagpieSession } from "./magpie.ts";

/** A request of the session with what joining, the header and the AI's tool need besides what the page gets. */
export interface LedgerTurn extends SessionTurn {
  time: number;
  /** When its answer ended, ms. */
  end: number;
  /** The gateway key's id, NONE_KEY without one. */
  key: string;
  provider: string;
  /** Why the agent made it, for one beside the conversation. */
  purpose: string;
  agent: string;
  agentName: string;
  handedOn: boolean;
  /** The cause of a failed, blocked or cancelled request (views/attention.ts classify); "" for an answered one. */
  cause: CauseId | "";
}

function turnOf(tb: RowTable, i: number): LedgerTurn {
  const kind = recordKind(tb, i);
  return {
    at: 0,
    time: tb.t[i],
    // A row read from a session file is dated by its end.
    end: tb.source.at(i) === "log" ? tb.t[i] : tb.t[i] + tb.ms[i],
    key: DIMENSIONS.callerKey.id(tb, i),
    provider: tb.provider.at(i),
    purpose: tb.purpose.at(i),
    t: localStamp(tb.t[i], tb.clock),
    kind,
    status: tb.status[i],
    routeId: tb.routeId[i],
    keyName: DIMENSIONS.callerKey.name(tb, i),
    endpoint: tb.ep.at(i),
    requested: tb.req.at(i),
    model: tb.model.at(i),
    ...(answeredByOther(tb, i) ? { served: tb.served.at(i) } : {}),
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
    cause: kind === "ok" ? "" : classify(tb, i),
  };
}

/** Every request of session `id` the ledger keeps, or of those within `win`, oldest first. */
export const sessionTurns = (ledger: Ledger, id: string, win: TimeWindow = EVERY): LedgerTurn[] =>
  turnsWhere(ledger, win, { session: filterValueOf(id) }, () => true);

/** The requests within `win` that pass the filters and `keep`, oldest first. */
export function turnsWhere(
  ledger: Ledger,
  win: TimeWindow,
  filters: Filters,
  keep: (tb: RowTable, i: number) => boolean,
): LedgerTurn[] {
  const out: LedgerTurn[] = [];
  eachRow(ledger, win, filters, (tb, i) => {
    if (!isProbe(tb, i) && keep(tb, i)) out.push(turnOf(tb, i));
  });
  return inOrder(out);
}

function inOrder(turns: LedgerTurn[]): LedgerTurn[] {
  turns.sort((a, b) => a.time - b.time);
  turns.forEach((x, k) => {
    x.at = k;
  });
  return turns;
}

/** Every request of each of the sessions `ids` that has any, oldest first, from one pass over the ledger. */
export function turnsBySession(ledger: Ledger, ids: readonly string[]): Map<string, LedgerTurn[]> {
  const out = new Map<string, LedgerTurn[]>();
  if (!ids.length) return out;
  eachRow(ledger, EVERY, { session: formatFilterValue(ids) }, (tb, i) => {
    if (isProbe(tb, i)) return;
    const id = tb.session.at(i);
    const known = out.get(id);
    if (known) known.push(turnOf(tb, i));
    else out.set(id, [turnOf(tb, i)]);
  });
  for (const turns of out.values()) inOrder(turns);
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

export const isCall = (x: LedgerTurn): boolean => !x.handedOn && x.kind !== "rejected";
const costOf = (of: readonly { cost: number }[]): number => of.reduce((s, x) => s + x.cost, 0);

/** Subagents listed: more than a session is known to have had, and their notes are read at once. */
export const AGENTS_LISTED = 500;

/** The gateway keys `turns` came with, the one of most requests first. */
function keysOf(turns: readonly LedgerTurn[]): { id: string; name: string }[] {
  const keys = new Map<string, { id: string; name: string; n: number }>();
  for (const x of turns) {
    if (x.key === NONE_KEY) continue;
    const k = keys.get(x.key) ?? { id: x.key, name: x.keyName, n: 0 };
    k.n++;
    keys.set(x.key, k);
  }
  return [...keys.values()].sort((a, b) => b.n - a.n).map(({ id, name }) => ({ id, name }));
}

/** What each agent of the session came to. */
export function agentsOf(turns: readonly LedgerTurn[]): Pick<SessionAgents, "agents" | "rest"> {
  const main: LedgerTurn[] = [];
  const subagents = new Map<string, LedgerTurn[]>();
  for (const x of turns) {
    const its = x.subagent ? subagents.get(x.subagent) : main;
    if (its) its.push(x);
    else subagents.set(x.subagent, [x]);
  }
  const cost = (id: string, its: LedgerTurn[]) => ({
    id,
    models: modelsByCost(its),
    t: its[0].t,
    requests: its.filter(isCall).length,
    tokens: its.reduce((s, x) => s + x.in + x.out + x.cr + x.cw, 0),
    cost: costOf(its),
    unpriced: its.filter((x) => x.unpriced).length,
  });
  const started = [...subagents].map(([id, its]) => cost(id, its)).sort((a, b) => b.cost - a.cost);
  const rest = started.slice(AGENTS_LISTED);
  return {
    agents: [...(main.length ? [cost("", main)] : []), ...started.slice(0, AGENTS_LISTED)],
    ...(rest.length ? { rest: { n: rest.length, cost: costOf(rest) } } : {}),
  };
}

/** The head of a session the ledger has requests of. */
export type LedgerHead = SessionHead & { calls: number; errors: number };

export function headOf(turns: LedgerTurn[], folder: string): LedgerHead {
  const sum = (of: (x: LedgerTurn) => number): number => turns.reduce((s, x) => s + of(x), 0);
  const input = sum((x) => x.in + x.cr + x.cw);
  const first = turns[0].time;
  const last = turns[turns.length - 1].time;
  const agents = new Set(turns.map((x) => x.subagent));
  const n = agents.size - Number(agents.has(""));
  const keys = keysOf(turns);
  return {
    agent: mostOf(turns.map((x) => x.agentName || x.agent)),
    ...(keys.length ? { keys } : {}),
    folder,
    cwd: "",
    title: "",
    models: modelsByCost(turns),
    cost: costOf(turns),
    ...(n > 0 && agents.size > 1 ? { subagents: { n, cost: costOf(turns.filter((x) => x.subagent)) } } : {}),
    calls: turns.filter(isCall).length,
    errors: turns.filter((x) => x.kind === "error").length,
    hitRate: input > 0 ? sum((x) => x.cr) / input : null,
    resume: "",
    first: turns[0].t,
    last: turns[turns.length - 1].t,
    durationMs: last - first,
  };
}

/** The head of a session the ledger has no request of, from what magpie lists of it. */
export function listedHead(s: MagpieSession, agent: string, clock: DayClock): SessionHead {
  return {
    agent,
    folder: folderName(s.cwd),
    cwd: s.cwd,
    title: s.title,
    models: s.models,
    cost: s.cost,
    calls: null,
    errors: null,
    hitRate: null,
    resume: s.resume,
    estimated: true,
    first: localStamp(s.first, clock),
    last: localStamp(s.last, clock),
    durationMs: Math.max(0, s.last - s.first),
  };
}

/** Puts each request under the question it was made for. */
export function questionsOf(
  turns: readonly LedgerTurn[],
  asked: readonly (Asked & { ref?: string; reply?: string })[],
  clock: DayClock,
): Pick<SessionQuestions, "questions" | "before"> {
  const questions = asked.map((q, at) => ({
    at,
    t: q.time ? localStamp(q.time, clock) : "",
    text: q.text,
    cost: 0,
    requests: 0,
    durationMs: 0,
    ...(q.ref ? { ref: q.ref } : {}),
    ...(q.reply ? { reply: q.reply } : {}),
  }));
  const before = { cost: 0, requests: 0 };
  const find = questionFinder(asked);
  for (const x of turns) {
    const k = find(x.time, x.subagent);
    const q = k < 0 ? before : questions[k];
    q.cost += x.cost;
    if (isCall(x)) q.requests++;
    if (k >= 0) questions[k].durationMs = Math.max(questions[k].durationMs, x.time + x.ms - asked[k].time);
  }
  return { questions, before };
}

/** The turn as the page gets it. */
export function sent(x: LedgerTurn): SessionTurn {
  const {
    time: _t,
    end: _e,
    key: _k,
    provider: _p,
    purpose: _u,
    agent: _a,
    agentName: _n,
    handedOn: _h,
    cause: _c,
    ...rest
  } = x;
  return rest;
}
