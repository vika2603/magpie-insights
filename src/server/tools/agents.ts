// The coding agents magpie sets up, by the id its commands take and the name its lists print.

/** The agents whose id is not their name in lower case without its spaces, as magpie 0.1.5959 has them. */
const IDS: Readonly<Record<string, string>> = {
  "Antigravity CLI": "agy",
  "JetBrains Air": "air",
  "Air (JetBrains IDEs)": "air-ide",
  "cc-haha": "cc-haha",
  "Claude Code": "claude",
  "Claude Desktop": "claude-desktop",
  "Claude Science": "claude-science",
  "Copilot CLI": "copilot",
  "GitHub Copilot": "copilot-app",
  "Copilot (JetBrains)": "copilot-jetbrains",
  "Craft Agents": "craft-agents",
  "Cursor CLI": "cursor",
  "Cursor Private Inference": "cursor-local",
  "DevEco Code": "deveco",
  "DS Bot": "ds-bot",
  "DeepSeek Harness": "dsh",
  "Gemini CLI": "gemini",
  "Grok Build": "grok",
  "Grok App": "grok-app",
  OpenHanako: "hanako",
  "Hermes Agent": "hermes",
  "Kimi Code": "kimi",
  "MiniMax Code": "minimax-code",
  "Mister Morph": "morph",
  "Muse Code": "muse",
  "Nowledge Mem": "nowledge-mem",
  "Open Code Review": "open-code-review",
  PenguinHarness: "penguin",
  "PI-Desktop": "pi-desktop",
  "Prime Agent": "prime-agent",
  "Qoder CN": "qoder-cn",
  "Qwen Code": "qwen",
  "Reasonix Studio": "reasonix",
  "Snow CLI": "snow",
  "Tuanjie Cowork": "tuanjie-cowork",
  "Mistral Vibe": "vibe",
  "VS Code Insiders": "vscode-insiders",
  "WorkBuddy AI": "workbuddy-ai",
  "Zoo Code": "zoo-code",
};

const plain = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/** The id magpie's commands take for the agent its lists call `name`. */
export const agentId = (name: string): string => IDS[name] ?? plain(name);

export interface AgentRow {
  id: string;
  /** Its name, as magpie lists it. */
  agent: string;
  /** Hidden on magpie's Agents page. */
  hidden?: true;
  /** Its model first, where it has one, then each other field after its label. */
  settings: string[];
  /** The file magpie writes them to. */
  config?: string;
}

/** The agent `asked` names, by its id or its name. */
export const findAgent = (agents: readonly AgentRow[], asked: string): AgentRow | undefined =>
  agents.find((a) => plain(a.id) === plain(asked)) ?? agents.find((a) => plain(a.agent) === plain(asked));

/** Labels that are not their field's name, which magpie's commands take. */
const LABELS: Readonly<Record<string, readonly string[]>> = {
  effort: ["thinking"],
  login: ["sign-in"],
  scope: ["applies to"],
  subagent: ["subagents", "subagent model"],
  advisor: ["advisor model"],
};

/** The value of an agent's `field` on its line; null when the line does not show it, "" when it is not set. */
export function settingOf({ settings }: AgentRow, field: string): string | null {
  const names = [field, ...(LABELS[field] ?? [])].map(plain);
  // The first is the model, with no label before it, or another field after its own.
  const cells = settings.map((s, i) => (i === 0 && !s.includes(" ") ? `model ${s}` : s));
  const cell = cells.find((s) => names.includes(plain(s.slice(0, s.lastIndexOf(" ")))));
  if (cell === undefined) return null;
  const value = cell.slice(cell.lastIndexOf(" ") + 1);
  return value === "—" ? "" : value;
}
