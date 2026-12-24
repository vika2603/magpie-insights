// What a request carried, as the page shows it under a request's details (format=request-content).

/**
 * hidden: "Show conversation content" is off in the plugin's settings; remote: magpie runs on another machine;
 * off: magpie keeps no requests; bucket: it keeps them in the user's bucket only; missing: not among those it kept;
 * large: too large to show; unread: the file could not be read.
 */
export type NoContentReason = "hidden" | "remote" | "off" | "bucket" | "missing" | "large" | "unread";

/** One way of a request: what was sent, or the answer. */
export interface ContentPart {
  /** "POST /v1/messages", or the answer's status. */
  head: string;
  /** The words of a streamed answer, whose body holds them in pieces. */
  words?: string;
  body: string;
  /** Size of the whole body. */
  bytes: number;
  /** Whether `body` is only its start. */
  cut: boolean;
}

export interface RequestContent {
  why?: NoContentReason;
  error?: string;
  request?: ContentPart;
  response?: ContentPart;
}
