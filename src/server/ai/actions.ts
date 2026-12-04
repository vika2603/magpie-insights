// Confirming or canceling the write actions a turn planned. A confirmed action's steps run once. The turn that
// created a card waits for this decision and gives the model its outcome as the write tool's result. A card no turn
// waits for, as after a restart or once a wait expired, gets its outcome into the model's history as a note, and the
// ops then continue the thread once none of its cards is left undecided (continueAfterActions in turn.ts).
import { t } from "../../shared/i18n.ts";
import type { AiActionItem, AiThreadView } from "../../shared/types.ts";
import type { Magpie } from "../magpie.ts";
import { executePendingAction } from "../tools/index.ts";
import type { ActionOutcome, AiAction, AiStore, AiThread, CardWait } from "./store.ts";

export interface ResolveActionOptions {
  magpie: Pick<Magpie, "admin" | "adminRead" | "issueKey" | "clear">;
  store: AiStore;
  threadId: string;
  actionId: string;
  approve: boolean;
  /** magpie CLI executable; empty when magpie is not installed on this machine. */
  bin: string;
}

export interface ResolveActionResult {
  thread: AiThreadView | null;
  item: AiActionItem | undefined;
  /** The outcome went into the model's history as a note, as no turn waited for the card. */
  noted: boolean;
}

const itemOf = (thread: AiThread, actionId: string): AiActionItem | undefined =>
  thread.items.find((x): x is AiActionItem => x.role === "action" && x.actionId === actionId);

/** The running turn's wait that holds the card, if any. */
const waitOf = (thread: AiThread, actionId: string): CardWait | null =>
  thread.running && thread.wait?.ids.includes(actionId) ? thread.wait : null;

/** Hands the outcome to the turn waiting for the card; false when none does. */
function settle(thread: AiThread, actionId: string, outcome: ActionOutcome): boolean {
  const wait = waitOf(thread, actionId);
  if (!wait) return false;
  wait.outcomes.set(actionId, outcome);
  wait.wake();
  return true;
}

function markCanceled(store: AiStore, thread: AiThread, action: AiAction): void {
  action.status = "canceled";
  const item = itemOf(thread, action.actionId);
  if (!item) return;
  item.status = "canceled";
  item.output = t("Cancelled");
  store.emit(thread, "action", item);
}

/**
 * Cancels the cards of the running turn's wait that the user has not decided, with `outcome` for each: the user
 * stopped the turn, or sent a message instead of deciding. A stop also cancels the cards "Confirm all" queued that have
 * not started; a message leaves them, as the user approved them.
 */
export function cancelWaitingCards(store: AiStore, thread: AiThread, wait: CardWait, outcome: ActionOutcome): void {
  for (const id of wait.ids) {
    const action = thread.actions.get(id);
    if (action?.status !== "pending" && !(action?.status === "queued" && outcome.status === "stopped")) continue;
    markCanceled(store, thread, action);
    wait.outcomes.set(id, outcome);
  }
  thread.updatedAt = Date.now();
  store.save(true);
}

/**
 * Declines the cards no turn waits for, as after a restart or once a wait expired, because the user sent a message
 * instead of deciding; their notes go before that message in the model's history.
 */
export function declineOpenCards(store: AiStore, thread: AiThread): void {
  for (const action of thread.actions.values()) {
    if (action.status !== "pending") continue;
    markCanceled(store, thread, action);
    thread.messages.push({
      role: "user",
      content: `[System notice] The user declined the action "${action.title}" by sending the next message instead; nothing was changed.`,
    });
  }
}

/** The user confirmed or canceled a pending action card. */
export async function resolveAction({
  magpie,
  store,
  threadId,
  actionId,
  approve,
  bin,
}: ResolveActionOptions): Promise<ResolveActionResult> {
  const thread = store.get(threadId);
  if (!thread) throw new Error(t("This conversation has expired. Please start a new one."));
  const action = thread.actions.get(actionId);
  if (!action) throw new Error(t("Action not found"));
  const item = itemOf(thread, actionId);
  if (action.status !== "pending") return { thread: store.serialize(thread), item, noted: false };

  if (!approve) {
    markCanceled(store, thread, action);
    const noted = !settle(thread, actionId, { status: "declined" });
    if (noted) recordNote(thread, `[System notice] The user canceled the action: ${action.title}`);
    thread.updatedAt = Date.now();
    store.save(true);
    return { thread: store.serialize(thread), item, noted };
  }

  const noted = await execute({ magpie, store, bin }, thread, action);
  return { thread: store.serialize(thread), item, noted };
}

// During a turn the model's history is being written; the note waits until the turn ends.
function recordNote(thread: AiThread, note: string): void {
  if (thread.running) thread.pendingSystemNotes.push(note);
  else thread.messages.push({ role: "user", content: note });
}

/**
 * Runs a confirmed action's steps and hands the outcome to the turn waiting for its card, or notes it; true when it
 * was noted. Its status is set to `running` before the first await, so a concurrent confirmation (a double click, a
 * second tab, Confirm all beside a single one) sees it is no longer pending.
 */
async function execute(
  { magpie, store, bin }: Pick<ResolveActionOptions, "magpie" | "store" | "bin">,
  thread: AiThread,
  action: AiAction,
): Promise<boolean> {
  const actionId = action.actionId;
  const item = itemOf(thread, actionId);
  action.status = "running";
  if (item) {
    item.status = "running";
    store.emit(thread, "action", item);
  }
  if (waitOf(thread, actionId)) {
    thread.statusText = t("Executing: {title}…", { title: action.title });
    store.emit(thread, "status", { text: thread.statusText, waiting: true });
  }
  const res = await executePendingAction(action, { magpie, bin });
  const status = res.ok ? "done" : "failed";
  action.status = status;
  const outText = res.ok ? res.output : res.error;
  if (item) {
    item.status = status;
    item.output = outText;
    store.emit(thread, "action", item);
  }
  const noted = !settle(thread, actionId, { status, output: outText });
  if (noted)
    recordNote(
      thread,
      `[System notice] The user confirmed and executed "${action.title}" (${action.commandPreview}), result: ${res.ok ? "succeeded" : "failed"} — ${outText}`,
    );
  thread.updatedAt = Date.now();
  store.save(true);
  return noted;
}

export interface ResolveBatchResult {
  thread: AiThreadView | null;
  /** The cards the batch covered: those pending when it was asked for. */
  count: number;
  /** Of those, the ones that ran and succeeded. */
  ok: number;
  failed: number;
  /** Canceled: all of them when the batch cancels, else those a stop canceled before they ran. */
  canceled: number;
  /** Some outcome went into the model's history as a note; see ResolveActionResult. */
  noted: boolean;
}

/**
 * Confirms or cancels every pending action card of a thread. Confirming approves them all at once, as `queued`, so a
 * message sent while the first runs declines none of them, and then runs them one after another.
 */
export async function resolveBatchActions({
  magpie,
  store,
  threadId,
  approve,
  bin,
}: Omit<ResolveActionOptions, "actionId">): Promise<ResolveBatchResult> {
  const thread = store.get(threadId);
  if (!thread) throw new Error(t("This conversation has expired. Please start a new one."));
  const pending = [...thread.actions.values()].filter((a) => a.status === "pending");
  let noted = false;
  if (approve) {
    for (const a of pending) {
      a.status = "queued";
      const item = itemOf(thread, a.actionId);
      if (!item) continue;
      item.status = "queued";
      store.emit(thread, "action", item);
    }
    store.save(true);
    for (const a of pending) {
      // A stop of the turn waiting for them cancels the cards that have not started; a deleted thread runs no more.
      if (a.status !== "queued" || store.get(threadId) !== thread) continue;
      noted = (await execute({ magpie, store, bin }, thread, a)) || noted;
    }
  } else {
    for (const a of pending)
      noted = (await resolveAction({ magpie, store, threadId, actionId: a.actionId, approve, bin })).noted || noted;
  }
  const count = (status: string): number => pending.filter((a) => a.status === status).length;
  return {
    thread: store.serialize(thread),
    count: pending.length,
    ok: count("done"),
    failed: count("failed"),
    canceled: count("canceled"),
    noted,
  };
}
