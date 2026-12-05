// The manage_model tool: a model's price, context window, max output, vision and reasoning spec, offered reasoning
// levels, name and usage alias, and the disabled list. Every change runs the magpie CLI (`magpie model help`); each
// value before it is read with the command's read form, whose last words say whether the value is the user's own, so
// the card sets an own value back and takes off one it added.
import { msg, t } from "../../../shared/i18n.ts";
import type { ActionRisk } from "../../../shared/types.ts";
import { inSentence, rowIf, sentences } from "../change.ts";
import { assertPositional, runMagpieCli } from "../cli.ts";
import { disabledBy, parseDisabled } from "../readCatalog.ts";
import type { ChangeDraft, PlannedSteps, ToolArgs, WritePlanContext, WriteToolSpec } from "../types.ts";
import { toolSchema } from "../types.ts";
import { endsTurnIf, modelCutLine, selfServing } from "./self.ts";

const ACTIONS = ["price", "context", "output", "spec", "efforts", "name", "alias", "disable", "enable"] as const;
type Action = (typeof ACTIONS)[number];

/** A model as the model commands take it: provider/model, provider/*, a bare id, or for disable a glob. */
const MODEL = /^[A-Za-z0-9*?][A-Za-z0-9._:/*?@+-]*$/;
const SIZE = /^\d+(\.\d+)?[km]?$/;
const PRICE = /^\d+(\.\d+)?(,\d+(\.\d+)?){3,4}$/;
const LEVELS = /^(off|[a-z]+(,[a-z]+)*)$/;
const REASONING = /^(auto|off|[a-z]+-[a-z]+|[a-z]+(,[a-z]+)*)$/;

async function readLines(ctx: WritePlanContext, args: string[]): Promise<string[] | null> {
  if (!ctx.cli || !ctx.bin) return null;
  const r = await runMagpieCli(args, { bin: ctx.bin, timeoutMs: 8000 });
  if (!r.ok) return null;
  return r.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
}

/** A value as the tool takes it: "reset" takes the user's own off, as the CLI's --reset does. */
const cliValue = (v: string): string => (v === "reset" ? "--reset" : v);

interface Before {
  /** As the card shows it. */
  text: string;
  /** The tool's value that sets it back: the user's own value, or reset when the value was not the user's. */
  undo: string | null;
}

/** `model context|output <id>`: "600k · id" then where the value comes from; own when the user said it of this model. */
function sizeBefore(lines: string[] | null, own: RegExp): Before | null {
  if (!lines?.length) return null;
  const value = lines[0].split(" · ")[0].trim();
  const why = lines.slice(1).join(" ");
  if (own.test(why) && SIZE.test(value)) return { text: value, undo: value };
  return { text: value, undo: "reset" };
}

/** `model price <id>`: "$4/$20 per 1M in/out · id", then its cache prices and where it comes from. */
export function priceBefore(lines: string[] | null): Before | null {
  if (!lines?.length) return null;
  const all = lines.join(" ");
  if (/no price is known/.test(all)) return { text: lines[0], undo: "reset" };
  const io = /\$([\d.]+)\/\$([\d.]+) per 1M in\/out/.exec(all);
  const cache = /cache read \$([\d.]+), cache write \$([\d.]+) \(5 min\)(?:, \$([\d.]+) \(1 hour\))?/.exec(all);
  const text = [lines[0].split(" · ")[0], ...lines.slice(1).filter((l) => /^·\s*cache read/.test(l))]
    .join(" ")
    .replace(/\s*·\s*/g, " · ")
    .replace(/^ · /, "");
  if (!/what you said this model costs/.test(all)) return { text, undo: "reset" };
  if (!io || !cache) return { text, undo: null };
  return { text, undo: [io[1], io[2], cache[1], cache[2], ...(cache[3] ? [cache[3]] : [])].join(",") };
}

/** One line of `model spec <id>`: its value, and reset to the vendor's when it isn't the user's own. */
function specBefore(lines: string[] | null, label: "vision" | "reasoning"): Before | null {
  const line = lines?.find((l) => l.startsWith(`${label} `));
  if (!line) return null;
  const [value = "", ...why] = line.slice(label.length).trim().split(/\s+/);
  return { text: value, undo: /^yours\b/.test(why.join(" ")) ? value : "auto" };
}

export const manageModel: WriteToolSpec = {
  name: "manage_model",
  kind: "write",
  label: msg("Manage a model's price, window and availability"),
  schema: toolSchema(
    "manage_model",
    "Change how magpie treats a model (read it first with inspect_models what=settings): price (USD per 1M tokens as in,out,cache read,cache write[,1-hour cache write]; changes what Usage reports, not what agents see), context (the context window agents are told; not where they compact, which is a routing group's compact), output (max reply tokens), spec (vision on/off/auto, reasoning levels or auto), efforts (the reasoning levels agents are offered, or off to send none), name (its display name), alias (count its usage under another id), disable (the gateway refuses it on every route with 403 and it leaves every list and routing group) or enable. value reset takes a value you set off again. After submission, it waits for the user to confirm before running.",
    {
      type: "object",
      properties: {
        model: {
          type: "string",
          description:
            "provider/model, provider/* (every model of a provider: context, output, price), a bare model id (alias; price from any provider), or for disable/enable a glob such as *fable*",
        },
        action: { type: "string", enum: [...ACTIONS] },
        value: {
          type: "string",
          description:
            "price: 0.12,1.20,0.01,0.15; context or output: 200000, 272k or 1m; efforts: low,medium,high or off; name or alias: the new one; reset for any of them to take yours off",
        },
        vision: { type: "string", enum: ["on", "off", "auto"], description: "For spec" },
        reasoning: { type: "string", description: "For spec: low-high, low,medium,high, off, or auto" },
        reason: { type: "string", description: "Brief explanation of why this change is needed" },
      },
      required: ["model", "action", "reason"],
    },
  ),
  async plan(args, ctx) {
    const act = String(args.action ?? "") as Action;
    if (!ACTIONS.includes(act))
      throw new Error(`Unknown model action: ${args.action}. Use one of: ${ACTIONS.join(", ")}`);
    const model = assertPositional(args.model, "model");
    if (!MODEL.test(model) || model.length > 200) throw new Error(`Invalid model: ${model}`);
    if (/[*?]/.test(model) && act !== "disable" && act !== "enable" && !/^[^/*?]+\/\*$/.test(model))
      throw new Error("Only disable and enable take a glob; context, output and price take provider/* for a provider");
    if (act === "disable" || act === "enable") return planDisabled(act, model, ctx);
    if (act === "spec") return planSpec(args, model, ctx);
    return planValue(act, args, model, ctx);
  },
};

/** What each of the one-value actions reads, takes and does. */
const VALUE_ACTIONS: Record<
  Exclude<Action, "spec" | "disable" | "enable">,
  { label: string; valid: RegExp; hint: string; risk: ActionRisk; effect: () => string }
> = {
  price: {
    label: msg("Price per 1M tokens"),
    valid: PRICE,
    hint: "in,out,cache read,cache write in USD per 1M tokens, such as 0.12,1.20,0.01,0.15, or reset",
    risk: "low",
    effect: () =>
      t(
        "Usage and session totals price the model's requests at this from now on; what agents see and how requests route doesn't change, and requests already counted keep their price.",
      ),
  },
  context: {
    label: msg("Context window"),
    valid: SIZE,
    hint: "a size such as 200000, 272k or 1m, or reset",
    risk: "medium",
    effect: () =>
      t(
        "Agents and the gateway's model list are told the model takes requests this long; where an agent compacts a conversation is a separate setting and stays as it is.",
      ),
  },
  output: {
    label: msg("Max output"),
    valid: SIZE,
    hint: "a size such as 128000 or 128k, or reset",
    risk: "medium",
    effect: () => t("Agents are told the model's replies hold at most this many tokens, and magpie asks for no more."),
  },
  efforts: {
    label: msg("Reasoning levels offered"),
    valid: LEVELS,
    hint: "levels such as low,medium,high, off, or reset",
    risk: "medium",
    effect: () =>
      t(
        "Agents are offered only these reasoning levels for the model; off sends it no reasoning field. The vendor is still asked at any level it has.",
      ),
  },
  name: {
    label: msg("Name"),
    valid: /^[^\0\r\n]{1,80}$/,
    hint: "a name of up to 80 characters, or reset",
    risk: "low",
    effect: () =>
      t(
        "magpie, the gateway's model list and the agents' lists show the model by this name; requests still name its id.",
      ),
  },
  alias: {
    label: msg("Counted under"),
    valid: /^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/,
    hint: "another model id, or reset",
    risk: "low",
    effect: () =>
      t(
        "Usage, Sessions and the usage summaries count the model's requests under this id; each is still priced by the id it was made under, and requests and routing don't change.",
      ),
  },
};

async function planValue(
  act: Exclude<Action, "spec" | "disable" | "enable">,
  args: ToolArgs,
  model: string,
  ctx: WritePlanContext,
): Promise<PlannedSteps> {
  const spec = VALUE_ACTIONS[act];
  const raw = String(args.value ?? "").trim();
  const v = raw.toLowerCase() === "reset" ? "reset" : raw;
  if (v !== "reset" && (!spec.valid.test(v) || (act !== "name" && v.startsWith("-"))))
    throw new Error(`value for action=${act} must be ${spec.hint}, not "${raw}"`);
  if (act === "name" && v.startsWith("-")) throw new Error("A name may not start with -");
  const lines = await readLines(ctx, ["model", act, model]);
  let before: Before | null = null;
  if (act === "context") before = sizeBefore(lines, /what you said it takes/);
  else if (act === "output") before = sizeBefore(lines, /what you said it answers with/);
  else if (act === "price") before = priceBefore(lines);
  else if (lines?.length) {
    const first = lines[0];
    const own = { efforts: /all offered/, name: /its own name/, alias: /counted under its own id/ }[act];
    const text = act === "name" ? first.split(" · ")[0] : first.replace(/ · .*$/, "");
    before = { text, undo: own.test(first) ? "reset" : null };
  }
  const shown = (x: string) => (x === "reset" ? t("magpie's own value") : x);
  const undo: Pick<ChangeDraft, "undo" | "noUndo"> =
    before?.undo != null && before.undo !== v
      ? { undo: { tool: "manage_model", args: { model, action: act, value: before.undo } } }
      : { noUndo: t("The value before couldn't be read in a form the card can set back.") };
  let title = t("Set model {model}'s {setting} to {value}", { model, setting: inSentence(t(spec.label)), value: v });
  if (v === "reset") title = t("Take your {setting} off model {model}", { setting: inSentence(t(spec.label)), model });
  else if (act === "alias") title = t("Count model {model}'s usage under {value}", { model, value: v });
  return {
    title,
    steps: [{ cli: ["model", act, model, cliValue(v)] }],
    change: {
      subject: { kind: "model", name: model },
      rows: rowIf(t(spec.label), before?.text ?? null, shown(v)),
      effect:
        v === "reset"
          ? sentences([
              spec.effect(),
              t(
                "magpie goes back to a value set for every model of the provider, else the vendor's list or models.dev.",
              ),
            ])
          : spec.effect(),
      risk: spec.risk,
      basis: lines,
      ...undo,
    },
  };
}

async function planSpec(args: ToolArgs, model: string, ctx: WritePlanContext): Promise<PlannedSteps> {
  const vision = args.vision === undefined || args.vision === "" ? "" : String(args.vision).toLowerCase();
  const reasoning = args.reasoning === undefined || args.reasoning === "" ? "" : String(args.reasoning).toLowerCase();
  if (vision && !/^(on|off|auto)$/.test(vision)) throw new Error("vision must be on, off or auto");
  if (reasoning && !REASONING.test(reasoning)) throw new Error(`Invalid reasoning: ${reasoning}`);
  if (!vision && !reasoning)
    throw new Error("Give vision or reasoning for action=spec; context and output have actions of their own");
  if (model.includes("*")) throw new Error("vision and reasoning are set per model, not for provider/*");
  const lines = await readLines(ctx, ["model", "spec", model]);
  const was = { vision: specBefore(lines, "vision"), reasoning: specBefore(lines, "reasoning") };
  const shown = (x: string) => (x === "auto" ? t("The vendor's list") : x);
  const rows = [
    ...(vision ? rowIf(t("Vision"), was.vision?.text ?? null, shown(vision)) : []),
    ...(reasoning ? rowIf(t("Reasoning levels"), was.reasoning?.text ?? null, shown(reasoning)) : []),
  ];
  const undoArgs: Record<string, unknown> = { model, action: "spec" };
  if (vision) undoArgs.vision = was.vision?.undo;
  if (reasoning) undoArgs.reasoning = was.reasoning?.undo;
  const undoable = (!vision || was.vision?.undo) && (!reasoning || was.reasoning?.undo);
  return {
    title: t("Change model {model}'s spec", { model }),
    steps: [
      {
        cli: [
          "model",
          "spec",
          model,
          ...(vision ? ["--vision", vision] : []),
          ...(reasoning ? ["--reasoning", reasoning] : []),
        ],
      },
    ],
    change: {
      subject: { kind: "model", name: model },
      rows,
      effect: t(
        "What you set wins over the vendor's list and models.dev wherever magpie reads them: the gateway's model list, image handling and the lists it writes into the agents; auto goes back to the vendor's.",
      ),
      risk: "medium",
      basis: lines,
      ...(undoable
        ? { undo: { tool: "manage_model", args: undoArgs } }
        : { noUndo: t("The value before couldn't be read in a form the card can set back.") }),
    },
  };
}

async function planDisabled(act: "disable" | "enable", model: string, ctx: WritePlanContext): Promise<PlannedSteps> {
  const [lines, self] = await Promise.all([readLines(ctx, ["model", "disabled"]), selfServing(ctx)]);
  const list = lines ? parseDisabled(lines.join("\n")) : null;
  const on = list ? list.includes(model) : null;
  const state = (disabled: boolean) => (disabled ? t("Disabled") : t("Enabled"));
  if (act === "enable" && list && !on)
    throw new Error(
      `"${model}" is not on magpie's disabled list${list.length ? ` (${list.join(", ")})` : ""}: enable takes an entry as written there`,
    );
  const disable = act === "disable";
  const selfLine = disable ? modelCutLine(self, (id) => disabledBy(model, id)) : null;
  return {
    title: disable ? t("Disable model {model} everywhere", { model }) : t("Enable model {model} again", { model }),
    steps: [{ cli: ["model", act, model] }],
    change: {
      subject: { kind: "model", name: model },
      rows: rowIf(t("State"), on === null ? null : state(on), state(disable)),
      effect: disable
        ? t(
            "The gateway refuses the model on every route with a 403, for every agent, gateway key and routing group: it leaves every model list and routing group, and requests that name it fail.",
          )
        : t("The model is back in the lists and routing groups it was in, and the gateway serves it again."),
      impact: selfLine ? [selfLine] : [],
      risk: disable ? "high" : "medium",
      basis: list,
      ...(list
        ? { undo: { tool: "manage_model", args: { model, action: disable ? "enable" : "disable" } } }
        : { noUndo: t("magpie's disabled list couldn't be read, so the card can't tell what to set back.") }),
      ...(disable && model.includes("*")
        ? { notes: [{ text: t("A glob turns off every model it matches now and later.") }] }
        : {}),
      ...endsTurnIf(selfLine),
    },
  };
}
