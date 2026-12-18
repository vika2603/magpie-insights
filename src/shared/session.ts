// One session's conversation as the service sends it to the page (format=session, src/server/sessions.ts).
import type { RecordKind } from "./constants.ts";

/**
 * Where the conversation was read from: magpie's CLI over the local transcript, magpie's recordings of the
 * gateway's conversations, or neither, when only the ledger's request timeline is shown.
 */
export type SessionSource = "cli" | "recording" | "timeline";

/**
 * Why a session shows only its timeline: the plugin setting is off, magpie is remote, the session is a subagent's,
 * magpie has no transcript of it, magpie may not read the agent's sessions, or the source could not be read.
 */
export type NoTextReason = "off" | "remote" | "subagent" | "none" | "denied" | "unread";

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
  model?: string;
  /** Characters left out that `ref` can load. */
  cut?: number;
  /** Characters the source never kept. */
  gone?: number;
  /** `at` of the request in `turns` that this part belongs to, for a recorded request the ledger joins. */
  turn?: number;
  /** For kind "more": how many parts it stands for. */
  hidden?: number;
  /** For kind "subagent": the subagent whose requests are read on their own (`agent` of the request). */
  sub?: SessionSubagent;
}

/** A subagent of the session, as its recorded requests and their ledger rows tell. */
export interface SessionSubagent {
  id: string;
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
  /** The model the agent asked for, and the one that served it. */
  requested: string;
  model: string;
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

/** A share of the whole session, independent of transcript availability and pagination. */
export interface SessionAgentUsage {
  /** Empty for the main agent, null for overflow. */
  id: string | null;
  calls: number;
  tokens: number;
  cost: number;
  unpriced: number;
}

/** The session as a whole, for the panel's header. */
export interface SessionHead {
  agent: string;
  folder: string;
  title: string;
  /** Models that served it, the costliest first. */
  models: string[];
  cost: number;
  calls: number;
  byAgent?: SessionAgentUsage[];
  errors: number;
  first: string;
  last: string;
  durationMs: number;
}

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
  /** Whether `find` works with this source. */
  canFind: boolean;
  /** For a find: whether the words were found; the page then starts a little before a place they were. */
  found?: boolean;
  /** For a find: `at` of the first part of the page that holds the words. */
  hit?: number;
  /**
   * For a find whose words no part of the page shows: `hit` is a message cut short, whose rest holds them, rather than
   * the page's first part.
   */
  hitCut?: boolean;
  /** The subagent whose requests the page holds; absent for the main agent's. */
  agent?: string;
}

/** A part loaded whole, up to a limit, or the parts a part of kind "more" stood for. */
export interface SessionPartPage {
  parts: SessionPart[];
}
