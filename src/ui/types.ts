export type ConfigSource = "file" | "plugin-options" | "none";

export interface SettingsConfig {
  url: string;
  aiModel: string;
  hasKey: boolean;
  keyMasked: string;
  source: {
    url: ConfigSource;
    key: ConfigSource;
    aiModel: ConfigSource;
  };
  configPath: string;
}

export interface SettingsFetchResponse {
  config: SettingsConfig;
  models: string[];
  localAddr: string;
  canWrite: boolean;
}

export interface TestChecks {
  reachable: boolean;
  adminOk: boolean;
  modelCount: number;
  target: string;
  error: string;
  adminError: string;
}

export interface SettingsTestResponse {
  ok: boolean;
  checks?: TestChecks;
  error?: string;
}

export interface SettingsSaveResponse {
  ok: boolean;
  config?: SettingsConfig;
  hasAdmin?: boolean;
  source?: string;
  canWrite?: boolean;
  models?: string[];
  error?: string;
}

export interface PluginState {
  view: string;
  source: string;
  hasAdmin: boolean;
  token?: string;
  settings?: SettingsConfig;
}

export type AiVisualKind = "kpis" | "bar" | "donut" | "trend" | "progress";
export type AiVisualTone = "default" | "ok" | "warn" | "danger";

export interface AiVisualDataPoint {
  label: string;
  value?: number | null;
  pct?: number | null;
  elapsedPct?: number | null;
  valueText?: string;
  sub?: string;
  tone?: AiVisualTone;
}

export interface AiVisualItem {
  role: "visual";
  kind: AiVisualKind;
  title: string;
  subtitle?: string;
  unit?: string;
  items: AiVisualDataPoint[];
}

export interface AiUserItem {
  role: "user";
  text: string;
  at?: string;
}

export interface AiToolItem {
  role: "tool";
  name?: string;
  label: string;
  summary: string;
  ms: number;
  args?: Record<string, unknown>;
  detail?: string;
}

export interface AiActionItem {
  role: "action";
  actionId: string;
  title: string;
  reason?: string;
  commandPreview: string;
  status: "pending" | "done" | "failed" | "canceled";
  output?: string;
  error?: string;
}

export interface AiAssistantItem {
  role: "assistant";
  text: string;
  model?: string;
  ms?: number;
  at?: string;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
  };
}

export type AiThreadItem = AiUserItem | AiToolItem | AiVisualItem | AiActionItem | AiAssistantItem;

export interface AiThread {
  id: string;
  title?: string;
  model?: string;
  running?: boolean;
  statusText?: string;
  streamingText?: string;
  error?: string;
  items: AiThreadItem[];
}

export interface AiQuickPrompt {
  id: string;
  title: string;
  desc: string;
  prompt: string;
}

export interface AiBridgeSnapshot {
  active: boolean;
  thread: AiThread | null;
  running: boolean;
  model: string;
  modelsError: string;
  scopeLabel: string;
  quickPrompts: AiQuickPrompt[];
  packetText: string;
  streamText: string;
  statusText: string;
  busyActionId: string;
  scrollForceSeq: number;
}

export interface AiBridgeActions {
  send: (text: string) => void;
  stop: () => void;
  approveAction: (actionId: string, approve: boolean) => void;
  batchAction: (approve: boolean) => void;
  verifyAction: (title: string) => void;
  copyText: (text: string, btn: HTMLElement | null, what: string) => void;
  closePacket: () => void;
  clearScope: () => void;
  openModelPicker: (btn: HTMLElement) => void;
}

export interface MagpieAiHost {
  sync: (snapshot: AiBridgeSnapshot, actions: AiBridgeActions) => void;
}

declare global {
  interface Window {
    __openSettings?: () => void;
    __magpieRefreshAfterSettings?: (resp: SettingsSaveResponse) => void;
    __magpieAi?: MagpieAiHost;
  }
}
