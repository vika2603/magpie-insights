import type { AiQuickPrompt, AiStorageFault, AiThreadView, ChangeTraffic, ViewLink } from "../shared/types";
import type { DraftStore } from "./aiDraft";
import type { PendingImage } from "./aiImages";
import type { LiveStream } from "./aiLive";

export type { AiActionItem, AiToolItem } from "../shared/types";

/** A conversation as the page shows it: the service's view of it, or one whose first message is still on its way. */
export type AiThread = Pick<AiThreadView, "id" | "items"> & Partial<AiThreadView>;

/** The composer's context meter: tokens of the chat's history, its budget, and whether it compacts on its own. */
export interface AiContextMeter {
  tokens: number;
  budget: number;
  auto: boolean;
  /** The figures are scaled to the gateway's count of the chat's last request, not rough. */
  counted: boolean;
}

export interface AiBridgeSnapshot {
  active: boolean;
  thread: AiThread | null;
  running: boolean;
  model: string;
  modelsError: string;
  scopeLabel: string;
  quickPrompts: readonly AiQuickPrompt[];
  packetText: string;
  /** The running turn's reply and status line, which only the views that show them subscribe to. */
  live: LiveStream;
  /** The message being written, which only the composer subscribes to. */
  draft: DraftStore;
  busyActionId: string;
  scrollForceSeq: number;
  /** Images can be sent from this page: it reaches the service by fetch, not by page loads only. */
  canAttach: boolean;
  /** The model in use reads images, as magpie's model list says. */
  readsImages: boolean;
  /** A configured model that reads images, to offer when the one in use does not; "" when there is none. */
  imageModel: string;
  /** The reasoning effort the next message asks for; empty for the model's default. */
  effort: string;
  /** The reasoning efforts the model in use takes, as magpie lists them; empty when it names none. */
  levels: string[];
  /** The chat's history against its budget; null before the chat has one. */
  context: AiContextMeter | null;
  /** What is wrong with the file the service keeps the chats in; null while nothing is. */
  storage: AiStorageFault | null;
}

export interface AiBridgeActions {
  /** Sends a message with its images; the running turn takes it in, if one runs. Resolves false when it was not sent. */
  send: (text: string, images?: readonly PendingImage[]) => Promise<boolean>;
  switchModel: (model: string) => void;
  stop: () => void;
  /** Goes on where a stop or a failure ended the last turn. */
  resume: () => void;
  /** `typed`: the secrets the user typed on a card that asks for them, a line each. */
  approveAction: (actionId: string, approve: boolean, typed?: string) => void;
  batchAction: (approve: boolean) => void;
  /** Plans the inverse of a done action as a new card to confirm. */
  undoAction: (actionId: string) => void;
  /** Copies the key a card issued, while the service holds it. */
  copyKey: (actionId: string, btn: HTMLElement) => void;
  /** What the traffic a done card changed came to since; null where there is nothing to compare. */
  actionTraffic: (actionId: string) => Promise<ChangeTraffic | null>;
  verifyAction: (title: string) => void;
  /** Opens the view that shows what a lookup or a dashboard's panel read. */
  openView: (link: ViewLink) => void;
  /** Asks the AI whether an action a restart interrupted took effect. */
  checkAction: (title: string) => void;
  copyText: (text: string, btn: HTMLElement | null, what: string) => void;
  closePacket: () => void;
  clearScope: () => void;
  openModelPicker: (btn: HTMLElement) => void;
  openEffortPicker: (btn: HTMLElement) => void;
  openContextMenu: (btn: HTMLElement) => void;
  /** Compacts the shown thread's history now: the model summarises its earlier conversation. */
  compact: () => void;
}
