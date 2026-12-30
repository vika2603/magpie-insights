// The AI assistant's threads: in memory, at most `max`, least recently updated evicted first, and
// optionally saved to a 0600 file so they survive a restart, with the images of their messages in a
// directory beside it (images.ts). A turn (turn.ts) writes to its thread and pushes each step to the
// thread's listeners, which the SSE endpoint and the streamed HTML page both consume.
import crypto from "node:crypto";
import { AI_UNDO_DELETE_MS } from "../../shared/constants.ts";
import { localeTag, t } from "../../shared/i18n.ts";
import { chatSession } from "../../shared/session.ts";
import type {
  AiDashboardItem,
  AiEventName,
  AiEvents,
  AiImageRef,
  AiItem,
  AiModelFit,
  AiStorageFault,
  AiThreadSummary,
  AiThreadView,
  FilterState,
} from "../../shared/types.ts";
import type { ChatMessage } from "../magpie.ts";
import type { PendingActionPlan } from "../tools/index.ts";
import { debugFallback, safeErrorMessage } from "../util.ts";
import { historyTokens } from "./history.ts";
import { AiImages, IMAGE_BUDGET_BYTES, IMAGE_GRACE_MS, type IncomingImage } from "./images.ts";
import { userItem } from "./messages.ts";
import {
  IMAGE_TITLE,
  INTERRUPTED,
  INTERRUPTED_WAIT,
  NEW_TITLE,
  type SavedThread,
  savedThreadOf,
  ThreadsFile,
  threadOf,
} from "./threadsFile.ts";

/** Threads a store keeps, the least recently updated evicted first; every one is listed. */
export const MAX_THREADS = 50;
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

export type AiListener = <K extends AiEventName>(event: K, data: AiEvents[K]) => void;

/** How the user decided on an action card a turn waits for. */
export type ActionOutcome =
  | { status: "done" | "failed"; output: string }
  | { status: "declined"; message?: string }
  | { status: "stopped" };

/** What the page has picked for a thread's next requests; one left out keeps the thread's. */
export interface ModelPick {
  model?: string;
  /** The reasoning effort; empty for the model's default. */
  effort?: string;
}

/** A message the user sent, with its images and the screen snapshot sent along with it. */
export interface HeldMessage {
  text: string;
  images?: AiImageRef[];
  /** When it was sent, as the page shows it. */
  at: string;
  viewport: string;
  /** What the page had picked, for the turn it starts. */
  pick?: ModelPick;
  /** A stop came before the turn took it in: the history keeps it, unanswered. */
  dropped?: boolean;
}

/** A card a turn waits for. */
export interface WaitingCard {
  action: AiAction;
  /** Its write call's result in the model's history, which says what became of the card (cards.ts). */
  reply: ChatMessage;
  outcome?: ActionOutcome;
}

/** A running turn's wait for the user's decisions on the cards of one model reply; kept in memory only. */
export interface CardWait {
  /** By action id. */
  cards: Map<string, WaitingCard>;
  /** How many messages were held before the first card showed: only one sent after it declines the cards. */
  before: number;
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
  /** What the model has thought in the step under way (AiThreadView); neither saved nor part of the history. */
  thinkingText: string;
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
  /** Messages sent while the turn runs, until it takes them in (messages.ts); kept in memory only. */
  held: HeldMessage[];
  /** Abort controller of the running turn; a turn whose controller was replaced stops writing. */
  ac: AbortController | null;
  /**
   * Set while Compact now runs: `owed` once a card's outcome was noted meanwhile for the model to answer, which it
   * answers when the compaction ends (continueAfterActions). Kept in memory only.
   */
  compacting?: { owed: boolean };
  listeners: Set<AiListener>;
}

/** A thread's own texts, kept untranslated, in the reader's language; any other text as it is. */
export const shown = (text: string): string =>
  text === NEW_TITLE || text === IMAGE_TITLE || text === INTERRUPTED || text === INTERRUPTED_WAIT ? t(text) : text;

/** The directory of a threads file's images: beside it, named after it. */
export const imagesDirOf = (file: string): string => `${file.replace(/\.json$/, "")}-images`;

/** Thread ids are 8 hex digits (see `AiStore.create`); anything else from a request is ignored. */
function safeThreadId(v: unknown): string {
  const s = String(v ?? "").trim();
  return /^[0-9a-f]{8}$/.test(s) ? s : "";
}

/**
 * Whether the thread's running turn waits for the user's decisions on its cards, including while a confirmed one
 * executes; a message sent meanwhile goes to that turn.
 */
export function waitsForUser(thread: AiThread): boolean {
  return thread.running && thread.wait !== null;
}

/** Has the thread's next requests ask for what the page picked. */
export function takePick(thread: AiThread, { model, effort }: ModelPick): void {
  if (model) thread.model = model;
  if (effort !== undefined) thread.effort = effort;
}

/** Whether a confirmed card of the thread runs or waits its turn under "Confirm all". */
const runsCard = (thread: AiThread): boolean =>
  [...thread.actions.values()].some((a) => a.status === "running" || a.status === "queued");

/**
 * Stops the thread's running turn. Everything it has not started is canceled: the cards still undecided, those
 * "Confirm all" queued, and the messages it has not taken in, which stay in the thread unanswered. A card already
 * executing finishes first; only messages sent after this stop are answered once it has.
 */
export function stopTurn(thread: AiThread): void {
  if (!thread.running) return;
  for (const m of thread.held) m.dropped = true;
  thread.ac?.abort();
}

/** Resolves once the thread's running turn has ended. */
const turnEnded = (thread: AiThread): Promise<void> =>
  new Promise((resolve) => {
    const listener: AiListener = (event) => {
      if (event !== "done") return;
      thread.listeners.delete(listener);
      resolve();
    };
    thread.listeners.add(listener);
  });

/** How long a deleted thread can be restored: the page's Undo window and a margin for its request to arrive. */
const RESTORE_MS = AI_UNDO_DELETE_MS + 30_000;

/** How long saves are held together, and how long after a failed one the next is tried. */
const SAVE_MS = 300;
const SAVE_RETRY_MS = 15_000;

/** Threads in memory, at most `max`, least recently updated evicted first; optionally saved to a 0600 file. */
export class AiStore {
  max: number;
  restoreMs = RESTORE_MS;
  threads = new Map<string, AiThread>();
  private readonly file: ThreadsFile | null;
  private saveTimer: NodeJS.Timeout | null = null;
  /** The running write; a save asked for meanwhile sets `again` and is written after it. */
  private writing: Promise<void> | null = null;
  private again = false;
  /**
   * Whether a save was asked for since the last write. During a restart the old service writes the file after the
   * new one loaded it, so a store that changed nothing must not write its copy over the newer file. A running thread
   * counts as changed too: its turn adds to it between saves, and loading never resumes one, so only this store holds
   * its latest state.
   */
  private changed = false;
  /** Why the last write failed; empty once one has succeeded. */
  private saveError = "";
  /** Ids of the threads this store has held; the file's other threads were written by another service. */
  private readonly known = new Set<string>();
  /** The images of the threads' messages. */
  readonly images: AiImages;
  /** Threads whose images a send is saving, with how many sends are. */
  private readonly saving = new Map<string, number>();
  /** Deleted threads restore() can still bring back, in memory only, so a restart makes a delete final. */
  private readonly deleted = new Map<string, { thread: AiThread; timer: NodeJS.Timeout }>();
  /** Resolves once the images that no thread in the file names at load are removed. */
  readonly swept: Promise<void>;
  /**
   * A dashboard as the page is sent it: its query-bound panels with their figures read now. The thread keeps the
   * dashboard as drawn, so the figures are never stored. Without it a dashboard is sent as drawn.
   */
  showDashboard: ((item: AiDashboardItem) => AiDashboardItem) | null = null;

  constructor(max = MAX_THREADS, filePath: string | null = null) {
    this.max = max;
    this.file = filePath ? new ThreadsFile(filePath) : null;
    this.images = new AiImages(filePath ? imagesDirOf(filePath) : null);
    this.swept = this.file ? this.load(this.file) : Promise.resolve();
  }

  /** Reads the threads file, and removes in the background the images of threads it does not name. */
  private load(file: ThreadsFile): Promise<void> {
    const saved = file.load();
    for (const s of saved?.slice(-this.max) ?? []) this.hold(s);
    // Without the file's names every image is kept, and so it is while a file set aside may still be recovered.
    if (!saved || file.keepsSetAside()) return Promise.resolve();
    const named = new Set(saved.flatMap((s) => (s?.id ? [s.id] : [])));
    return this.images.sweep(named).catch(debugFallback("remove the images of threads no longer kept"));
  }

  /** Holds a thread as the file has it. */
  private hold(saved: SavedThread): void {
    if (!saved?.id) return;
    this.known.add(saved.id);
    this.threads.set(saved.id, threadOf(saved, saved.id));
  }

  /**
   * Takes in what another service wrote to the file, as the one being replaced does while a new one starts: threads
   * this store never held, and newer copies of those it does not use. Rejects when the file cannot be read.
   */
  async refresh(): Promise<void> {
    for (const s of (await this.file?.changed()) ?? []) {
      const held = s?.id ? this.threads.get(s.id) : undefined;
      if (held) {
        if (!held.running && !runsCard(held) && Number(s.updatedAt) > held.updatedAt) this.hold(s);
      } else if (s?.id && !this.known.has(s.id)) this.hold(s);
    }
    this.evict();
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
    const saved = this.file ? await this.file.read() : [];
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

  /** Notes that a thread changed, at a time later than its last change, and saves it. */
  touch(thread: AiThread, immediate = false): void {
    thread.updatedAt = Math.max(Date.now(), thread.updatedAt + 1);
    this.save(immediate);
  }

  /** Writes the threads to disk in the background, those of SAVE_MS together unless `immediate`. */
  save(immediate = false): void {
    if (!this.file) return;
    this.changed = true;
    if (immediate) void this.flush();
    else this.flushIn(SAVE_MS);
  }

  private flushIn(ms: number): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => void this.flush(), ms);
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
    const { file } = this;
    if (!file) return Promise.resolve();
    if (this.writing) {
      this.again = true;
      return this.writing;
    }
    const run = async (): Promise<void> => {
      do {
        this.again = false;
        if (!this.changed && ![...this.threads.values()].some((t) => t.running)) continue;
        this.changed = false;
        try {
          await this.refresh();
          await file.write(this.savedThreads());
          this.saveError = "";
        } catch (e) {
          // The threads stay usable in memory meanwhile.
          this.changed = true;
          const error = safeErrorMessage(e);
          if (!this.saveError) console.error(`[magpie-insights] cannot save the AI chats: ${error}`);
          this.saveError = error;
          this.flushIn(SAVE_RETRY_MS);
        }
      } while (this.again);
    };
    this.writing = run().finally(() => {
      this.writing = null;
    });
    return this.writing;
  }

  /** The threads as the file is to hold them, the longest unchanged first. */
  private savedThreads(): SavedThread[] {
    return [...this.threads.values()]
      .filter((t) => t.items.length > 0 || t.running)
      .sort((a, b) => a.updatedAt - b.updatedAt)
      .slice(-this.max)
      .map(savedThreadOf);
  }

  /** What is wrong with the file the chats are kept in, for the page to say; null while nothing is. */
  fault(): AiStorageFault | null {
    const setAside = this.file?.setAside;
    if (!this.saveError && !setAside) return null;
    return { ...(this.saveError ? { unsaved: this.saveError } : {}), ...(setAside ? { setAside } : {}) };
  }

  get(id: unknown): AiThread | null {
    return this.threads.get(safeThreadId(id)) || null;
  }

  /**
   * Stops every running turn and resolves true once none runs; false while a card executes, which no stop cuts off. A
   * deleted thread's card executes on as well.
   */
  async stopTurns(): Promise<boolean> {
    for (;;) {
      const threads = [...this.threads.values(), ...[...this.deleted.values()].map((d) => d.thread)];
      if (threads.some(runsCard)) return false;
      const running = threads.filter((t) => t.running);
      if (!running.length) return true;
      const ended = running.map(turnEnded);
      running.forEach(stopTurn);
      await Promise.all(ended);
    }
  }

  /**
   * Takes a thread out of every list and the file at once and stops its turn; restore() brings it back within
   * restoreMs, after which its images go.
   */
  remove(id: unknown): boolean {
    const t = this.get(id);
    if (!t) return false;
    stopTurn(t);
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
      thinkingText: "",
      streamingText: "",
      error: "",
      messages: [],
      fit: {},
      pendingSystemNotes: [],
      items: [],
      actions: new Map(),
      wait: null,
      held: [],
      ac: null,
      listeners: new Set(),
    };
    this.threads.set(id, t);
    this.known.add(id);
    this.evict(id);
    return t;
  }

  /** Drops the threads past `max`, the longest unchanged first, but none that runs nor the one just created. */
  private evict(created = ""): void {
    while (this.threads.size > this.max) {
      let victim: AiThread | null = null;
      for (const cand of this.threads.values()) {
        if (cand.id === created || cand.running) continue;
        if (!victim || cand.updatedAt < victim.updatedAt) victim = cand;
      }
      if (!victim) break;
      // Its images stay for another instance that may hold it; once the file drops it, they go as a thread's that no
      // instance uses (keepImagesWithin, AiImages.sweep).
      this.threads.delete(victim.id);
    }
  }

  emit<K extends AiEventName>(thread: AiThread, event: K, data: AiEvents[K]): void {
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
      thinkingText: t.thinkingText,
      streamingText: t.streamingText,
      error: shown(t.error),
      items: this.showDashboard ? t.items.map((x) => this.shown(x)) : t.items,
      held: t.held.map((m) => userItem(m)),
      updatedAt: t.updatedAt,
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

  /** The title of the chat whose requests name `session`; "" of any other session. */
  titleOf(session: string): string {
    const th = [...this.threads.values()].find((x) => chatSession(x.id) === session);
    return th ? shown(th.title) : "";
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
