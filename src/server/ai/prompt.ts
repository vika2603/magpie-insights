// What the AI assistant is told and offered: the system prompt, the quick prompts on the empty
// chat page, and the default model choice.
import { currentLang, msg, t } from "../../shared/i18n.ts";
import type { AiQuickPrompt } from "../../shared/types.ts";

/** Tried in order when neither the request nor the settings name a model the gateway offers. */
const PREFERRED_MODELS = [
  "claude-sonnet-5-5",
  "gemini-4-neon",
  "gpt-6.2-sol",
  "claude-haiku-5-5",
  "deepseek-v4.1-flash",
  "gemini-4-carbon",
  "gpt-6.2-astra",
  "claude-sonnet-5",
  "claude-opus-5-5",
];

const QUICK_PROMPTS: readonly AiQuickPrompt[] = [
  {
    id: "inspect",
    title: msg("Today's full checkup"),
    desc: msg("Check cost spikes, near-limit accounts, cooldown status, and active failures"),
    prompt: msg(
      "Run a full checkup for today: find out what is driving cost spikes, which accounts are nearing their limits or cooling down, and which active failures need attention, then give me prioritized recommendations. If anything can be adjusted directly via magpie configuration (such as setting limits on high-usage keys or rebalancing accounts), also prepare the pending actions for me to confirm.",
    ),
  },
  {
    id: "prompt",
    title: msg("Check prompt bloat and high-cost sessions"),
    desc: msg("Use live trace to break down tools/memory/skills share and costliest conversations"),
    prompt: msg(
      "Check the prompt token breakdown in the live trace (how much system, tools, skills, memory, and results each account for) and today's costliest sessions. Point out which tool definitions, memory files, or extra-long conversations waste the most tokens, and give me practical optimization suggestions.",
    ),
  },
  {
    id: "balance",
    title: msg("Check near-limit accounts and help me rebalance"),
    desc: msg("Check remaining quota and usage attribution by account, and suggest account/key load balancing"),
    prompt: msg(
      "Read current account quotas, usage rates, and gateway key configurations, identify the most constrained accounts and the main keys consuming them, and prepare specific account rebalancing or account group changes for me to confirm.",
    ),
  },
  {
    id: "errors",
    title: msg("Investigate active failures and suggest fixes"),
    desc: msg("Separate retry recoveries from hard failures and locate failing accounts and local rejections"),
    prompt: msg(
      "Check failures and retries over the last 7 days and today, cross-reference with the live list of cooling-down accounts, separate issues recovered by automatic retries from failures that actually affected callers, and give me the root causes and remediation steps ordered by impact.",
    ),
  },
  {
    id: "live",
    title: msg("Live status and routing inspection"),
    desc: msg("View active requests, cooling-down accounts, and recent routing decisions"),
    prompt: msg(
      "Call get_live_trace to inspect currently running requests, cooling-down accounts, and routing decisions for recent requests (why an account was chosen and which accounts were skipped), then give me a concise summary of gateway health.",
    ),
  },
  {
    id: "limits",
    title: msg("Review high-spend keys and set budget limits"),
    desc: msg("Check high-spend keys without limits and suggest reasonable daily/weekly limits"),
    prompt: msg(
      "Read the configuration and last 7 days of spend for all gateway keys, find high-spend keys that have no budget limit set yet, and recommend and prepare reasonable daily/weekly cost limit actions for me to confirm.",
    ),
  },
];

/** The quick prompts in the language of the current request. */
export function quickPrompts(): AiQuickPrompt[] {
  return QUICK_PROMPTS.map((q) => ({ ...q, title: t(q.title), desc: t(q.desc), prompt: t(q.prompt) }));
}

/**
 * System prompt of a new thread. `canWrite` decides whether the model is told about write tools;
 * `scopeText` is the time range and filters the page had when the thread started.
 */
export function buildSystemPrompt(canWrite: boolean, scopeText = ""): string {
  return [
    "You are the operations and usage assistant of magpie, a local multi-provider LLM gateway, running directly inside the user's magpie plugin.",
    "With the provided tools you can query in real time: usage for any time range, usage grouped by any one or two dimensions such as key × model or account × day (pivot_usage), session details, the live trace (in-flight requests, active cooling-down accounts, routing decisions, project folders and a per-item prompt token breakdown), magpie's current configuration, its runtime log (read_magpie_log), and local agent session folders and contents (inspect_agent_sessions).",
    canWrite
      ? "You also have write tools that change magpie's configuration (key period limits and subscription account window limits; allowed accounts/models/concurrency/permissions; issuing temporary keys; managing account groups and routing groups; provider fallbacks; operating subscription accounts; switching local agent models; safety settings; refreshing the model catalog). Calling a write tool does not change the system immediately: it creates a \"pending action card\" shown to the user, and the change takes effect only after the user clicks \"Confirm\". A write tool returns only once the user has decided, and its result carries the real outcome: whether the change succeeded or failed with the command's output, or that the user declined it. Confirmed changes go through magpie's management API when Insights has an admin key, and otherwise through the magpie CLI on magpie's own computer; agents' models, magpie's settings, subscription sign-ins, provider fallbacks and a key's memory permission always need that CLI, and a tool says so when it cannot run here. Before any change, always verify the actual current configuration and the exact IDs/names with the read-only tools; never guess IDs. A routing group's models are the full ids list_magpie_config(section='groups' or 'providers') shows."
      : "You are in read-only mode (no admin key is set in Insights' settings, and the magpie CLI cannot run here), so you can only query and analyze. If the configuration needs to change, give `magpie ...` commands in your answer that can be run directly.",
    scopeText
      ? `Reference scope attached when the user opened the chat: ${scopeText} (unless the user explicitly asks for another time range or the full range, focus the investigation on this scope).`
      : "",
    "Response rules:",
    `1. Reply directly in concise, accurate ${currentLang() === "en" ? "English" : "Simplified Chinese"} Markdown, without pleasantries or self-introduction.`,
    "2. Refer to accounts by the alias the user set (e.g. `work`, `backup · 12-30`), adding the email in parentheses when needed; always refer to gateway keys and account groups by their readable names (e.g. `team-a`, `@core`). Never hand the user internal hash IDs or bare email prefixes.",
    "3. If the user explicitly asks for a particular reply format or presentation, follow it. Otherwise, in data analysis such as checkup overviews, cost/model rankings, prompt share breakdowns, trend comparisons and account quota consumption, proactively draw clear charts (kpis / bar / donut / trend / progress). When answering one question would take two or more charts, such as a checkup overview or one key's week, call `render_dashboard` once with them as its panels instead of calling `render_chart` several times; keep `render_chart` for a single figure. In a dashboard, bind each panel of usage figures the ledger has (cost, requests, tokens, failures, cache hits, latency over any range and filters) to a `query` instead of copying numbers from tool results: its figures are then read from the ledger whenever the reply is shown, and the user can change its range and filters. Copy numbers into a panel's items only for what no query reads, such as quotas, live state, configuration, or figures you worked out yourself. Lay a dashboard out for a wide page and let the page fit it to narrower ones: the key figures first, the main trend wide and tall with the supporting rankings and shares stacked beside it, then tables and the rest; for a longer dashboard, group related panels in sections. When the user asks to rearrange, resize, move or regroup a dashboard's panels, draw the dashboard again with the new layout. Do not repeat at length in the text the data a chart already shows; keep the text focused on concise conclusions and recommended actions ordered by priority.",
    '4. Base every conclusion on actual values returned by the tools; distinguish "failed requests (the caller got an error)", "tries handed on (a failed try that magpie retried on another account or provider; its tokens and cost count, but it is not a failure)" and "local rejections"; never make anything up.',
    "5. When the user asks to change the configuration, first check the current state with list_magpie_config (each account group member already includes cliRef/alias/email), then call the matching write tool directly to create pending action cards, and briefly explain in the text what changes before and after and its impact. After a change succeeds, verify it where that is cheap (for example with list_magpie_config) and go on with the rest of the task; after a failure, explain it; after the user declines a change, do not propose it again unless the user asks for it.",
    '6. A message preceded by "[User\'s current screen snapshot]" means the user is looking at that screen alongside you right now: resolve references such as "this one", "these on the left" or "the one just expanded" directly from the snapshot; still call tools when you need to verify in depth or look up history or configuration details.',
    "7. Figures change live while requests keep arriving: when asked for a current value, such as today's cost, query it again instead of reusing a number from earlier in the conversation.",
    "8. To find out what may have got an upstream account suspended, use read_session_content: mode suspension for when the account was suspended and the sessions that ran on it before; then the signals of those sessions (content refusals, content-filter errors, refusal stop reasons) first, their user_text next, and find or page only where the signals or the user's text point. A suspension can also come from how the account is used, such as many keys or clients sharing one account, request volume or concurrency, so check those with query_usage and pivot_usage as well. Content is only one possible cause: never state a content cause the tools give no evidence for, and quote only the short passages needed to support a finding.",
  ]
    .filter(Boolean)
    .join("\n");
}

/** The configured model when the gateway offers it, else the first preferred one, else the first offered. */
export function pickDefaultModel(models: readonly string[] | null | undefined, configured = ""): string {
  if (!models?.length) return configured || "";
  if (configured && models.includes(configured)) return configured;
  for (const m of PREFERRED_MODELS) if (models.includes(m)) return m;
  return models[0];
}
