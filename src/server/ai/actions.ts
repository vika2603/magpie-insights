// Confirming or canceling the write actions a turn planned. A confirmed action's steps run once, and the
// model is told the outcome with the user's next message.
import { t } from "../../shared/i18n.ts";
import type { AiActionItem, AiThreadView } from "../../shared/types.ts";
import type { Magpie } from "../magpie.ts";
import { executePendingAction } from "../tools/index.ts";
import type { AiStore } from "./store.ts";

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
  const item = thread.items.find((x): x is AiActionItem => x.role === "action" && x.actionId === actionId);
  if (action.status !== "pending") return { thread: store.serialize(thread), item };

  // During a turn the model's history is being written; the note waits until the turn ends.
  const recordNote = (note: string): void => {
    if (thread.running) thread.pendingSystemNotes.push(note);
    else thread.messages.push({ role: "user", content: note });
  };

  if (!approve) {
    action.status = "canceled";
    if (item) {
      item.status = "canceled";
      item.output = t("Cancelled");
    }
    recordNote(`[System notice] The user canceled the action: ${action.title}`);
    thread.updatedAt = Date.now();
    store.save(true);
    return { thread: store.serialize(thread), item };
  }

  // Set before the first await so concurrent confirmations (double clicks, batch plus single) see it.
  action.status = "running";
  const res = await executePendingAction(action, { magpie, bin });
  const status = res.ok ? "done" : "failed";
  action.status = status;
  const outText = res.ok ? res.output : res.error;
  if (item) {
    item.status = status;
    item.output = outText;
  }
  recordNote(
    `[System notice] The user confirmed and executed "${action.title}" (${action.commandPreview}), result: ${res.ok ? "succeeded" : "failed"} — ${outText}`,
  );
  thread.updatedAt = Date.now();
  store.save(true);
  return { thread: store.serialize(thread), item };
}

export interface ResolveBatchResult {
  thread: AiThreadView | null;
  count: number;
  ok: number;
  failed: number;
}

/** Confirms or cancels every pending action card of a thread, one after another. */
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
  let ok = 0;
  let failed = 0;
  for (const a of pending) {
    const r = await resolveAction({ magpie, store, threadId, actionId: a.actionId, approve, bin });
    if (r.item?.status === "failed") failed++;
    else ok++;
  }
  return { thread: store.serialize(thread), count: pending.length, ok, failed };
}
