// The manage_routing_group tool: magpie's routing groups, their models, routing, stickiness, compaction and note.
import { msg, t } from "../../../shared/i18n.ts";
import type { ActionChangeRow, ActionRisk } from "../../../shared/types.ts";
import { cliRead, inSentence, joinNames, listText, parseRoutingGroup, readsCli, rowIf } from "../change.ts";
import { assertPositional } from "../cli.ts";
import type { ActionStep } from "../steps.ts";
import type { ChangeDraft, ToolArgs, WriteToolSpec } from "../types.ts";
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
  expiring: "expiring",
  fit: "fit",
};
/** Session stickiness ("stays") as magpie stores it (`affinity`; "" is auto). */
const STAYS: Record<string, string> = { auto: "", session: "session", turn: "turn", off: "off", strict: "strict" };

function compactOf(v: string): number {
  const m = /^(\d+(?:\.\d+)?)([km]?)$/i.exec(v.trim());
  if (!m) throw new Error(`Invalid compact threshold: ${v} (e.g. 200k)`);
  return Math.round(Number(m[1]) * ({ "": 1, k: 1e3, m: 1e6 }[m[2].toLowerCase() as "" | "k" | "m"] ?? 1));
}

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
  if (args.note !== undefined) cli.push(`note=${String(args.note).replace(/[\0\r\n]/g, " ")}`);
  if (cli.length <= 3)
    throw new Error("At least one property to change must be given (models/routing/stays/compact/note)");
  return cli;
}

export const manageRoutingGroup: WriteToolSpec = {
  name: "manage_routing_group",
  kind: "write",
  label: msg("Manage routing groups"),
  schema: toolSchema(
    "manage_routing_group",
    "Add, update or delete a magpie routing group (models, routing strategy such as smart/order/rotate/usage/pace/fast/cheap/drain, stays stickiness such as auto/session/turn/off/strict, compact threshold, and so on). After submission, it waits for the user to confirm before running.",
    {
      type: "object",
      properties: {
        action: { type: "string", enum: ["add", "set", "rm"] },
        idOrName: { type: "string", description: "Routing group ID (set/rm) or name (add)" },
        models: { type: "string", description: "Comma-separated model list; for set, a += or -= prefix may be used" },
        routing: {
          type: "string",
          description: "Routing strategy: smart/order/rotate/usage/pace/weight/free/fast/cheap/drain/expiring/fit",
        },
        stays: { type: "string", description: "Session stickiness: auto/session/turn/off/strict" },
        compact: { type: "string", description: "Compaction threshold such as 200k (optional)" },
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
    if (readsCli(ctx) && act !== "add") {
      const out = await cliRead(ctx.bin, ["group", id]);
      const shown = out === null ? null : parseRoutingGroup(out);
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
    if (act !== "add" && act !== "set") throw new Error(`Unknown routing group action: ${act}`);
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
      if (!steps.length && !Object.keys(fields).length)
        throw new Error("At least one property to change must be given (models/routing/stays/compact/note)");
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
    else if (!m && !routing && !stays && !compactArg) risk = "low";
    const undo: Record<string, unknown> = { action: "set", idOrName: g?.id };
    if (g) {
      if (m) undo.models = membersOf(g).join(",");
      if (routing) undo.routing = routingOf(g);
      if (stays) undo.stays = staysOf(g);
      if (compactArg) undo.compact = String(g.compact || 0);
      if (note !== undefined) undo.note = g.note || "";
    }
    let undoable: Pick<ChangeDraft, "undo" | "noUndo"> = {};
    if (act === "add" && g) undoable = { noUndo: t("The group it replaces can't be restored from the card.") };
    else if (act === "add" && state)
      undoable = { undo: { tool: "manage_routing_group", args: { action: "rm", idOrName: id } } };
    else if (act === "set" && g && !shownByCli && (!m || membersOf(g).length))
      undoable = { undo: { tool: "manage_routing_group", args: undo } };
    const change: ChangeDraft = {
      subject,
      rows,
      effect:
        act === "add"
          ? t("Agents pick the group as group/<id>, the id made from its name; a group of the same name is replaced.")
          : t("Requests to this group follow its new settings."),
      risk,
      basis: g,
      ...undoable,
    };
    if (route === "cli" || act === "set") {
      if (route === "api" && Object.keys(fields).length)
        steps.unshift({ call: "routing-groups/update", body: { id: gid, ...fields } });
      return { title, steps, change };
    }
    return single(title, { call: "routing-groups/create", body: { name: id, ...fields } }, change);
  },
};
