// A model step's tool calls: read tools run, charts drawn, and write calls planned as action cards; then the turn's
// wait, outside any model request, until the user has decided those cards, whose results carry the outcomes.
import { t } from "../../shared/i18n.ts";
import type { AiActionItem, AiToolItem } from "../../shared/types.ts";
import type { ChatMessage, ToolCall } from "../magpie.ts";
import { jsonWithin } from "../tools/fit.ts";
import type { ChartRendered, DashboardRendered, ToolArgs } from "../tools/index.ts";
import {
  describeToolCall,
  drawChart,
  executeReadTool,
  planWriteAction,
  READ_TOOLS,
  summarizeToolResult,
  TOOL_LABELS,
  UI_TOOLS,
  WRITE_TOOLS,
} from "../tools/index.ts";
import { safeErrorMessage } from "../util.ts";
import { cancelWaitingCards } from "./actions.ts";
import { pushUserMessage } from "./history.ts";
import { userContent } from "./images.ts";
import { isCurrent, stopped, type TurnRun } from "./run.ts";
import type { ActionOutcome, AiAction, AiThread, CardWait, HeldMessage } from "./store.ts";

/**
 * How long a turn waits without a decision on its cards before it ends, so a thread nobody answers does not stay
 * running: until then it is never evicted, data views pick it, and a page that streams it never finishes loading.
 * The cards stay open, and a later decision continues the thread as one no turn waited for.
 */
export const CONFIRM_WAIT_MS = 10 * 60_000;

function formatToolDetail(res: unknown): string {
  try {
    const text = JSON.stringify(res, null, 2) ?? "";
    return text.length > 2400 ? `${text.slice(0, 2400)}\n${t("… (truncated)")}` : text;
  } catch {
    return "";
  }
}

/** A call's arguments, none when it was sent none; null when they are not a JSON object, as when a reply was cut off. */
function parseArgs(raw: string | undefined): ToolArgs | null {
  try {
    const v: unknown = JSON.parse(raw?.trim() || "{}") ?? {};
    return typeof v === "object" && !Array.isArray(v) ? (v as ToolArgs) : null;
  } catch {
    return null;
  }
}

const BROKEN_ARGS =
  "The arguments of this call are not a complete JSON object, so nothing ran. Call the tool again with all of its arguments.";

/** Adds a call's result to the model's history. */
function answer(th: AiThread, tc: ToolCall, result: unknown): ChatMessage {
  const reply: ChatMessage = { role: "tool", tool_call_id: tc.id, content: JSON.stringify(result) };
  th.messages.push(reply);
  return reply;
}

/** A write tool's result while its card waits for the user; kept when the turn ends before the user decides. */
function openResult(action: AiAction): Record<string, unknown> {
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

/** A card a step's write call planned, with that call's result in the history, which each decision rewrites. */
export interface PlannedCard {
  action: AiAction;
  reply: ChatMessage;
}

/** One call of a step, its arguments parsed and its label for the page. */
interface Call {
  tc: ToolCall;
  name: string;
  args: ToolArgs;
  label: string;
}

/** Runs a read tool and adds its result to the history and the page; false once a newer turn owns the thread. */
async function readTool(run: TurnRun, { tc, name, args, label }: Call): Promise<boolean> {
  const { th, ctx } = run;
  const { magpie, ledger, bin, sessions, store } = ctx;
  const { webTools } = run;
  const st0 = Date.now();
  th.statusText = t("Running: {label}…", { label });
  store.emit(th, "status", { text: th.statusText });
  let result: unknown;
  try {
    result = await executeReadTool(name, args, { magpie, ledger, bin, sessions, webTools });
  } catch (e) {
    result = { error: safeErrorMessage(e) };
  }
  if (!isCurrent(run)) return false;
  const item: AiToolItem = {
    role: "tool",
    name,
    label,
    plain: describeToolCall(name, args, label),
    args,
    ms: Date.now() - st0,
    summary: summarizeToolResult(name, result),
    detail: formatToolDetail(result),
  };
  th.items.push(item);
  store.emit(th, "tool", item);
  th.messages.push({ role: "tool", tool_call_id: tc.id, content: jsonWithin(result) });
  return true;
}

/** Draws a chart or dashboard on the page and tells the model what it shows; false once a newer turn owns the thread. */
async function uiTool(run: TurnRun, { tc, name, args }: Call): Promise<boolean> {
  const { th, ctx } = run;
  let toolResp: ChartRendered | DashboardRendered | { error: string };
  try {
    const { item, shown, reply } = await drawChart(name, args, {
      magpie: ctx.magpie,
      ledger: ctx.ledger,
      bin: ctx.bin,
    });
    if (!isCurrent(run)) return false;
    th.items.push(item);
    ctx.store.emit(th, "visual", shown);
    toolResp = reply;
  } catch (e) {
    toolResp = { error: safeErrorMessage(e) };
  }
  answer(th, tc, toolResp);
  return true;
}

/**
 * Plans a write call's action and shows its card, whose result says it is open until the user decides; the card joins
 * the thread's wait. False once a newer turn owns the thread.
 */
async function writeTool(run: TurnRun, { tc, name, args }: Call, cards: Map<string, PlannedCard>): Promise<boolean> {
  const { th, ctx } = run;
  const { magpie, ledger, bin, store } = ctx;
  try {
    if (!run.canWrite) throw new Error("This connection cannot modify the magpie configuration directly");
    const planned = await planWriteAction(name, args, {
      magpie,
      cli: !magpie.remote && Boolean(bin),
      bin,
      ledger,
      model: run.model,
    });
    if (!isCurrent(run)) return false;
    const action: AiAction = { ...planned, toolCallId: tc.id };
    th.actions.set(action.actionId, action);
    const cardItem: AiActionItem = {
      role: "action",
      actionId: action.actionId,
      tool: action.tool,
      title: action.title,
      reason: action.reason,
      commandPreview: action.commandPreview,
      status: "pending",
      output: "",
      change: action.change,
    };
    th.items.push(cardItem);
    store.emit(th, "action", cardItem);
    cards.set(action.actionId, { action, reply: answer(th, tc, openResult(action)) });
    th.wait ??= { ids: [], outcomes: new Map(), messages: [], dropped: [], wake: () => {} };
    th.wait.ids.push(action.actionId);
  } catch (e) {
    answer(th, tc, { error: safeErrorMessage(e) });
  }
  return true;
}

/**
 * Answers a step's tool calls in order, each result added to the history so it stays paired whenever it is saved: a
 * write call's says its card is open until the user decides. A stop answers the calls left with an error, and a newer
 * turn owning the thread ends it at once. Gives the cards planned.
 */
export async function dispatchTools(run: TurnRun, calls: readonly ToolCall[]): Promise<Map<string, PlannedCard>> {
  const { th } = run;
  const cards = new Map<string, PlannedCard>();
  for (const tc of calls) {
    if (!isCurrent(run)) break;
    if (run.ac.signal.aborted) {
      // Still answered so the assistant message's tool_calls stay paired.
      answer(th, tc, { error: "The user aborted this turn" });
      continue;
    }
    const name = tc.function.name;
    const args = parseArgs(tc.function.arguments);
    if (!args) {
      // An upstream may refuse a history that holds arguments it cannot parse.
      tc.function.arguments = "{}";
      answer(th, tc, { error: BROKEN_ARGS });
      continue;
    }
    const call: Call = { tc, name, args, label: TOOL_LABELS[name] ? t(TOOL_LABELS[name]) : name };
    let current = true;
    if (READ_TOOLS.has(name)) current = await readTool(run, call);
    else if (UI_TOOLS.has(name)) current = await uiTool(run, call);
    else if (WRITE_TOOLS.has(name)) current = await writeTool(run, call, cards);
    else answer(th, tc, { error: `Unknown tool: ${name}` });
    if (!current) break;
    // Saved step by step: a service that is killed loses the call that runs, not the whole investigation.
    run.ctx.store.touch(th);
  }
  return cards;
}

/**
 * Waits until the user has decided every card of `wait`, calling `answer` as decisions come in. A stop cancels the
 * cards still undecided at once; a message does so once no card executes or waits its turn under "Confirm all". True
 * when CONFIRM_WAIT_MS passed without a decision and no card executes, which leaves the undecided cards open.
 */
export async function awaitDecisions(run: TurnRun, wait: CardWait, answer: () => void): Promise<boolean> {
  const { th, ac } = run;
  const { store } = run.ctx;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let decided = -1;
  const onAbort = (): void => wait.wake();
  ac.signal.addEventListener("abort", onAbort);
  try {
    for (;;) {
      const executing = wait.ids.some((id) => {
        const status = th.actions.get(id)?.status;
        return status === "running" || status === "queued";
      });
      if (stopped(run)) cancelWaitingCards(store, th, wait, { status: "stopped" });
      else if (!executing && wait.messages.length) {
        const message = wait.messages.map((m) => m.text || "(images only)").join("\n\n");
        cancelWaitingCards(store, th, wait, { status: "declined", message });
      }
      answer();
      if (wait.ids.every((id) => wait.outcomes.has(id))) return false;
      if (wait.outcomes.size !== decided) {
        decided = wait.outcomes.size;
        store.save();
        timedOut = false;
        clearTimeout(timer);
        timer = setTimeout(() => {
          timedOut = true;
          wait.wake();
        }, CONFIRM_WAIT_MS);
        timer.unref?.();
      }
      if (timedOut && !executing) return true;
      if (!executing && !stopped(run)) {
        th.statusText = t("Waiting for your confirmation…");
        store.emit(th, "status", { text: th.statusText, waiting: true });
      }
      await new Promise<void>((resolve) => {
        wait.wake = resolve;
      });
    }
  } finally {
    clearTimeout(timer);
    ac.signal.removeEventListener("abort", onAbort);
  }
}

/**
 * How a step's wait for the user's decisions ended: a newer turn owns the thread; the user stopped the turn, with the
 * messages sent after that stop, which the next turn answers; or every card was decided, or the wait ran out, and the
 * messages sent meanwhile are in the history.
 */
export type CardsSettled =
  | { end: "gone" }
  | { end: "stopped"; carried: HeldMessage[] }
  | {
      end: "decided";
      /** CONFIRM_WAIT_MS passed without a decision; the undecided cards stay open. */
      expired: boolean;
      /** A confirmed card restarted magpie, which serves this turn's own requests: no model step follows it. */
      restarted: boolean;
    };

/** Waits for the user's decisions on the cards of `wait`, rewriting each card's result in the history as it comes. */
export async function settleCards(
  run: TurnRun,
  wait: CardWait,
  cards: ReadonlyMap<string, PlannedCard>,
): Promise<CardsSettled> {
  const { th, ac } = run;
  const expired = await awaitDecisions(run, wait, () => {
    for (const [id, { action, reply }] of cards) {
      const outcome = wait.outcomes.get(id);
      if (outcome) reply.content = JSON.stringify(decidedResult(action, outcome));
    }
  });
  th.wait = null;
  run.ctx.store.save();
  if (!isCurrent(run)) return { end: "gone" };
  if (ac.signal.aborted) {
    if (wait.dropped.length) {
      for (const m of wait.dropped) th.messages.push({ role: "user", content: userContent(m.text, m.images) });
      const what = wait.dropped.length > 1 ? "messages above were" : "message above was";
      th.messages.push({
        role: "user",
        content: `[System notice] The user stopped the turn before the ${what} answered; answer only if the user asks again.`,
      });
    }
    return { end: "stopped", carried: wait.messages };
  }
  for (const m of wait.messages) pushUserMessage(th, m);
  const restarted = [...cards.values()].some(({ action }) => restartedBy(action, wait.outcomes.get(action.actionId)));
  return { end: "decided", expired, restarted };
}
