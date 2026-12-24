// inspect_agent_sessions: the agents' sessions on this machine, whether they went through the gateway or not, as the
// page's list has them: listed, found by what was said in them, read, or added up by day, model and folder.
import { msg, t } from "../../shared/i18n.ts";
import type { NoTextReason, SessionPart } from "../../shared/session.ts";
import type { SessionRow } from "../../shared/views.ts";
import type { SessionReader } from "../sessions.ts";
import { round } from "../util.ts";
import { requestsView, viewContext } from "../views/index.ts";
import { runMagpieCli } from "./cli.ts";
import type { ReadToolSpec, ToolArgs, ToolContext, ToolError } from "./types.ts";
import { toolSchema } from "./types.ts";

/** How long a search waits for magpie to index what was said: the first time, on a long history, about a minute. */
const INDEX_WAIT_MS = 75_000;
const LIST_MAX = 50;
/** Characters of a conversation one answer holds, and of one part of it. */
const SHOW_CHARS = 9000;
const SHOW_PART_CHARS = 3000;

const DAYS = /^(today|all|[1-9]\d{0,3})$/;

interface SessionList {
  total: number;
  costUsd: number | null;
  sessions: Record<string, unknown>[];
  notes?: string[];
}
interface Conversation {
  session: string;
  title: string;
  parts: Record<string, unknown>[];
  next: number | null;
  notes?: string[];
}
type Result = SessionList | Conversation | { days: string; totals: unknown };

const NO_TITLES: Partial<Record<NoTextReason, string>> = {
  off: 'Titles are left out: "Show conversation content" is off in the plugin settings.',
  unread: "magpie's own list of sessions could not be read: only those with requests in the ledger are here.",
};

const entry = (s: SessionRow) => ({
  session: s.id,
  title: s.title || undefined,
  agent: s.agent || undefined,
  folder: s.folder || undefined,
  model: s.topModel || undefined,
  key: s.keyName || undefined,
  requests: s.calls ?? undefined,
  costUsd: round(s.cost, 2),
  ...(s.estimated ? { notThroughGateway: true } : {}),
  last: s.last,
  ...(s.passage ? { said: `${s.passage.before}${s.passage.match}${s.passage.after}` } : {}),
});

async function listSessions(args: ToolArgs, ctx: ToolContext, reader: SessionReader): Promise<SessionList | ToolError> {
  const search = args.mode === "search";
  const words = search ? String(args.find ?? "").trim() : "";
  if (search && (!words || words.length > 200)) return { error: t("Give the words to find, 1 to 200 characters.") };
  if (search && !reader.showsText()) return { error: t("Conversation content is turned off in the plugin settings.") };
  const days = String(args.days || (search ? "all" : "today")).trim();
  if (!DAYS.test(days)) return { error: t("Invalid days parameter: {days}", { days }) };
  const { local } = reader;
  const query = new URLSearchParams({ period: /^\d/.test(days) ? `${days}d` : days });
  const view = viewContext(ctx.magpie, ctx.ledger, query);
  const d = await requestsView(view, {
    mode: "sessions",
    sort: args.sort === "cost" ? "cost" : "recent",
    q: words,
    whole: true,
    sessions: {
      sessions: { ...local, search: (x) => local.search(x, INDEX_WAIT_MS) },
      showText: reader.showsText,
      chatTitle: reader.chatTitle,
    },
  });
  if (d.mode !== "sessions") return { error: t("Failed to read the session list") };
  const has = (value: string, part: unknown) =>
    value.toLowerCase().includes(
      String(part ?? "")
        .trim()
        .toLowerCase(),
    );
  const rows = d.sessions.filter(
    (s) => s.lastMs >= view.win.start && has(s.folder, args.folder) && has(s.topModel, args.model),
  );
  const limit = Math.min(LIST_MAX, Math.max(1, Math.round(Number(args.limit) || 20)));
  const notes: string[] = [];
  if (d.why) notes.push(NO_TITLES[d.why] ?? "");
  if (rows.length > limit)
    notes.push(`${rows.length - limit} more match; raise limit (at most ${LIST_MAX}) or narrow it.`);
  if (rows.some((s) => s.estimated))
    notes.push(
      "notThroughGateway: costs are magpie's estimate from the transcript at list prices, of the whole session.",
    );
  if (d.said && !d.said.searched)
    notes.push("What was said could not be searched; these have the words in their facts.");
  if (d.said?.more) notes.push("magpie gives the 100 newest passages; add a word to reach older ones.");
  if (d.said?.indexing) {
    const { done, total } = d.said.indexing;
    notes.push(
      `magpie is indexing what was said for the first time: ${total ? `${done} of ${total} sessions, the newest, were searched` : "it is still listing the sessions"}. Search again for the rest before concluding that nothing was said.`,
    );
  }
  if (search && !rows.length)
    notes.push("Only agents whose sessions magpie may read are searched; `magpie sessions read` lists them.");
  return {
    total: rows.length,
    costUsd: round(
      rows.reduce((sum, s) => sum + s.cost, 0),
      2,
    ),
    sessions: rows.slice(0, limit).map(entry),
    ...(notes.length ? { notes: notes.filter(Boolean) } : {}),
  };
}

const partForModel = (p: SessionPart) => {
  const text = p.text.slice(0, SHOW_PART_CHARS);
  const cut = p.text.length - text.length + (p.cut ?? 0);
  return { at: p.at, role: p.role, kind: p.kind, name: p.name, text, ...(cut > 0 ? { charsLeftOut: cut } : {}) };
};

async function showSession(args: ToolArgs, reader: SessionReader): Promise<Conversation | ToolError> {
  if (!reader.showsText()) return { error: t("Conversation content is turned off in the plugin settings.") };
  const [, agent = "", id = ""] = /^(?:([a-z0-9_-]+):)?(.+)$/.exec(String(args.sessionRef ?? "").trim()) ?? [];
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(id)) return { error: t("Missing or invalid session ID") };
  const find = String(args.find ?? "").trim();
  const from = Math.max(0, Math.floor(Number(args.from) || 0));
  const r = await reader.local.read(id, agent, find ? { find } : { from });
  if (!r.ok) return { error: r.error || t("Failed to read the session") };
  const { session, parts, next, missed } = r.value;
  const shown: Record<string, unknown>[] = [];
  let size = 0;
  for (const p of parts) {
    const part = partForModel(p);
    size += JSON.stringify(part).length;
    if (shown.length && size > SHOW_CHARS) break;
    shown.push(part);
  }
  const rest = parts[shown.length]?.at ?? next;
  return {
    session: session.id || id,
    title: session.title,
    parts: shown,
    next: rest,
    ...(missed ? { notes: [`No part has "${find}"; these are the first.`] } : {}),
  };
}

export const inspectAgentSessions: ReadToolSpec<Result> = {
  name: "inspect_agent_sessions",
  kind: "read",
  label: msg("Check local agent sessions and their contents"),
  schema: toolSchema(
    "inspect_agent_sessions",
    "The sessions of the agents on this computer, those that never went through the gateway included. mode=list: the sessions by recent activity or cost, with title, folder, agent, model, cost and requests. mode=search: the sessions with words in their conversation, title or folder, with the passage where they were said; the first search on a computer may take a minute, while magpie indexes them. mode=show: one session's conversation, a page at a time. mode=totals: tokens and cost added up by day, model and project folder, from the transcripts. Conversations are searched and read only while the plugin setting \"Show conversation content\" is on. inspect_sessions ranks the gateway's sessions by figures, and read_session_content reads what the gateway recorded.",
    {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["list", "search", "show", "totals"], description: "What to read, see above" },
        find: {
          type: "string",
          description:
            "For mode=search, words a session must all have, those in quotes side by side; for mode=show, start at the message that has them",
        },
        days: {
          type: "string",
          description: "today, a number of days, or all: sessions active in them (default today; for mode=search, all)",
        },
        folder: { type: "string", description: "Only sessions whose project folder's name contains this" },
        model: { type: "string", description: "Only sessions whose costliest model's name contains this" },
        sort: { type: "string", enum: ["recent", "cost"], description: "Order for mode=list (default recent)" },
        limit: { type: "integer", description: `Sessions listed (default 20, at most ${LIST_MAX})` },
        sessionRef: { type: "string", description: "For mode=show: the session's id as listed, or <agent>:<id>" },
        from: { type: "integer", description: "For mode=show: the part to start at (next of the page before)" },
      },
      required: ["mode"],
    },
  ),
  async execute(args, ctx) {
    const { magpie, bin, sessions: reader } = ctx;
    if (magpie.remote || !bin) return { error: t("Reading local agent sessions is only supported for a local magpie") };
    if (args.mode === "totals") {
      const days = String(args.days || "today").trim();
      if (!DAYS.test(days)) return { error: t("Invalid days parameter: {days}", { days }) };
      const cli = ["sessions", "--days", days, "--json"];
      if (args.folder) cli.push("--folder", String(args.folder).trim());
      if (args.model) cli.push("--model", String(args.model).trim());
      const r = await runMagpieCli(cli, { bin, timeoutMs: 25000, json: true });
      if (!r.ok) return { error: r.stderr || t("Failed to read the session list") };
      return { days, totals: r.data ?? r.stdout.slice(0, 12000) };
    }
    if (!reader) return { error: t("Conversation content is turned off in the plugin settings.") };
    return args.mode === "show" ? showSession(args, reader) : listSessions(args, ctx, reader);
  },
  summarize: (res) => {
    if ("parts" in res) return t("Session {id}", { id: res.title || res.session });
    if ("totals" in res) return t("Folder sessions ({days})", { days: res.days });
    return t("{n} {n:session|sessions}", { n: res.total });
  },
};
