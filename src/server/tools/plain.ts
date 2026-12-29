// What a read tool call looked at, in plain words for the thread: "Read estimated cost by gateway key · Today". The
// call itself stays folded under it for debugging.
import {
  DIM_NAMES,
  type DimensionId,
  METRIC_NAMES,
  type Metric,
  PERIOD_NAMES,
  type Period,
} from "../../shared/constants.ts";
import { msg, t } from "../../shared/i18n.ts";
import { inSentence } from "./change.ts";
import { fmtCmd } from "./cli.ts";
import { describeRequestContent } from "./requestContent.ts";
import { describeSessionContent } from "./sessionContent.ts";
import type { ToolArgs } from "./types.ts";

const str = (v: unknown): string => (v === undefined || v === null ? "" : String(v).trim());

/** A tool's `period` in words: a rolling range as "Last 7 days" rather than the page's short "7d". */
function rangeName(period: string): string {
  if (!period) return t(PERIOD_NAMES.today);
  const hours = /^last:(\d+)h$|^(\d+)h$/.exec(period);
  if (hours) return t("Last {n}h", { n: hours[1] || hours[2] });
  const days = /^(\d+)d$/.exec(period);
  if (days) return t("Last {n} {n:day|days}", { n: days[1] });
  if (period in PERIOD_NAMES) return t(PERIOD_NAMES[period as Period]);
  const [from, to] = period.split("..");
  return to ? t("{from} to {to}", { from, to }) : period;
}

const FILTER_KEYS = ["callerKey", "model", "provider", "account", "agent", "status"] as const;

/** The range and filters of a usage call: "Today · Gateway key team-a". */
function scope(args: ToolArgs): string {
  const parts = [rangeName(str(args.period))];
  for (const k of FILTER_KEYS) if (str(args[k])) parts.push(`${t(DIM_NAMES[k])} ${str(args[k])}`);
  return parts.join(" · ");
}

const dim = (v: unknown, fallback: DimensionId): string =>
  inSentence(t(DIM_NAMES[(str(v) in DIM_NAMES ? str(v) : fallback) as DimensionId]));

const metric = (v: unknown): string =>
  inSentence(t(METRIC_NAMES[(str(v) in METRIC_NAMES ? str(v) : "cost") as Metric]));

/** A URL as its host and path, shortened to fit a line. */
function shortUrl(raw: string): string {
  let s = raw;
  try {
    const u = new URL(raw);
    s = `${u.host}${u.pathname === "/" ? "" : u.pathname}${u.search}`;
  } catch {
    // Not a URL: shown as given.
  }
  return s.length > 80 ? `${s.slice(0, 79)}…` : s;
}

const SECTIONS: Record<string, string> = {
  keys: msg("Read the gateway keys' settings"),
  accounts: msg("Read the upstream accounts and their quotas"),
  providers: msg("Read the providers and their fallbacks"),
  groups: msg("Read the routing groups"),
  agents: msg("Read the local agents' settings"),
  settings: msg("Read magpie's settings"),
};

/** What a read tool call looked at; the tool's name when it is not one of these. */
export function describeToolCall(name: string, args: ToolArgs, label: string): string {
  switch (name) {
    case "query_usage":
      return t("Read the usage summary · {scope}", { scope: scope(args) });
    case "analyze_cache_loss":
      return t("Work out what cache misses cost · {scope}", { scope: scope(args) });
    case "pivot_usage":
      return str(args.col)
        ? t("Read {metric} by {row} and {col} · {scope}", {
            metric: metric(args.metric),
            row: dim(args.row, "callerKey"),
            col: dim(args.col, "day"),
            scope: scope(args),
          })
        : t("Read {metric} by {row} · {scope}", {
            metric: metric(args.metric),
            row: dim(args.row, "callerKey"),
            scope: scope(args),
          });
    case "explain_change":
      return t("Find why {metric} changed · {scope}", { metric: metric(args.metric), scope: scope(args) });
    case "inspect_sessions":
      return str(args.session)
        ? t("Read session {id}", { id: str(args.session).slice(0, 8) })
        : t("Read the top sessions · {scope}", { scope: scope(args) });
    case "get_live_trace":
      return t("Read live traffic and recent routing decisions");
    case "get_model_checks":
      return str(args.model) ? t("Read the model checks of {model}", { model: str(args.model) }) : label;
    case "list_magpie_config": {
      const section = SECTIONS[str(args.section)];
      return section ? t(section) : t("Read magpie's configuration");
    }
    case "read_magpie_log":
      return str(args.filter)
        ? t("Read magpie's log lines that mention {text}", { text: str(args.filter) })
        : t("Read the latest lines of magpie's log");
    case "find_requests":
      return str(args.routeId)
        ? t("Read every try of request {id}", { id: str(args.routeId) })
        : t("Find requests · {scope}", { scope: scope(args) });
    case "explain_routing": {
      const target = str(args.group) ? `group/${str(args.group).replace(/^group\//, "")}` : str(args.model);
      return target ? t("Explain the routing of {target}", { target }) : label;
    }
    case "search_magpie_log":
      return str(args.filter)
        ? t("Search magpie's log for {text}", { text: str(args.filter) })
        : t("Search magpie's log");
    case "inspect_agent_sessions":
      if (str(args.mode) === "show") return t("Read agent session {id}", { id: str(args.sessionRef) });
      if (str(args.mode) === "search") return t("Search the agents' sessions for {text}", { text: str(args.find) });
      if (str(args.mode) === "totals") return t("Add up the agents' sessions by folder and model");
      if (str(args.mode) === "questions") return t("List what was asked in the agents' sessions, by cost");
      return t("List the agents' recent sessions");
    case "read_request_content":
      return describeRequestContent(args) || t("List the conversations · {scope}", { scope: scope(args) });
    case "read_session_content":
      return describeSessionContent(args);
    case "query_sql":
      return args.describe === true ? t("Read the ledger's SQL tables") : t("Query the ledger with SQL");
    case "run_magpie": {
      const words = Array.isArray(args.command) ? args.command.map(str) : [];
      return words.length ? t("Run {command}", { command: fmtCmd(words).slice(0, 120) }) : label;
    }
    case "web_search":
      return str(args.query) ? t("Search the web for {query}", { query: str(args.query) }) : label;
    case "fetch_url": {
      const url = shortUrl(str(args.url));
      if (!url) return label;
      const offset = Number(args.offset) || 0;
      return offset > 0
        ? t("Read {url} from character {offset}", { url, offset: offset.toLocaleString("en-US") })
        : t("Read {url}", { url });
    }
    case "read_magpie_release_notes":
      return args.commits === true ? t("Read magpie's release notes and the commits behind them") : label;
    default:
      return label;
  }
}
