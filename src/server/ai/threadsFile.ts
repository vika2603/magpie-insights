// The file an AiStore keeps its threads in, and a thread's form in it: what a restart cut off is settled as the thread is
// loaded.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { msg } from "../../shared/i18n.ts";
import { isRecord } from "../../shared/json.ts";
import type { AiItem, AiModelFit, FilterState } from "../../shared/types.ts";
import type { ChatMessage } from "../magpie.ts";
import type { ActionStep } from "../tools/steps.ts";
import { errorCode } from "../util.ts";
import { HISTORY_CAP, MAX_MESSAGES, pushUserMessage, trimMessages } from "./history.ts";
import { clock, userItem } from "./messages.ts";
import { BROKE_OFF } from "./notices.ts";
import type { AiAction, AiThread } from "./store.ts";

/** Items kept per thread when saved to disk. */
const MAX_SAVED_ITEMS = 200;

/**
 * An action as the threads file keeps it. Actions planned before `steps` existed name their magpie CLI
 * commands in `cliArgs` (one command) or `cliCommands` (all of them), and become CLI steps when loaded.
 */
type SavedAction = Omit<AiAction, "steps"> & { steps?: ActionStep[]; cliArgs?: string[]; cliCommands?: string[][] };

function actionOf({ cliArgs, cliCommands, steps, ...action }: SavedAction): AiAction {
  if (steps?.length) return { ...action, steps };
  if (cliCommands?.length) return { ...action, steps: cliCommands.map((cli) => ({ cli })) };
  return { ...action, steps: cliArgs ? [{ cli: cliArgs }] : [] };
}

/** A thread as the file holds it. */
export interface SavedThread {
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
export const NEW_TITLE = msg("New chat");
/** The title of a thread whose first message is images only. */
export const IMAGE_TITLE = msg("Image");
export const INTERRUPTED = msg(
  "The service restarted and interrupted this reply. You can send a follow-up to continue.",
);
// A follow-up would decline the open card, so the thread goes on through the card instead.
export const INTERRUPTED_WAIT = msg(
  "The service restarted while this reply waited for your decision. Confirm or cancel the open card to continue.",
);

/** The fits of a saved thread that hold a ratio and a budget. */
function fitsOf(saved: unknown): Record<string, AiModelFit> {
  const fit: Record<string, AiModelFit> = {};
  if (!saved || typeof saved !== "object") return fit;
  for (const [model, f] of Object.entries(saved as Record<string, Partial<AiModelFit>>))
    if (Number(f?.ratio) > 0 && Number(f?.budget) > 0)
      fit[model] = { ratio: Number(f.ratio), budget: Number(f.budget) };
  return fit;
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
    for (const x of items)
      if (x.role === "action" && x.actionId === action.actionId) {
        x.status = action.status;
        delete x.live;
      }
    if (action.status === "pending") continue;
    const result = messages.findLast(
      (m) => m.role === "tool" && m.tool_call_id && m.tool_call_id === action.toolCallId,
    );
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

/** The thread the file holds as `saved`, for a service that starts: its turn is over, and so are the actions it ran. */
export function threadOf(saved: SavedThread, id: string): AiThread {
  const actions = new Map<string, AiAction>();
  for (const a of saved.actions || []) if (a?.actionId) actions.set(a.actionId, actionOf(a));
  const items = Array.isArray(saved.items) ? saved.items : [];
  const messages = trimMessages(Array.isArray(saved.messages) ? saved.messages : [], MAX_MESSAGES, HISTORY_CAP);
  settleCutOff(actions, items, messages);
  const open = [...actions.values()].some((a) => a.status === "pending" && !a.undoOf);
  return {
    id,
    title: saved.title || NEW_TITLE,
    model: saved.model || "",
    effort: typeof saved.effort === "string" ? saved.effort : "",
    scope: saved.scope || null,
    scopeLabel: saved.scopeLabel || "",
    createdAt: Number(saved.createdAt) || Date.now(),
    updatedAt: Number(saved.updatedAt) || Date.now(),
    running: false,
    statusText: "",
    thinkingText: "",
    streamingText: "",
    // A thread saved while running was cut off by a restart.
    error: saved.running ? saved.error || (open ? INTERRUPTED_WAIT : INTERRUPTED) : saved.error || "",
    messages,
    fit: fitsOf(saved.fit),
    pendingSystemNotes: [],
    items,
    actions,
    wait: null,
    held: [],
    ac: null,
    listeners: new Set(),
  };
}

/**
 * What a running turn has shown or been told and its thread's items and history do not hold yet: the reply as far as it
 * came, the outcomes of cards it does not wait for, and the messages it has not taken in. A service that stops now
 * leaves them to the next one.
 */
function unsettled(t: AiThread): { items: AiItem[]; messages: ChatMessage[] } {
  const items: AiItem[] = [];
  const messages: ChatMessage[] = [];
  if (t.streamingText.trim()) {
    items.push({ role: "assistant", text: t.streamingText, model: t.model, at: clock() });
    messages.push({ role: "assistant", content: t.streamingText }, { role: "user", content: BROKE_OFF });
  }
  for (const note of t.pendingSystemNotes) messages.push({ role: "user", content: note });
  for (const m of t.held) {
    items.push(userItem(m));
    pushUserMessage({ messages }, m);
  }
  return { items, messages };
}

/** A thread's cards as they are saved: one that is reading magpie's values again before it runs is still pending. */
function savedCards(t: AiThread, shown: readonly AiItem[]): Pick<SavedThread, "items" | "actions"> {
  const checking = new Set([...t.actions.values()].filter((a) => a.rechecking).map((a) => a.actionId));
  const actions = [...t.actions.values()].map(({ rechecking: _, ...a }) =>
    checking.has(a.actionId) ? { ...a, status: "pending" as const } : a,
  );
  const items = shown
    .slice(-MAX_SAVED_ITEMS)
    .map((x) => (x.role === "action" && checking.has(x.actionId) ? { ...x, status: "pending" as const } : x));
  return { items, actions };
}

/** A thread as it is saved, its history within the largest any model's next turn may carry. */
export function savedThreadOf(t: AiThread): SavedThread {
  const rest = unsettled(t);
  return {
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
    messages: trimMessages([...t.messages, ...rest.messages], MAX_MESSAGES, HISTORY_CAP),
    fit: t.fit,
    ...savedCards(t, [...t.items, ...rest.items]),
  };
}

/** How long a file set aside is kept: it holds conversations the user may since have deleted from the list. */
const SET_ASIDE_KEEP_MS = 30 * 24 * 3600_000;

const isListOfRecords = (v: unknown): boolean => v === undefined || (Array.isArray(v) && v.every(isRecord));

/** The threads in the file's text; null when it does not parse, or holds something else in their place. */
function threadsIn(text: string): SavedThread[] | null {
  try {
    const { threads = [] } = JSON.parse(text) as { threads?: Record<string, unknown>[] };
    const whole =
      isListOfRecords(threads) && threads.every((s) => [s.items, s.messages, s.actions].every(isListOfRecords));
    return whole ? threads : null;
  } catch {
    return null;
  }
}

let tmpSeq = 0;

/**
 * The threads file. A write replaces it whole, through a temporary file that takes its place. One that does not parse
 * is set aside under another name first, as writing over it would destroy what can still be recovered from it; one
 * that cannot be read is not written over at all.
 */
export class ThreadsFile {
  private readonly path: string;
  private readonly asidePrefix: string;
  /** The file's text as last read or written here; the same text is not written again. */
  private text = "";
  /** Where a file that did not parse was set aside since the service started; empty while none was. */
  setAside = "";

  constructor(file: string) {
    this.path = file;
    this.asidePrefix = `${file.replace(/\.json$/, "")}.damaged-`;
  }

  /** The threads in the file as the service starts, none without a file; null when it cannot be read or parsed. */
  load(): SavedThread[] | null {
    try {
      return this.take(fs.readFileSync(this.path, "utf8"));
    } catch (e) {
      return errorCode(e) === "ENOENT" ? [] : null;
    }
  }

  /** The threads in the file now, which stays as it is; null when it cannot be read or parsed. */
  async read(): Promise<SavedThread[] | null> {
    try {
      return threadsIn(await fsp.readFile(this.path, "utf8"));
    } catch (e) {
      return errorCode(e) === "ENOENT" ? [] : null;
    }
  }

  /** The file's threads when another service wrote it since it was last read or written here, else null. */
  async changed(): Promise<SavedThread[] | null> {
    let text = "";
    try {
      text = await fsp.readFile(this.path, "utf8");
    } catch (e) {
      if (errorCode(e) !== "ENOENT") throw e;
      this.text = "";
    }
    return text === this.text ? null : this.take(text);
  }

  /** The threads in a text just read from the file; null when it does not parse, and the file is then set aside. */
  private take(text: string): SavedThread[] | null {
    const threads = threadsIn(text);
    this.text = threads ? text : "";
    if (threads) return threads;
    const to = `${this.asidePrefix}${Date.now()}.json`;
    fs.renameSync(this.path, to);
    this.setAside = to;
    console.error(`[magpie-insights] the file of the AI chats does not parse; it was set aside as ${to}`);
    return null;
  }

  async write(threads: readonly SavedThread[]): Promise<void> {
    const text = JSON.stringify({ version: 1, threads });
    if (text === this.text) return;
    const tmp = `${this.path}.${process.pid}.${++tmpSeq}.tmp`;
    try {
      await fsp.mkdir(path.dirname(this.path), { recursive: true, mode: 0o700 });
      await fsp.writeFile(tmp, text, { mode: 0o600 });
      await fsp.rename(tmp, this.path);
    } catch (e) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      throw e;
    }
    this.text = text;
  }

  /** Whether a file set aside, by this start or an earlier one, is kept. Those past SET_ASIDE_KEEP_MS are removed. */
  keepsSetAside(now = Date.now()): boolean {
    const dir = path.dirname(this.path);
    const prefix = path.basename(this.asidePrefix);
    let kept = false;
    for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
      if (!name.startsWith(prefix)) continue;
      const age = now - Number.parseInt(name.slice(prefix.length), 10);
      if (age > SET_ASIDE_KEEP_MS) fs.rmSync(path.join(dir, name), { force: true });
      else kept = true;
    }
    return kept;
  }
}
