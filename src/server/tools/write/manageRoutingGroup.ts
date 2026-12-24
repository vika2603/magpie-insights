// The manage_routing_group tool: magpie's routing groups, their models, routing, stickiness, compaction and note, and
// through the magpie CLI their context window, reasoning levels, weights, fast and review members, whether their models
// are listed on their own, a manual pick, a copy and a found group brought back. A change is read back once it ran.
import { msg, t } from "../../../shared/i18n.ts";
import type { ActionChangeRow, ActionRisk } from "../../../shared/types.ts";
import { cliRead, inSentence, joinNames, listText, parseRoutingGroup, readsCli, rowIf, sentences } from "../change.ts";
import { assertPositional } from "../cli.ts";
import { parseGroupShown } from "../configCli.ts";
import type { ActionStep } from "../steps.ts";
import type { ChangeDraft, ToolArgs, WriteRoute, WriteToolSpec } from "../types.ts";
import { toolSchema } from "../types.ts";
import { listOf, single } from "./common.ts";
import { NEEDS_ADMIN_KEY } from "./route.ts";

/** Routing strategies by the names the CLI takes, as magpie stores them ("" is smart). */
const ROUTINGS: Record<string, string> = {
  smart: "",
  order: "order",
  rotate: "rotate",
  usage: "usage",
  pace: "pace",
  weight: "weight",
  free: "free",
  fast: "fast",
  cheap: "cheap",
  drain: "drain",
  "pace-drain": "pace-drain",
  expiring: "expiring",
  "free-cheap": "free-cheap",
  fit: "fit",
};
/** Session stickiness ("stays") as magpie stores it (`affinity`; "" is auto). */
const STAYS: Record<string, string> = { auto: "", session: "session", turn: "turn", off: "off", strict: "strict" };

function compactOf(v: string): number {
  const m = /^(\d+(?:\.\d+)?)([km]?)$/i.exec(v.trim());
  if (!m) throw new Error(`Invalid compact threshold: ${v} (e.g. 200k)`);
  return Math.round(Number(m[1]) * ({ "": 1, k: 1e3, m: 1e6 }[m[2].toLowerCase() as "" | "k" | "m"] ?? 1));
}

const sizeText = (n: number): string => (n % 1000 ? String(n) : `${n / 1000}k`);

/**
 * A setting of a routing group that only `magpie group set <id> key=value` makes. The tool takes a keyword where the CLI
 * takes an empty value, so a field left empty by the model is never read as clearing it.
 */
interface GroupField {
  arg: "context" | "levels" | "weight" | "fast" | "review" | "listed";
  label: string;
  /** The tool's value, which this checks. */
  valid: RegExp;
  /** The value after `key=`. */
  cli(v: string): string;
  /**
   * The tool's value for what magpie's answer shows; null when it doesn't show the field, as an empty one is left out
   * and the card can't tell that from a field it doesn't know.
   */
  of(r: RoutingGroupRecord): string | null;
  shown(v: string): string;
  effect(v: string): string;
}

const strings = (v: unknown): string[] | null =>
  Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : null;

const GROUP_FIELDS: GroupField[] = [
  {
    arg: "context",
    label: msg("Context window"),
    valid: /^(\d+(\.\d+)?[km]?|smallest|largest)$/,
    cli: (v) => (v === "largest" ? "" : v),
    of: (r) => {
      if (typeof r.context === "number" && r.context > 0) return String(r.context);
      return typeof r.context === "string" && r.context ? r.context : null;
    },
    shown: (v) => {
      if (v === "largest") return t("Its largest model's");
      if (v === "smallest") return t("Its smallest model's");
      return /^\d+$/.test(v) ? sizeText(Number(v)) : v;
    },
    effect: () =>
      t(
        "Agents are told requests to the group may be this long; where they compact a conversation (compact) stays as it is.",
      ),
  },
  {
    arg: "levels",
    label: msg("Reasoning levels"),
    valid: /^(all|[a-z]+(,[a-z]+)*)$/,
    cli: (v) => (v === "all" ? "" : v),
    of: (r) => strings(r.levels)?.join(",") || (typeof r.levels === "string" && r.levels ? r.levels : null),
    shown: (v) => (v === "all" ? t("Those every model has") : v),
    effect: () => t("Agents are offered these reasoning levels; a model without the one asked is sent its nearest."),
  },
  {
    arg: "weight",
    label: msg("Weights"),
    valid: /^(reset|[^\s=,]+=\d+(,[^\s=,]+=\d+)*)$/,
    cli: (v) => (v === "reset" ? "" : v),
    of: (r) => {
      const w = r.weights;
      if (!w || typeof w !== "object" || Array.isArray(w)) return null;
      const pairs = Object.entries(w);
      return pairs.length && pairs.every(([, n]) => typeof n === "number")
        ? pairs.map(([m, n]) => `${m}=${n}`).join(",")
        : null;
    },
    shown: (v) => (v === "reset" ? t("Every model 1") : v),
    effect: () => t("With routing=weight, each model takes its share of the requests by its weight."),
  },
  {
    arg: "fast",
    label: msg("Fast mode models"),
    valid: /^(none|[^\s,]+(,[^\s,]+)*)$/,
    cli: (v) => (v === "none" ? "" : v),
    of: (r) => strings(r.fast)?.join(",") || null,
    shown: (v) => (v === "none" ? t("None") : v),
    effect: (v) =>
      v === "none"
        ? t("No member is sent in its vendor's fast mode.")
        : t("These members are sent in their vendor's fast mode, which costs more."),
  },
  {
    arg: "review",
    label: msg("Review member"),
    valid: /^(none|[^\s,]+)$/,
    cli: (v) => v,
    of: (r) => (typeof r.review === "string" && r.review ? r.review : null),
    shown: (v) => (v === "none" ? t("None") : v),
    effect: (v) =>
      v === "none"
        ? t("No member checks the others' answers.")
        : t(
            "This member checks the others' final answers before the agent has them and answers again one it finds wrong; those answers don't stream and cost a second request.",
          ),
  },
  {
    arg: "listed",
    label: msg("Members listed on their own"),
    valid: /^(yes|no)$/,
    cli: (v) => v,
    of: (r) => {
      if (typeof r.unlisted !== "boolean") return null;
      return r.unlisted ? "no" : "yes";
    },
    shown: (v) => (v === "no" ? t("No, only through the group") : t("Yes")),
    effect: (v) =>
      v === "no"
        ? t("Its models leave the lists agents see, offered through the group alone.")
        : t("Its models are listed on their own again too."),
  },
];

/** The CLI fields a call gives, each value checked; a field left empty is not given. */
function givenFields(args: ToolArgs): { f: GroupField; v: string }[] {
  return GROUP_FIELDS.flatMap((f) => {
    const raw = args[f.arg];
    if (raw === undefined || raw === null || raw === "") return [];
    const v = String(raw).trim();
    const value = /^[a-z]+$/i.test(v) ? v.toLowerCase() : v;
    if (!f.valid.test(value) || /[\0\r\n]/.test(value)) throw new Error(`Invalid ${f.arg}: ${v}`);
    return [{ f, v: value }];
  });
}

/** The step that reads a group back after a change: magpie's management API with the admin key, else the CLI. */
const readBack = (route: WriteRoute, gid: string): ActionStep =>
  route === "api" ? { show: `routing-groups/${encodeURIComponent(gid)}` } : { cli: ["group", "show", gid] };

/**
 * A routing group as magpie's management API lists it; empty fields are left out. `members` also lists the models
 * its patterns (`match`) matched when it was read, which are in `matched`.
 */
interface RoutingGroupRecord {
  id: string;
  name: string;
  members?: string[];
  match?: string[];
  matched?: string[];
  routing?: string;
  affinity?: string;
  compact?: number;
  note?: string;
  /** Fields only the CLI sets; read when magpie's answer shows them, in the shapes GROUP_FIELDS reads. */
  context?: unknown;
  levels?: unknown;
  weights?: unknown;
  fast?: unknown;
  review?: unknown;
  unlisted?: unknown;
  pick?: unknown;
}

/** magpie's routing groups and its model catalog (GET admin/routing-groups). */
interface RoutingGroupsAnswer {
  groups?: RoutingGroupRecord[];
  models?: { id: string }[];
}

/**
 * Model ids as a routing group's members: each the catalog's own id ("<provider>/<model>"), or the one id ending in
 * "/<model>"; a pattern such as claude/* goes to `match`, which magpie fills each time it reads the group.
 */
function groupModels(state: RoutingGroupsAnswer | null, list: string[]): { members: string[]; match: string[] } {
  if (!state) throw new Error(NEEDS_ADMIN_KEY);
  const ids = (state.models || []).map((m) => m.id);
  const members: string[] = [];
  const match: string[] = [];
  for (const m of list) {
    if (m.includes("*")) {
      match.push(m);
      continue;
    }
    const hits = ids.includes(m) ? [m] : ids.filter((id) => id.endsWith(`/${m}`));
    if (hits.length !== 1)
      throw new Error(
        hits.length
          ? `Model "${m}" is offered by several providers; name one of: ${hits.join(", ")}`
          : `Model "${m}" is not in magpie's catalog`,
      );
    if (!members.includes(hits[0])) members.push(hits[0]);
  }
  return { members, match };
}

/**
 * A routing group's change as `magpie group add|set` takes it. Properties go as key=value, so a value from the
 * model cannot become an option; the CLI checks the values itself.
 */
function groupCli(act: "add" | "set", id: string, args: ToolArgs): string[] {
  const cli = ["group", act, id];
  if (args.models) {
    const m = String(args.models).trim();
    cli.push(m.startsWith("+=") || m.startsWith("-=") ? `models${m}` : `models=${m}`);
  }
  if (args.routing) cli.push(`routing=${assertPositional(args.routing, "routing")}`);
  if (args.stays) cli.push(`stays=${assertPositional(args.stays, "stays")}`);
  if (args.compact) cli.push(`compact=${assertPositional(args.compact, "compact")}`);
  for (const { f, v } of givenFields(args)) cli.push(`${f.arg}=${f.cli(v)}`);
  if (args.note !== undefined) cli.push(`note=${String(args.note).replace(/[\0\r\n]/g, " ")}`);
  if (cli.length <= 3)
    throw new Error(
      "At least one property to change must be given (models/routing/stays/compact/context/levels/weight/fast/review/listed/note)",
    );
  return cli;
}

export const manageRoutingGroup: WriteToolSpec = {
  name: "manage_routing_group",
  kind: "write",
  label: msg("Manage routing groups"),
  schema: toolSchema(
    "manage_routing_group",
    "Add, update, copy, delete or restore a magpie routing group: its models, routing strategy (smart/order/rotate/usage/pace/fast/cheap/drain...), stays stickiness (auto/session/turn/off/strict), compaction (compact: where Codex and Claude Code compact a conversation on it), context window (context: how long a request agents are told it takes; a separate setting from compact), reasoning levels offered, per-model weights for routing=weight, fast-mode members, a review member, whether its models are listed on their own, or a manual pick of one member (action=pick, no failover). Read the group first (list_magpie_config section=groups or inspect_models model=group/<id>). The group is read back after the change. After submission, it waits for the user to confirm before running.",
    {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["add", "set", "rm", "pick", "copy", "restore"],
          description:
            "pick: route every request to one member (model) with no failover; copy: duplicate the group (newName); restore: bring back a group magpie found that was removed",
        },
        idOrName: { type: "string", description: "Routing group ID (set/rm/pick/copy/restore) or name (add)" },
        models: { type: "string", description: "Comma-separated model list; for set, a += or -= prefix may be used" },
        routing: {
          type: "string",
          description: "Routing strategy: smart/order/rotate/usage/pace/weight/free/fast/cheap/drain/expiring/fit",
        },
        stays: { type: "string", description: "Session stickiness: auto/session/turn/off/strict" },
        compact: {
          type: "string",
          description:
            "Where agents compact a conversation on this group, such as 200k (optional). This is not the context window",
        },
        context: {
          type: "string",
          description:
            "The context window agents are told, such as 272k or 1m; smallest (its smallest model's) or largest (its largest model's, the default)",
        },
        levels: {
          type: "string",
          description: "Reasoning levels offered, such as none,low,medium,high; all for those every model has",
        },
        weight: {
          type: "string",
          description:
            "For routing=weight: model=n pairs such as relay/claude-opus-5-5=3,codex/gpt-6-sol=1; reset for all 1",
        },
        fast: {
          type: "string",
          description: "Members sent in their vendor's fast mode, comma-separated; none for none",
        },
        review: { type: "string", description: "The member that checks the others' final answers; none to stop" },
        listed: {
          type: "string",
          enum: ["yes", "no"],
          description: "no: its models are offered through the group alone",
        },
        model: { type: "string", description: "For pick: the member every request goes to" },
        newName: { type: "string", description: "For copy: the copy's name (default '<its name> copy')" },
        note: { type: "string", description: "Note (optional)" },
        reason: { type: "string", description: "Reason for the change" },
      },
      required: ["action", "idOrName", "reason"],
    },
  ),
  async plan(args, ctx, route) {
    const { magpie } = ctx;
    const act = args.action;
    const id = assertPositional(args.idOrName, "idOrName");
    let state: RoutingGroupsAnswer | null = null;
    let readError: unknown = null;
    if (magpie.hasAdmin) {
      try {
        state = await magpie.adminRead<RoutingGroupsAnswer>("routing-groups");
      } catch (e) {
        readError = e;
      }
    }
    const groups = state?.groups || [];
    const lower = id.toLowerCase();
    let g = groups.find((x) => x.id === id) || groups.find((x) => x.name?.toLowerCase() === lower) || null;
    // Without an admin key, the CLI shows a group it knows; compact and note are not in what it shows.
    let shownByCli = false;
    let cliFields: Record<string, string> = {};
    if (readsCli(ctx) && act !== "add") {
      const out = await cliRead(ctx.bin, ["group", "show", id]);
      const shown = out === null ? null : parseRoutingGroup(out);
      if (out !== null) cliFields = parseGroupShown(out)?.fields ?? {};
      if (shown) {
        g = {
          id: shown.id,
          name: shown.name,
          members: shown.models,
          match: shown.patterns,
          routing: shown.routing,
          affinity: shown.stays,
        };
        shownByCli = true;
      }
    }
    // magpie's calls take the group's id; the user may have named it.
    const gid = g?.id || id;
    const subject = { kind: "routingGroup", name: g?.name || id } as const;
    // A pattern's matches stay out: the group keeps the pattern, which matches models magpie adds later too.
    const ownMembers = (r: RoutingGroupRecord) => (r.members || []).filter((x) => !r.matched?.includes(x));
    const membersOf = (r: RoutingGroupRecord) => [...ownMembers(r), ...(r.match || [])];
    const compactText = (n: number | undefined): string => {
      if (!n) return t("Default");
      return n % 1000 ? String(n) : `${n / 1000}k`;
    };
    // magpie stores smart routing and auto stickiness as empty; the CLI names them.
    const routingOf = (r: RoutingGroupRecord) => r.routing || "smart";
    const staysOf = (r: RoutingGroupRecord) => r.affinity || "auto";
    if (act === "rm")
      return single(
        t("Delete routing group {id}", { id: g?.name || id }),
        route === "cli" ? { cli: ["group", "rm", gid] } : { call: "routing-groups/delete", body: { id: gid } },
        {
          subject,
          rows: [{ label: t("Models"), before: g ? listText(membersOf(g)) : null, after: t("Deleted") }],
          effect: t("The group is removed; a group magpie found by itself is hidden instead."),
          risk: "high",
          basis: g,
          noUndo: t("A deleted group can't be restored from the card: its rules and other settings would be lost."),
          query: { kind: "asked", model: `group/${g?.id || id}` },
        },
      );
    if (act === "copy") {
      const name = args.newName ? assertPositional(args.newName, "newName") : "";
      return single(
        t("Copy routing group {id}", { id: g?.name || id }),
        { cli: ["group", "copy", gid, ...(name ? [name] : [])] },
        {
          subject,
          rows: [{ label: t("Copy"), before: "", after: name || t("{name} copy", { name: g?.name || id }) }],
          effect: t(
            "A new group with the same models, routing and rules is listed after it, picked by its own id; nothing that uses this group changes.",
          ),
          risk: "low",
          noUndo: t("The card doesn't delete the copy; it can be deleted as any group is."),
        },
      );
    }
    if (act === "restore")
      return {
        title: t("Bring back routing group {id}", { id }),
        steps: [{ cli: ["group", "restore", id] }, { cli: ["group", "show", id] }],
        change: {
          subject,
          rows: [{ label: t("Group"), before: t("Removed"), after: t("Listed and served again") }],
          effect: t("A group magpie found by itself that was removed is listed and served again."),
          risk: "low",
          undo: { tool: "manage_routing_group", args: { action: "rm", idOrName: id } },
        },
      };
    if (act === "pick") {
      const model = assertPositional(args.model, "model");
      const before = g && !shownByCli && g.routing === "manual" && typeof g.pick === "string" ? g.pick : null;
      const self = String(ctx.model ?? "") === `group/${gid}`;
      let routingBefore: string | null = null;
      if (before) routingBefore = t("manual: {model}", { model: before });
      else if (g) routingBefore = routingOf(g);
      let undo: Pick<ChangeDraft, "undo" | "noUndo"> = {};
      if (before)
        undo = { undo: { tool: "manage_routing_group", args: { action: "pick", idOrName: gid, model: before } } };
      else if (g && !shownByCli && g.routing !== "manual")
        undo = {
          undo: { tool: "manage_routing_group", args: { action: "set", idOrName: gid, routing: routingOf(g) } },
        };
      return {
        title: t("Route every request of routing group {id} to {model}", { id: g?.name || id, model }),
        steps: [{ cli: ["group", "pick", gid, model] }, readBack(route, gid)],
        change: {
          subject,
          rows: rowIf(t("Routing"), routingBefore, t("manual: {model}", { model })),
          effect: t(
            "Every request to the group goes to {model} alone: the other members and the rules wait, with no failover to them, until another is picked or the group is routed otherwise.",
            { model },
          ),
          impact: self
            ? [
                {
                  tone: "warn",
                  text: t(
                    "This assistant answers through group/{id}: its requests too go to {model} alone, and if that model can't answer, this reply may stop.",
                    { id: gid, model },
                  ),
                },
              ]
            : [],
          risk: "medium",
          basis: g,
          ...undo,
        },
      };
    }
    if (act !== "add" && act !== "set") throw new Error(`Unknown routing group action: ${act}`);
    const extra = givenFields(args);
    if (act === "add" && extra.length)
      throw new Error(
        "context, levels, weight, fast, review and listed are set on a group that exists: create it first, then call again with action=set",
      );
    const m = args.models ? String(args.models).trim() : "";
    const delta = m.startsWith("+=") || m.startsWith("-=") ? m.slice(0, 2) : "";
    const named = listOf(delta ? m.slice(2) : m);
    const fields: Record<string, unknown> = {};
    const steps: ActionStep[] = [];
    let after: string[] = named;
    if (route === "cli") {
      steps.push({ cli: groupCli(act, act === "set" ? gid : id, args) });
      if (g && delta) {
        const before = ownMembers(g);
        after = [
          ...(delta === "+="
            ? [...before, ...named.filter((x) => !before.includes(x))]
            : before.filter((x) => !named.includes(x))),
          ...(g.match || []),
        ];
      }
    } else if (m) {
      if (!state && readError) throw readError;
      const { members, match } = groupModels(state, named);
      if (delta) {
        if (act === "add") throw new Error("A new routing group takes its whole model list, without += or -=");
        if (match.length)
          throw new Error("Patterns such as claude/* replace the whole model list; give it without += or -=");
        steps.push({
          groupMembers: { id: gid, add: delta === "+=" ? members : [], remove: delta === "-=" ? members : [] },
        });
        const before = g ? ownMembers(g) : [];
        after = [
          ...(delta === "+="
            ? [...before, ...members.filter((x) => !before.includes(x))]
            : before.filter((x) => !members.includes(x))),
          ...(g?.match || []),
        ];
      } else {
        fields.members = members;
        fields.match = match;
        after = [...members, ...match];
      }
    }
    const routing = args.routing ? String(args.routing).trim().toLowerCase() : "";
    const stays = args.stays ? String(args.stays).trim().toLowerCase() : "";
    const note = args.note !== undefined ? String(args.note).replace(/[\0\r\n]/g, " ") : undefined;
    const compactArg = args.compact ? String(args.compact).trim() : "";
    // The CLI checks its own value; the API takes a number.
    const compact = compactArg && route === "api" ? compactOf(compactArg) : undefined;
    if (route === "api") {
      if (routing) {
        if (!(routing in ROUTINGS)) throw new Error(`Unknown routing strategy: ${routing}`);
        fields.routing = ROUTINGS[routing];
      }
      if (stays) {
        if (!(stays in STAYS)) throw new Error(`Unknown stays value: ${stays}`);
        fields.affinity = STAYS[stays];
      }
      if (compact !== undefined) fields.compact = compact;
      if (note !== undefined) fields.note = note;
      if (!steps.length && !Object.keys(fields).length && !extra.length)
        throw new Error(
          "At least one property to change must be given (models/routing/stays/compact/context/levels/weight/fast/review/listed/note)",
        );
      if (act === "add" && !fields.members && !fields.match) throw new Error("A new routing group needs its models");
    }
    // A group of the name given replaces the one there; the rows show what it had.
    const known = act === "add" ? Boolean(state) : Boolean(g);
    const was = (v: string): string | null => {
      if (g) return v;
      return known ? "" : null;
    };
    const rows: ActionChangeRow[] = [];
    if (m) {
      // Without the group's members read, a change by += or -= shows only what it adds or drops.
      let afterText = listText(after);
      if (!g && delta === "+=") afterText = t("Adds {models}", { models: joinNames(named) });
      else if (!g && delta === "-=") afterText = t("Drops {models}", { models: joinNames(named) });
      rows.push(...rowIf(t("Models"), was(g ? listText(membersOf(g)) : ""), afterText));
    }
    if (routing) rows.push(...rowIf(t("Routing"), was(g ? routingOf(g) : ""), routing));
    if (stays) rows.push(...rowIf(t("Stays"), was(g ? staysOf(g) : ""), stays));
    const unshown = (v: string): string | null => (shownByCli ? null : was(v));
    if (compactArg)
      rows.push(
        ...rowIf(
          t("Compact at"),
          unshown(compactText(g?.compact)),
          compact !== undefined ? compactText(compact) : compactArg,
        ),
      );
    if (note !== undefined) rows.push(...rowIf(t("Note"), unshown(g?.note || t("None")), note || t("None")));
    // A field only the CLI sets shows its value before when magpie's answer or its view of the group shows it.
    const extraBefore = (f: GroupField): string | null => {
      if (shownByCli) return cliFields[f.arg] ?? null;
      return g ? f.of(g) : null;
    };
    for (const { f, v } of extra) {
      const b = extraBefore(f);
      rows.push(...rowIf(t(f.label), b === null ? null : f.shown(b), f.shown(v)));
    }
    const name = g?.name || id;
    let title = t("Change routing group {id}: {fields}", {
      id: name,
      fields: joinNames(rows.map((r) => inSentence(r.label))),
    });
    const given = [
      m ? "models" : "",
      routing ? "routing" : "",
      stays ? "stays" : "",
      compactArg ? "compact" : "",
      note !== undefined ? "note" : "",
      ...extra.map(({ f }) => f.arg),
    ].filter(Boolean);
    const only = (field: string) => given.length === 1 && given[0] === field;
    if (act === "add")
      title = g ? t("Replace routing group {id}", { id: name }) : t("Create routing group {id}", { id });
    else if (only("models") && delta === "+=")
      title = t("Add {models} to routing group {id}", { id: name, models: joinNames(named) });
    else if (only("models") && delta === "-=")
      title = t("Take {models} out of routing group {id}", { id: name, models: joinNames(named) });
    else if (only("routing"))
      title = g
        ? t("Switch routing group {id} from {from} to {to} routing", { id: name, from: routingOf(g), to: routing })
        : t("Switch routing group {id} to {to} routing", { id: name, to: routing });
    let risk: ActionRisk = "medium";
    // Replacing a group loses its rules; a new one blocks nothing, unless magpie's groups could not be read to tell.
    if (act === "add" && g) risk = "high";
    else if (act === "add") risk = state ? "low" : "medium";
    else if (!m && !routing && !stays && !compactArg && !extra.length) risk = "low";
    const undo: Record<string, unknown> = { action: "set", idOrName: g?.id };
    if (g) {
      if (m) undo.models = membersOf(g).join(",");
      if (routing) undo.routing = routingOf(g);
      if (stays) undo.stays = staysOf(g);
      if (compactArg) undo.compact = String(g.compact || 0);
      if (note !== undefined) undo.note = g.note || "";
      for (const { f } of extra) undo[f.arg] = shownByCli ? null : f.of(g);
    }
    // An undo sets back only values magpie showed; a field it left out may be empty or one the card doesn't know.
    const extraUnknown = extra.some(({ f }) => undo[f.arg] === null || undo[f.arg] === undefined);
    let undoable: Pick<ChangeDraft, "undo" | "noUndo"> = {};
    if (act === "add" && g) undoable = { noUndo: t("The group it replaces can't be restored from the card.") };
    else if (act === "add" && state)
      undoable = { undo: { tool: "manage_routing_group", args: { action: "rm", idOrName: id } } };
    else if (act === "set" && g && !shownByCli && extraUnknown)
      undoable = { noUndo: t("magpie didn't show this setting's value before, so the card can't set it back.") };
    else if (act === "set" && g && !shownByCli && (!m || membersOf(g).length))
      undoable = { undo: { tool: "manage_routing_group", args: undo } };
    const change: ChangeDraft = {
      subject,
      rows,
      effect:
        act === "add"
          ? t("Agents pick the group as group/<id>, the id made from its name; a group of the same name is replaced.")
          : sentences([
              t("Requests to this group follow its new settings."),
              ...(compactArg
                ? [
                    t(
                      "Codex and Claude Code compact a conversation on it at this size; the context window agents are told stays as it is.",
                    ),
                  ]
                : []),
              ...extra.map(({ f, v }) => f.effect(v)),
            ]),
      risk,
      basis: g,
      ...undoable,
    };
    if (route === "cli" || act === "set") {
      if (route === "api" && Object.keys(fields).length)
        steps.unshift({ call: "routing-groups/update", body: { id: gid, ...fields } });
      // The management API has no field this plugin knows for these: the CLI sets them by either route.
      if (route === "api" && extra.length)
        steps.push({ cli: ["group", "set", gid, ...extra.map(({ f, v }) => `${f.arg}=${f.cli(v)}`)] });
      if (act === "set") steps.push(readBack(route, gid));
      return { title, steps, change };
    }
    return single(title, { call: "routing-groups/create", body: { name: id, ...fields } }, change);
  },
};
