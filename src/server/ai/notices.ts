// What the loop itself tells the model, as user messages the page never shows: how a turn ended before its answer, what
// takes it up again, and what to do about a reply that is no answer yet. Trimming and compaction tell them from the
// user's own messages by how they start.
import type { ChatMessage } from "../magpie.ts";

/** Starts a user message the assistant's code wrote, not the user. */
export const SYSTEM_NOTICE = "[System notice]";

/* How a turn ended before its answer. */

export const STOPPED_REPLY = `${SYSTEM_NOTICE} The user stopped your reply above before it was finished. Do not go on with it unless the user asks.`;
export const STOPPED_TURN = `${SYSTEM_NOTICE} The user stopped this turn on purpose. Do not take the task up again unless the user asks.`;
export const BROKE_OFF = `${SYSTEM_NOTICE} Your reply above broke off before it was finished, so it is incomplete.`;

const STOPPED_BEFORE = `${SYSTEM_NOTICE} The user stopped the turn before the `;
/** After `n` messages a stop canceled before the turn took them in. */
export const stoppedBefore = (n: number): string =>
  `${STOPPED_BEFORE}${n > 1 ? "messages above were" : "message above was"} answered; answer only if the user asks again.`;

const RAN_OUT = `${SYSTEM_NOTICE} This turn has `;
/** Before the last request of a turn whose steps, or whose history's room, ran out. */
export const ranOut = (why: "steps" | "room", steps: number): string =>
  `${RAN_OUT}${why === "steps" ? `used its ${steps} steps` : "filled the room the model's window leaves for tool results"}: no tool can be called now. Answer from the results above, say plainly what is still unchecked, and say the user can ask you to continue.`;

/** Before the first message of a turn that the thread's rules or tools changed for. */
export const CHANGED = `${SYSTEM_NOTICE} Your instructions and the tools you are offered have changed since your last reply. Go by them as they are now, not by what was said above about what you can or cannot do.`;

/* What has the model go on. */

/** A reply stopped at its length limit. */
export const GO_ON_LENGTH = `${SYSTEM_NOTICE} Your reply stopped at the length limit of one reply. Continue it from exactly where it stopped: do not repeat what you wrote or say that you are continuing.`;
/** A reply reached that limit before it said anything, as when its reasoning took all of it. */
export const ANSWER_WITHIN = `${SYSTEM_NOTICE} Your last reply reached the length limit of one reply before it said anything. Think less this time, and answer or call a tool.`;
/** A reply after tools announced what comes next instead of doing it. */
export const GO_ON_PAST_NOTE = `${SYSTEM_NOTICE} Your reply ended the turn but says what you are about to do. Do it now: call the tools you need, or give the whole answer.`;
/** A reply after tools was empty. */
export const ANSWER_NOW = `${SYSTEM_NOTICE} Your last reply was empty. Answer the user now from the results above.`;

const GO_ON_REPLY = `${SYSTEM_NOTICE} The user asks you to continue. Go on from exactly where your reply stopped; do not repeat what it says.`;
const GO_ON_TASK = `${SYSTEM_NOTICE} The user asks you to continue. Go on with the task from where it stopped; tools can be called.`;

/**
 * What Continue adds to a history: a line that takes up what was cut off, as the notices at its end say; null when it
 * ends on a question or on results still to be answered, or when such a line is there already.
 */
export function goOnNotice(messages: readonly ChatMessage[]): string | null {
  for (const { role, content } of [...messages].reverse()) {
    if (role !== "user" || typeof content !== "string" || !content.startsWith(SYSTEM_NOTICE)) return null;
    if (content === GO_ON_REPLY || content === GO_ON_TASK) return null;
    if (content === STOPPED_REPLY || content === BROKE_OFF) return GO_ON_REPLY;
    if (content === STOPPED_TURN || content.startsWith(STOPPED_BEFORE) || content.startsWith(RAN_OUT))
      return GO_ON_TASK;
  }
  return null;
}

/**
 * A message the user sent while the turn worked, as the turn takes it in. As a plain user message it would start a new
 * turn, and trimming and compaction would cut the results before it, which the model has not read yet.
 */
export const steered = (text: string): string =>
  `${SYSTEM_NOTICE} The user sent this message while you were working. Take it into account from here on: answer what it asks, and unless it changes or cancels the task, finish the task as well:\n\n${text || "(images only)"}`;
