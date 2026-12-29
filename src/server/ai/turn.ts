// The AI assistant's agent loop. A turn runs in the background: the model may call read tools on its
// own, draw charts, and plan write actions, which only run after the user confirms them (actions.ts).
// A write call shows its card and waits, outside any model request, until the user decides; its result
// then carries the outcome and the turn goes on. Every step is pushed to the thread's listeners. The turn's
// state and model calls are in run.ts, its tool calls and the wait for cards in dispatch.ts.

import { msg, t } from "../../shared/i18n.ts";
import type { AiImageRef, AiNoticeItem, FilterState } from "../../shared/types.ts";
import { withLang } from "../lang.ts";
import type { Ledger } from "../ledger.ts";
import type { Magpie } from "../magpie.ts";
import { TextError } from "../magpie.ts";
import type { SessionReader } from "../sessions.ts";
import { noteSessionHistory, UI_TOOLS } from "../tools/index.ts";
import type { ToolContext } from "../tools/types.ts";
import { debugFallback, maskKeys, safeErrorMessage } from "../util.ts";
import { cancelWaitingCards, declineOpenCards } from "./actions.ts";
import { executing } from "./cards.ts";
import { compactionPlan, openCalls } from "./compact.ts";
import { modelEntry } from "./context.ts";
import { dispatchTools, settleCards } from "./dispatch.ts";
import {
  callArgs,
  ensurePairedMessages,
  HISTORY_CAP,
  hasPrompt,
  historyTokens,
  MAX_MESSAGES,
  pushSteeredMessage,
  trimMessages,
} from "./history.ts";
import { addMessages, clock, holdMessage, takeHeld } from "./messages.ts";
import {
  ANSWER_NOW,
  BROKE_OFF,
  CHANGED,
  GO_ON_PAST_NOTE,
  goOnNotice,
  ranOut,
  STOPPED_REPLY,
  STOPPED_TURN,
  stoppedBefore,
} from "./notices.ts";
import { buildSystemPrompt, pickDefaultModel } from "./prompt.ts";
import {
  compactHistory,
  isCurrent,
  modelStep,
  nearFull,
  newRun,
  showNotice,
  showReply,
  sizeRequests,
  stopped,
  type TurnRun,
  trimmed,
} from "./run.ts";
import type { AiStore, AiThread, HeldMessage, ModelPick } from "./store.ts";
import { shown, takePick } from "./store.ts";
import { IMAGE_TITLE } from "./threadsFile.ts";

/**
 * Model calls with tools per turn: a guard against a model that keeps calling tools without end, high enough for a
 * long investigation, as the history cuts its earlier steps' results to make room. A turn that uses them all, or whose
 * history fills even so (its budget, historyBudget), gets one more call without tools that answers from the results
 * and says what is left, so the user can ask it to go on.
 */
export const MAX_STEPS = 50;
/**
 * Steps in a row with the same calls after which a turn ends as if its steps had run out: the model goes round in
 * circles, whether or not the figures it reads move a little each time.
 */
export const SAME_STEPS = 5;

/** How a turn that must end before the model is done came to it, as its last request tells the model. */
const OUT = {
  steps: `used its ${MAX_STEPS} steps`,
  room: "filled the room the model's window leaves for tool results",
  repeat: `made the same calls ${SAME_STEPS} steps in a row`,
} as const;

/** A reply at most this long, after a turn's tools, may be a progress note rather than an answer. */
const NOTE_CHARS = 240;
/**
 * Words that announce work still to come, as a progress note closes. The Chinese ones are written as code points, as
 * the source holds no Chinese text: "in the middle of", "now", "next", "below", "at once", "later", "a moment", "then",
 * "about to" or "I (again, will, shall, come to, first, right away)", within 30 characters of "put together", "sum up",
 * "analyse", "produce", "look up", "check", "verify", "work out", "write", "list", "give", "output", "prepare" or "draw".
 */
const STILL_TO_COME = [
  /(\u6b63\u5728|\u73b0\u5728|\u63a5\u4e0b\u6765|\u4e0b\u9762|\u9a6c\u4e0a|\u7a0d\u540e|\u7a0d\u7b49|\u968f\u540e|\u7136\u540e|\u5373\u5c06|\u6211(?:\u518d|\u5c06|\u4f1a|\u6765|\u5148|\u8fd9\u5c31))[^\u3002\uff01\uff1f\n]{0,30}(\u6574\u7406|\u6c47\u603b|\u5206\u6790|\u751f\u6210|\u67e5|\u68c0\u67e5|\u6838\u5bf9|\u8ba1\u7b97|\u64b0\u5199|\u5217\u51fa|\u7ed9\u51fa|\u8f93\u51fa|\u51c6\u5907|\u753b|\u7ed8\u5236)/,
  /\b(now|next|then|let me|i'll|i will|i'm going to|going to)\b[^.!?\n]{0,40}\b(compile|summari[sz]e|put together|organi[sz]e|check|look|analy[sz]e|write|draft|prepare|list|draw|chart)/i,
];

/**
 * Whether a reply that ends a turn after its tools reads as a progress note, "now I'll put the list together",
 * rather than the answer: a short one whose last sentence announces work still to come.
 */
export function readsAsProgressNote(text: string): boolean {
  const reply = text.trim();
  if (!reply || reply.length > NOTE_CHARS) return false;
  const last =
    reply
      .split(/(?<=[\u3002\uff01\uff1f.!?])\s*/)
      .filter(Boolean)
      .at(-1) || reply;
  return STILL_TO_COME.some((re) => re.test(last));
}

export interface AgentTurnOptions extends ModelPick {
  magpie: Magpie;
  ledger: Ledger;
  store: AiStore;
  threadId?: string;
  userText: unknown;
  /** Images the message carries, already kept for the thread (AiStore.putImages). */
  images?: AiImageRef[];
  scope?: FilterState | null;
  scopeLabel?: string;
  canWrite?: boolean;
  /** magpie CLI executable; empty when magpie is not installed on this machine. */
  bin: string;
  /** The session panel's reader, for the recorded conversations read_session_content reads. */
  sessions?: SessionReader;
  archive?: ToolContext["archive"];
  checks?: ToolContext["checks"];
  /** Text snapshot of what the user sees right now; sent to the model only, never shown as a chat item. */
  viewport?: string;
  /** Whether the history is compacted on its own as it nears its budget (the setting); on unless turned off. */
  autoCompact?: boolean;
  /** Whether the model is offered web_search and fetch_url (the setting); off unless turned on. */
  webTools?: boolean;
}

export type TurnContext = Pick<
  AgentTurnOptions,
  "magpie" | "ledger" | "store" | "canWrite" | "bin" | "sessions" | "archive" | "checks" | "autoCompact" | "webTools"
>;

/**
 * Sends a message to a thread and returns the thread at once: it starts a turn in the background, or, while one runs,
 * goes to that turn, which takes it in before its next request (runSteps). A turn that waits for the user's decisions
 * on its cards declines those still undecided with it. The turn that runs keeps its model; the one the message starts
 * asks for the model picked with it.
 */
export function startAgentTurn({
  threadId = "",
  userText,
  images = [],
  model = "",
  effort,
  scope = null,
  scopeLabel = "",
  viewport = "",
  ...ctx
}: AgentTurnOptions): AiThread {
  const { store } = ctx;
  const text = String(userText || "")
    .trim()
    .slice(0, 12000);
  const known = threadId ? store.get(threadId) : null;
  if (!text && !images.length) return known || store.create({ model, scope, scopeLabel });
  const th = known || store.create({ model, scope, scopeLabel });
  const message: HeldMessage = {
    text,
    at: clock(),
    viewport: viewport ? maskKeys(String(viewport)).trim().slice(0, 8000) : "",
    pick: { model, effort },
    ...(images.length ? { images } : {}),
  };
  if (th.running) {
    holdMessage(store, th, message);
    return th;
  }
  takePick(th, { model, effort });
  if (th.items.length === 0) th.title = text ? text.slice(0, 24) + (text.length > 24 ? "…" : "") : IMAGE_TITLE;
  leaveError(th);
  ensurePairedMessages(th.messages);
  declineOpenCards(store, th);
  renewRules(th, ctx);
  addMessages(store, th, [message]);
  runTurn(th, ctx);
  return th;
}

/** Leaves the last turn's failure in the thread as a line, as the thread goes on and shows it no more. */
function leaveError(th: AiThread): void {
  if (!th.error) return;
  const line: AiNoticeItem = { role: "notice", kind: "failed", error: shown(th.error), at: clock() };
  th.items.push(line);
}

export type ContinueOptions = TurnContext & { threadId: string };

/** Whether the user has a card of the thread to decide that the model planned; an undo card is the user's own. */
const hasOpenCard = (th: AiThread): boolean =>
  [...th.actions.values()].some((a) => ["pending", "queued", "running"].includes(a.status) && !a.undoOf);

/**
 * Lets the model answer the outcome notes of cards no turn waited for, without a new user message, once the user
 * has decided every card the model planned. Returns the thread when a turn started.
 */
export function continueAfterActions({ threadId, ...ctx }: ContinueOptions): AiThread | null {
  const th = ctx.store.get(threadId);
  if (!th) return null;
  if (th.running) {
    // Compact now answers it once the summary is in, as no other turn reads the note meanwhile.
    if (th.compacting) th.compacting.owed = true;
    return null;
  }
  if (hasOpenCard(th)) return null;
  ensurePairedMessages(th.messages);
  renewPrompt(th, ctx);
  runTurn(th, ctx);
  return th;
}

/** A thread whose turn runs, or why none does. */
export type Started = { thread: AiThread } | { error: string };

const expiredThread = (): string => t("This conversation has expired. Please start a new one.");

/**
 * Goes on where a stop or a failure ended the last turn, as the page's Continue and Retry ask, with the model and
 * effort picked meanwhile: on the history as it is, so nothing is asked twice and no result is read again.
 */
export function resumeTurn({ threadId, model, effort, ...ctx }: ContinueOptions & ModelPick): Started {
  const th = ctx.store.get(threadId);
  if (!th) return { error: expiredThread() };
  // Another page asked first.
  if (th.running) return { thread: th };
  if (hasOpenCard(th)) return { error: t("Confirm or cancel the open card first.") };
  ensurePairedMessages(th.messages);
  const last = th.messages.at(-1);
  if (!last || last.role === "assistant")
    return { error: t("There is nothing to continue: the last reply is complete.") };
  const goOn = goOnNotice(th.messages);
  renewRules(th, ctx);
  if (goOn) th.messages.push({ role: "user", content: goOn });
  takePick(th, { model, effort });
  // Under a reply that was cut off, the line says why it reads on in another one.
  if (th.items.at(-1)?.role === "assistant") leaveError(th);
  runTurn(th, ctx);
  return { thread: th };
}

/**
 * Compacts the thread's history now, keeping its last turn, as the page's "Compact now" asks: in the background, as a
 * turn that calls no tool and ends once the summary is in. An error when the thread runs or has nothing to compact.
 */
export function compactNow({ threadId, ...ctx }: ContinueOptions): Started {
  const th = ctx.store.get(threadId);
  if (!th) return { error: expiredThread() };
  if (th.running) return { error: t("Wait for the reply to finish, or stop it, before compacting the conversation.") };
  ensurePairedMessages(th.messages);
  if (!compactionPlan(th.messages, Number.POSITIVE_INFINITY, { keep: 1, open: openCalls(th) }))
    return { error: t("Nothing to compact yet: the conversation holds only its last exchange.") };
  runTurn(th, ctx, true);
  return { thread: th };
}

const EMPTY_REPLY = msg("The model returned an empty reply");

/** Picks the turn's model, the thread's or else magpie's default, and sizes its requests to the model's listing. */
async function sizeTurn(run: TurnRun): Promise<void> {
  const { th } = run;
  const { magpie } = run.ctx;
  if (!run.model) {
    const list =
      typeof magpie.models === "function"
        ? await magpie.models().catch(debugFallback<string[]>("read magpie's model list", []))
        : [];
    run.model = pickDefaultModel(list);
    if (isCurrent(run)) th.model = run.model;
  }
  if (!run.model)
    throw new TextError(
      msg("No models are available in magpie. Enable at least one provider or model in magpie first."),
    );
  const listed = await modelEntry(magpie, run.model);
  run.room = listed;
  sizeRequests(run);
  // An effort the model does not list, as after a switch of model, leaves it at its default.
  run.effort = listed?.levels.includes(th.effort) ? th.effort : "";
}

/**
 * How a turn's steps ended: with the model's answer, or a wait for cards that ran out; before the model was done (OUT);
 * or with a card that restarted magpie, which serves the turn's own requests.
 */
type StepsEnd = "done" | keyof typeof OUT | "restarted";

/** What the model has in hand once a step with tools is over. */
interface StepLeft {
  /** The reply's text beside its calls. */
  text: string;
  /** Results it is still to read, anything but a chart; decisions on its cards; or a message sent meanwhile. */
  unread: boolean;
}

/**
 * What an empty reply means: the line that asks the model once more, or null when the turn may end on it, as its words
 * stood beside the last calls or its chart says it all. Throws when the user is owed an answer that does not come.
 */
function afterEmpty(left: StepLeft | null, nudged: boolean): string | null {
  if (left && !(left.unread && left.text.trim().length <= NOTE_CHARS)) return null;
  if (!left || nudged) throw new TextError(EMPTY_REPLY);
  return ANSWER_NOW;
}

/**
 * Runs the model's steps with tools until it answers without them or is stopped, or until its steps or the history's
 * room run out or its steps repeat. Before each it compacts the history, once a turn, when that nears its budget, and takes in what the
 * user sent meanwhile; after each it waits for the user's decisions on the cards the step planned.
 */
async function runSteps(run: TurnRun): Promise<StepsEnd> {
  const { th } = run;
  const { store } = run.ctx;
  let left: StepLeft | null = null;
  // Once a turn, a reply that is no answer yet is asked to go on.
  let nudged = false;
  let compacted = false;
  // What the last step called, and how many steps in a row called just that.
  let calls = "";
  let same = 0;
  for (let step = 0; ; step++) {
    if (step === MAX_STEPS) return "steps";
    if (step > 0 && !compacted && nearFull(run)) {
      compacted = true;
      await compactHistory(run, 2);
    }
    // Messages sent after a stop are the next turn's.
    if (stopped(run)) return "done";
    if (step > 0 && historyTokens(trimmed(run)) > run.budget) return "room";
    const sent = takeHeld(store, th);
    addMessages(store, th, sent, pushSteeredMessage);
    if (sent.length) {
      left = { text: "", unread: true };
      same = 0;
    }
    const res = await modelStep(
      run,
      run.tools,
      step === 0
        ? t("Waiting for {model} to respond…", { model: run.model })
        : t("Analyzing tool results (step {step})…", { step: step + 1 }),
    );
    if (stopped(run)) return "done";
    if (!res.toolCalls.length) {
      let nudge = res.text.trim() ? null : afterEmpty(left, nudged);
      // A model sometimes closes on what it is about to do and stops.
      if (!nudge && left && !nudged && readsAsProgressNote(res.text)) nudge = GO_ON_PAST_NOTE;
      if (!nudge) return "done";
      nudged = true;
      th.messages.push({ role: "user", content: nudge });
      continue;
    }
    await dispatchTools(run, res.toolCalls, res.cut);
    if (stopped(run)) return "done";
    const cards = th.wait && (await settleCards(run, th.wait));
    if (cards === "restarted") return cards;
    if (cards && cards !== "decided") return "done";
    left = {
      text: res.text,
      unread: Boolean(cards) || res.toolCalls.some((tc) => !UI_TOOLS.has(tc.function.name)),
    };
    const called = JSON.stringify(res.toolCalls.map((tc) => [tc.function.name, callArgs(tc)]));
    same = called === calls ? same + 1 : 1;
    calls = called;
    if (same === SAME_STEPS) return "repeat";
  }
}

/** Asks once more without tools when a turn ends before the model was done, so what it found is answered. */
export async function closingSummary(run: TurnRun, why: keyof typeof OUT): Promise<void> {
  run.th.messages.push({ role: "user", content: ranOut(OUT[why]) });
  const res = await modelStep(run, null, t("Preparing final summary…"));
  if (!stopped(run) && !res.text.trim()) throw new TextError(EMPTY_REPLY);
}

/** How a turn ended: its steps ran to their end, the user stopped it, it failed, or a card restarted magpie. */
type TurnEnd = "done" | "stopped" | "failed" | "restarted";

/**
 * Keeps what the page has shown of a reply that a stop or a failure cut off, and tells the model so: a stop always, as
 * a model otherwise takes the stopped task up again with the next message.
 */
function keepCutReply(run: TurnRun, how: "stopped" | "failed", dropped: readonly HeldMessage[]): void {
  const { th, ctx } = run;
  const text = th.streamingText;
  const tell = (content: string): void => void th.messages.push({ role: "user", content });
  if (text.trim()) {
    th.messages.push({ role: "assistant", content: text });
    showReply(run, text);
    tell(how === "stopped" ? STOPPED_REPLY : BROKE_OFF);
  } else if (how === "stopped" && !dropped.length) tell(STOPPED_TURN);
  addMessages(ctx.store, th, dropped);
  if (dropped.length) tell(stoppedBefore(dropped.length));
  if (how === "stopped") showNotice(run, { kind: "stopped" });
}

/**
 * Ends the turn, unless it ended before: its history paired, a reply that was cut off kept, and the outcome notes
 * added. Messages the turn did not take in start the next one at once, but for one a stop dropped, and after a failure
 * or a restart of magpie, which Continue takes up; a card's outcome noted during Compact now is answered by a turn that
 * goes on; otherwise the thread is saved and its listeners told it is done.
 */
function settleTurn(run: TurnRun, how: TurnEnd): void {
  const { th, ctx } = run;
  const { store } = ctx;
  if (!isCurrent(run)) return;
  const { compacting, wait } = th;
  const held = takeHeld(store, th);
  const dropped = held.filter((m) => m.dropped);
  const sent = held.filter((m) => !m.dropped);
  ensurePairedMessages(th.messages);
  if ((how === "stopped" || how === "failed") && (!compacting || dropped.length)) keepCutReply(run, how, dropped);
  for (const note of th.pendingSystemNotes.splice(0)) th.messages.push({ role: "user", content: note });
  th.compacting = undefined;
  th.wait = null;
  th.running = false;
  th.statusText = "";
  th.thinkingText = "";
  th.streamingText = "";
  th.ac = null;
  if (sent.length) {
    // The cards of a wait that ran out showed after these messages, which decline none of them.
    if (!wait) declineOpenCards(store, th);
    addMessages(store, th, sent);
    for (const { pick } of sent) if (pick) takePick(th, pick);
    if (how === "done" || how === "stopped") {
      runTurn(th, ctx);
      return;
    }
  }
  if (compacting?.owed && how !== "stopped" && continueAfterActions({ ...ctx, threadId: th.id })) return;
  store.touch(th, true);
  store.emit(th, "done", { thread: store.serialize(th), threads: store.list(), storage: store.fault() });
}

/**
 * Ends a turn the user stopped, whatever it waits for: its cards still undecided are canceled, and only one that
 * executes, which nothing cuts off, ends first.
 */
function endStopped(run: TurnRun): void {
  const { th, ctx } = run;
  if (!isCurrent(run)) return;
  const { wait } = th;
  if (wait) {
    cancelWaitingCards(ctx.store, th, wait, { status: "stopped" });
    if (executing(wait)) {
      wait.wake = () => endStopped(run);
      return;
    }
  }
  settleTurn(run, "stopped");
}

/** Characters of an error the log keeps: a provider's message can be a whole page. */
const LOG_ERROR_CHARS = 300;

/** Shows the turn's failure on the page, and notes it in the service's log. */
function reportFailure(run: TurnRun, e: unknown): void {
  const { th, ctx } = run;
  th.error = safeErrorMessage(e, t("AI processing failed"));
  ctx.store.emit(th, "error", { message: th.error });
  const why = withLang("en", () =>
    e instanceof TextError ? t(e.text, e.params) : safeErrorMessage(e, "unknown error"),
  );
  const secs = Math.round((Date.now() - run.t0) / 1000);
  console.error(
    `[magpie-insights] AI turn failed: chat ${th.id}, model ${run.model || "none"}, request ${run.requests}, after ${secs} s: ${maskKeys(why).slice(0, LOG_ERROR_CHARS)}`,
  );
}

/**
 * Heads the thread's history with the system prompt as it reads now, and says whether it had another: the tools, the
 * settings and the page's language it speaks of may have changed since the last turn. While none has it is the same
 * text, so a provider's prompt cache holds from turn to turn.
 */
function renewPrompt(th: AiThread, { canWrite = false, webTools = false }: TurnContext): boolean {
  const content = buildSystemPrompt(canWrite, th.scopeLabel, webTools);
  const old = hasPrompt(th.messages) ? th.messages.shift() : undefined;
  th.messages.unshift({ role: "system", content });
  return old !== undefined && old.content !== content;
}

/** Renews the prompt and, where it changed, tells the model, which else keeps to what it said it can or cannot do. */
function renewRules(th: AiThread, ctx: TurnContext): void {
  if (renewPrompt(th, ctx)) th.messages.push({ role: "user", content: CHANGED });
}

/**
 * Runs the model on the thread's history in the background until it answers without tools; with `compactOnly`, only
 * compacts the history, keeping its last turn.
 */
function runTurn(th: AiThread, ctx: TurnContext, compactOnly = false): void {
  th.running = true;
  th.error = "";
  th.streamingText = "";
  th.statusText = compactOnly ? t("Compacting the conversation…") : t("Starting…");
  th.compacting = compactOnly ? { owed: false } : undefined;
  // Within the largest budget until the model's own is known.
  th.messages = trimMessages(th.messages, MAX_MESSAGES, HISTORY_CAP);
  if (ctx.webTools) noteSessionHistory(th.messages);

  const ac = new AbortController();
  th.ac = ac;
  const run = newRun(th, ctx, ac);
  ctx.store.touch(th);
  ac.signal.addEventListener("abort", () => endStopped(run));

  void (async () => {
    let how: TurnEnd = "done";
    try {
      await sizeTurn(run);
      if (compactOnly) await compactHistory(run, 1);
      else {
        if (nearFull(run)) await compactHistory(run, 2);
        const end = await runSteps(run);
        if (end === "restarted") how = end;
        else if (end !== "done") await closingSummary(run, end);
      }
    } catch (e) {
      if (!stopped(run)) {
        reportFailure(run, e);
        how = "failed";
      }
    }
    if (ac.signal.aborted) endStopped(run);
    else settleTurn(run, how);
  })();
}
