// The AI assistant's threads: in memory, at most `max`, least recently updated evicted first, and
// optionally saved to a 0600 file so they survive a restart, with the images of their messages in a
// directory beside it (images.ts). A turn (turn.ts) writes to its thread and pushes each step to the
// thread's listeners, which the SSE endpoint and the streamed HTML page both consume.
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { AI_HISTORY_TOKENS, AI_UNDO_DELETE_MS } from "../../shared/constants.ts";
import { localeTag, msg, t } from "../../shared/i18n.ts";
import type {
  AiDashboardItem,
  AiEventName,
  AiImageRef,
  AiItem,
  AiModelFit,
  AiThreadSummary,
  AiThreadView,
  FilterState,
} from "../../shared/types.ts";
import type { ChatMessage } from "../magpie.ts";
import type { PendingActionPlan } from "../tools/index.ts";
import type { ActionStep } from "../tools/steps.ts";
import { debugFallback, errorCode } from "../util.ts";
import { AiImages, IMAGE_BUDGET_BYTES, IMAGE_GRACE_MS, type IncomingImage } from "./images.ts";

/** Threads a store keeps, the least recently updated evicted first; every one is listed. */
export const MAX_THREADS = 50;
/** Messages kept in a thread's model history at most; trimming always starts at a user message. */
export const MAX_MESSAGES = 400;
/**
 * Rough tokens of model history a request carries at most for a model whose window magpie does not name; with a named
 * window, the budget is sized to it (historyBudget in context.ts). Over it, long tool results are cut to their start,
 * oldest first, then the earliest turns are dropped (trimMessages).
 */
export const HISTORY_TOKENS = AI_HISTORY_TOKENS;
/**
 * The most rough tokens of history a request carries, however large the model's window: each step of a turn sends it
 * again. A thread is kept and saved within it, as the model of its next turn may have that much room.
 */
export const HISTORY_CAP = 160_000;
/** Characters an earlier turn's tool result keeps once the history is over its budget. */
const OLD_RESULT_KEEP = 800;
/** Starts a tool result cut by trimMessages, so it is cut only once. */
const CUT_MARK = "[An earlier result, cut";
/** What an image in a message counts for. */
const IMAGE_TOKENS = 1_500;
const CJK = /[\u1100-\u11ff\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/g;
const SYSTEM_NOTICE = "[System notice]";
/** Items kept per thread when saved to disk. */
const MAX_SAVED_ITEMS = 200;

/**
 * How long the file's mark that a thread is running keeps its images after the thread was last updated or used: a
 * turn waiting for a card updates neither for up to 10 minutes (CONFIRM_WAIT_MS), and an instance stopped mid-turn
 * leaves the mark behind.
 */
const RUNNING_MARK_MS = 3 * IMAGE_GRACE_MS;

/**
 * A planned write action. `running` while its steps execute, so a second confirmation is a no-op; `interrupted` when
 * the service stopped during that, which leaves its outcome unknown. `toolCallId` names the write call that planned
 * it, whose result in the model's history says what became of the card.
 */
export type AiAction = PendingActionPlan & {
  toolCallId?: string;
  /**
   * The done action this card undoes. The user asked for it from that card, not the model: it holds no turn back,
   * and the model hears only of its outcome.
   */
  undoOf?: string;
  /**
   * Set while a confirmed card reads magpie's values again before it runs. Its status is `running` meanwhile, but it is
   * saved as pending: nothing has run yet, so a restart must not make it interrupted. Kept in memory only.
   */
  rechecking?: boolean;
  /**
   * When the user decided the card: when it ran, done or failed, or was cancelled. The hub lists the changes that ran
   * among its events; saved with the thread.
   */
  decidedAt?: number;
};

export type AiListener = (event: AiEventName, data: unknown) => void;

/** How the user decided on an action card a turn waits for. */
export type ActionOutcome =
  | { status: "done" | "failed"; output: string }
  | { status: "declined"; message?: string }
  | { status: "stopped" };

/** A message the user sent while the turn waited, with its images and the screen snapshot sent along with it. */
export interface HeldMessage {
  text: string;
  images?: AiImageRef[];
  viewport: string;
}

/** A running turn's wait for the user's decisions on the cards of one model reply; kept in memory only. */
export interface CardWait {
  /** The cards' action ids. */
  ids: string[];
  /** Outcomes of the cards decided so far. */
  outcomes: Map<string, ActionOutcome>;
  /**
   * Messages sent meanwhile; once no card executes, they decline the cards still undecided. Those sent after the
   * latest stop are a new request, which the next turn answers.
   */
  messages: HeldMessage[];
  /** Messages a stop canceled before they were answered; the history keeps them, unanswered. */
  dropped: HeldMessage[];
  /** Has the turn look at the wait again. */
  wake: () => void;
}

export interface AiThread {
  id: string;
  title: string;
  model: string;
  /** The reasoning effort its turns ask for, as the page last picked it; empty for the model's default. */
  effort: string;
  /** Page filters attached when the thread started; null when it covers everything. */
  scope: FilterState | null;
  scopeLabel: string;
  createdAt: number;
  updatedAt: number;
  running: boolean;
  statusText: string;
  streamingText: string;
  error: string;
  /** History sent to the model. */
  messages: ChatMessage[];
  /** By model id, how the gateway counted the thread's requests to it; saved with the thread. */
  fit: Record<string, AiModelFit>;
  /** Outcomes of actions decided during a turn that does not wait for them; added to `messages` once the turn ends. */
  pendingSystemNotes: string[];
  /** What the page shows. */
  items: AiItem[];
  actions: Map<string, AiAction>;
  /** The running turn's wait for the user's decisions, from its first card of a reply until they are all decided. */
  wait: CardWait | null;
  /** Abort controller of the running turn; a turn whose controller was replaced stops writing. */
  ac: AbortController | null;
  /**
   * Set while Compact now runs: `owed` once a card's outcome was noted meanwhile for the model to answer, which it
   * answers when the compaction ends (continueAfterActions). Kept in memory only.
   */
  compacting?: { owed: boolean };
  listeners: Set<AiListener>;
}

/**
 * An action as the threads file keeps it. Actions planned before `steps` existed name their magpie CLI
 * commands in `cliArgs` (one command) or `cliCommands` (all of them), and become CLI steps when loaded.
 */
type SavedAction = Omit<AiAction, "steps"> & { steps?: ActionStep[]; cliArgs?: string[]; cliCommands?: string[][] };

function fromSaved({ cliArgs, cliCommands, steps, ...action }: SavedAction): AiAction {
  if (steps?.length) return { ...action, steps };
  if (cliCommands?.length) return { ...action, steps: cliCommands.map((cli) => ({ cli })) };
  return { ...action, steps: cliArgs ? [{ cli: cliArgs }] : [] };
}

interface SavedThread {
  id?: string;
  title?: string;
  model?: string;
  effort?: string;
  scope?: FilterState | null;
  scopeLabel?: string;
  createdAt?: number;
  updatedAt?: number;
  running?: boolean;
  error?: string;
  messages?: ChatMessage[];
  fit?: Record<string, AiModelFit>;
  items?: AiItem[];
  actions?: SavedAction[];
}

// Kept untranslated on the thread, which is saved and loaded at startup outside any request, and
// translated when the thread is sent to the page.
const NEW_TITLE = msg("New chat");
/** The title of a thread whose first message is images only. */
export const IMAGE_TITLE = msg("Image");
const INTERRUPTED = msg("The service restarted and interrupted this reply. You can send a follow-up to continue.");
// A follow-up would decline the open card, so the thread goes on through the card instead.
const INTERRUPTED_WAIT = msg(
  "The service restarted while this reply waited for your decision. Confirm or cancel the open card to continue.",
);
const shown = (text: string): string =>
  text === NEW_TITLE || text === IMAGE_TITLE || text === INTERRUPTED || text === INTERRUPTED_WAIT ? t(text) : text;

/** The directory of a threads file's images: beside it, named after it. */
export const imagesDirOf = (file: string): string => `${file.replace(/\.json$/, "")}-images`;

/** Thread ids are 8 hex digits (see `AiStore.create`); anything else from a request is ignored. */
export function safeThreadId(v: unknown): string {
  const s = String(v ?? "").trim();
  return /^[0-9a-f]{8}$/.test(s) ? s : "";
}

/** The fits of a saved thread that hold a ratio and a budget. */
function fitsOf(saved: unknown): Record<string, AiModelFit> {
  const fit: Record<string, AiModelFit> = {};
  if (!saved || typeof saved !== "object") return fit;
  for (const [model, f] of Object.entries(saved as Record<string, Partial<AiModelFit>>))
    if (Number(f?.ratio) > 0 && Number(f?.budget) > 0)
      fit[model] = { ratio: Number(f.ratio), budget: Number(f.budget) };
  return fit;
}

/** Rough tokens of a text: a CJK character is about one token, other text about 3.5 characters a token. */
export function roughTokens(text: string): number {
  const cjk = text.match(CJK)?.length ?? 0;
  return cjk + Math.ceil((text.length - cjk) / 3.5);
}

type HistoryMessage = { role: string; content?: unknown; tool_calls?: unknown };

const tokensOf = new WeakMap<object, { content: unknown; tokens: number }>();

/** Rough tokens of a message: its text, its tool calls' arguments and its images. */
export function messageTokens(m: HistoryMessage): number {
  const known = tokensOf.get(m);
  if (known && known.content === m.content) return known.tokens;
  let n = 4;
  const c = m.content;
  if (typeof c === "string") n += roughTokens(c);
  else if (Array.isArray(c))
    for (const part of c) n += part?.type === "text" ? roughTokens(String(part.text ?? "")) : IMAGE_TOKENS;
  if (Array.isArray(m.tool_calls)) n += roughTokens(JSON.stringify(m.tool_calls));
  tokensOf.set(m, { content: m.content, tokens: n });
  return n;
}

/** Rough tokens of a history. */
export const historyTokens = (messages: readonly HistoryMessage[]): number =>
  messages.reduce((n, m) => n + messageTokens(m), 0);

/** Whether a message is one the user wrote, not a system notice the turn added as a user message. */
const isUserMessage = (m: HistoryMessage): boolean =>
  m.role === "user" && !(typeof m.content === "string" && m.content.startsWith(SYSTEM_NOTICE));

/**
 * Trims history to `max` messages and about `budget` tokens, keeping the leading system message and starting at a
 * user message so an assistant tool_calls message is never separated from its tool results. Over the budget, tool
 * results are cut to their start, oldest first, the last turn's earlier steps included but never its newest step's,
 * so a long turn can go on; then the earliest turns are dropped. The last turn is never dropped.
 */
export function trimMessages<T extends { role: string }>(
  messages: T[],
  max = MAX_MESSAGES,
  budget = HISTORY_TOKENS,
): T[] {
  if (!Array.isArray(messages)) return [];
  const hasSys = messages[0]?.role === "system";
  const head = hasSys ? [messages[0]] : [];
  let body = hasSys ? messages.slice(1) : messages;
  const keep = Math.max(1, max - head.length);
  const overCount = body.length > keep;
  if (overCount) {
    let idx = body.length - keep;
    while (idx < body.length && body[idx]?.role !== "user") idx++;
    if (idx >= body.length) {
      idx = body.length - keep;
      while (idx > 0 && body[idx]?.role !== "user") idx--;
    }
    body = body.slice(idx);
  }
  const all = head as HistoryMessage[];
  let total = historyTokens(all) + historyTokens(body as HistoryMessage[]);
  if (total <= budget) return overCount ? [...head, ...body] : messages;

  let lastTurn = body.length - 1;
  while (lastTurn > 0 && !isUserMessage(body[lastTurn] as HistoryMessage)) lastTurn--;
  // The newest step's results are kept whole: the model is still to read them.
  let newest = body.length - 1;
  while (newest > lastTurn && !(body[newest] as HistoryMessage).tool_calls) newest--;
  const keepFrom = Math.max(lastTurn, newest);
  body = [...body];
  for (let i = 0; i < keepFrom && total > budget; i++) {
    const m = body[i] as HistoryMessage;
    if (m.role !== "tool" || typeof m.content !== "string" || m.content.length <= OLD_RESULT_KEEP) continue;
    if (m.content.startsWith(CUT_MARK)) continue;
    const cut = {
      ...m,
      content: `${CUT_MARK} from ${m.content.length} characters to keep the conversation within the model's window; call the tool again for all of it]\n${m.content.slice(0, OLD_RESULT_KEEP)}`,
    };
    total += messageTokens(cut) - messageTokens(m);
    body[i] = cut as unknown as T;
  }
  let from = 0;
  while (total > budget && from < lastTurn) {
    let next = from + 1;
    while (next < lastTurn && !isUserMessage(body[next] as HistoryMessage)) next++;
    for (let i = from; i < next; i++) total -= messageTokens(body[i] as HistoryMessage);
    from = next;
  }
  return [...head, ...body.slice(from)];
}

/**
 * Whether the thread's running turn waits for the user's decisions on its cards, including while a confirmed one
 * executes; a message sent meanwhile goes to that turn.
 */
export function waitsForUser(thread: AiThread): boolean {
  return thread.running && thread.wait !== null;
}

/**
 * Settles the actions a restart cut off. One that ran is interrupted: its outcome is unknown, so it is never run again,
 * and its write call's result says so, or a note where that result is no longer in the history. One that "Confirm
 * all" queued never started, so it is pending again.
 */
function settleCutOff(actions: Map<string, AiAction>, items: AiItem[], messages: ChatMessage[]): void {
  for (const action of actions.values()) {
    if (action.status !== "running" && action.status !== "queued") continue;
    action.status = action.status === "running" ? "interrupted" : "pending";
    for (const x of items) if (x.role === "action" && x.actionId === action.actionId) x.status = action.status;
    if (action.status === "pending") continue;
    const result = messages.find((m) => m.role === "tool" && m.tool_call_id && m.tool_call_id === action.toolCallId);
    // An update restarts magpie, and Insights with it, so the restart is likely its own doing; a cut-off restarts nothing.
    const restarts = Boolean(action.change?.endsTurn && !action.change.endsTurn.cutOff);
    if (result) {
      result.content = JSON.stringify({
        status: "interrupted",
        title: action.title,
        command: action.commandPreview,
        note: restarts
          ? "The user confirmed this action, and magpie or Insights restarted while it ran, as an update does. Check magpie's version and plugins (get_magpie_status) before saying whether it took effect, and do not run it again unless the user asks."
          : "The user confirmed this action, but the service restarted while it ran. Its outcome is unknown and magpie's state was not checked: check the current configuration before saying whether it took effect, and do not run it again unless the user asks.",
      });
    } else {
      messages.push({
        role: "user",
        content: restarts
          ? `[System notice] magpie or Insights restarted while the action "${action.title}" (${action.commandPreview}) ran, as an update does. Check magpie's version and plugins before saying whether it took effect.`
          : `[System notice] The service restarted while the action "${action.title}" (${action.commandPreview}) was running. Its outcome is unknown and magpie's state was not checked; do not assume it took effect.`,
      });
    }
  }
}

let tmpSeq = 0;

/** A thread's cards as they are saved: one that is reading magpie's values again before it runs is still pending. */
function savedCards(t: AiThread): Pick<SavedThread, "items" | "actions"> {
  const checking = new Set([...t.actions.values()].filter((a) => a.rechecking).map((a) => a.actionId));
  const actions = [...t.actions.values()].map(({ rechecking: _, ...a }) =>
    checking.has(a.actionId) ? { ...a, status: "pending" as const } : a,
  );
  const items = t.items
    .slice(-MAX_SAVED_ITEMS)
    .map((x) => (x.role === "action" && checking.has(x.actionId) ? { ...x, status: "pending" as const } : x));
  return { items, actions };
}

/** How long a deleted thread can be restored: the page's Undo window and a margin for its request to arrive. */
const RESTORE_MS = AI_UNDO_DELETE_MS + 30_000;

/** Threads in memory, at most `max`, least recently updated evicted first; optionally saved to a 0600 file. */
export class AiStore {
  max: number;
  restoreMs = RESTORE_MS;
  filePath: string | null;
  threads = new Map<string, AiThread>();
  private saveTimer: NodeJS.Timeout | null = null;
  /** The file's content as last read or written; the same content is not written again. */
  private written = "";
  /** The running write; a save asked for meanwhile sets `again` and is written after it. */
  private writing: Promise<void> | null = null;
  private again = false;
  /**
   * Whether a save was asked for since the last write. During a restart the old service writes the file after the
   * new one loaded it, so a store that changed nothing must not write its copy over the newer file. A running thread
   * counts as changed too: a turn adds items without asking for a save, and loading never resumes one, so only this
   * store holds its latest state.
   */
  private changed = false;
  /** Ids of the threads this store loaded or created; the file's other threads were written by another service. */
  private known = new Set<string>();
  /** The images of the threads' messages. */
  readonly images: AiImages;
  /** Threads whose images a send is saving, with how many sends are. */
  private saving = new Map<string, number>();
  /** Deleted threads restore() can still bring back, in memory only, so a restart makes a delete final. */
  private deleted = new Map<string, { thread: AiThread; timer: NodeJS.Timeout }>();
  /** Resolves once the images that no thread in the file names at load are removed. */
  readonly swept: Promise<void>;
  /**
   * A dashboard as the page is sent it: its query-bound panels with their figures read now. The thread keeps the
   * dashboard as drawn, so the figures are never stored. Without it a dashboard is sent as drawn.
   */
  showDashboard: ((item: AiDashboardItem) => AiDashboardItem) | null = null;

  constructor(max = MAX_THREADS, filePath: string | null = null) {
    this.max = max;
    this.filePath = filePath;
    this.images = new AiImages(filePath ? imagesDirOf(filePath) : null);
    this.swept = filePath ? this.load() : Promise.resolve();
  }

  /** Reads the threads file, and removes in the background the images of threads it does not name. */
  load(): Promise<void> {
    // The threads the file names, whose images are kept; null while it does not parse, which keeps every image.
    let named: Set<string> | null = new Set();
    try {
      if (!this.filePath || !fs.existsSync(this.filePath))
        return this.images.sweep(named).catch(debugFallback("remove the images of threads no longer kept"));
      const text = fs.readFileSync(this.filePath, "utf8");
      this.written = text;
      named = null;
      const raw = JSON.parse(text) as { threads?: unknown };
      const saved: SavedThread[] = Array.isArray(raw?.threads) ? raw.threads : [];
      named = new Set(saved.flatMap((s) => (s?.id ? [s.id] : [])));
      for (const s of saved.slice(-this.max)) {
        if (!s?.id) continue;
        this.known.add(s.id);
        const actions = new Map<string, AiAction>();
        for (const a of s.actions || []) if (a?.actionId) actions.set(a.actionId, fromSaved(a));
        const items = Array.isArray(s.items) ? s.items : [];
        const messages = trimMessages(Array.isArray(s.messages) ? s.messages : [], MAX_MESSAGES, HISTORY_CAP);
        settleCutOff(actions, items, messages);
        const open = [...actions.values()].some((a) => a.status === "pending" && !a.undoOf);
        this.threads.set(s.id, {
          id: s.id,
          title: s.title || NEW_TITLE,
          model: s.model || "",
          effort: typeof s.effort === "string" ? s.effort : "",
          scope: s.scope || null,
          scopeLabel: s.scopeLabel || "",
          createdAt: Number(s.createdAt) || Date.now(),
          updatedAt: Number(s.updatedAt) || Date.now(),
          running: false,
          statusText: "",
          streamingText: "",
          // A thread saved while running was cut off by a restart.
          error: s.running ? s.error || (open ? INTERRUPTED_WAIT : INTERRUPTED) : s.error || "",
          messages,
          fit: fitsOf(s.fit),
          pendingSystemNotes: [],
          items,
          actions,
          wait: null,
          ac: null,
          listeners: new Set(),
        });
      }
    } catch {
      /* a corrupt file starts over with no threads */
    }
    return named
      ? this.images.sweep(named).catch(debugFallback("remove the images of threads no longer kept"))
      : Promise.resolve();
  }

  /** Keeps a message's images for `thread`, then keeps all threads' images within IMAGE_BUDGET_BYTES. */
  async putImages(thread: AiThread, images: readonly IncomingImage[]): Promise<AiImageRef[]> {
    this.saving.set(thread.id, (this.saving.get(thread.id) ?? 0) + 1);
    try {
      const refs = await this.images.put(thread.id, images);
      await this.keepImagesWithin().catch(debugFallback("keep the AI images within their budget"));
      return refs;
    } finally {
      const left = (this.saving.get(thread.id) ?? 1) - 1;
      if (left) this.saving.set(thread.id, left);
      else this.saving.delete(thread.id);
    }
  }

  /**
   * Removes images past IMAGE_BUDGET_BYTES, the threads used longest ago first, of none that an instance may still use:
   * not while a send saves a thread's images, nor a thread running here, nor one the file marks as running that was
   * updated or used within RUNNING_MARK_MS, nor any that this or another instance saved, showed, sent or updated
   * within IMAGE_GRACE_MS. While the file cannot be read, nothing goes.
   */
  private async keepImagesWithin(): Promise<void> {
    const saved = await this.threadsOnDisk();
    if (!saved) return;
    const onDisk = new Map(saved.flatMap((s) => (s?.id ? [[s.id, s] as const] : [])));
    const now = Date.now();
    await this.images.keepWithin(IMAGE_BUDGET_BYTES, (d) => {
      const held = this.threads.get(d.id);
      const filed = onDisk.get(d.id);
      if (this.saving.has(d.id) || held?.running || this.deleted.has(d.id)) return null;
      const used = Math.max(d.changed, held?.updatedAt ?? 0, Number(filed?.updatedAt) || 0);
      if (filed?.running && now - used < RUNNING_MARK_MS) return null;
      return now - used < IMAGE_GRACE_MS ? null : used;
    });
  }

  /** The threads the file holds now: none without a file, null when it cannot be read or does not parse. */
  private async threadsOnDisk(): Promise<SavedThread[] | null> {
    if (!this.filePath) return [];
    let text: string;
    try {
      text = await fsp.readFile(this.filePath, "utf8");
    } catch (e) {
      return errorCode(e) === "ENOENT" ? [] : null;
    }
    try {
      const raw = JSON.parse(text) as { threads?: unknown };
      return Array.isArray(raw?.threads) ? (raw.threads as SavedThread[]) : [];
    } catch {
      return null;
    }
  }

  /** Writes the threads to disk in the background, debounced by 300 ms unless `immediate`. */
  save(immediate = false): void {
    if (!this.filePath) return;
    this.changed = true;
    if (immediate) {
      void this.flush();
      return;
    }
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => void this.flush(), 300);
    this.saveTimer.unref?.();
  }

  /**
   * Writes the threads now, if a save was asked for or a thread is running, and the file does not
   * already hold them, and resolves once they are on disk. One write runs at a time; saves asked for
   * during it are written once after it, with the threads as they are then.
   */
  flush(): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (!this.filePath) return Promise.resolve();
    if (this.writing) {
      this.again = true;
      return this.writing;
    }
    const file = this.filePath;
    const run = async (): Promise<void> => {
      do {
        this.again = false;
        if (!this.changed && ![...this.threads.values()].some((t) => t.running)) continue;
        this.changed = false;
        // Each write has its own temporary file, so a store of the same file from before a settings
        // change cannot rename another's half-written one.
        const tmp = `${file}.${process.pid}.${++tmpSeq}.tmp`;
        try {
          const own = this.serializeAll();
          const others = await this.othersOnDisk(file);
          const body = others.length ? this.withOthers(own, others) : own;
          if (body === this.written) continue;
          await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
          await fsp.writeFile(tmp, body, { mode: 0o600 });
          await fsp.rename(tmp, file);
          this.written = body;
        } catch {
          // The threads stay usable in memory, and the next flush tries again.
          this.changed = true;
          await fsp.rm(tmp, { force: true }).catch(() => {});
        }
      } while (this.again);
    };
    this.writing = run().finally(() => {
      this.writing = null;
    });
    return this.writing;
  }

  /**
   * The file's threads that this store never held, which another service wrote after this one loaded the file. A
   * missing or corrupt file has none; a file that cannot be read fails the write rather than lose them.
   */
  private async othersOnDisk(file: string): Promise<SavedThread[]> {
    let text: string;
    try {
      text = await fsp.readFile(file, "utf8");
    } catch (e) {
      if (errorCode(e) === "ENOENT") return [];
      throw e;
    }
    try {
      const raw = JSON.parse(text) as { threads?: unknown };
      if (!Array.isArray(raw?.threads)) return [];
      return (raw.threads as SavedThread[]).filter((s) => s?.id && !this.known.has(s.id));
    } catch {
      return [];
    }
  }

  /** `body` from serializeAll with `others` from the file kept beside its threads. */
  private withOthers(body: string, others: SavedThread[]): string {
    const { threads } = JSON.parse(body) as { threads: SavedThread[] };
    const list = [...threads, ...others]
      .sort((a, b) => (Number(a.updatedAt) || 0) - (Number(b.updatedAt) || 0))
      .slice(-this.max);
    return JSON.stringify({ version: 1, threads: list });
  }

  /** The file's content for the threads as they are. */
  private serializeAll(): string {
    const list = [...this.threads.values()]
      .filter((t) => t.items.length > 0 || t.running)
      .sort((a, b) => a.updatedAt - b.updatedAt)
      .slice(-this.max)
      .map(
        (t): SavedThread => ({
          id: t.id,
          title: t.title,
          model: t.model,
          effort: t.effort,
          scope: t.scope,
          scopeLabel: t.scopeLabel,
          createdAt: t.createdAt,
          updatedAt: t.updatedAt,
          running: t.running,
          error: t.error,
          messages: trimMessages(t.messages, MAX_MESSAGES, HISTORY_CAP),
          fit: t.fit,
          ...savedCards(t),
        }),
      );
    return JSON.stringify({ version: 1, threads: list });
  }

  get(id: unknown): AiThread | null {
    return this.threads.get(safeThreadId(id)) || null;
  }

  /**
   * Takes a thread out of every list and the file at once and stops its turn; restore() brings it back within
   * restoreMs, after which its images go.
   */
  remove(id: unknown): boolean {
    const t = this.get(id);
    if (!t) return false;
    if (t.running) t.ac?.abort();
    this.threads.delete(t.id);
    const timer = setTimeout(() => {
      this.deleted.delete(t.id);
      void this.images.remove(t.id);
    }, this.restoreMs);
    timer.unref?.();
    this.deleted.set(t.id, { thread: t, timer });
    this.save(true);
    return true;
  }

  /** Puts a thread deleted within restoreMs back as it was; false later, or after a restart. */
  restore(id: unknown): boolean {
    const held = this.deleted.get(safeThreadId(id));
    if (!held) return false;
    clearTimeout(held.timer);
    this.deleted.delete(held.thread.id);
    this.threads.set(held.thread.id, held.thread);
    this.save(true);
    return true;
  }

  create({
    model = "",
    scope = null,
    scopeLabel = "",
  }: {
    model?: string;
    scope?: FilterState | null;
    scopeLabel?: string;
  } = {}): AiThread {
    const id = crypto.randomBytes(4).toString("hex");
    const t: AiThread = {
      id,
      title: NEW_TITLE,
      model,
      effort: "",
      scope,
      scopeLabel,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      running: false,
      statusText: "",
      streamingText: "",
      error: "",
      messages: [],
      fit: {},
      pendingSystemNotes: [],
      items: [],
      actions: new Map(),
      wait: null,
      ac: null,
      listeners: new Set(),
    };
    this.threads.set(id, t);
    this.known.add(id);
    while (this.threads.size > this.max) {
      let victim: AiThread | null = null;
      for (const cand of this.threads.values()) {
        if (cand.id === id || cand.running) continue;
        if (!victim || cand.updatedAt < victim.updatedAt) victim = cand;
      }
      if (!victim) break;
      // Its images stay for another instance that may hold it; once the file drops it, they go as a thread's that no
      // instance uses (keepImagesWithin, AiImages.sweep).
      this.threads.delete(victim.id);
    }
    return t;
  }

  emit(thread: AiThread, event: AiEventName, data: unknown): void {
    for (const fn of thread.listeners) {
      try {
        fn(event, data);
      } catch {
        /* one closed subscriber must not affect the others */
      }
    }
  }

  /** An item of a thread as the page is sent it; see showDashboard. */
  shown(item: AiItem): AiItem {
    return item.role === "dashboard" && this.showDashboard ? this.showDashboard(item) : item;
  }

  serialize(t: AiThread | null | undefined): AiThreadView | null {
    if (!t) return null;
    return {
      id: t.id,
      title: shown(t.title),
      model: t.model,
      effort: t.effort,
      context: historyTokens(t.messages),
      fit: { ...t.fit },
      scope: t.scope,
      scopeLabel: t.scopeLabel,
      running: t.running,
      waiting: waitsForUser(t),
      statusText: t.statusText,
      streamingText: t.streamingText,
      error: shown(t.error),
      items: this.showDashboard ? t.items.map((x) => this.shown(x)) : t.items,
      updatedAt: new Date(t.updatedAt).toLocaleTimeString(localeTag(), { hour12: false }),
    };
  }

  list(limit = this.max): AiThreadSummary[] {
    return [...this.threads.values()]
      .filter((t) => t.items.length > 0 || t.running)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit)
      .map((t) => ({
        id: t.id,
        title: shown(t.title),
        model: t.model,
        running: t.running,
        turns: t.items.filter((x) => x.role === "user").length,
        at: new Date(t.updatedAt).toLocaleTimeString(localeTag(), { hour12: false }),
        updated: new Date(t.updatedAt).toISOString(),
        pending: [...t.actions.values()].filter((a) => a.status === "pending").length,
      }));
  }

  /** The action cards that ran since `since` (ms), done or failed, newest first, with their threads. */
  decisions(since: number): AiDecision[] {
    const out: AiDecision[] = [];
    for (const th of this.threads.values()) {
      for (const a of th.actions.values()) {
        if ((a.status !== "done" && a.status !== "failed") || !a.decidedAt || a.decidedAt < since) continue;
        out.push({
          thread: { id: th.id, title: shown(th.title) },
          actionId: a.actionId,
          title: a.title,
          status: a.status,
          undo: Boolean(a.undoOf),
          at: a.decidedAt,
        });
      }
    }
    return out.sort((a, b) => b.at - a.at);
  }
}

/** An action card that ran: a change to magpie's configuration the user confirmed, or the undo of one. */
export interface AiDecision {
  thread: { id: string; title: string };
  actionId: string;
  title: string;
  status: "done" | "failed";
  /** The card undid an earlier one's change. */
  undo: boolean;
  /** When it ran, ms. */
  at: number;
}
