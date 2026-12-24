// run_magpie: any magpie command that only reads, and the help of any command, for what no other tool covers. What only
// reads is decided by the list in commands.ts, never by the model.
import { msg, t } from "../../shared/i18n.ts";
import { maskKeys } from "../util.ts";
import { fmtCmd, runMagpieCli } from "./cli.ts";
import { helpIndex, helpOn, unpadded } from "./cliHelp.ts";
import { mayPlan, onlyReads, plannedBy } from "./commands.ts";
import type { ReadToolSpec, ToolContext, ToolError } from "./types.ts";
import { toolSchema } from "./types.ts";

const MAX_WORDS = 40;
/** Characters of output the model gets; more is cut in the middle, as a listing says what it is at its start and a
 * command its result at its end. */
const OUTPUT_CHARS = 10_000;

export const NO_CLI =
  "The magpie command line cannot run here: magpie is on another computer, or not installed on this one. Give the user the command to run there.";
/** For a command on neither list of commands.ts. */
export const LEFT_TO_USER =
  "Insights does not run this command: it may print a key, run code, wait for a terminal, never end, or reach past magpie's settings, or this version of Insights does not know it. If the user needs it, write the command in your answer for them to run in a terminal.";

/**
 * The words of a command as the model gives them: strings on one line each, none that looks like a secret. `--json` is
 * left out, as the output is taken as text.
 */
export function commandWords(v: unknown, field: string): string[] {
  const words = Array.isArray(v) ? v.map((w) => String(w)).filter((w) => w !== "--json") : [];
  if (words[0] === "magpie") words.shift();
  if (!words.length || words.length > MAX_WORDS || words.some((w) => !w || /[\0\r\n]/.test(w)))
    throw new Error(`${field} must be the words after "magpie", one item each, such as ["provider", "rpm", "codex"]`);
  if (maskKeys(words.join(" ")) !== words.join(" "))
    throw new Error(
      "The command holds what looks like a key. Keys are typed by the user, in magpie's app or a terminal.",
    );
  return words;
}

/** The start and the end of a long text, with what is left out said between them. */
export function cutMiddle(text: string, max = OUTPUT_CHARS): string {
  if (text.length <= max) return text;
  const lines = text.split("\n");
  const take = (from: string[], room: number): string[] => {
    let used = 0;
    const end = from.findIndex((l) => (used += l.length + 1) > room);
    return end < 0 ? from : from.slice(0, end);
  };
  const head = take(lines, max * 0.6);
  const tail = take(lines.slice(head.length).reverse(), max * 0.4).reverse();
  const left = lines.length - head.length - tail.length;
  // One endless line has neither a head nor a tail of whole lines.
  if (!head.length && !tail.length) return `${text.slice(0, max)}\n[… ${text.length - max} characters left out]`;
  return [...head, `[… ${left} lines left out here]`, ...tail].join("\n");
}

/** The command whose help the words ask for, by `--help` or, as magpie's own help writes it, a last `help`; else null. */
function helpWanted(words: readonly string[]): string[] | null {
  const asks = (w: string, i: number): boolean =>
    w === "--help" || w === "-h" || (w === "help" && i > 0 && i === words.length - 1);
  return words.some(asks) ? words.filter((w, i) => !asks(w, i)) : null;
}

/** What the help of a command says: of the form the words name where it lists one, else all of it. */
export async function helpFor(words: readonly string[], bin: string): Promise<string> {
  const r = await runMagpieCli([...words, "--help"], { bin });
  if (!r.ok) return "";
  return helpOn(r.stdout, words) || r.stdout;
}

interface CommandRun {
  command: string;
  output: string;
  note?: string;
}

/** The help of a command: of one form as much as fits, and of a whole command its forms alone where it is too long. */
async function readHelp(words: readonly string[], bin: string): Promise<CommandRun | ToolError> {
  // `magpie <agent> run --help` starts the agent: what follows `run` is the agent's own.
  if (words.includes("run") || words.some((w) => w.startsWith("-"))) return { error: LEFT_TO_USER };
  const command = fmtCmd([...words, "--help"]);
  const help = unpadded(await helpFor(words, bin));
  if (!help) return { error: `${command} printed nothing. ["--help"] lists every command.` };
  if (help.length <= OUTPUT_CHARS || words.length > 1) return { command, output: cutMiddle(help) };
  return {
    command,
    output: helpIndex(help),
    note: "The forms alone, as the help is long: add a form's second word before --help for all it says of that form.",
  };
}

async function execute(
  { command }: { command?: unknown },
  { magpie, bin }: ToolContext,
): Promise<CommandRun | ToolError> {
  if (magpie.remote || !bin) return { error: NO_CLI };
  let words: string[];
  try {
    words = commandWords(command, "command");
  } catch (e) {
    return { error: (e as Error).message };
  }
  const about = helpWanted(words);
  if (about) return readHelp(about, bin);
  if (!onlyReads(words)) {
    const tool = plannedBy(words);
    if (tool) return { error: `This command changes magpie, so it did not run. ${tool} plans that change as a card.` };
    if (mayPlan(words))
      return {
        error: "This command changes magpie, so it did not run. Plan it with change_magpie, which shows a card.",
      };
    const bare = words.filter((w) => !w.startsWith("-"));
    if (bare.length < words.length && onlyReads(bare))
      return { error: `Options are not taken here. Run ${fmtCmd(bare)} instead.` };
    return { error: LEFT_TO_USER };
  }
  const r = await runMagpieCli(words, { bin });
  if (!r.ok) return { error: `${fmtCmd(words)} failed: ${cutMiddle(r.stderr || r.stdout, 2000)}` };
  return { command: fmtCmd(words), output: cutMiddle(r.stdout || r.stderr) || "(it printed nothing)" };
}

export const RUN_MAGPIE_TOOL: ReadToolSpec<CommandRun> = {
  name: "run_magpie",
  kind: "read",
  label: msg("Run a magpie command that only reads"),
  schema: toolSchema(
    "run_magpie",
    'Run a command of the local magpie CLI that only reads, or read any command\'s help, for what the other tools do not cover, such as a provider\'s queue, a model\'s aliases, which models an agent is shown, profiles, or how magpie is started. ["--help"] lists every command and ["provider", "rpm", "--help"] explains one form. A command that changes something does not run here: change_magpie or the tool named in the answer plans it. Names, units and forms the help leaves out are in read_guide command-line.',
    {
      type: "object",
      properties: {
        command: {
          type: "array",
          items: { type: "string" },
          description:
            'The words after "magpie", one item each, with no shell quoting: ["gateway-key", "aliases", "<id>"]',
        },
      },
      required: ["command"],
    },
  ),
  // The list of every command is the longest answer: 15,000 characters in magpie 0.1.5959.
  fit: { max: 20_000 },
  execute,
  summarize: (r) => t("{n} {n:line|lines}", { n: r.output.split("\n").length }),
};
