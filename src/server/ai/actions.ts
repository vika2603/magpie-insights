// Confirming or canceling the write actions a turn planned. A confirmed action's steps run once. The turn that
// created a card waits for this decision and gives the model its outcome as the write tool's result. A card no turn
// waits for, as after a restart or once a wait expired, gets its outcome into the model's history as a note, and the
// ops then continue the thread once none of its cards is left undecided (continueAfterActions in turn.ts).
//
// A confirmed card is planned again first, with magpie's values read then: when they differ from those the card
// showed, it does not run, and waits to be confirmed with the values read now. A done card that can be undone plans
// the inverse change as a new card, which goes through the same confirmation.
import { msg, t } from "../../shared/i18n.ts";
import type { ActionChange, ActionStaleField, AiActionItem, AiThreadView, ChangeTraffic } from "../../shared/types.ts";
import { configHistory } from "../configHistory.ts";
import type { LedgerReader } from "../ledger.ts";
import type { Magpie } from "../magpie.ts";
import { executePendingAction, type PendingActionPlan, planWriteAction, trafficSince } from "../tools/index.ts";
import { safeErrorMessage } from "../util.ts";
import { decide } from "./cards.ts";
import type { ActionOutcome, AiAction, AiStore, AiThread, CardWait } from "./store.ts";

export interface ResolveActionOptions {
  magpie: Magpie;
  /** The usage records, for the impact of a card planned again; none leaves it out. */
  ledger?: Pick<LedgerReader, "rowsFor">;
  store: AiStore;
  threadId: string;
  actionId: string;
  approve: boolean;
  /** What the user typed on a card that asks for secrets, a line each; never kept, nor given to the model. */
  typed?: string;
  /** magpie CLI executable; empty when magpie is not installed on this machine. */
  bin: string;
}

export interface ResolveActionResult {
  thread: AiThreadView | null;
  item: AiActionItem | undefined;
  /**
   * The outcome went into the model's history as a note for it to answer, as no turn waited for the card. An undo
   * card's outcome is not answered: the user asked for it from the card, not the model.
   */
  noted: boolean;
}

/** A field label of a change that magpie changed as a whole, as when a card's values cannot be told apart. */
const SETTINGS = msg("magpie's settings for this change");

const itemOf = (thread: AiThread, actionId: string): AiActionItem | undefined =>
  thread.items.find((x): x is AiActionItem => x.role === "action" && x.actionId === actionId);

/** The running turn's wait that holds the card, if any. */
const waitOf = (thread: AiThread, actionId: string): CardWait | null =>
  thread.running && thread.wait?.cards.has(actionId) ? thread.wait : null;

/** Hands the outcome to the turn waiting for the card; false when none does. */
function settle(thread: AiThread, actionId: string, outcome: ActionOutcome): boolean {
  const wait = waitOf(thread, actionId);
  const card = wait?.cards.get(actionId);
  if (!wait || !card) return false;
  decide(card, outcome);
  wait.wake();
  return true;
}

/** How long the user can copy a key that a card made or printed. */
const KEY_HELD_MS = 10 * 60_000;
/** The keys cards issued lately, whole. They are kept here alone: never in the chat or its file, nor for the model. */
const issuedKeys = new WeakMap<AiAction, string>();

function holdKey(action: AiAction, key: string): void {
  issuedKeys.set(action, key);
  setTimeout(() => issuedKeys.delete(action), KEY_HELD_MS).unref();
}

/** The key a card issued, for the user to copy; null once it is no longer held. */
export function issuedKey(store: AiStore, threadId: string, actionId: string): string | null {
  const action = store.get(threadId)?.actions.get(actionId);
  return (action && issuedKeys.get(action)) ?? null;
}

/** What the traffic a done card's change is about came to since; null for a card that tells no traffic to compare. */
export function changeTraffic(
  store: AiStore,
  ledger: Pick<LedgerReader, "rowsFor" | "oldest">,
  threadId: string,
  actionId: string,
): ChangeTraffic | null {
  const actions = store.get(threadId)?.actions ?? new Map<string, AiAction>();
  const action = actions.get(actionId);
  if (action?.status !== "done" || !action.decidedAt || !action.query) return null;
  const undo = [...actions.values()].find((x) => x.undoOf === actionId && x.status === "done");
  return trafficSince(action.query, ledger, action.decidedAt, undo?.decidedAt ?? Date.now());
}

/** Puts a card in a state, and shows it so with what else the page is to say of it. */
function show(
  store: AiStore,
  thread: AiThread,
  action: AiAction,
  status: AiAction["status"],
  more: Partial<AiActionItem> = {},
): void {
  action.status = status;
  const item = itemOf(thread, action.actionId);
  if (!item) return;
  if (status === "done" || status === "failed" || status === "canceled") delete item.stale;
  if (status !== "running") delete item.live;
  Object.assign(item, { status, ...more });
  store.emit(thread, "action", item);
}

function markCanceled(store: AiStore, thread: AiThread, action: AiAction): void {
  action.decidedAt = Date.now();
  show(store, thread, action, "canceled", { output: t("Cancelled") });
}

/**
 * The fields whose value before the change differs between two plans of one card: the value the first showed (a
 * field it left out stayed as its new value) and the one the second read.
 */
export function staleFields(shown: ActionChange, now: ActionChange): ActionStaleField[] {
  const labels = [...new Set([...shown.rows, ...now.rows].map((r) => r.label))];
  const fields = labels.flatMap((label) => {
    const a = shown.rows.find((r) => r.label === label);
    const b = now.rows.find((r) => r.label === label);
    const before = a ? a.before : (b?.after ?? null);
    const after = b ? b.before : (a?.after ?? null);
    return before === after ? [] : [{ label, shown: before, now: after }];
  });
  return fields.length ? fields : [{ label: t(SETTINGS), shown: null, now: null }];
}

/** The plan a card had when it was shown, replaced by one made with magpie's values now. */
function replace(action: AiAction, plan: PendingActionPlan): void {
  action.title = plan.title;
  action.steps = plan.steps;
  action.commandPreview = plan.commandPreview;
  action.change = plan.change;
  action.basis = plan.basis;
  action.query = plan.query;
}

/**
 * Plans a confirmed card again with magpie's values now. `same`: they are those it was planned with, so it may run;
 * `stale`: they differ, and the card now shows them; `gone`: the change cannot be planned any more. A card planned
 * before cards described their change has nothing to compare and runs as it is.
 */
async function recheck(
  { magpie, bin, ledger, model }: Pick<ResolveActionOptions, "magpie" | "bin" | "ledger"> & { model?: string },
  action: AiAction,
): Promise<{ kind: "same" } | { kind: "stale"; plan: PendingActionPlan } | { kind: "gone"; error: string }> {
  if (!action.args || !action.change || action.basis === undefined) return { kind: "same" };
  try {
    const plan = await planWriteAction(action.tool, action.args, {
      magpie,
      cli: !magpie.remote && Boolean(bin),
      bin,
      ledger,
      undo: Boolean(action.undoOf),
      model,
    });
    return plan.basis === action.basis ? { kind: "same" } : { kind: "stale", plan };
  } catch (e) {
    return { kind: "gone", error: safeErrorMessage(e) };
  }
}

/**
 * Cancels the cards of the running turn's wait that the user has not decided, with `outcome` for each: the user
 * stopped the turn, or sent a message instead of deciding. A stop also cancels the cards "Confirm all" queued that have
 * not started; a message leaves them, as the user approved them.
 */
export function cancelWaitingCards(store: AiStore, thread: AiThread, wait: CardWait, outcome: ActionOutcome): void {
  for (const card of wait.cards.values()) {
    const { action } = card;
    if (action.status !== "pending" && !(action.status === "queued" && outcome.status === "stopped")) continue;
    markCanceled(store, thread, action);
    decide(card, outcome);
  }
  store.touch(thread, true);
}

/**
 * Declines the cards no turn waits for, as after a restart or once a wait expired, because the user sent a message
 * instead of deciding; their notes go before that message in the model's history.
 */
export function declineOpenCards(store: AiStore, thread: AiThread): void {
  for (const action of thread.actions.values()) {
    if (action.status !== "pending") continue;
    markCanceled(store, thread, action);
    // The model never planned an undo card, so it hears nothing of one the user left.
    if (action.undoOf) continue;
    thread.messages.push({
      role: "user",
      content: `[System notice] The user declined the action "${action.title}" by sending the next message instead; nothing was changed.`,
    });
  }
}

/** The user confirmed or canceled a pending action card. */
export async function resolveAction({
  magpie,
  ledger,
  store,
  threadId,
  actionId,
  approve,
  typed = "",
  bin,
}: ResolveActionOptions): Promise<ResolveActionResult> {
  const thread = store.get(threadId);
  if (!thread) throw new Error(t("This conversation has expired. Please start a new one."));
  const action = thread.actions.get(actionId);
  if (!action) throw new Error(t("Action not found"));
  const item = itemOf(thread, actionId);
  if (action.status !== "pending") return { thread: store.serialize(thread), item, noted: false };
  if (approve && action.change?.blocked) throw new Error(action.change.blocked);
  const { asks } = action.change ?? {};
  const lines = typed.split("\n");
  if (approve && asks && (lines.length !== asks.length || lines.some((x) => !x)))
    throw new Error(t("Type it on the card first."));

  if (!approve) {
    markCanceled(store, thread, action);
    // The model never planned an undo card, so its cancellation tells it nothing.
    const noted = !settle(thread, actionId, { status: "declined" }) && !action.undoOf;
    if (noted) recordNote(thread, `[System notice] The user canceled the action: ${action.title}`);
    store.touch(thread, true);
    return { thread: store.serialize(thread), item, noted };
  }

  const noted = await execute({ magpie, ledger, store, bin, typed }, thread, action);
  return { thread: store.serialize(thread), item, noted };
}

// During a turn the model's history is being written; the note waits until the turn ends.
function recordNote(thread: AiThread, note: string): void {
  if (thread.running) thread.pendingSystemNotes.push(note);
  else thread.messages.push({ role: "user", content: note });
}

/**
 * Runs a confirmed action's steps and hands the outcome to the turn waiting for its card, or notes it; true when it
 * was noted for the model to answer, which an undo card's outcome is not (see ResolveActionResult). Its status is set
 * to `running` before the first await, so a concurrent confirmation (a double click, a second tab, Confirm all beside
 * a single one) sees it is no longer pending; while magpie's values are read again it is saved as pending, as nothing
 * has run, and a stop of the turn waiting for it still cancels it. When they differ from those the card showed, nothing
 * runs: the card is pending again with the values read now, and `stale` on its item.
 */
async function execute(
  { magpie, ledger, store, bin, typed }: Pick<ResolveActionOptions, "magpie" | "ledger" | "store" | "bin" | "typed">,
  thread: AiThread,
  action: AiAction,
): Promise<boolean> {
  const { actionId } = action;
  show(store, thread, action, "running");
  action.rechecking = true;
  let check: Awaited<ReturnType<typeof recheck>>;
  try {
    check = await recheck({ magpie, bin, ledger, model: thread.model }, action);
  } finally {
    delete action.rechecking;
  }
  if (thread.ac?.signal.aborted && waitOf(thread, actionId)) {
    markCanceled(store, thread, action);
    settle(thread, actionId, { status: "stopped" });
    store.touch(thread, true);
    return false;
  }
  if (check.kind === "stale") {
    const stale = action.change ? staleFields(action.change, check.plan.change as ActionChange) : [];
    replace(action, check.plan);
    const { title, commandPreview, change } = action;
    show(store, thread, action, "pending", { title, commandPreview, change, stale });
    // The turn waiting for the card shows that it waits for the user again.
    waitOf(thread, actionId)?.wake();
    store.touch(thread, true);
    return false;
  }
  if (waitOf(thread, actionId)) {
    thread.statusText = t("Executing: {title}…", { title: action.title });
    store.emit(thread, "status", { text: thread.statusText, waiting: true });
  }
  // On disk as running before anything runs, so a restart its steps cause, as an update's does, shows it interrupted.
  store.save(true);
  const res =
    check.kind === "gone"
      ? { ok: false, output: "", error: t("Not run: {error}", { error: check.error }) }
      : await executePendingAction(action, {
          magpie,
          bin,
          typed,
          onKey: (key) => holdKey(action, key),
          onLive: (live) => show(store, thread, action, "running", { live }),
          signal: thread.ac?.signal,
        });
  const status = res.ok ? "done" : "failed";
  action.decidedAt = Date.now();
  configHistory().noteDecision({
    at: action.decidedAt,
    tool: action.tool,
    title: action.title,
    status,
    subject: action.change?.subject.name ?? "",
    ...(action.undoOf ? { undo: true } : {}),
    ...(action.query ? { query: action.query } : {}),
  });
  const output = res.ok ? res.output : res.error;
  show(store, thread, action, status, {
    output,
    ...(issuedKeys.has(action) ? { keyUntil: Date.now() + KEY_HELD_MS } : {}),
  });
  const noted = !settle(thread, actionId, { status, output });
  if (noted)
    recordNote(
      thread,
      `[System notice] The user confirmed and executed "${action.title}" (${action.commandPreview}), result: ${res.ok ? "succeeded" : "failed"} — ${output}`,
    );
  store.touch(thread, true);
  return noted && !action.undoOf;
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
  /** Of those, the ones magpie changed under: they wait to be confirmed again with the values read then. */
  stale: number;
  /** High-risk cards confirming left pending, for the user to decide one by one. */
  skipped: number;
  /** Some outcome went into the model's history as a note; see ResolveActionResult. */
  noted: boolean;
}

/**
 * Confirms or cancels every pending action card of a thread. Confirming approves them all at once, as `queued`, so a
 * message sent while the first runs declines none of them, and then runs them one after another. It leaves out the
 * high-risk cards, which the user confirms one by one; canceling covers them too.
 */
export async function resolveBatchActions({
  magpie,
  ledger,
  store,
  threadId,
  approve,
  bin,
}: Omit<ResolveActionOptions, "actionId">): Promise<ResolveBatchResult> {
  const thread = store.get(threadId);
  if (!thread) throw new Error(t("This conversation has expired. Please start a new one."));
  const open = [...thread.actions.values()].filter((a) => a.status === "pending");
  const pending = approve ? open.filter((a) => a.change?.risk !== "high" && !a.change?.blocked) : open;
  let noted = false;
  if (approve) {
    for (const a of pending) show(store, thread, a, "queued");
    store.save(true);
    for (const a of pending) {
      // A stop of the turn waiting for them cancels the cards that have not started.
      if (a.status !== "queued") continue;
      // A deleted thread runs no more of them; restored, it has them open again.
      if (store.get(threadId) !== thread) show(store, thread, a, "pending");
      else noted = (await execute({ magpie, ledger, store, bin }, thread, a)) || noted;
    }
  } else {
    for (const a of pending)
      noted =
        (await resolveAction({ magpie, ledger, store, threadId, actionId: a.actionId, approve, bin })).noted || noted;
  }
  const count = (status: string): number => pending.filter((a) => a.status === status).length;
  return {
    thread: store.serialize(thread),
    count: pending.length,
    ok: count("done"),
    failed: count("failed"),
    canceled: count("canceled"),
    stale: pending.filter((a) => a.status === "pending").length,
    // A card that cannot run is left too, but there is nothing to decide on it, so the count leaves it out.
    skipped: approve ? open.filter((a) => a.change?.risk === "high" && !a.change?.blocked).length : 0,
    noted,
  };
}

export type UndoActionOptions = Omit<ResolveActionOptions, "approve">;

/** The done cards whose undo is being planned, by thread and action id: a second request meanwhile is refused. */
const undoing = new Set<string>();

/**
 * Plans the inverse of a done action as a new pending card, with magpie's values read now; it runs only once the user
 * confirms it. A card is undone once, and not while a turn runs, whose cards the user decides first. An undo card is
 * not undone in turn: the user asks the AI for a change after it instead.
 */
export async function undoAction({
  magpie,
  ledger,
  store,
  threadId,
  actionId,
  bin,
}: UndoActionOptions): Promise<{ thread: AiThreadView | null; item: AiActionItem }> {
  const thread = store.get(threadId);
  if (!thread) throw new Error(t("This conversation has expired. Please start a new one."));
  const action = thread.actions.get(actionId);
  const done = itemOf(thread, actionId);
  const undo = action?.change?.undo;
  if (!action || !done) throw new Error(t("Action not found"));
  if (action.status !== "done" || !undo || action.undoOf)
    throw new Error(t("This change can't be undone from its card."));
  if (thread.running) throw new Error(t("Wait for the reply to finish, then undo."));
  const claim = `${threadId}/${actionId}`;
  const open = done.undoneBy && thread.actions.get(done.undoneBy);
  if (undoing.has(claim) || (open && open.status !== "canceled"))
    throw new Error(t("An undo of this change was planned already."));
  // Claimed before the first await, so a second request while magpie is read finds it.
  undoing.add(claim);
  let plan: PendingActionPlan;
  try {
    plan = await planWriteAction(
      undo.tool,
      { ...undo.args, reason: "" },
      { magpie, cli: !magpie.remote && Boolean(bin), bin, ledger, undo: true, model: thread.model },
    );
  } finally {
    undoing.delete(claim);
  }
  thread.actions.set(plan.actionId, { ...plan, undoOf: actionId });
  const item: AiActionItem = {
    role: "action",
    actionId: plan.actionId,
    tool: plan.tool,
    title: plan.title,
    commandPreview: plan.commandPreview,
    status: "pending",
    output: "",
    change: plan.change,
    undoOf: { actionId, title: action.title },
  };
  thread.items.push(item);
  done.undoneBy = plan.actionId;
  store.emit(thread, "action", done);
  store.emit(thread, "action", item);
  store.touch(thread, true);
  return { thread: store.serialize(thread), item };
}
