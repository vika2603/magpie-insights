// The change_magpie tool: what no other tool does, as any magpie command or one call of its management API that runs
// exactly as written once the user confirms it. Insights can't say what it does to traffic, so the card shows the command
// itself, what magpie has now and magpie's own help on it, and is always high risk: "Confirm all" leaves it out.
import { msg, t } from "../../../shared/i18n.ts";
import type { ActionAsk, ActionChange, ActionSubjectKind } from "../../../shared/types.ts";
import { checkCall, objectOf, rowsOf } from "../adminCalls.ts";
import { readKeys } from "../change.ts";
import { fmtCmd, runMagpieCli } from "../cli.ts";
import {
  asksFor,
  KEY_PLACES,
  mayRestart,
  neverEnds,
  onlyReads,
  plannedBy,
  printsSecret,
  riskySignIn,
  waitsForSignIn,
} from "../commands.ts";
import { commandWords, cutMiddle, helpFor, NEVER_ENDS, NO_CLI } from "../readCli.ts";
import { stepPreview } from "../steps.ts";
import type { ChangeDraft, PlannedSteps, ToolArgs, WritePlanContext, WriteToolSpec } from "../types.ts";
import { toolSchema } from "../types.ts";
import { listOf } from "./common.ts";

const CALL_NEEDS_ADMIN_KEY =
  "A call goes through magpie's management API, which needs an admin key: ask the user to set one in Insights' settings. If a magpie command makes the same change, plan that command instead.";

/** Characters of magpie's output and help a card carries. */
const NOW_CHARS = 1500;
const HELP_CHARS = 4000;
/** Long enough to sign in to an account in the browser the command opens, or to install a plugin. */
const COMMAND_MS = 5 * 60_000;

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
  ["accounts add", "account", 2],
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

const ASKS: readonly ActionAsk[] = ["key", "password", "passphrase"];

/** The secrets the model says a command asks for, one commands.ts doesn't know of. */
function askedFor(v: unknown): ReturnType<typeof asksFor> {
  const fields = listOf(v);
  if (!fields.length) return null;
  if (new Set(fields).size !== fields.length || !fields.every((x) => (ASKS as readonly string[]).includes(x)))
    throw new Error(`asks lists each of ${ASKS.join(", ")} at most once`);
  return { fields: fields as ActionAsk[], as: "stdin" };
}

async function planCommand(args: ToolArgs, ctx: WritePlanContext): Promise<PlannedSteps> {
  const { cli, bin = "" } = ctx;
  if (!cli) throw new Error(NO_CLI);
  const words = commandWords(args.command, "command");
  const command = fmtCmd(words);
  if (onlyReads(words)) throw new Error(`${command} only reads: run it with run_magpie.`);
  if (neverEnds(words)) throw new Error(NEVER_ENDS);
  const tool = plannedBy(words);
  if (tool && args.anyway !== true)
    throw new Error(
      `${tool} plans this change, with the values before and after on its card. Call it instead; if it cannot make this change, call change_magpie again with anyway: true.`,
    );

  const asks = asksFor(words) ?? askedFor(args.asks);
  if (!asks && words.some((w) => w === "-" || w === "key=-"))
    throw new Error(`- stands for a key only in these commands: ${KEY_PLACES}.`);

  const vendor = riskySignIn(words);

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
    steps: [
      {
        cli: words,
        timeoutMs: COMMAND_MS,
        ...(asks ? { asks: asks.as } : {}),
        ...(vendor ? { answer: "y" } : {}),
        ...(waitsForSignIn(words) ? { live: true } : {}),
        ...(printsSecret(words) ? { secret: true } : {}),
      },
      ...(check ? [{ cli: check }] : []),
    ],
    change: {
      subject,
      rows: [],
      ...unknownEffect(),
      ...(asks ? { asks: asks.fields } : {}),
      ...(vendor
        ? {
            notes: [
              {
                text: t(
                  "{vendor} may suspend an account it sees used from another agent. Confirming accepts that, so use one you can afford to lose.",
                  { vendor },
                ),
              },
            ],
          }
        : {}),
      ...(mayRestart(words) ? { endsTurn: {} } : {}),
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
  label: msg("Run a magpie command"),
  schema: toolSchema(
    "change_magpie",
    `Do anything else magpie can: any magpie command (command), or one call of its management API (call and body), for what no other tool does. Adding a provider or a subscription account, a key's name, aliases or deletion, a provider's queue, budget or keys, a group's rules, profiles, web search services, the library, plugins, any setting, backup, LAN sharing, the daemon: every command runs but those that never end. Use the tool made for the change when there is one: its card says in plain words what changes. Before a command, read its help with run_magpie; before a call, read_guide management-api. Where a command takes a key, write - in its place (${KEY_PLACES}); for it, and for the password and passphrase of backup, restore, webdav, s3, github and azure, the card asks the user. A command that prints a key shows it to the user alone, to copy from the card. The user sees the command itself on a high-risk card and confirms each one by itself, so say in reason what it changes, from what to what. After submission, it waits for the user to confirm before running.`,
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
        asks: {
          type: "array",
          items: { type: "string", enum: [...ASKS] },
          description:
            "With command: the secrets its help says it asks for, in that order, when no - or empty password=/passphrase= stands for them; the user types them on the card",
        },
        anyway: {
          type: "boolean",
          description: "With command: true when the tool made for this change cannot make it as the user wants",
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
