// The AI assistant's threads: in memory, at most `max`, least recently updated evicted first, and
// optionally saved to a 0600 file so they survive a restart. A turn (turn.ts) writes to its thread and
// pushes each step to the thread's listeners, which the SSE endpoint and the streamed HTML page both
// consume.
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { localeTag, msg, t } from "../../shared/i18n.ts";
import type {
  AiActionStatus,
  AiEventName,
  AiItem,
  AiThreadSummary,
  AiThreadView,
  FilterState,
} from "../../shared/types.ts";
import type { ChatMessage } from "../magpie.ts";
import type { PendingActionPlan } from "../tools/index.ts";
import type { ActionStep } from "../tools/steps.ts";

/** Messages kept in a thread's model history; trimming always starts at a user message. */
const MAX_MESSAGES = 40;
/** Items kept per thread when saved to disk. */
const MAX_SAVED_ITEMS = 80;

/** A planned write action. `running` while its commands execute, so a second confirmation is a no-op. */
export type AiAction = Omit<PendingActionPlan, "status"> & { status: AiActionStatus | "running" };

export type AiListener = (event: AiEventName, data: unknown) => void;

export interface AiThread {
  id: string;
  title: string;
  model: string;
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
  /** Results of actions confirmed during a turn; added to `messages` once the turn ends. */
  pendingSystemNotes: string[];
  /** What the page shows. */
  items: AiItem[];
  actions: Map<string, AiAction>;
  /** Abort controller of the running turn; a turn whose controller was replaced stops writing. */
  ac: AbortController | null;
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
  scope?: FilterState | null;
  scopeLabel?: string;
  createdAt?: number;
  updatedAt?: number;
  running?: boolean;
  error?: string;
  messages?: ChatMessage[];
  items?: AiItem[];
  actions?: SavedAction[];
}

// Kept untranslated on the thread, which is saved and loaded at startup outside any request, and
// translated when the thread is sent to the page.
const NEW_TITLE = msg("New chat");
const INTERRUPTED = msg("The service restarted and interrupted this reply. You can send a follow-up to continue.");
const shown = (text: string): string => (text === NEW_TITLE || text === INTERRUPTED ? t(text) : text);

/** Thread ids are 8 hex digits (see `AiStore.create`); anything else from a request is ignored. */
export function safeThreadId(v: unknown): string {
  const s = String(v ?? "").trim();
  return /^[0-9a-f]{8}$/.test(s) ? s : "";
}

/**
 * Trims history to `max` messages, keeping the leading system message and starting at a user
 * message so an assistant tool_calls message is never separated from its tool results.
 */
export function trimMessages<T extends { role: string }>(messages: T[], max = MAX_MESSAGES): T[] {
  if (!Array.isArray(messages)) return [];
  if (messages.length <= max) return messages;
  const hasSys = messages[0]?.role === "system";
  const head = hasSys ? [messages[0]] : [];
  const body = hasSys ? messages.slice(1) : messages;
  const keep = Math.max(1, max - head.length);
  if (body.length <= keep) return [...head, ...body];
  let idx = body.length - keep;
  while (idx < body.length && body[idx]?.role !== "user") idx++;
  if (idx >= body.length) {
    idx = body.length - keep;
    while (idx > 0 && body[idx]?.role !== "user") idx--;
  }
  return [...head, ...body.slice(idx)];
}

let tmpSeq = 0;

/** Threads in memory, at most `max`, least recently updated evicted first; optionally saved to a 0600 file. */
export class AiStore {
  max: number;
  filePath: string | null;
  threads = new Map<string, AiThread>();
  private saveTimer: NodeJS.Timeout | null = null;
  /** The file's content as last read or written; the same content is not written again. */
  private written = "";
  /** The running write; a save asked for meanwhile sets `again` and is written after it. */
  private writing: Promise<void> | null = null;
  private again = false;

  constructor(max = 20, filePath: string | null = null) {
    this.max = max;
    this.filePath = filePath;
    if (filePath) this.load();
  }

  load(): void {
    try {
      if (!this.filePath || !fs.existsSync(this.filePath)) return;
      const text = fs.readFileSync(this.filePath, "utf8");
      this.written = text;
      const raw = JSON.parse(text) as { threads?: unknown };
      if (!Array.isArray(raw?.threads)) return;
      for (const s of raw.threads.slice(-this.max) as SavedThread[]) {
        if (!s?.id) continue;
        const actions = new Map<string, AiAction>();
        for (const a of s.actions || []) if (a?.actionId) actions.set(a.actionId, fromSaved(a));
        this.threads.set(s.id, {
          id: s.id,
          title: s.title || NEW_TITLE,
          model: s.model || "",
          scope: s.scope || null,
          scopeLabel: s.scopeLabel || "",
          createdAt: Number(s.createdAt) || Date.now(),
          updatedAt: Number(s.updatedAt) || Date.now(),
          running: false,
          statusText: "",
          streamingText: "",
          // A thread saved while running was cut off by a restart.
          error: s.running ? s.error || INTERRUPTED : s.error || "",
          messages: trimMessages(Array.isArray(s.messages) ? s.messages : []),
          pendingSystemNotes: [],
          items: Array.isArray(s.items) ? s.items : [],
          actions,
          ac: null,
          listeners: new Set(),
        });
      }
    } catch {
      /* a corrupt file starts over with no threads */
    }
  }

  /** Writes the threads to disk in the background, debounced by 300 ms unless `immediate`. */
  save(immediate = false): void {
    if (!this.filePath) return;
    if (immediate) {
      void this.flush();
      return;
    }
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => void this.flush(), 300);
    this.saveTimer.unref?.();
  }

  /**
   * Writes the threads now, unless the file already holds them, and resolves once they are on
   * disk. One write runs at a time; saves asked for during it are written once after it, with the
   * threads as they are then.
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
        const body = this.serializeAll();
        if (body === this.written) continue;
        // Each write has its own temporary file, so a store of the same file from before a settings
        // change cannot rename another's half-written one.
        const tmp = `${file}.${process.pid}.${++tmpSeq}.tmp`;
        try {
          await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
          await fsp.writeFile(tmp, body, { mode: 0o600 });
          await fsp.rename(tmp, file);
          this.written = body;
        } catch {
          // The threads stay usable in memory.
          await fsp.rm(tmp, { force: true }).catch(() => {});
        }
      } while (this.again);
    };
    this.writing = run().finally(() => {
      this.writing = null;
    });
    return this.writing;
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
          scope: t.scope,
          scopeLabel: t.scopeLabel,
          createdAt: t.createdAt,
          updatedAt: t.updatedAt,
          running: t.running,
          error: t.error,
          messages: trimMessages(t.messages),
          items: t.items.slice(-MAX_SAVED_ITEMS),
          actions: [...t.actions.values()],
        }),
      );
    return JSON.stringify({ version: 1, threads: list });
  }

  get(id: unknown): AiThread | null {
    return this.threads.get(safeThreadId(id)) || null;
  }

  remove(id: unknown): boolean {
    const t = this.get(id);
    if (!t) return false;
    if (t.running) t.ac?.abort();
    this.threads.delete(t.id);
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
      scope,
      scopeLabel,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      running: false,
      statusText: "",
      streamingText: "",
      error: "",
      messages: [],
      pendingSystemNotes: [],
      items: [],
      actions: new Map(),
      ac: null,
      listeners: new Set(),
    };
    this.threads.set(id, t);
    while (this.threads.size > this.max) {
      let victim: AiThread | null = null;
      for (const cand of this.threads.values()) {
        if (cand.id === id || cand.running) continue;
        if (!victim || cand.updatedAt < victim.updatedAt) victim = cand;
      }
      if (!victim) break;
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

  serialize(t: AiThread | null | undefined): AiThreadView | null {
    if (!t) return null;
    return {
      id: t.id,
      title: shown(t.title),
      model: t.model,
      scope: t.scope,
      scopeLabel: t.scopeLabel,
      running: t.running,
      statusText: t.statusText,
      streamingText: t.streamingText,
      error: shown(t.error),
      items: t.items,
      updatedAt: new Date(t.updatedAt).toLocaleTimeString(localeTag(), { hour12: false }),
    };
  }

  list(limit = 15): AiThreadSummary[] {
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
      }));
  }
}
