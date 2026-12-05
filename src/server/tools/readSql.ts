// query_sql: read-only SQL over a SQLite copy of the ledger (sql/), for the questions the fixed read tools cannot
// express. The copy is built on the first query and freed after a while without one (sql/engine.ts).

import { msg, t } from "../../shared/i18n.ts";
import type { LedgerReader } from "../ledger.ts";
import { currentNames } from "../lookup.ts";
import { EngineError, SqlEngine } from "../sql/engine.ts";
import type { Rejected } from "../sql/guard.ts";
import { checkSql } from "../sql/guard.ts";
import { SQL_DESCRIPTION, SQL_SCHEMA } from "../sql/schema.ts";
import { minutesOf, offsetAt, pad2, pageClock } from "../util.ts";
import { defineReadTool } from "./read.ts";
import type { ToolArgs, ToolContext, ToolError } from "./types.ts";
import { toolSchema } from "./types.ts";

/** Rows an answer holds at most; the model aggregates in SQL for more. */
export const SQL_ROWS = 200;

/** Seconds a query may run (SqlEngine's timeoutMs). */
const TIMEOUT_S = 5;

const ENGINE = new SqlEngine({ timeoutMs: TIMEOUT_S * 1000 });

/** Today by magpie's clock and now, which the model needs to write time ranges. */
function clockNow(ledger: LedgerReader, now = Date.now()) {
  const offset = minutesOf(offsetAt(ledger.clock, now), now);
  const a = Math.abs(offset);
  return {
    today: ledger.date(0, now),
    nowMs: now,
    timeZone: {
      zone: pageClock(ledger.clock).zone ?? null,
      utcOffsetNow: `${offset < 0 ? "-" : "+"}${pad2(Math.floor(a / 60))}:${pad2(a % 60)}`,
      dayStartsAt: `${pad2(ledger.clock.shift)}:00`,
    },
  };
}

/** The tables and views, the clock and the span of the data, without building the copy. */
function describe(ledger: LedgerReader) {
  const tb = ledger.rowsFor([]);
  return {
    ...SQL_SCHEMA,
    ...clockNow(ledger),
    data: {
      items: tb.n,
      requestRows: tb.rowCount(),
      rolledUpEntries: tb.rollups.live,
      firstDay: tb.n ? tb.day.at(0) : null,
      lastDay: tb.n ? tb.day.at(tb.n - 1) : null,
    },
  };
}

function rejection({ reason, word }: Rejected): string {
  switch (reason) {
    case "empty":
    case "not-select":
      return t("Only a SELECT, or a WITH followed by a SELECT, can run: the SQL is read-only");
    case "several":
      return t("Give one statement at a time");
    case "unterminated":
      return t("The SQL has a quote or comment that is not closed");
    case "forbidden":
      return t("{word} cannot be used: the SQL is read-only and reaches no files, other databases or extensions", {
        word: word ?? "",
      });
  }
}

function engineError(e: EngineError): string {
  switch (e.kind) {
    case "no-bun":
      return t("SQL needs the Bun runtime that magpie runs Insights with, and this service runs without it");
    case "timeout":
      return t(
        "The query ran longer than {seconds} s and was stopped; filter it to fewer days or rows, or aggregate it",
        {
          seconds: TIMEOUT_S,
        },
      );
    case "write":
      return t("Only a SELECT, or a WITH followed by a SELECT, can run: the SQL is read-only");
    case "ended":
      return t("The SQL process ended unexpectedly; ask again");
    default:
      return t("SQL error: {message}", { message: e.message });
  }
}

export interface SqlResult {
  columns: string[];
  rows: unknown[][];
  /** Rows the query gave in all. */
  rowCount: number;
  note?: string;
  today: string;
  nowMs: number;
}

export type DescribeResult = ReturnType<typeof describe>;

/** query_sql with `engine`, which tests give short limits. */
export async function runSql(
  args: ToolArgs,
  { magpie, ledger }: Pick<ToolContext, "magpie" | "ledger">,
  engine: SqlEngine = ENGINE,
): Promise<SqlResult | DescribeResult | ToolError> {
  const sql = typeof args.sql === "string" ? args.sql : "";
  if (args.describe === true || !sql.trim()) return describe(ledger);
  const checked = checkSql(sql);
  if (!("sql" in checked)) return { error: rejection(checked) };
  try {
    const a = await engine.query(ledger, await currentNames(magpie), checked.sql, SQL_ROWS);
    const { today, nowMs } = clockNow(ledger);
    return {
      columns: a.columns,
      rows: a.rows,
      rowCount: a.total,
      ...(a.total > a.rows.length
        ? {
            note: `Only the first ${a.rows.length} of ${a.total} rows are here: aggregate, filter, or ORDER BY with LIMIT for the rest.`,
          }
        : {}),
      today,
      nowMs,
    };
  } catch (e) {
    if (e instanceof EngineError) return { error: engineError(e) };
    throw e;
  }
}

export const SQL_TOOL = defineReadTool({
  name: "query_sql",
  kind: "read",
  label: msg("Query the ledger with SQL"),
  schema: toolSchema("query_sql", SQL_DESCRIPTION, {
    type: "object",
    properties: {
      sql: {
        type: "string",
        description: "One SELECT, or WITH … SELECT, over the views requests and usage or the tables describe lists",
      },
      describe: {
        type: "boolean",
        description: "Give every table and column, the clock and the data's span instead of running a query",
      },
    },
  }),
  execute: (args, ctx) => runSql(args, ctx),
  summarize(res) {
    if (!("columns" in res)) return t("Tables and columns");
    if (res.rowCount > res.rows.length)
      return t("{n} of {total} {total:row|rows}", { n: res.rows.length, total: res.rowCount });
    return t("{n} {n:row|rows}", { n: res.rowCount });
  },
});
