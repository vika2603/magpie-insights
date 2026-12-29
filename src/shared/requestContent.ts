// What a request carried, as the page shows it under a request's details (format=request-content): what it added to the
// conversation and what came back, and the whole of it where magpie's request archive has it.
import type { SessionPart } from "./session.ts";

/**
 * Why there is nothing of a request as it was sent. hidden: "Show conversation content" is off in the plugin's settings;
 * remote: magpie runs on another machine; off: magpie keeps no requests; bucket: it keeps them in the user's bucket
 * only; missing: not among those it kept; large: too large to show; unread: the file could not be read.
 */
export type NoContentReason = "hidden" | "remote" | "off" | "bucket" | "missing" | "large" | "unread";

/**
 * Why there is no exchange. unnamed: the request named no session; gone: neither the agent's file of the session nor a
 * recording of it is on this computer; agent: the agent's files are not read by request; absent: the session has no
 * such answer, as when the request failed or was the agent's own, for a title; unread: the file could not be read.
 */
export type NoExchangeReason = "unnamed" | "gone" | "agent" | "absent" | "unread";

/** What the conversation grew by with a request, and the model's answer. */
export interface RequestExchange {
  /** Whose copy it is from: the agent's file of the session, magpie's recording of it, or its archive of requests. */
  from: "agent" | "recording" | "archive";
  added: SessionPart[];
  answer: SessionPart[];
  /** The answer was found by its time, as the agent notes no id of it. */
  byTime?: true;
  /** More may have been added than was read. */
  partial?: true;
}

/** One way of a request: what was sent, or the answer. */
export interface ContentPart {
  /** "POST /v1/messages", or the answer's status. */
  head: string;
  headers: [name: string, value: string][];
  /** The words of a streamed answer, whose body holds them in pieces. */
  words?: string;
  body: string;
  /** Size of the whole body. */
  bytes: number;
  /** Whether `body` is only its start. */
  cut: boolean;
}

export interface SentMessage {
  /** Its place among the request's messages. */
  at: number;
  role: string;
  /** Characters of all of it. */
  chars: number;
  parts: SessionPart[];
}

/** A request's body by what it is made of. */
export interface RequestOutline {
  /** Every field but the ones below. */
  params: [name: string, value: string][];
  system: SessionPart[];
  tools: { name: string; chars: number; text: string; cut?: true }[];
  messages: SentMessage[];
}

export interface RequestContent {
  why?: NoContentReason;
  error?: string;
  exchange?: RequestExchange;
  exchangeWhy?: NoExchangeReason;
  request?: ContentPart & { outline?: RequestOutline };
  response?: ContentPart;
  /** magpie can tell why the request went to its account (format=request-route). */
  routed?: true;
}
