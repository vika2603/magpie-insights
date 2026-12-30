// read_request_content: the AI assistant's reader of what requests carried, from magpie's request archive. One request
// of an agent holds its whole conversation, often millions of characters, so nothing gives it whole: the conversations
// of a key, an agent or any other filter are listed first, then a request is read as an outline, and from there by the
// user's words, by pages of messages, by one text or by words looked for, each answer within a size.
import { msg, t } from "../../shared/i18n.ts";
import type { NoContentReason } from "../../shared/requestContent.ts";
import { SUMMARY_NAME } from "../../shared/session.ts";
import { type ArchivedCall, answerIn, archivedCalls, callOf, type NoCall } from "../archive.ts";
import type { RowTable } from "../ledger.ts";
import { currentNames } from "../lookup.ts";
import { addedTo, lengthOf, type Message, messagesOf, paramsOf, systemOf, toolsOf } from "../requestOutline.ts";
import type { Said } from "../sessions/exchange.ts";
import { partOf } from "../sessions/parts.ts";
import { askedIn, leadOf } from "../sessions/unnamed.ts";
import type { SessionReader } from "../sessions.ts";
import { DIMENSIONS, isRequest, select } from "../stats.ts";
import { maskKeys, round } from "../util.ts";
import { filtersOf } from "../views/filter.ts";
import { requestsView } from "../views/index.ts";
import { viewLink } from "../views/viewLink.ts";
import { defineReadTool, scopeOf, viewContext } from "./read.ts";
import { requestRecord } from "./requestRecord.ts";
import type { ToolArgs, ToolContext, ToolError } from "./types.ts";
import { toolSchema } from "./types.ts";

/** Characters of JSON the entries of one answer take, within what an answer may (fit.ts RESULT_CHARS). */
const ENTRIES_CHARS = 10_000;
/** Characters of one of the user's texts, of a part on a page, and of one text read. */
const USER_CHARS = 1500;
const PART_CHARS = 1000;
const TEXT_CHARS = 9000;
/** Characters shown on each side of words found, and hits of one answer and of one part. */
const PASSAGE_CHARS = 150;
const MAX_HITS = 24;
const PART_HITS = 3;
/** The user's texts an outline lists: the first ones and the last ones. */
const FIRST_TEXTS = 5;
const LAST_TEXTS = 20;
const TOOL_NAMES = 80;
const LIST_LIMIT = 20;
const LIST_MAX = 50;
/** Calls that belong to no conversation a list names. */
const ALONE = 8;

const MODES = ["conversations", "outline", "user_text", "page", "text", "find"] as const;
type Mode = (typeof MODES)[number];

const UNREADABLE: Record<NoContentReason, string> = {
  hidden: msg("Conversation content is turned off in the plugin settings."),
  remote: msg("This magpie runs on another machine, where Insights cannot read what its requests carried."),
  off: msg('To see the whole of new requests, turn on "Request archive" at the top of Usage › Requests in magpie.'),
  bucket: msg("magpie keeps its requests in your sync bucket only, which Insights does not read."),
  missing: msg(
    "This request is not in magpie's request archive: it was made before the archive was on, or was removed to keep the archive within its size.",
  ),
  large: msg("What this request carried is too large to show here."),
  unread: msg("What this request carried could not be read."),
};

type Entry = Record<string, unknown>;

interface Listed {
  mode: "conversations";
  total: number;
  conversations: Entry[];
  [field: string]: unknown;
}
interface Read {
  mode: Exclude<Mode, "conversations">;
  routeId: number;
  /** Messages of the request, the user's texts read, parts read, characters read, or hits, by the mode. */
  count: number;
  [field: string]: unknown;
}
type Result = Listed | Read;

const str = (v: unknown): string => (typeof v === "string" || typeof v === "number" ? String(v).trim() : "");

/* ------------------------------ Parts ------------------------------ */

/** A part of a request with its place: its message, and its place in the message, both from 1 as the page counts. */
interface Placed {
  message: number;
  part: number;
  said: Said;
}

const placed = (messages: readonly Message[]): Placed[] =>
  messages.flatMap((m, k) => m.parts.map((said, j) => ({ message: k + 1, part: j + 1, said })));

const refOf = (p: Placed): string => `${p.message}.${p.part}`;

/** Where to start among `parts`: at message 12, at its part 3 (12.3), or at the tenth message from the end (-10). */
function startAt(parts: readonly Placed[], from: string, messages: number): number | null {
  const m = /^(-?\d{1,9})(?:\.(\d{1,6}))?$/.exec(from);
  if (!m) return null;
  const n = Number(m[1]);
  const message = n < 0 ? Math.max(1, messages + n + 1) : n;
  const part = Number(m[2] ?? 1);
  const k = parts.findIndex((p) => p.message > message || (p.message === message && p.part >= part));
  return k < 0 ? parts.length : k;
}

/** What the user, or another agent in the user's place, asked among the parts, without what the agent put there. */
const usersTexts = (parts: readonly Placed[]): Placed[] =>
  parts.flatMap((p) => {
    const text = askedIn(p.said);
    return text ? [{ ...p, said: { ...p.said, text } }] : [];
  });

/** A part for the model, masked and cut to `limit` characters. */
function entryOf(p: Placed, limit: number, whole = true): Entry {
  const cut = partOf(p.said, p.message, limit);
  return {
    ref: refOf(p),
    ...(whole ? { role: p.said.role, kind: p.said.kind, ...(p.said.name ? { name: p.said.name } : {}) } : {}),
    ...(p.said.by ? { from: `agent ${p.said.by}, not the user` } : {}),
    text: cut?.text ?? "",
    ...(cut?.cut ? { charsLeftOut: cut.cut } : {}),
  };
}

/** The entries of `parts` from `start` on that one answer holds, one at least, and the ref the next goes on from. */
function pageOf(parts: readonly Placed[], start: number, entry: (p: Placed) => Entry) {
  const entries: Entry[] = [];
  let left = ENTRIES_CHARS;
  let k = start;
  for (; k < parts.length; k++) {
    const e = entry(parts[k]);
    left -= JSON.stringify(e).length + 1;
    if (left < 0 && entries.length) break;
    entries.push(e);
  }
  return { entries, next: k < parts.length ? refOf(parts[k]) : null };
}

/* ------------------------------ One request ------------------------------ */

interface Opened {
  routeId: number;
  tb: RowTable;
  i: number;
  call: ArchivedCall;
  messages: Message[];
}

/** The archived call of a route: of its last try that has one. */
async function open(args: ToolArgs, ctx: ToolContext): Promise<Opened | ToolError> {
  await ctx.sessions?.talks?.look(ctx.ledger);
  const talk = ctx.sessions?.talks?.get(str(args.conversation));
  const routeId = talk?.routeId ?? Number(args.routeId);
  if (!Number.isSafeInteger(routeId) || routeId <= 0)
    return { error: t("Give the routeId of a request, as mode conversations or find_requests lists it.") };
  const view = await viewContext({ period: str(args.period) || "7d" }, ctx);
  const { tb, idx } = select(ctx.ledger.rowsFor([view.win]), view.win);
  const tries = Array.from(idx)
    .filter((i) => tb.routeId[i] === routeId)
    .reverse();
  if (!tries.length) return { error: t("No request in this period has route number {id}.", { id: routeId }) };
  let none: NoCall = { why: "missing" };
  for (const i of tries) {
    const call = ctx.archive ? await callOf(ctx.archive, { route: routeId, time: tb.t[i] }) : none;
    if (!("why" in call)) return { routeId, tb, i, call, messages: messagesOf(call.json) };
    none = call;
  }
  const session = tb.session.at(tries[0]);
  const elsewhere = session
    ? `Its session ${session} may still be read with read_session_content or inspect_agent_sessions.`
    : "It named no session. A later request of the same conversation holds its messages too: mode conversations lists those still kept.";
  return { error: [t(UNREADABLE[none.why]), none.error, elsewhere].filter(Boolean).join(" ") };
}

async function outline(o: Opened, ctx: ToolContext): Promise<Read> {
  const { call, messages, tb, i } = o;
  const parts = placed(messages);
  const asked = usersTexts(parts);
  // The last part of it, after the line that says what it is.
  const summary = parts.findLast((p) => p.said.name === SUMMARY_NAME);
  const system = systemOf(call.json);
  const tools = toolsOf(call.json);
  const calls = new Map<string, number>();
  for (const { said } of parts)
    if (said.kind === "tool_use") calls.set(said.name || "?", (calls.get(said.name || "?") ?? 0) + 1);
  const answer = answerIn(call);
  const between = asked.length - FIRST_TEXTS - LAST_TEXTS;
  const listed = between > 0 ? [...asked.slice(0, FIRST_TEXTS), ...asked.slice(-LAST_TEXTS)] : asked;
  const {
    key,
    agent,
    model,
    status,
    session,
    folder,
    costUsd,
    t: at,
  } = requestRecord(tb, i, await currentNames(ctx.magpie));
  return {
    mode: "outline",
    routeId: o.routeId,
    count: messages.length,
    request: { t: at, key, agent, model, status, session, folder, costUsd, bytes: call.request.size },
    ...(messages.length ? {} : { unknownShape: true, bodyStart: leadOf(call.request.body ?? "", TEXT_CHARS / 3) }),
    parameters: Object.fromEntries(paramsOf(call.json).map(([k, v]) => [k, v.slice(0, 300)])),
    systemChars: lengthOf(system),
    tools: {
      count: tools.length,
      chars: tools.reduce((n, x) => n + x.chars, 0),
      names: tools.slice(0, TOOL_NAMES).map((x) => x.name),
    },
    messages: messages.length,
    messageChars: messages.reduce((n, m) => n + lengthOf(m.parts), 0),
    toolCalls: Object.fromEntries([...calls].sort((a, b) => b[1] - a[1]).slice(0, 25)),
    userTexts: asked.length,
    userText: listed.map((p) => ({
      ref: refOf(p),
      ...(p.said.by ? { from: `agent ${p.said.by}, not the user` } : {}),
      text: leadOf(p.said.text),
    })),
    ...(summary ? { summaryOfBefore: { ref: refOf(summary), chars: summary.said.text.length } } : {}),
    added: addedTo(messages)
      .slice(0, 8)
      .map((p) => ({ kind: p.kind, name: p.name, text: leadOf(p.text) })),
    answer: answer.length
      ? answer.slice(0, 8).map((p) => ({ kind: p.kind, name: p.name, text: leadOf(p.text, 600) }))
      : { status: call.response.status, bodyStart: leadOf(call.response.body ?? "", 600) },
    note: [
      "Messages are numbered from 1, as on the page. This is an outline: texts here are only their starts.",
      between > 0 ? `${between} of the user's texts between the first and the last ones are left out: user_text.` : "",
      summary
        ? "The conversation before was summed up to make room: read summaryOfBefore with text first, for what it is about and where it stood."
        : "",
      "Read on only where the question needs it: user_text for the user's words, page with from for what was done after one of them, find for a word, text for one text whole.",
    ]
      .filter(Boolean)
      .join(" "),
  };
}

function userText(o: Opened, from: string): Read | ToolError {
  const parts = usersTexts(placed(o.messages));
  const start = startAt(parts, from || "1", o.messages.length);
  if (start === null) return badFrom();
  const { entries, next } = pageOf(parts, start, (p) => entryOf(p, USER_CHARS, false));
  return {
    mode: "user_text",
    routeId: o.routeId,
    count: entries.length,
    userTexts: parts.length,
    messages: o.messages.length,
    entries,
    next,
  };
}

function page(o: Opened, from: string): Read | ToolError {
  const parts = placed(o.messages);
  const start = startAt(parts, from || "-10", o.messages.length);
  if (start === null) return badFrom();
  const { entries, next } = pageOf(parts, start, (p) => entryOf(p, PART_CHARS));
  return { mode: "page", routeId: o.routeId, count: entries.length, messages: o.messages.length, entries, next };
}

/** Parts one after another, each under a line that says what it is when there are several. */
const joined = (parts: readonly Said[]): string =>
  parts.length === 1
    ? parts[0].text
    : parts.map((p) => `[${[p.role, p.kind, p.name].filter(Boolean).join(" ")}]\n${p.text}`).join("\n\n");

/** The text `of` names; null when it names none. */
function textOf(o: Opened, of: string): string | null {
  if (of === "system")
    return systemOf(o.call.json)
      .map((p) => p.text)
      .join("\n\n");
  if (of === "tools")
    return toolsOf(o.call.json)
      .map((x) => x.json)
      .join("\n");
  if (of === "answer") return joined(answerIn(o.call)) || (o.call.response.body ?? "");
  const m = /^(\d{1,9})(?:\.(\d{1,6}))?$/.exec(of);
  const parts = m && o.messages[Number(m[1]) - 1]?.parts;
  if (!m || !parts) return null;
  return m[2] ? (parts[Number(m[2]) - 1]?.text ?? null) : joined(parts);
}

function wholeText(o: Opened, args: ToolArgs): Read | ToolError {
  const of = str(args.of);
  const raw = textOf(o, of);
  if (raw === null)
    return { error: t("Give what to read: system, tools, answer, a message such as 12, or a part such as 12.3.") };
  const words = maskKeys(raw);
  const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
  // Escapes make its JSON longer than the text.
  let take = TEXT_CHARS;
  while (take > 500 && JSON.stringify(words.slice(offset, offset + take)).length > ENTRIES_CHARS) take -= 500;
  const text = words.slice(offset, offset + take);
  const end = offset + text.length;
  return {
    mode: "text",
    routeId: o.routeId,
    count: text.length,
    of,
    chars: words.length,
    offset,
    text,
    nextOffset: end < words.length ? end : null,
  };
}

function find(o: Opened, words: string, from: string): Read | ToolError {
  if (!words || words.length > 200) return { error: t("Give the words to find, 1 to 200 characters.") };
  const parts = placed(o.messages);
  const start = startAt(parts, from || "1", o.messages.length);
  if (start === null) return badFrom();
  const wanted = words.toLowerCase();
  const hits: Entry[] = [];
  let k = start;
  for (; k < parts.length && hits.length < MAX_HITS; k++) {
    const { said } = parts[k];
    if (!said.text.toLowerCase().includes(wanted)) continue;
    const text = maskKeys(said.text);
    const lower = text.toLowerCase();
    let at = lower.indexOf(wanted);
    for (let n = 0; at >= 0 && n < PART_HITS; n++) {
      const [a, b] = [Math.max(0, at - PASSAGE_CHARS), at + words.length + PASSAGE_CHARS];
      hits.push({
        ref: refOf(parts[k]),
        role: said.role,
        kind: said.kind,
        name: said.name,
        passage: `${a > 0 ? "…" : ""}${text.slice(a, b)}${b < text.length ? "…" : ""}`,
      });
      at = lower.indexOf(wanted, b);
    }
  }
  return {
    mode: "find",
    routeId: o.routeId,
    count: hits.length,
    find: words,
    messages: o.messages.length,
    hits,
    next: k < parts.length ? refOf(parts[k]) : null,
  };
}

const badFrom = (): ToolError => ({
  error: t("Give from as a message such as 12, a part such as 12.3, or -10 for the last 10 messages."),
});

/* ------------------------------ Conversations ------------------------------ */

async function conversations(args: ToolArgs, ctx: ToolContext, reader: SessionReader): Promise<Listed | ToolError> {
  const view = await viewContext({ ...args, period: str(args.period) || "today" }, ctx);
  const { talks } = reader;
  const d = await requestsView(view, {
    mode: "sessions",
    sort: "recent",
    q: str(args.find),
    whole: true,
    sessions: { sessions: reader.local, showText: reader.showsText, chatTitle: reader.chatTitle, talks },
  });
  if (d.mode !== "sessions") return { error: t("Failed to read the session list") };
  const { tb, idx } = select(ctx.ledger.rowsFor([view.win]), view.win, filtersOf(view.ui));
  const { files } = ctx.archive
    ? await archivedCalls(ctx.archive.archive, view.win.start, view.win.end)
    : { files: new Map<number, string>() };
  // The newest request kept of each session, a subagent's left out, and the calls on their own.
  const kept = new Map<string, number>();
  const alone: Entry[] = [];
  let calls = 0;
  for (let k = idx.length - 1; k >= 0; k--) {
    const i = idx[k];
    const route = tb.routeId[i];
    if (!isRequest(tb, i) || !files.has(route)) continue;
    const session = tb.session.at(i);
    if (session) {
      if (!tb.subagent.at(i) && !kept.has(session)) kept.set(session, route);
      continue;
    }
    const talk = talks?.talkOf(route);
    if (!talk || talk.answered) continue;
    if (calls++ < ALONE) alone.push({ routeId: route, key: DIMENSIONS.callerKey.name(tb, i), asked: talk.opened });
  }
  const rows = d.sessions.filter((s) => s.lastMs >= view.win.start);
  const limit = Math.min(LIST_MAX, Math.max(1, Math.round(Number(args.limit) || LIST_LIMIT)));
  const listed = rows.slice(0, limit).map((s): Entry => {
    const talk = talks?.get(s.id);
    return {
      ...(talk ? { conversation: s.id } : { session: s.id }),
      routeId: talk?.routeId ?? kept.get(s.id),
      ...(talk ? { opened: talk.opened, lastAsked: talk.lastAsked || undefined } : { title: s.title || undefined }),
      ...(talk && talk.stretches.length > 1
        ? { beforeSummaries: talk.stretches.slice(0, -1).map((x) => x.routeId) }
        : {}),
      key: s.keyName || undefined,
      agent: s.agent || undefined,
      folder: s.folder || undefined,
      model: s.topModel || undefined,
      requests: s.calls ?? undefined,
      costUsd: round(s.cost, 2),
      first: s.first,
      last: s.last,
    };
  });
  const lost = d.noSessionCalls - calls;
  return {
    mode: "conversations",
    scope: scopeOf(view),
    total: rows.length,
    conversations: listed,
    ...(calls ? { callsOnTheirOwn: { count: calls, newest: alone } } : {}),
    ...(lost > 0 ? { requestsNotKept: lost } : {}),
    notes: [
      "routeId is the newest request kept of a conversation, which holds the conversation up to then: read it with outline, then user_text. A session without routeId is read by its id, with read_session_content or inspect_agent_sessions.",
      "Name a conversation to the user by its title or what was asked, never by an id.",
      listed.some((x) => x.conversation)
        ? "Those with a conversation id name no session: their requests are put together by the first message, and requests, costUsd and first count only those seen in the archive."
        : "",
      lost > 0
        ? `${lost} requests name no session and are not in magpie's request archive, which keeps the newest ones within its size: what they did is known only where a conversation listed here went on after them. Say so instead of guessing.`
        : "",
      rows.length > limit
        ? `${rows.length - limit} more; raise limit (at most ${LIST_MAX}) or narrow the filters.`
        : "",
    ].filter(Boolean),
  };
}

/* ------------------------------ Tool ------------------------------ */

/** The filters a list of conversations is asked for by. */
const FILTERED: Record<string, string> = {
  callerKey: "gateway key (ID or name)",
  agent: "agent ID",
  account: "upstream account",
  folder: "project folder",
  model: "model",
};

const DESCRIPTION = [
  "Read what requests carried, from magpie's request archive: what a user of a gateway key or an agent was doing, and the system prompt, tools, messages and answer of any one request, also of agents that name no session. A request holds its whole conversation up to then, often millions of characters: read it step by step, and only as far as the question needs.",
  "Modes:",
  "- conversations: start here for what a key, agent, account or folder did in a period. Lists the conversations, newest first, with their title or the user's first and last words, requests, cost and routeId. beforeSummaries has the routeId of what came before each summary of the conversation.",
  "- outline (routeId): its parameters, the sizes of its system prompt and tools, how many messages it has, how often each tool was called, the starts of the user's texts, what the request added last and the start of the answer.",
  `- user_text (routeId): only what the user wrote, or another agent sent in the user's place (from), in order, each cut to ${USER_CHARS} characters.`,
  `- page (routeId): messages with tool calls and results from from on, each part cut to ${PART_CHARS} characters; without from the last 10.`,
  `- text (routeId, of): one text whole, ${TEXT_CHARS} characters at a time.`,
  `- find (routeId, find): passages around the words, at most ${MAX_HITS}.`,
  "An answer that stops before the end gives next, the from of the next call, or nextOffset. The archive keeps only the newest requests within its size, and only while it is on in magpie; the tool says when a request is not in it. Keys in texts are masked.",
].join("\n");

export const REQUEST_CONTENT_TOOL = defineReadTool<Result>({
  name: "read_request_content",
  kind: "read",
  label: msg("Read what requests carried"),
  schema: toolSchema("read_request_content", DESCRIPTION, {
    type: "object",
    properties: {
      mode: { type: "string", enum: MODES, description: "What to read, see above" },
      routeId: {
        type: "integer",
        description: "The request, for every mode but conversations; find_requests gives route ids too",
      },
      conversation: {
        type: "string",
        description: "In place of routeId, the id conversations gives one that names no session: its newest request",
      },
      from: {
        type: "string",
        description:
          "For user_text, page and find: where to start: a message such as 12, a part such as 12.3 (an answer's next), or -10 for the last 10 messages",
      },
      of: {
        type: "string",
        description: "For text: system, tools, answer, a message such as 12, or one part of it such as 12.3",
      },
      offset: { type: "integer", description: "For text: the character to start at, an answer's nextOffset" },
      find: {
        type: "string",
        description:
          "For find: the words, 1 to 200 characters, as one phrase in any case; for conversations, only those with these words",
      },
      period: {
        type: "string",
        description:
          "As find_requests takes it: today, 24h, <n>h, <n>d, from..to and so on; default today for conversations, and 7d to look for a routeId in",
      },
      ...Object.fromEntries(
        Object.entries(FILTERED).map(([k, what]) => [
          k,
          { type: "string", description: `For conversations: only this ${what}, as find_requests filters by it` },
        ]),
      ),
      limit: {
        type: "integer",
        description: `For conversations: how many, default ${LIST_LIMIT}, at most ${LIST_MAX}`,
      },
    },
    required: ["mode"],
  }),
  async execute(args, ctx) {
    const mode = str(args.mode) as Mode;
    if (!MODES.includes(mode)) return { error: t("Unknown mode: {mode}", { mode }) };
    const { sessions: reader } = ctx;
    if (!reader?.showsText()) return { error: t(UNREADABLE.hidden) };
    if (ctx.magpie.remote) return { error: t(UNREADABLE.remote) };
    if (mode === "conversations") return conversations(args, ctx, reader);
    const o = await open(args, ctx);
    if ("error" in o) return o;
    if (mode === "outline") return outline(o, ctx);
    if (mode === "text") return wholeText(o, args);
    if (!o.messages.length)
      return { error: t("This request has no messages in a shape Insights knows; outline shows how it starts.") };
    if (mode === "user_text") return userText(o, str(args.from));
    return mode === "page" ? page(o, str(args.from)) : find(o, str(args.find), str(args.from));
  },
  summarize(res) {
    const n = "conversations" in res ? (res as Listed).total : (res as Read).count;
    switch (res.mode) {
      case "conversations":
        return t("{n} {n:conversation|conversations}", { n });
      case "outline":
        return t("{n} {n:message|messages}", { n });
      case "user_text":
        return t("{n} {n:text|texts} of the user", { n });
      case "page":
        return t("{n} {n:part|parts}", { n });
      case "text":
        return t("{n} {n:character|characters}", { n });
      case "find":
        return t("{n} {n:hit|hits}", { n });
    }
  },
  async shownIn(args, ctx) {
    const one = args.mode !== "conversations";
    const talks = ctx.sessions?.talks;
    const talk = one ? (talks?.get(str(args.conversation)) ?? talks?.talkOf(Number(args.routeId))) : undefined;
    if (talk?.answered) return { to: { view: "requests", mode: "sessions", sid: talk.id } };
    const view = await viewContext({ ...args, period: str(args.period) || (one ? "7d" : "today") }, ctx);
    return viewLink(view, {
      view: "requests",
      mode: "records",
      sort: "recent",
      ...(one ? { q: str(args.routeId) } : {}),
    });
  },
});

/** What a call of read_request_content looked at, in plain words for the thread (plain.ts); "" for a list. */
export function describeRequestContent(args: ToolArgs): string {
  const id = str(args.routeId);
  switch (str(args.mode)) {
    case "outline":
      return t("Look over what request {id} carried", { id });
    case "user_text":
      return t("Read what the user wrote in request {id}", { id });
    case "page":
      return t("Read messages of request {id}", { id });
    case "text":
      return t("Read one text of request {id}", { id });
    case "find":
      return t("Look for {text} in request {id}", { id, text: str(args.find) });
    default:
      return "";
  }
}
