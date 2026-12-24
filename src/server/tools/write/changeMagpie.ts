// The change_magpie tool: a change no other tool plans, as one magpie command or one call of its management API that
// runs exactly as written. Insights knows only that it is on its lists (commands.ts, adminCalls.ts), not what it does to
// traffic, so the card shows the command itself, what magpie has now and magpie's own help on it, and is always high
// risk: "Confirm all" leaves it out.
import { msg, t } from "../../../shared/i18n.ts";
import type { ActionChange, ActionSubjectKind } from "../../../shared/types.ts";
import { checkCall, objectOf, rowsOf } from "../adminCalls.ts";
import { readKeys } from "../change.ts";
import { fmtCmd, runMagpieCli } from "../cli.ts";
import { mayPlan, onlyReads, plannedBy } from "../commands.ts";
import { commandWords, cutMiddle, helpFor, LEFT_TO_USER, NO_CLI } from "../readCli.ts";
import { stepPreview } from "../steps.ts";
import type { ChangeDraft, PlannedSteps, ToolArgs, WritePlanContext, WriteToolSpec } from "../types.ts";
import { toolSchema } from "../types.ts";

const CALL_NEEDS_ADMIN_KEY =
  "A call goes through magpie's management API, which needs an admin key: ask the user to set one in Insights' settings. If a magpie command makes the same change, plan that command instead.";

/** Characters of magpie's output and help a card carries. */
const NOW_CHARS = 1500;
const HELP_CHARS = 4000;

/** What every such card says beside the command. */
const unknownEffect = (): Pick<ChangeDraft, "effect" | "risk" | "noUndo"> => ({
  effect: t("Insights runs this as it is and can't say what it does to your traffic. Read it before you confirm."),
  risk: "high",
  noUndo: t("Insights doesn't know the way back. Ask the assistant to set the earlier value again."),
});

/** What a command is about, by how it starts: the kind of thing, and which of its words names it. */
const ABOUT: readonly (readonly [start: string, kind: ActionSubjectKind, at: number])[] = [
  ["provider", "provider", 2],
  ["gateway-key", "key", 2],
  ["group set", "routingGroup", 2],
  ["group rule", "routingGroup", 3],
  ["model wire", "model", 2],
  ["model id", "model", 2],
  ["model api", "model", 2],
  ["model tier", "model", 2],
  ["accounts project", "account", 3],
  ["settings", "setting", 2],
  ["plugin autoupdate", "plugin", 2],
  ["plugin use", "plugin", 2],
  ["plugin builtin", "plugin", 3],
  ["visible", "agent", 1],
];

async function subjectOf(words: readonly string[], ctx: WritePlanContext): Promise<ActionChange["subject"]> {
  const about = ABOUT.find(([start]) => `${words.join(" ")} `.startsWith(`${start} `));
  if (!about) return { kind: "magpie", name: words.slice(0, 2).join(" ") };
  const [, kind, at] = about;
  // A key is told apart by its name; the command has only its id.
  const key = kind === "key" ? (await readKeys(ctx))?.find((k) => k.id === words[at]) : undefined;
  return { kind, name: key?.name ?? words[at] };
}

async function planCommand(args: ToolArgs, ctx: WritePlanContext): Promise<PlannedSteps> {
  const { cli, bin = "" } = ctx;
  if (!cli) throw new Error(NO_CLI);
  const words = commandWords(args.command, "command");
  const command = fmtCmd(words);
  if (onlyReads(words)) throw new Error(`${command} only reads: run it with run_magpie.`);
  const tool = plannedBy(words);
  if (tool)
    throw new Error(`${tool} plans this change, with the values before and after on its card. Call it instead.`);
  if (!mayPlan(words)) throw new Error(LEFT_TO_USER);

  const check = args.check === undefined ? null : commandWords(args.check, "check");
  if (check && !onlyReads(check)) throw new Error(`check must be a command that only reads; ${fmtCmd(check)} is not.`);
  const [subject, help, now] = await Promise.all([
    subjectOf(words, ctx),
    helpFor(words.slice(0, 2), bin),
    check ? runMagpieCli(check, { bin }) : null,
  ]);
  if (check && !now?.ok) throw new Error(`${fmtCmd(check)} failed, so nothing was planned: ${now?.stderr}`);
  return {
    title: t("Run {command}", { command }),
    steps: [{ cli: words }, ...(check ? [{ cli: check }] : [])],
    change: {
      subject,
      rows: [],
      ...unknownEffect(),
      raw: {
        command,
        ...(check && now ? { now: { command: fmtCmd(check), output: cutMiddle(now.stdout, NOW_CHARS) } } : {}),
        ...(help ? { help: cutMiddle(help, HELP_CHARS) } : {}),
      },
    },
  };
}

async function planCall(args: ToolArgs, { magpie }: WritePlanContext): Promise<PlannedSteps> {
  if (!magpie.hasAdmin) throw new Error(CALL_NEEDS_ADMIN_KEY);
  const call = String(args.call);
  const fields = checkCall(call, args.body);
  const body = args.body as Record<string, unknown>;
  const { kind, name, record } = await objectOf(magpie, call, body);
  const step = { call, body };
  return {
    title: t("Call {call} on {name}", { call, name }),
    steps: [step],
    change: {
      subject: { kind, name },
      ...rowsOf(fields, body, record),
      ...unknownEffect(),
      raw: { command: stepPreview(step) },
    },
  };
}

export const changeMagpie: WriteToolSpec = {
  name: "change_magpie",
  kind: "write",
  label: msg("Change magpie with a command of its own"),
  schema: toolSchema(
    "change_magpie",
    "Change something in magpie that no other tool changes, such as a gateway key's name, model aliases, MCP servers or service tier, turning a key off, a provider's queue, budget, stickiness or one of its keys, a group's rules or classifier, which models an agent is shown, profiles, web search services, library switches or an operational setting: one magpie command (command) or one call of its management API (call and body). Use the tool made for the change when there is one: its card says in plain words what changes. Before a command, read its help with run_magpie; before a call, read_guide management-api. The user sees the command itself on a high-risk card and confirms each one by itself, so say in reason what it changes, from what to what. After submission, it waits for the user to confirm before running.",
    {
      type: "object",
      properties: {
        command: {
          type: "array",
          items: { type: "string" },
          description:
            'The words after "magpie", one item each, with no shell quoting: ["provider", "queue", "codex", "20"]',
        },
        check: {
          type: "array",
          items: { type: "string" },
          description:
            'With command: the command that only reads and shows what it changes, such as ["provider", "queue", "codex"]. The card shows its output, and it runs again after the change. Leave it out only when there is none.',
        },
        call: {
          type: "string",
          description: "Instead of command: a call read_guide management-api lists, such as gateway-keys/off-key",
        },
        body: { type: "object", description: "With call: its fields, exactly as the guide names them" },
        reason: { type: "string", description: "What this changes, from what to what, and why, in plain words" },
      },
      required: ["reason"],
    },
  ),
  async plan(args, ctx) {
    if ((args.command === undefined) === (args.call === undefined))
      throw new Error("Give either command or call with body, not both.");
    return args.call === undefined ? planCommand(args, ctx) : planCall(args, ctx);
  },
};
