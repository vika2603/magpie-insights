// The AI assistant's agent loop. A turn runs in the background: the model may call read tools on its
// own, draw charts, and plan write actions, which only run after the user confirms them (actions.ts).
// A write call shows its card and waits, outside any model request, until the user decides; its result
// then carries the outcome and the turn goes on. Every step is pushed to the thread's listeners. The turn's
// state and model calls are in run.ts, its tool calls and the wait for cards in dispatch.ts.
import { t } from "../../shared/i18n.ts";
import type { AiImageRef, FilterState } from "../../shared/types.ts";
import type { Ledger } from "../ledger.ts";
import type { ChatMessage, Magpie } from "../magpie.ts";
import type { SessionReader } from "../sessions.ts";
import { UI_TOOLS } from "../tools/index.ts";
import { debugFallback, maskKeys, safeErrorMessage } from "../util.ts";
import { declineOpenCards } from "./actions.ts";
import { compactionPlan, openCalls } from "./compact.ts";
import { modelEntry } from "./context.ts";
import { dispatchTools, settleCards } from "./dispatch.ts";
import { buildSystemPrompt, pickDefaultModel } from "./prompt.ts";
import {
  compactHistory,
  isCurrent,
  modelStep,
  nearFull,
  newRun,
  pushUserMessage,
  sizeRequests,
  stopped,
  type TurnRun,
  trimmed,
  userItem,
} from "./run.ts";
import type { AiStore, AiThread, HeldMessage } from "./store.ts";
import { HISTORY_CAP, historyTokens, IMAGE_TITLE, MAX_MESSAGES, trimMessages, waitsForUser } from "./store.ts";

/**
 * Model calls with tools per turn: a guard against a model that keeps calling tools without end, high enough for a
 * long investigation, as the history cuts its earlier steps' results to make room. A turn that uses them all, or whose
 * history fills even so (its budget, historyBudget), gets one more call without tools that answers from the results
 * and says what is left, so the user can ask it to go on.
 */
export const MAX_STEPS = 50;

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

/**
 * Answers the trailing assistant message's unanswered tool_calls in place. Upstream APIs reject a
 * history with unanswered tool calls with 400, which would break every follow-up question.
 */
export function ensurePairedMessages(messages: ChatMessage[]): void {
  if (!Array.isArray(messages) || !messages.length) return;
  const answered = new Set(messages.flatMap((m) => (m.role === "tool" && m.tool_call_id ? [m.tool_call_id] : [])));
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "assistant" || !Array.isArray(m.tool_calls) || !m.tool_calls.length) continue;
    const missing = m.tool_calls.filter((tc) => tc?.id && !answered.has(tc.id));
    if (missing.length) {
      messages.splice(
        i + 1,
        0,
        ...missing.map(
          (tc): ChatMessage => ({
            role: "tool",
            tool_call_id: tc.id,
            content: JSON.stringify({ error: "This turn was aborted" }),
          }),
        ),
      );
    }
    return;
  }
}

export interface AgentTurnOptions {
  magpie: Magpie;
  ledger: Ledger;
  store: AiStore;
  threadId?: string;
  userText: unknown;
  /** Images the message carries, already kept for the thread (AiStore.putImages). */
  images?: AiImageRef[];
  model?: string;
  /** The reasoning effort picked on the page, kept by the thread; empty for the model's default, absent to keep. */
  effort?: string;
  scope?: FilterState | null;
  scopeLabel?: string;
  canWrite?: boolean;
  /** magpie CLI executable; empty when magpie is not installed on this machine. */
  bin: string;
  /** The session panel's reader, for the recorded conversations read_session_content reads. */
  sessions?: SessionReader;
  /** Text snapshot of what the user sees right now; sent to the model only, never shown as a chat item. */
  viewport?: string;
  /** Whether the history is compacted on its own as it nears its budget (the setting); on unless turned off. */
  autoCompact?: boolean;
  /** Whether the model is offered web_search and fetch_url (the setting); off unless turned on. */
  webTools?: boolean;
}

export type TurnContext = Pick<
  AgentTurnOptions,
  "magpie" | "ledger" | "store" | "canWrite" | "bin" | "sessions" | "autoCompact" | "webTools"
>;

/**
 * Starts a turn in the background and returns its thread at once. A new turn on a running thread
 * aborts the old one; the old turn then stops touching the thread (see `isCurrent`). A message sent
 * while the running turn waits for the user's decisions on its cards goes to that turn instead: once
 * no card executes, it declines the cards still undecided, and the same turn goes on with it.
 */
export function startAgentTurn({
  magpie,
  ledger,
  store,
  threadId = "",
  userText,
  images = [],
  model = "",
  effort,
  scope = null,
  scopeLabel = "",
  canWrite = false,
  bin,
  sessions,
  viewport = "",
  autoCompact,
  webTools = false,
}: AgentTurnOptions): AiThread {
  const text = String(userText || "")
    .trim()
    .slice(0, 12000);
  let thread = threadId ? store.get(threadId) : null;
  if (!text && !images.length) return thread || store.create({ model, scope, scopeLabel });
  if (!thread) thread = store.create({ model, scope, scopeLabel });
  const message: HeldMessage = {
    text,
    viewport: viewport ? maskKeys(String(viewport)).trim().slice(0, 8000) : "",
    ...(images.length ? { images } : {}),
  };
  const wait = waitsForUser(thread) ? thread.wait : null;
  if (wait) {
    const item = userItem(text, images);
    thread.items.push(item);
    // Another page following the turn shows the message where it was sent, before any answer.
    store.emit(thread, "user", item);
    thread.updatedAt = Date.now();
    wait.messages.push(message);
    wait.wake();
    store.save();
    return thread;
  }
  if (thread.running) thread.ac?.abort();
  const th = thread;

  if (model) th.model = model;
  if (effort !== undefined) th.effort = effort;
  if (th.items.length === 0) th.title = text ? text.slice(0, 24) + (text.length > 24 ? "…" : "") : IMAGE_TITLE;
  th.items.push(userItem(text, images));

  if (th.messages.length === 0) {
    th.messages.push({ role: "system", content: buildSystemPrompt(canWrite, th.scopeLabel, webTools) });
  }
  ensurePairedMessages(th.messages);
  declineOpenCards(store, th);
  pushUserMessage(th, message);
  runTurn(th, { magpie, ledger, store, canWrite, bin, sessions, autoCompact, webTools });
  return th;
}

/**
 * Stops the thread's running turn. Everything it has not started is canceled: the cards still undecided, those
 * "Confirm all" queued, and the messages held while a card executed, which stay in the thread unanswered. A card
 * already executing finishes first; only messages sent after this stop are answered once it has.
 */
export function stopTurn(thread: AiThread): void {
  if (!thread.running) return;
  const wait = thread.wait;
  if (wait) {
    wait.dropped.push(...wait.messages.splice(0));
    wait.wake();
  }
  thread.ac?.abort();
}

export type ContinueOptions = TurnContext & { threadId: string };

/**
 * Lets the model answer the outcome notes of cards no turn waited for, without a new user message, once the user
 * has decided every card the model planned; an undo card, which the user asked for, does not hold it back. Returns
 * the thread when a turn started.
 */
export function continueAfterActions({ threadId, ...ctx }: ContinueOptions): AiThread | null {
  const th = ctx.store.get(threadId);
  if (!th) return null;
  if (th.running) {
    // Compact now answers it once the summary is in, as no other turn reads the note meanwhile.
    if (th.compacting) th.compacting.owed = true;
    return null;
  }
  const undecided = new Set(["pending", "queued", "running"]);
  for (const a of th.actions.values()) if (undecided.has(a.status) && !a.undoOf) return null;
  ensurePairedMessages(th.messages);
  runTurn(th, ctx);
  return th;
}

/**
 * Compacts the thread's history now, keeping its last turn, as the page's "Compact now" asks: in the background, as a
 * turn that calls no tool and ends once the summary is in. An error when the thread runs or has nothing to compact.
 */
export function compactNow({ threadId, ...ctx }: ContinueOptions): { thread: AiThread } | { error: string } {
  const th = ctx.store.get(threadId);
  if (!th) return { error: t("This conversation has expired. Please start a new one.") };
  if (th.running) return { error: t("Wait for the reply to finish, or stop it, before compacting the conversation.") };
  ensurePairedMessages(th.messages);
  if (!compactionPlan(th.messages, Number.POSITIVE_INFINITY, { keep: 1, open: openCalls(th) }))
    return { error: t("Nothing to compact yet: the conversation holds only its last exchange.") };
  runTurn(th, ctx, true);
  return { thread: th };
}

/** How a turn's steps ended, which decides whether it answers once more without tools. */
export interface StepsEnd {
  /** The last step called tools. */
  calledTools: boolean;
  /** The last step called a tool whose result the model is still to read: anything but a chart. */
  readsResults: boolean;
  /** The last step's reply had text beside its calls. */
  hadText: boolean;
  /** The last step waited for the user's decisions on its cards. */
  waited: boolean;
  /** Why the turn stopped calling tools before the model was done: its steps ran out, or its history filled. */
  cutOff: "steps" | "room" | null;
  /** The last step's wait ran out without a decision (CONFIRM_WAIT_MS). */
  expired: boolean;
  /** A confirmed card restarted magpie, which serves this turn's own requests: no model step follows it. */
  restarted: boolean;
  /** Messages sent after a stop while a confirmed card still ran; the next turn answers them. */
  carried: HeldMessage[];
}

const GO_ON_PAST_NOTE =
  "[System notice] Your reply ended the turn but says what you are about to do. Do it now: call the tools you need, or give the whole answer.";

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
    throw new Error(t("No models are available in magpie. Enable at least one provider or model in magpie first."));
  // An answer may name the model otherwise, as a dated id; the listing names the one asked for.
  run.asked = run.model;
  const listed = await modelEntry(magpie, run.asked);
  run.room = listed;
  sizeRequests(run);
  // An effort the model does not list, as after a switch of model, leaves it at its default.
  run.effort = listed?.levels.includes(th.effort) ? th.effort : "";
}

/**
 * Runs the model's steps with tools until it answers without them or is stopped, or until its steps or the history's
 * room run out. Compacts the history once on its way when it nears its budget, and waits for the user's decisions on
 * the cards a step planned before the next.
 */
async function runSteps(run: TurnRun): Promise<StepsEnd> {
  const { th } = run;
  const end: StepsEnd = {
    calledTools: false,
    readsResults: false,
    hadText: false,
    waited: false,
    cutOff: null,
    expired: false,
    restarted: false,
    carried: [],
  };
  // Whether the turn has called a tool, whether it was already asked once to go on past a progress note, and whether
  // it compacted its history on its way, which it does at most once.
  let usedTools = false;
  let nudged = false;
  let compactedOnWay = false;
  for (let step = 0; step < MAX_STEPS; step++) {
    if (stopped(run)) break;
    if (step > 0 && !compactedOnWay && nearFull(run)) {
      compactedOnWay = true;
      await compactHistory(run, false);
      if (stopped(run)) break;
    }
    if (step > 0 && historyTokens(trimmed(run)) > run.budget) {
      end.cutOff = "room";
      break;
    }
    const label =
      step === 0
        ? t("Waiting for {model} to respond…", { model: run.model })
        : t("Analyzing tool results (step {step})…", { step: step + 1 });
    const res = await modelStep(run, run.tools, label);
    if (stopped(run)) break;
    end.calledTools = Boolean(res.toolCalls?.length);
    end.readsResults = (res.toolCalls || []).some((tc) => !UI_TOOLS.has(tc.function.name));
    end.hadText = Boolean(res.text);
    if (end.calledTools && step === MAX_STEPS - 1) end.cutOff = "steps";
    end.waited = false;
    if (!end.calledTools) {
      // A model sometimes closes on what it is about to do and stops; once a turn, it is asked to go on.
      if (usedTools && !nudged && step < MAX_STEPS - 1 && readsAsProgressNote(res.text || "")) {
        nudged = true;
        th.messages.push({ role: "user", content: GO_ON_PAST_NOTE });
        continue;
      }
      break;
    }
    usedTools = true;

    const cards = await dispatchTools(run, res.toolCalls);
    if (!isCurrent(run)) break;
    const wait = th.wait;
    if (!wait) continue;
    const settled = await settleCards(run, wait, cards);
    if (settled.end === "gone") break;
    if (settled.end === "stopped") {
      end.carried = settled.carried;
      break;
    }
    end.expired = settled.expired;
    end.restarted = settled.restarted;
    if (end.expired || end.restarted) break;
    end.waited = true;
  }
  return end;
}

/**
 * Asks once more without tools when the last step called tools whose results the model has not read (text beside the
 * calls is no conclusion), or that drew without a word, or when it waited for the user's decisions on its cards, so
 * the results, the outcome and any message sent meanwhile are answered. A turn cut off says so first.
 */
export async function closingSummary(run: TurnRun, end: StepsEnd): Promise<void> {
  if (stopped(run) || end.expired || end.restarted || !end.calledTools) return;
  if (!(end.cutOff || end.readsResults || !end.hadText || end.waited)) return;
  if (end.cutOff)
    run.th.messages.push({
      role: "user",
      content: `[System notice] This turn ${end.cutOff === "steps" ? `has used its ${MAX_STEPS} steps` : "has filled the room the model's window leaves for tool results"}: no tool can be called now. Answer from the results above, say plainly what is still unchecked, and say the user can ask you to continue.`,
    });
  await modelStep(run, null, t("Preparing final summary…"));
}

/**
 * Ends the turn, unless a newer one owns the thread: its history paired and the outcome notes added. Messages carried
 * past a stop start the next turn at once; a card's outcome noted during Compact now is answered by a turn that goes
 * on; otherwise the thread is saved and its listeners told it is done.
 */
function settleTurn(run: TurnRun, carried: HeldMessage[]): void {
  const { th, ctx } = run;
  const { store } = ctx;
  if (!isCurrent(run)) return;
  const owed = Boolean(th.compacting?.owed);
  th.compacting = undefined;
  ensurePairedMessages(th.messages);
  for (const note of th.pendingSystemNotes) th.messages.push({ role: "user", content: note });
  th.pendingSystemNotes = [];
  th.wait = null;
  th.running = false;
  th.statusText = "";
  th.streamingText = "";
  th.updatedAt = Date.now();
  th.ac = null;
  if (carried.length) {
    // The stopped turn has settled; the messages sent since are a new request, answered without a break in the
    // thread's stream.
    declineOpenCards(store, th);
    for (const m of carried) pushUserMessage(th, m);
    runTurn(th, ctx);
  } else if (!(owed && continueAfterActions({ ...ctx, threadId: th.id }))) {
    // Outcomes noted during Compact now are answered by a turn that goes on in the thread's stream instead.
    store.save(true);
    store.emit(th, "done", { thread: store.serialize(th), threads: store.list() });
  }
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
  th.updatedAt = Date.now();
  // Within the largest budget until the model's own is known.
  th.messages = trimMessages(th.messages, MAX_MESSAGES, HISTORY_CAP);

  const ac = new AbortController();
  th.ac = ac;
  const run = newRun(th, ctx, ac);
  ctx.store.save();

  void (async () => {
    let carried: HeldMessage[] = [];
    try {
      await sizeTurn(run);
      if (compactOnly) {
        await compactHistory(run, true);
        return;
      }
      if (nearFull(run)) await compactHistory(run, false);
      const end = await runSteps(run);
      carried = end.carried;
      await closingSummary(run, end);
    } catch (e) {
      if (!stopped(run)) {
        th.error = safeErrorMessage(e, t("AI processing failed"));
        ctx.store.emit(th, "error", { message: th.error });
      }
    } finally {
      settleTurn(run, carried);
    }
  })();
}
