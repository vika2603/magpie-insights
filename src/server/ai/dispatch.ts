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
  viewOfCall,
  WRITE_TOOLS,
} from "../tools/index.ts";
import { safeErrorMessage } from "../util.ts";
import { cancelWaitingCards } from "./actions.ts";
import { executing, openResult, restartedBy, waitForCard } from "./cards.ts";
import { callArgs, pushSteeredMessage } from "./history.ts";
import { addMessages, takeHeld } from "./messages.ts";
import { isCurrent, stopped, type TurnRun } from "./run.ts";
import type { AiAction, AiThread, CardWait } from "./store.ts";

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

const BROKEN_ARGS =
  "The arguments of this call are not a complete JSON object, so nothing ran. Call the tool again with all of its arguments.";
const CUT_CALL =
  "Your reply reached its length limit inside this call, so it did not run. Send it again with shorter arguments, or split it into several calls.";

/** Adds a call's result to the model's history. */
function answer(th: AiThread, tc: ToolCall, result: unknown): ChatMessage {
  const reply: ChatMessage = { role: "tool", tool_call_id: tc.id, content: JSON.stringify(result) };
  th.messages.push(reply);
  return reply;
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
  const { magpie, ledger, bin, sessions, archive, checks, store } = ctx;
  const { webTools } = run;
  const st0 = Date.now();
  th.statusText = t("Running: {label}…", { label });
  store.emit(th, "status", { text: th.statusText });
  const toolCtx = { magpie, ledger, bin, sessions, archive, checks, webTools, signal: run.ac.signal };
  let result: unknown;
  try {
    result = await executeReadTool(name, args, toolCtx);
  } catch (e) {
    result = { error: safeErrorMessage(e) };
  }
  const ms = Date.now() - st0;
  const view = await viewOfCall(name, args, result, toolCtx);
  if (!isCurrent(run)) return false;
  const item: AiToolItem = {
    role: "tool",
    name,
    label,
    plain: describeToolCall(name, args, label),
    args,
    ms,
    summary: summarizeToolResult(name, result),
    detail: formatToolDetail(result),
    ...(view ? { view } : {}),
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
    if (!isCurrent(run)) return false;
    toolResp = { error: safeErrorMessage(e) };
  }
  answer(th, tc, toolResp);
  return true;
}

/**
 * Plans a write call's action and shows its card, whose result says it is open until the user decides; the card joins
 * the thread's wait. False once a newer turn owns the thread.
 */
async function writeTool(run: TurnRun, { tc, name, args }: Call): Promise<boolean> {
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
    waitForCard(th, action, answer(th, tc, openResult(action)));
  } catch (e) {
    if (!isCurrent(run)) return false;
    answer(th, tc, { error: safeErrorMessage(e) });
  }
  return true;
}

/**
 * Answers a step's tool calls in order, each result added to the history so it stays paired whenever it is saved: a
 * write call's says its card is open until the user decides (cards.ts), and the thread then waits for it. With `cut`,
 * the reply stopped at its length limit: its last call may lack arguments that no check can miss, so it does not run.
 * Ends early once the turn no longer owns the thread, and a stop that waits for a card answers the calls left with an
 * error.
 */
export async function dispatchTools(run: TurnRun, calls: readonly ToolCall[], cut = false): Promise<void> {
  const { th } = run;
  for (const [i, tc] of calls.entries()) {
    if (!isCurrent(run)) return;
    if (run.ac.signal.aborted) {
      // Still answered so the assistant message's tool_calls stay paired.
      answer(th, tc, { error: "The user stopped this turn before this call ran." });
      continue;
    }
    const name = tc.function.name;
    const args = callArgs(tc);
    const cutHere = cut && i === calls.length - 1;
    if (!args || cutHere) {
      answer(th, tc, { error: cutHere ? CUT_CALL : BROKEN_ARGS });
      continue;
    }
    const call: Call = { tc, name, args, label: TOOL_LABELS[name] ? t(TOOL_LABELS[name]) : name };
    let current = true;
    if (READ_TOOLS.has(name)) current = await readTool(run, call);
    else if (UI_TOOLS.has(name)) current = await uiTool(run, call);
    else if (WRITE_TOOLS.has(name)) current = await writeTool(run, call);
    else answer(th, tc, { error: `Unknown tool: ${name}` });
    if (!current) return;
    // Saved step by step: a service that is killed loses the call that runs, not the whole investigation.
    run.ctx.store.touch(th);
  }
}

/**
 * Waits until the user has decided every card of `wait`, or stopped the turn. A message sent since the first card showed
 * declines those still undecided, once no card executes or waits its turn under "Confirm all". True when
 * CONFIRM_WAIT_MS passed without a decision and no card executes, which leaves the undecided cards open.
 */
async function awaitDecisions(run: TurnRun, wait: CardWait): Promise<boolean> {
  const { th, ac } = run;
  const { store } = run.ctx;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let open = 0;
  let look = (): void => {};
  const onAbort = (): void => look();
  ac.signal.addEventListener("abort", onAbort);
  try {
    while (!stopped(run)) {
      const busy = executing(wait);
      const since = th.held.slice(wait.before);
      if (!busy && since.length) {
        const message = since.map((m) => m.text || "(images only)").join("\n\n");
        cancelWaitingCards(store, th, wait, { status: "declined", message });
      }
      const left = [...wait.cards.values()].filter((card) => !card.outcome).length;
      if (!left) return false;
      if (left !== open) {
        open = left;
        timedOut = false;
        clearTimeout(timer);
        timer = setTimeout(() => {
          timedOut = true;
          look();
        }, CONFIRM_WAIT_MS);
        timer.unref?.();
      }
      if (timedOut && !busy) return true;
      if (!busy) {
        th.statusText = t("Waiting for your confirmation…");
        store.emit(th, "status", { text: th.statusText, waiting: true });
      }
      await new Promise<void>((resolve) => {
        look = resolve;
        wait.wake = resolve;
      });
    }
    return false;
  } finally {
    clearTimeout(timer);
    ac.signal.removeEventListener("abort", onAbort);
  }
}

/**
 * How a step's wait for the user's decisions ended: all are in, and so are the messages sent meanwhile; the user stopped
 * the turn; CONFIRM_WAIT_MS passed, and the undecided cards stay open; or a confirmed card restarted magpie, which
 * serves the turn's own requests, so no model step follows it.
 */
export type CardsEnd = "decided" | "stopped" | "expired" | "restarted";

/** Waits for the user's decisions on the cards of `wait`. Only a wait whose cards are all decided is over. */
export async function settleCards(run: TurnRun, wait: CardWait): Promise<CardsEnd> {
  const { th } = run;
  const { store } = run.ctx;
  const expired = await awaitDecisions(run, wait);
  if (stopped(run)) return "stopped";
  if (expired) return "expired";
  th.wait = null;
  if ([...wait.cards.values()].some(({ action, outcome }) => restartedBy(action, outcome))) return "restarted";
  addMessages(store, th, takeHeld(store, th), pushSteeredMessage);
  return "decided";
}
