// The cards a turn waits for, and what a write call's result in the model's history says of its card: that it is open,
// then what became of it. The result is rewritten as soon as that is known, so the history is true whenever it is saved.
import type { ChatMessage } from "../magpie.ts";
import type { ActionOutcome, AiAction, AiThread, CardWait, WaitingCard } from "./store.ts";

/** A write tool's result while its card waits for the user; kept when the turn ends before the user decides. */
export function openResult(action: AiAction): Record<string, unknown> {
  return {
    status: "awaiting_confirmation",
    title: action.title,
    command: action.commandPreview,
    note: "The action card is still open: the user has neither confirmed nor canceled it, and nothing has changed. The card shows the user the values before and after, the effect, the risk and whether it can be undone; do not repeat them. Do not create it again; you will be told the outcome if the user decides later.",
  };
}

/**
 * Whether a card that ran restarted magpie or Insights, or cut off this assistant's own model, which end the turn
 * (ActionChange.endsTurn), by what its command printed: an update that found nothing newer restarted nothing.
 */
export function restartedBy(action: Pick<AiAction, "change">, outcome: ActionOutcome | undefined): boolean {
  const ends = action.change?.endsTurn;
  if (!ends || outcome?.status !== "done") return false;
  const matches = (pattern: string | undefined): boolean =>
    Boolean(pattern) && new RegExp(pattern as string, "i").test(outcome.output);
  return (!ends.when || matches(ends.when)) && !matches(ends.unless);
}

/** What a write tool's result tells the model about a card that ran. */
function decidedNote(action: AiAction, outcome: ActionOutcome): string {
  if (!restartedBy(action, outcome))
    return "The user confirmed this action and it ran. Verify the change where that is cheap, then go on with the rest of the task.";
  if (action.change?.endsTurn?.cutOff)
    return "The user confirmed this action and it ran; it stopped what served the model this assistant's requests go through, so this turn ended without another answer. When the user writes again, check the change with the read tools before saying what changed.";
  return "The user confirmed this action and it ran; magpie or Insights restarts with it, so this turn ended without another answer. When the user writes again, check magpie's state (get_magpie_status) before saying what changed.";
}

/** A write tool's result once the user decided on its card. */
function decidedResult(action: AiAction, outcome: ActionOutcome): Record<string, unknown> {
  switch (outcome.status) {
    case "done":
      return {
        status: "succeeded",
        command: action.commandPreview,
        output: outcome.output,
        note: decidedNote(action, outcome),
      };
    case "failed":
      return {
        status: "failed",
        command: action.commandPreview,
        output: outcome.output,
        note: "The user confirmed this action, but it failed. Tell the user what went wrong.",
      };
    case "declined":
      return outcome.message === undefined
        ? {
            status: "declined",
            note: "The user declined this action; nothing was changed. Do not propose the same change again unless the user asks for it.",
          }
        : {
            status: "declined",
            userMessage: outcome.message,
            note: "The user declined this action by sending a message instead, userMessage, which follows; nothing was changed. Answer that message, and do not propose the same change again unless the user asks for it.",
          };
    case "stopped":
      return {
        status: "canceled",
        note: "The user stopped the turn before deciding on this action; nothing was changed.",
      };
  }
}

/** Has the thread's turn wait for a card, whose write call's result is `reply`. */
export function waitForCard(th: AiThread, action: AiAction, reply: ChatMessage): void {
  th.wait ??= { cards: new Map(), before: th.held.length, wake: () => {} };
  th.wait.cards.set(action.actionId, { action, reply });
}

/** Notes what became of a card a turn waits for. */
export function decide(card: WaitingCard, outcome: ActionOutcome): void {
  card.outcome = outcome;
  card.reply.content = JSON.stringify(decidedResult(card.action, outcome));
}

/** Whether a card of the wait executes, or is to under "Confirm all". */
export const executing = (wait: CardWait): boolean =>
  [...wait.cards.values()].some(({ action }) => action.status === "running" || action.status === "queued");
