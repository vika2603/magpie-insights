// The ledger's rows: the fields of a row, how a row of magpie's requests API becomes one, record ids,
// and the column lists the row table and the saved copy share.
import { SERVED_UNKNOWN } from "../../shared/constants.ts";
import { type Decoded, decodeOf } from "../decode.ts";
import type { RawRequestRow } from "../magpie.ts";
import { maskKeys } from "../util.ts";

/**
 * One row of magpie's request log as the ledger keeps it: a request, or a failed try that handed its
 * request on to the next (`handedOn`). The ledger holds rows by column (RowTable); this is one row
 * on its own, as a batch from magpie brings it.
 */
export interface RowRecord {
  routeId: number;
  /** Request time, ms. */
  t: number;
  /** Microseconds within the millisecond of `t`. Rows read from agent session files have no route id and are told apart by them, among others. */
  us: number;
  agent: string;
  agentName: string;
  provider: string;
  providerName: string;
  account: string;
  /** Upstream API key that served the row: magpie's fingerprint of it and the name the row carries. */
  upKey: string;
  upKeyName: string;
  access: string;
  key: string;
  keyName: string;
  model: string;
  /** Model id or routing group the agent asked for. */
  req: string;
  effort: string;
  ep: string;
  session: string;
  subagent: string;
  /** What the agent made the call for when it is not a conversation turn (magpie's `kind`). */
  purpose: string;
  /** Service tier the upstream said it ran at. */
  tier: string;
  /** "" for the gateway's own calls; "log" for calls read from agent session files, "reported", "probe" … */
  source: string;
  stop: string;
  in: number;
  out: number;
  cr: number;
  cw: number;
  reasoning: number;
  upBytes: number;
  upSys: number;
  upTools: number;
  cost: number;
  priced: boolean;
  status: number;
  err: string;
  errType: string;
  rejected: boolean;
  /** A failed try that handed its request on: neither a request nor a failure of its own, but its tokens and cost count. */
  handedOn: boolean;
  /** Tries made at the request this row ends, when more than one; 0 otherwise. */
  tries: number;
  ms: number;
  ttft: number;
  /** Wait for a concurrency or rate slot of a key or account, ms. */
  queued: number;
  /** Tokens written and the time they took, ms, by which its speed is told; 0 where it tells none (decode.ts). */
  decOut: number;
  decMs: number;
  /** The agent canceled the request before it was answered: magpie's flag, else its rule (canceledBy). */
  canceled: boolean;
  /** The model that answered where it is another than `model`, else ""; SERVED_UNKNOWN in rows saved before it was kept. */
  served: string;
}

/** A row with the fields derived from the ledger's clock and key names, as RowTable.record gives it. */
export interface LedgerRow extends RowRecord {
  /** magpie's date YYYY-MM-DD and the wall-clock hour 0–23 of `t` (DayClock). */
  day: string;
  hour: number;
  /** The upstream key's name as shown: its current name in magpie's key list, else `upKeyName`, else `upKey`. */
  upKeyLabel: string;
}

export type StoredField = keyof RowRecord;
export type StringField = { [K in StoredField]: RowRecord[K] extends string ? K : never }[StoredField];
export type BoolField = { [K in StoredField]: RowRecord[K] extends boolean ? K : never }[StoredField];
export type NumField = { [K in StoredField]: RowRecord[K] extends number ? K : never }[StoredField];

/** Columns of the saved copy, in segment order. */
export const STORED: readonly StoredField[] = [
  "routeId",
  "t",
  "us",
  "agent",
  "agentName",
  "provider",
  "providerName",
  "account",
  "upKey",
  "upKeyName",
  "access",
  "key",
  "keyName",
  "model",
  "req",
  "effort",
  "ep",
  "session",
  "subagent",
  "purpose",
  "tier",
  "source",
  "stop",
  "in",
  "out",
  "cr",
  "cw",
  "reasoning",
  "upBytes",
  "upSys",
  "upTools",
  "cost",
  "priced",
  "status",
  "err",
  "errType",
  "rejected",
  "handedOn",
  "tries",
  "ms",
  "ttft",
  "queued",
  "canceled",
  "served",
  "decOut",
  "decMs",
];
/** Columns kept since later than the first copies, which a saved segment may lack. */
const LATER = ["canceled", "served", "decOut", "decMs"] as const satisfies readonly StoredField[];
type LaterField = (typeof LATER)[number];
/** Columns of segments written before they named their columns. */
export const STORED_BEFORE_NAMES = STORED.filter(
  (f): f is Exclude<StoredField, LaterField> => !(LATER as readonly string[]).includes(f),
);
export const STRING_FIELDS = [
  "agent",
  "agentName",
  "provider",
  "providerName",
  "account",
  "upKey",
  "upKeyName",
  "access",
  "key",
  "keyName",
  "model",
  "req",
  "served",
  "effort",
  "ep",
  "session",
  "subagent",
  "purpose",
  "tier",
  "source",
  "stop",
  "err",
  "errType",
] as const satisfies readonly StringField[];
export const BOOL_FIELDS = ["priced", "rejected", "handedOn", "canceled"] as const satisfies readonly BoolField[];
export const NUM_FIELDS = STORED.filter(
  (f): f is NumField =>
    !(STRING_FIELDS as readonly string[]).includes(f) && !(BOOL_FIELDS as readonly string[]).includes(f),
);
export const STRINGS = new Set<StoredField>(STRING_FIELDS);
export const BOOLS = new Set<StoredField>(BOOL_FIELDS);

/**
 * Stored columns of some rows as a segment holds them: string columns as indexes into `strings`,
 * booleans as 0 or 1. A copy from before a LaterField was kept lacks it.
 */
export interface Columns {
  n: number;
  /** Booleans are 0 or 1; strings are indexes into `strings`. */
  strings: readonly string[];
  cols: { [K in Exclude<StoredField, LaterField>]: ArrayLike<number> } & { [K in LaterField]?: ArrayLike<number> };
}

/** Whether magpie is to be asked again for what the rows of `c` lack. */
export const lacksColumns = ({ cols }: Columns): boolean => !cols.served || !cols.decMs;

/** decOut and decMs of row i of a copy that lacks them, as far as its other columns tell. */
export const decodedIn = ({ cols, strings }: Columns, i: number): Decoded =>
  decodeOf({
    out: cols.out[i],
    reasoning: cols.reasoning[i],
    ms: cols.ms[i],
    ttft: cols.ttft[i],
    codexLog: isCodexLog(strings[cols.source[i]], strings[cols.agent[i]]),
  });

const isCodexLog = (source: string, agent: string): boolean => source === "log" && agent === "codex";

/** The rows of `c` as records. */
export function recordsOf(c: Columns): RowRecord[] {
  const { n, strings, cols } = c;
  const out: RowRecord[] = [];
  for (let i = 0; i < n; i++) {
    const r: Record<string, unknown> = {};
    for (const f of STORED_BEFORE_NAMES) {
      const v = cols[f][i];
      if (STRINGS.has(f)) r[f] = strings[v];
      else if (BOOLS.has(f)) r[f] = v === 1;
      else r[f] = v;
    }
    const rec = r as unknown as RowRecord;
    rec.canceled = cols.canceled ? cols.canceled[i] === 1 : canceledBy(rec.status, rec.errType, rec.err);
    rec.served = cols.served ? strings[cols.served[i]] : SERVED_UNKNOWN;
    const { decOut, decMs } = cols;
    Object.assign(rec, decOut && decMs ? { decOut: decOut[i], decMs: decMs[i] } : decodedIn(c, i));
    out.push(rec);
  }
  return out;
}

/** callOf's string from the fields it reads; RowTable.call gives it from a row's columns. */
export const callKey = (t: number, us: number, agent: string, session: string, subagent: string): string =>
  `${t}.${us}|${agent}|${session}|${subagent}`;

/** uidOf's string from the fields it reads; RowTable.uid gives it from a row's columns. */
export const recordKey = (
  t: number,
  us: number,
  routeId: number,
  agent: string,
  session: string,
  subagent: string,
  input: number,
  out: number,
  cr: number,
  cw: number,
  reasoning: number,
): string =>
  routeId
    ? `${t}.${us}|${routeId}`
    : `${callKey(t, us, agent, session, subagent)}|${input}|${out}|${cr}|${cw}|${reasoning}`;

/**
 * The call a row without a route id (read from an agent's session file) is of: subagents of one
 * session can log calls in the same microsecond. Codex's files give many calls of a session one
 * time, which magpie tells apart by ids its requests API does not send (usage/feed.go, feedKey).
 */
export const callOf = (r: RowRecord): string => callKey(r.t, r.us, r.agent, r.session, r.subagent);

/**
 * Record id. Request rows have no id; when magpie rewrites a request (adding tokens or an error),
 * its time, route id and session stay the same. Rows without a route id are told apart by callOf
 * and tokens; see Ledger.mergeRows for one whose tokens magpie mends.
 */
export const uidOf = (r: RowRecord): string =>
  recordKey(r.t, r.us, r.routeId, r.agent, r.session, r.subagent, r.in, r.out, r.cr, r.cw, r.reasoning);

/** Microseconds within the millisecond of an RFC 3339 time: "…:05.123456+08:00" gives 456. */
export const subMs = (time: string): number => {
  const m = /\.(\d+)/.exec(time);
  return m ? Number(m[1].slice(3, 6).padEnd(3, "0")) : 0;
};

/**
 * magpie's Record.Canceled (internal/usage/ledger.go): status 499 with the error type agent_canceled,
 * or, for records logged before that type, the exact message. magpie's own limit running out is
 * logged 499 too and stays a failure.
 */
export const canceledBy = (status: number, errType: string, err: string): boolean =>
  status === 499 && (errType === "agent_canceled" || err === "the agent canceled the request");

/**
 * The other model magpie says answered a row; "" when the one sent did. The newest version a name such as x-latest
 * stands for is no other model.
 */
function servedBy({ swapped, served = "", model = "" }: RawRequestRow): string {
  if (!swapped) return "";
  const latest = /([^/]+)-latest$/.exec(model);
  return latest && served.slice(served.lastIndexOf("/") + 1).startsWith(`${latest[1]}-`) ? "" : served;
}

/** Keeps the fields statistics need from a request row; time in ms. */
export function compact(row: RawRequestRow): RowRecord {
  const status = row.status || 0;
  const err = maskKeys(row.err);
  const errType = row.err_type || "";
  return {
    routeId: Number(row.route_id) || 0,
    t: Date.parse(row.t),
    us: subMs(row.t),
    agent: row.agent || "",
    agentName: row.agentName || "",
    provider: row.provider || "",
    providerName: row.providerName || "",
    account: row.providerAccount || "",
    upKey: row.providerKeyId || "",
    upKeyName: row.providerKeyName || "",
    access: row.access || "",
    key: row.callerKeyId || "",
    keyName: row.callerKeyName || "",
    model: row.model || "",
    req: row.req || "",
    effort: row.effort || "",
    ep: row.ep || "",
    session: row.session || row.native_session || "",
    subagent: row.subagent || "",
    purpose: row.kind || "",
    tier: row.tier_served || "",
    source: row.source || "",
    stop: row.stop || "",
    in: row.in || 0,
    out: row.out || 0,
    cr: row.cache_read || 0,
    cw: row.cache_write || 0,
    reasoning: row.reasoning || 0,
    upBytes: row.up_bytes || 0,
    upSys: row.up_parts?.system || 0,
    upTools: row.up_parts?.tools || 0,
    cost: row.cost || 0,
    priced: row.priced !== false,
    status,
    err,
    errType,
    rejected: Boolean(row.rejected),
    handedOn: Boolean(row.handed_on),
    tries: row.tries || 0,
    ms: row.ms || 0,
    ttft: row.ttft_ms || 0,
    queued: row.queued_ms || 0,
    // magpie's verdict where its API sends one (usageapi.Row.Canceled, omitted when false).
    canceled: typeof row.canceled === "boolean" ? row.canceled : canceledBy(status, errType, err),
    served: servedBy(row),
    ...decodeOf({
      out: row.out || 0,
      reasoning: row.reasoning || 0,
      ms: row.ms || 0,
      ttft: row.ttft_ms || 0,
      firstText: row.first_text_ms,
      firstReasoning: row.first_reasoning_ms,
      flow: row.flow_ms,
      codexLog: isCodexLog(row.source || "", row.agent || ""),
    }),
  };
}

/** Whether two records hold the same values. */
export const same = (a: RowRecord, b: RowRecord): boolean => {
  for (const k of STORED) if (a[k] !== b[k]) return false;
  return true;
};
