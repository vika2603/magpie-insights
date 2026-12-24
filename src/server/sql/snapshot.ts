// The ledger's items as query_sql's tables (schema.ts): typed arrays of the numbers of `items`, sent whole to the SQL
// process, and the rows of the name tables. Read in one synchronous pass, as the row table may change between turns
// of the event loop (Ledger.rowsFor).

import type { AccountNames } from "../../shared/accountNames.ts";
import { accountForAi } from "../../shared/accountNames.ts";
import type { NumArray, RowTable, StrCol } from "../ledger/table.ts";
import { DIMENSIONS } from "../stats.ts";
import { weekdayOf } from "../util.ts";
import type { ItemColumn, NameTable } from "./schema.ts";
import { ITEM_COLUMNS } from "./schema.ts";

export interface Snapshot {
  /** Items, the rows of `items`. */
  n: number;
  /**
   * The columns of `items` in ITEM_COLUMNS order; `day`, which is stored as text so that filters on it use its index,
   * as ids into `texts`.
   */
  items: NumArray[];
  /** The strings of each text column by id; null for the number columns. */
  texts: (string[] | null)[];
  /** Rows of each name table: id, then its columns in NAME_TABLES order. */
  tables: Record<NameTable, (string | number)[][]>;
}

/** A name table's rows by the string each stands for, with ids in the order they are made; id 0 is "". */
class Names<T extends unknown[]> {
  rows: [number, ...T][] = [];
  private ids = new Map<string, number>();

  constructor(empty: T) {
    this.rows.push([0, ...empty]);
    this.ids.set("", 0);
  }

  /** The id of `key`, made with `make()` the first time. */
  id(key: string, make: () => T): number {
    let id = this.ids.get(key);
    if (id === undefined) {
      id = this.rows.length;
      this.rows.push([id, ...make()]);
      this.ids.set(key, id);
    }
    return id;
  }
}

/** Ids of `col`'s strings in `to`, by `col`'s own ids, made as rows use them. */
function translator(col: StrCol, to: (s: string, i: number) => number): (i: number) => number {
  const map = new Int32Array(col.values.length).fill(-1);
  return (i) => {
    const own = col.ids[i];
    let id = map[own];
    if (id < 0) id = map[own] = to(col.values[own], i);
    return id;
  };
}

const endpointOf = (ep: string): string => ep.split(" → ")[0];
const NO_KEY = "(no gateway key)";

/**
 * The tables of every item of `tb`. Accounts are named as the other tools name them, by `names`; a gateway key, a
 * provider and an agent by the name their newest row carries.
 */
export function snapshot(tb: RowTable, names: AccountNames | null): Snapshot {
  const n = tb.n;
  const r = tb.rollups;
  const col = (name: ItemColumn): number => ITEM_COLUMNS.indexOf(name);
  const items: NumArray[] = new Array(ITEM_COLUMNS.length);
  const ids = (name: ItemColumn): Uint32Array => {
    const a = new Uint32Array(n);
    items[col(name)] = a;
    return a;
  };
  const copy = (name: ItemColumn, a: NumArray): void => {
    items[col(name)] = a.slice(0, n);
  };

  const days = ["", ...[...tb.day.values].filter(Boolean).sort()];
  const dayIds = new Map(days.map((d, k) => [d, k]));
  const weekdays = days.map((d) => (d ? weekdayOf(d) + 1 : 0));

  const labels = new Names<[string]>([""]);
  const label = (col: StrCol, as: (s: string) => string = (s) => s) =>
    translator(col, (s) => labels.id(as(s), () => [as(s)]));
  const keys = new Names<[string, string]>(["none", NO_KEY]);
  const keyName: number[] = [0];
  const providers = new Names<[string, string]>(["", ""]);
  const providerName: number[] = [0];
  const agents = new Names<[string, string]>(["", ""]);
  const agentName: number[] = [0];
  const accounts = new Names<[string, string, string]>(["", "", ""]);
  const sessions = new Names<[string, string]>(["", ""]);

  const keyOf = translator(tb.key, (s) => keys.id(s, () => [s, ""]));
  const providerOf = translator(tb.provider, (s) => providers.id(s, () => [s, ""]));
  const agentOf = translator(tb.agent, (s) => agents.id(s, () => [s, ""]));
  const sessionOf = translator(tb.session, (s, i) => sessions.id(s, () => [s, tb.folder(i)]));
  const accountOf = (i: number): number => {
    const id = DIMENSIONS.account.id(tb, i);
    return accounts.id(id, () => {
      const raw = tb.account.at(i) || tb.keyLabel(i);
      return [id, tb.provider.at(i), accountForAi(names, id, raw)];
    });
  };
  const byLabel: [ItemColumn, (i: number) => number][] = [
    ["model_id", label(tb.model)],
    ["requested_id", label(tb.req)],
    ["served_id", label(tb.served)],
    ["subagent_id", label(tb.subagent)],
    ["effort_id", label(tb.effort)],
    ["endpoint_id", label(tb.ep, endpointOf)],
    ["purpose_id", label(tb.purpose)],
    ["tier_id", label(tb.tier)],
    ["source_id", label(tb.source)],
    ["stop_id", label(tb.stop)],
    ["access_id", label(tb.access)],
    ["error_type_id", label(tb.errType)],
    ["error_id", label(tb.err)],
  ];
  const labelIds = byLabel.map(([name]) => ids(name));

  const day = ids("day");
  const weekday = new Uint8Array(n);
  items[col("weekday")] = weekday;
  const weight = ids("n");
  const rolled = new Uint8Array(n);
  items[col("rolled")] = rolled;
  const key = ids("key_id");
  const provider = ids("provider_id");
  const account = ids("account_id");
  const agent = ids("agent_id");
  const session = ids("session_id");
  const msN = ids("ms_n");
  const ttftN = ids("ttft_n");
  const contextN = ids("context_n");
  const maxMs = new Float64Array(n);
  const maxTtft = new Float64Array(n);
  const maxContext = new Float64Array(n);
  items[col("max_ms")] = maxMs;
  items[col("max_ttft")] = maxTtft;
  items[col("max_context")] = maxContext;
  const dayOf = translator(tb.day, (s) => dayIds.get(s) ?? 0);

  for (let i = 0; i < n; i++) {
    weekday[i] = weekdays[(day[i] = dayOf(i))];
    const k = (key[i] = keyOf(i));
    keyName[k] = tb.keyName.ids[i];
    const p = (provider[i] = providerOf(i));
    providerName[p] = tb.providerName.ids[i];
    const g = (agent[i] = agentOf(i));
    agentName[g] = tb.agentName.ids[i];
    account[i] = accountOf(i);
    session[i] = sessionOf(i);
    for (let j = 0; j < byLabel.length; j++) labelIds[j][i] = byLabel[j][1](i);
    const e = tb.entry[i];
    if (e === 0) {
      const context = tb.in[i] + tb.cr[i] + tb.cw[i];
      weight[i] = 1;
      msN[i] = tb.ms[i] > 0 ? 1 : 0;
      ttftN[i] = tb.ttft[i] > 0 ? 1 : 0;
      contextN[i] = context > 0 ? 1 : 0;
      maxMs[i] = tb.ms[i];
      maxTtft[i] = tb.ttft[i];
      maxContext[i] = context;
    } else {
      weight[i] = r.count.a[e];
      rolled[i] = 1;
      msN[i] = r.msN.a[e];
      ttftN[i] = r.ttftN.a[e];
      contextN[i] = r.contextN.a[e];
      maxMs[i] = r.maxMs.a[e];
      maxTtft[i] = r.maxTtft.a[e];
      maxContext[i] = r.maxIn.a[e];
    }
  }

  copy("t", tb.t);
  copy("hour", tb.hour);
  copy("status", tb.status);
  copy("flags", tb.flags);
  copy("tries", tb.tries);
  copy("route_id", tb.routeId);
  copy("input", tb.in);
  copy("output", tb.out);
  copy("cache_read", tb.cr);
  copy("cache_write", tb.cw);
  copy("reasoning", tb.reasoning);
  copy("cost", tb.cost);
  copy("ms", tb.ms);
  copy("ttft", tb.ttft);
  copy("queued", tb.queued);

  for (const row of keys.rows.slice(1)) row[2] = tb.keyName.values[keyName[row[0]]] || row[1].slice(0, 8);
  for (const row of providers.rows.slice(1)) row[2] = tb.providerName.values[providerName[row[0]]] || row[1];
  for (const row of agents.rows.slice(1)) row[2] = tb.agentName.values[agentName[row[0]]] || row[1];

  const texts: (string[] | null)[] = ITEM_COLUMNS.map(() => null);
  texts[col("day")] = days;
  return {
    n,
    items,
    texts,
    tables: {
      keys: keys.rows,
      providers: providers.rows,
      accounts: accounts.rows,
      agents: agents.rows,
      sessions: sessions.rows,
      labels: labels.rows,
    },
  };
}
