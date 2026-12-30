// One session's conversation as the service sends it to the page (format=session, src/server/sessions.ts).
import type { LossCause } from "./cacheLoss.ts";
import type { RecordKind } from "./constants.ts";

/**
 * Where the conversation was read from: magpie's CLI over the local transcript, magpie's recordings of the
 * gateway's conversations, its archive of requests, or none of them, when only the ledger's request timeline is shown.
 */
export type SessionSource = "cli" | "recording" | "archive" | "timeline";

/**
 * Why a session shows only its timeline: the plugin setting is off, magpie is remote, the session is a subagent's,
 * magpie has no transcript of it, "unkept" when it does not record the gateway's conversations either, magpie may not
 * read the agent's sessions, or the source could not be read.
 */
export type NoTextReason = "off" | "remote" | "subagent" | "none" | "dropped" | "unkept" | "denied" | "unread";

/** One part of the conversation, as magpie's transcripts name them. */
export interface SessionPart {
  /** The position paging counts in: a part of the transcript, or a recorded request. */
  at: number;
  /** What loads this part whole (`part` of the request); absent when nothing more of it can be read. */
  ref?: string;
  role: string;
  /**
   * text, thinking, tool_use, tool_result, image or context; another kind is shown as text. Two kinds are the
   * service's own: "more", parts of the position left out of the answer for its size (`ref` loads them), and
   * "subagent", where a subagent began, with `sub`.
   */
  kind: string;
  text: string;
  /** A tool's or a context's name. */
  name?: string;
  /** For a message in the user's place that another agent sent: that agent. */
  by?: string;
  model?: string;
  /** Characters left out that `ref` can load. */
  cut?: number;
  /** Characters the source never kept. */
  gone?: number;
  /** `at` of the request in `turns` that this part belongs to, for a recorded request the ledger joins. */
  turn?: number;
  /** For a tool's call: what it answered, where that is no part of its own. */
  result?: SessionPart;
  /** The pictures that came with it, each by the name it is asked for by (format=session-picture). */
  pictures?: string[];
  /** For a message that is one of the session's questions: its place among them (SessionQuestion.at). */
  question?: number;
  /** For a question sent while the model worked: it stands before the part at `at`, which has that place. */
  midTurn?: true;
  /** For a question whose words were not recorded: something was asked here. */
  unheard?: true;
  /** For kind "more": how many parts it stands for. */
  hidden?: number;
  /** For kind "subagent": the subagent whose requests are read on their own (`agent` of the request). */
  sub?: SessionSubagent;
}

/** A subagent of the session, as its recorded requests and their ledger rows tell. */
export interface SessionSubagent {
  id: string;
  /** What it was started to do, once that was read. */
  name?: string;
  requests: number;
  cost: number;
  models: string[];
  first: string;
  last: string;
}

/** One request of the session as the ledger has it. */
export interface SessionTurn {
  /** Its place among the session's requests, oldest first. */
  at: number;
  t: string;
  kind: RecordKind;
  status: number;
  /** magpie's routing number, the gateway key it came with and the endpoint asked. */
  routeId: number;
  keyName: string;
  endpoint: string;
  /** The model the agent asked for, and the one that served it. */
  requested: string;
  model: string;
  /** Another model that answered in place of `model`. */
  served?: string;
  account: string;
  /** The account's id, which the page names it by (shared/accountNames.ts); "" without an account. */
  accountId: string;
  in: number;
  out: number;
  cr: number;
  cw: number;
  reasoning: number;
  cost: number;
  unpriced?: boolean;
  ms: number;
  ttft: number;
  stop: string;
  error: string;
  subagent: string;
  /** Bytes the agent sent, and those of them that were the system prompt and the tool definitions. */
  upBytes: number;
  upSys: number;
  upTools: number;
  /**
   * For a recorded request: whether its pairing with this ledger row is uncertain, another costing nearly as much
   * (src/server/join.ts), so that the figures may be another request's.
   */
  uncertain?: boolean;
}

/**
 * The session as a whole, for the panel's header. One the ledger has no request of has the cost of its transcript
 * (`estimated`), and null for what only the ledger knows.
 */
export interface SessionHead {
  agent: string;
  /** The gateway keys its requests came with, the one of most of them first; absent without any. */
  keys?: { id: string; name: string }[];
  /** The last two names of the folder's path, and the whole path when magpie lists the session. */
  folder: string;
  cwd: string;
  title: string;
  /** Models that served it, the costliest first. */
  models: string[];
  cost: number;
  calls: number | null;
  errors: number | null;
  hitRate: number | null;
  /** Its subagents and what they came to, where it has more than one agent. */
  subagents?: { n: number; cost: number };
  /** The sessions it launched, and what they came to. */
  launched?: { n: number; cost: number };
  /** The session that launched it. */
  parent?: { id: string; title: string };
  /** The command that resumes it; "" when magpie does not list it. */
  resume: string;
  estimated?: true;
  first: string;
  last: string;
  durationMs: number;
}

/** The session the assistant's requests for a chat name, by which magpie's records tell one chat from another. */
export const chatSession = (threadId: string): string => `insights-${threadId}`;

/** Name of the context part that stands for the conversation before, which the agent summed up to make room. */
export const SUMMARY_NAME = "compaction";

/** What Claude Code asks or tells the model by itself, in the user's place. */
export const AGENT_ASK =
  /^(?:(?:quota|warmup)$|\[SUGGESTION MODE|The user stepped away and is coming back|CRITICAL: Respond with TEXT ONLY|You are performing a CONTEXT CHECKPOINT COMPACTION|Describe (?:your|the agent's) most recent action|Base directory for this skill:|\(Re-invocation of \/|\[SYSTEM NOTIFICATION|Perform a web search for the query:|Web page content:|\[Image: original)/i;

/** What Codex's app puts before the words of a message that comes with files: the list of them. */
export const FILES_HEAD = /^\s*# Files mentioned by the user:[\s\S]*?\n## My request[^\n]*:\s*(?=\S)/;

/** What an agent puts in the user's place around what they said: its instructions and where it runs. */
export const INSTRUCTIONS =
  /(?:# AGENTS\.md instructions[^\n]*\s*)?<(system-reminder|tools-used-before-summary|environment_context|user_instructions|skills_instructions|INSTRUCTIONS)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/g;

/** How Claude Code hands on what the user sent while the model worked. */
const SENT_MEANWHILE =
  /^\s*The user sent a new message while you were working:\s*([\s\S]*?)(?:\n\s*(?:This is how Claude Code surfaces|IMPORTANT: )[\s\S]*)?$/;

/** A message without the words Claude Code hands it on in. */
export const handedOn = (text: string): string => SENT_MEANWHILE.exec(text)?.[1].trim() ?? text;

/** The input of a tool that takes a text and no JSON, which magpie's recorder puts in some. */
const TEXT_INPUT = /^\s*\{\s*"input"\s*:\s*("(?:[^"\\]|\\.)*)("\s*\}\s*$)?/;

/** The text such a tool was given, as far as it was recorded; any other text as it is. */
export function textInput(text: string): string {
  const [, start, end] = TEXT_INPUT.exec(text) ?? [];
  if (!start || (!end && text.trimEnd().endsWith("}"))) return text;
  try {
    return JSON.parse(`${start}"`);
  } catch {
    return text;
  }
}

const KEY_CHARS = 160;

/** What a text is told by where another copy of it may differ in its spaces, its end or what the agent put around it. */
export const saidKey = (text: string): string =>
  handedOn(textInput(text))
    .replace(INSTRUCTIONS, "")
    .replace(/<\/?image\b[^>]*>|\s+/g, "")
    .slice(0, KEY_CHARS);

/** Whether an id is of a conversation whose requests name no session (src/server/sessions/unnamed.ts). */
export const isTalkId = (id: string): boolean => id.startsWith("talk-");

/** A page of one session's conversation, or of its timeline. */
export interface SessionPage {
  id: string;
  source: SessionSource;
  why?: NoTextReason;
  head: SessionHead;
  parts: SessionPart[];
  /** The timeline's requests, or the requests joined to `parts`. */
  turns: SessionTurn[];
  /** Where the page starts, and where the next one starts: null at the end. */
  start: number;
  next: number | null;
  /** How many positions there are, when the source tells. */
  total?: number;
  /**
   * From where the conversation is read again once it goes on: an agent may send its newest answer back without a part
   * of it, and what came with a recorded request is known a moment later.
   */
  answerAt?: number;
  /** For a find: whether the words were found; the page then starts a little before a place they were. */
  found?: boolean;
  /** `at` of the part a find found, or that is the question asked for, and its `ref` where several have that `at`. */
  hit?: number;
  hitRef?: string;
  /** The place of the question the page was asked for, or whose words a find found. */
  question?: number;
  /** The subagent whose requests the page holds; absent for the main agent's. */
  agent?: string;
}

/** A part with the words looked for: `at` with its `ref`, or a message sent while the model worked by its `question`. */
export interface SessionHit {
  at: number;
  ref?: string;
  question?: number;
  /** It is a step, a tool call or thinking, and no message. */
  step?: true;
}

/** Every place of a conversation that has the words looked for, in its order (format=session-find). */
export interface SessionHits {
  id: string;
  hits: SessionHit[];
}

/** A question of the session, a message of the user's, and what the requests made for it came to. */
export interface SessionQuestion {
  /** Its place among the session's questions, which opens the conversation at it (`question` of the request). */
  at: number;
  /** "" where only its place is known. */
  t: string;
  /** Its first words; "" where they were not recorded. */
  text: string;
  /** What the model said first after one whose words were not recorded. */
  reply?: string;
  /** For a conversation not read from its agent's file: its part, by the part's `ref`, or by its `at` without one. */
  ref?: string;
  cost: number;
  requests: number;
  /** From the question to the end of the last request made for it; 0 without one. */
  durationMs: number;
}

/**
 * The questions of a session, oldest first (format=session-questions). A request belongs to the last question asked
 * before it, a subagent's to the one the subagent was started for, and one before the first to `before`, so that
 * together they come to the session's cost. They are read from where the conversation is (`src` of the request): its
 * agent's file, magpie's recordings, or its request archive, which tells no times and so no costs. None for another
 * agent's file, a moved one, or content turned off.
 */
export interface SessionQuestions {
  id: string;
  questions: SessionQuestion[];
  before: { cost: number; requests: number };
}

/** What one agent of a session came to. */
export interface SessionAgentCost {
  /** The subagent's id; "" for the main agent. */
  id: string;
  /** What the subagent was started to do, and its kind, where its agent notes them and content is not turned off. */
  task?: string;
  type?: string;
  /** The costliest first. */
  models: string[];
  /** When its first request was made. */
  t: string;
  requests: number;
  tokens: number;
  cost: number;
  /** Requests whose cost is not known. */
  unpriced: number;
}

/**
 * What each agent of a session came to (format=session-agents): the main one, then its subagents, the costliest first.
 * Those past the most listed are in `rest`, so that together they come to the session's cost.
 */
export interface SessionAgents {
  id: string;
  agents: SessionAgentCost[];
  rest?: { n: number; cost: number };
  /** The sessions it launched, the costliest first. */
  launched: SessionLaunched[];
  /** What some of them are called is still being read. */
  naming?: boolean;
}

/** A session another launched, and what it came to. */
export interface SessionLaunched {
  id: string;
  title: string;
  agent: string;
  t: string;
  requests: number;
  cost: number;
}

/** The fewest of `costs` that came to half of `total`, with their share of it; null where that is most of them. */
export function costliest(costs: readonly number[], total: number): { n: number; share: number } | null {
  const down = costs.toSorted((a, b) => b - a);
  let n = 0;
  let sum = 0;
  while (n < down.length && sum < total / 2) sum += down[n++];
  return total > 0 && n <= down.length / 2 ? { n, share: sum / total } : null;
}

/** A part loaded whole, up to a limit, or the parts a part of kind "more" stood for. */
export interface SessionPartPage {
  parts: SessionPart[];
}

/**
 * What a search, or a find in one session, asks a part of a conversation to have, as magpie reads the words typed: each
 * word somewhere in it, and words in quotes side by side. In lower case.
 */
export function termsOf(words: string): string[] {
  const terms = [...words.toLowerCase().matchAll(/"([^"]+)"|[^\s"]+/g)].map(([word, quoted]) =>
    (quoted ?? word).replace(/\s+/g, " ").trim(),
  );
  return [...new Set(terms)].filter(Boolean);
}

/** Whether a text has every one of `terms`, as magpie finds words: in any case, over the ends of lines. */
export function says(said: string, terms: readonly string[]): boolean {
  const text = said.replace(/\s+/g, " ").toLowerCase();
  return terms.every((x) => text.includes(x));
}

/** What a session's money bought and how its context went (format=session-overview). */
export interface SessionOverview {
  id: string;
  /**
   * The context of the main agent's requests, oldest first: the largest of each run of neighbours where there are more
   * than fit a chart. `lost` is what was paid there to send again what a cache had held.
   */
  context: { t: string; tokens: number; lost?: number }[];
  /** Dollars by what was charged; null where the requests' costs do not tell their prices. */
  parts: { read: number; written: number; input: number; output: number } | null;
  /** The models that served it, the costliest first. */
  models: { model: string; cost: number; requests: number }[];
  /** What was paid to send again what a cache had held, the costliest cause first. */
  loss: { cost: number; requests: number; causes: { cause: LossCause; cost: number; requests: number }[] };
}

/** The replies of a session under way, as magpie counts them. */
export interface SessionLive {
  /** How long the first of them has run. */
  ms: number;
  /** About how many tokens they have written, and how many a second; absent while that is not known. */
  tokens?: number;
  perSecond?: number;
  /** How many a second those that ended lately wrote. */
  average?: number;
}

/** The sessions with a request under way (format=sessions-live), by id. */
export interface SessionsLive {
  sessions: Record<string, SessionLive>;
}

/** How far a session has got (format=session-mark): the mark changes once there is more of it to read. */
export interface SessionMark {
  mark: string;
  /** Its requests under way. */
  live?: SessionLive;
}
