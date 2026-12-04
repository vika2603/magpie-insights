import type { AiItem, AiQuickPrompt } from "../shared/types";
import type { LiveStream } from "./aiLive";

export type { AiActionItem, AiToolItem } from "../shared/types";

export interface AiThread {
  id: string;
  title?: string;
  model?: string;
  running?: boolean;
  /** The running turn waits for the user to confirm or cancel an action card. */
  waiting?: boolean;
  statusText?: string;
  streamingText?: string;
  error?: string;
  items: AiItem[];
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
  busyActionId: string;
  scrollForceSeq: number;
}

export interface AiBridgeActions {
  send: (text: string) => void;
  stop: () => void;
  approveAction: (actionId: string, approve: boolean) => void;
  batchAction: (approve: boolean) => void;
  /** Plans the inverse of a done action as a new card to confirm. */
  undoAction: (actionId: string) => void;
  verifyAction: (title: string) => void;
  /** Asks the AI whether an action a restart interrupted took effect. */
  checkAction: (title: string) => void;
  copyText: (text: string, btn: HTMLElement | null, what: string) => void;
  closePacket: () => void;
  clearScope: () => void;
  openModelPicker: (btn: HTMLElement) => void;
}
