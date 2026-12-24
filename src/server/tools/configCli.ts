// magpie CLI listings as JSON for the assistant's configuration reads: the gateway keys, account groups, providers,
// routing groups and agents, which the CLI prints as aligned columns only, and the settings it gives as JSON. Credentials in them are
// left out, not only masked: the model has no use for them.

import { readableSetting, runMagpieCli } from "./cli.ts";

/** Cells of a line of an aligned CLI listing: columns are two or more spaces apart. */
const cellsOf = (line: string): string[] => line.trim().split(/\s{2,}/);

const lines = (text: string): string[] => text.split("\n").filter((l) => l.trim());

/** Columns of `magpie gateway-key list` the model is given; GATEWAY KEY, the masked key itself, is left out. */
const KEY_COLUMNS: Record<string, string> = {
  ID: "id",
  NAME: "name",
  STATE: "state",
  LIMIT: "limit",
  MODELS: "models",
  ACCOUNTS: "accounts",
  ACCESS: "access",
};

export type CliKeys = { keys: Record<string, string>[]; unparsed?: number } | { keys: null; text: string };

/**
 * A listing under a header that starts with ID and NAME, as rows with the columns that `fields` names; null without the
 * header. Cells are read as the CLI separates them, by two or more spaces: masking shortens a cell, so columns no longer
 * line up with the header. `unparsed` counts the lines with more or fewer cells than it.
 */
function tableOf(
  text: string,
  fields: Readonly<Record<string, string>>,
): { rows: Record<string, string>[]; unparsed: number } | null {
  const all = lines(text);
  const at = all.findIndex((l) => /^\s*ID\s{2,}NAME\b/.test(l));
  if (at < 0) return null;
  const header = cellsOf(all[at]);
  let unparsed = 0;
  const rows = all.slice(at + 1).flatMap((l) => {
    const cells = cellsOf(l);
    if (cells.length !== header.length) {
      unparsed++;
      return [];
    }
    const row: Record<string, string> = {};
    header.forEach((name, k) => {
      const field = fields[name];
      if (field && cells[k]) row[field] = cells[k];
    });
    return row.id ? [row] : [];
  });
  return { rows, unparsed };
}

/**
 * `magpie gateway-key list` with the key column left out. A listing without its header is returned as its text with no
 * keys, unless it says there are none.
 */
export function parseGatewayKeys(text: string): CliKeys {
  const table = tableOf(text, KEY_COLUMNS);
  if (!table) return /\bno (gateway )?keys\b/i.test(text) ? { keys: [] } : { keys: null, text: text.slice(0, 500) };
  const { rows: keys, unparsed } = table;
  return unparsed ? { keys, unparsed } : { keys };
}

export async function cliGatewayKeys(bin: string): Promise<CliKeys> {
  const r = await runMagpieCli(["gateway-key", "list"], { bin });
  return r.ok ? parseGatewayKeys(r.stdout) : { keys: null, text: r.stderr.slice(0, 500) };
}

/** An account group and its members, each as the CLI's commands name it. */
export interface CliAccountGroup {
  id: string;
  name: string;
  accounts: { cliRef: string }[];
}

/** `magpie gateway-key groups`; null for a listing without its header that does not say there are none. */
export function parseAccountGroups(text: string): CliAccountGroup[] | null {
  const table = tableOf(text, { ID: "id", NAME: "name", ACCOUNTS: "accounts" });
  if (!table) return /\bno account groups\b/i.test(text) ? [] : null;
  return table.rows.map(({ id, name, accounts }) => ({
    id,
    name,
    accounts: accounts === "none" ? [] : accounts.split(",").map((cliRef) => ({ cliRef })),
  }));
}

export interface CliProvider {
  name: string;
  id: string;
  host: string;
  on: boolean;
  /** Why it is off, as the CLI words it; left out when on, where the cell names its key or sign-in. */
  state?: string;
  models?: string;
  usedBy?: string;
}

/** `magpie providers`: on (●) or off (○), its models' summary and the agents that use it. */
export function parseProviders(text: string): CliProvider[] {
  return lines(text).flatMap((l) => {
    const [name, id, host, state = "", models, ...after] = cellsOf(l);
    if (!host || !/^[●○]/.test(state)) return [];
    const on = state.startsWith("●");
    // A switched-off provider's "magpie provider on <id>" comes before the agents that use it.
    const usedBy = after.find((c) => c.startsWith("←"));
    return [
      {
        name,
        id,
        host,
        on,
        ...(on ? {} : { state: state.slice(1).trim() }),
        ...(models ? { models } : {}),
        ...(usedBy ? { usedBy: usedBy.slice(1).trim() } : {}),
      },
    ];
  });
}

export interface CliGroupMember {
  model: string;
  /** Why the member is not served now: its provider is off or does not offer it. It still belongs to the group. */
  notServed?: string;
}

export interface CliGroup {
  name: string;
  id: string;
  routing: string;
  note?: string;
  members: CliGroupMember[];
  usedBy?: string;
}

/** A member cell's model and the reason in its "(not served…)". */
function memberOf(cell: string): CliGroupMember {
  const m = /^(.*?)\s*\((not served[^)]*)\)\s*$/.exec(cell.trim());
  if (!m) return { model: cell.trim() };
  const why = m[2].replace(/^not served:?\s*/, "");
  return { model: m[1], notServed: why || "not served" };
}

/** `magpie groups`: each group's routing and members, and the lines after the list (removed and found groups). */
export function parseGroups(text: string): { groups: CliGroup[]; notes: string[] } {
  const groups: CliGroup[] = [];
  const notes: string[] = [];
  for (const l of lines(text)) {
    const [name, id = "", routingCell = "", membersCell = "", extra = ""] = cellsOf(l);
    if (!id.startsWith("group/")) {
      notes.push(l.trim());
      continue;
    }
    const [routing, ...rest] = routingCell.split(" ");
    const usedBy = extra.startsWith("←") ? extra.slice(1).trim() : "";
    groups.push({
      name,
      id: id.slice("group/".length),
      routing,
      ...(rest.length ? { note: rest.join(" ") } : {}),
      members: membersCell
        .split(/ · | → /)
        .filter((x) => x.trim())
        .map(memberOf),
      ...(usedBy ? { usedBy } : {}),
    });
  }
  return { groups, notes };
}

export interface GroupHead {
  name: string;
  id: string;
  /** magpie made the group from the providers that serve a model; changing it makes it the user's own. */
  found: boolean;
  /** The group is removed (hidden); `magpie group restore <id>` brings it back. */
  removed: boolean;
}

/**
 * The first line of `magpie group show <id>`: the group's name and `group/<id>`, followed, for a group magpie found
 * or one removed, by magpie's note saying so (showGroup in magpie's internal/cli/groups_cli.go).
 */
export function parseGroupHead(line: string): GroupHead | null {
  const m = /^\s*(.*?)\s+group\/(\S+)(?:\s+(.*?))?\s*$/.exec(line);
  if (!m) return null;
  const note = m[3] || "";
  return { name: m[1], id: m[2], found: /\bfound by magpie\b/.test(note), removed: /\bremoved\b/.test(note) };
}

export interface CliGroupShown {
  name: string;
  id: string;
  found?: boolean;
  removed?: boolean;
  fields: Record<string, string>;
  members: (CliGroupMember & { detail?: string })[];
}

/** `magpie group <id>`: its fields (routing, stays, context …) and each member with what it is or why it is not served. */
export function parseGroupShown(text: string): CliGroupShown | null {
  const all = text.split("\n");
  const head = parseGroupHead(all[0] || "");
  if (!head) return null;
  const fields: Record<string, string> = {};
  const members: CliGroupShown["members"] = [];
  let section = "";
  for (const l of all.slice(1)) {
    const field = /^\s+([a-z][a-z ]*?)\s{2,}(.*)$/.exec(l);
    if (field) section = field[1];
    const rest = field ? field[2] : l.trim();
    const member = /^\d+\s+(\S+)\s*(.*)$/.exec(rest);
    if (section === "models" && member) {
      const detail = member[2].trim();
      const reason = /^not served:?\s*(.*?)(?:,\s*skipped)?$/.exec(detail);
      members.push(
        reason
          ? { model: member[1], notServed: reason[1] || "not served" }
          : { model: member[1], ...(detail ? { detail } : {}) },
      );
    } else if (field && section !== "models" && rest) fields[section] = rest.trim();
  }
  return {
    name: head.name,
    id: head.id,
    ...(head.found ? { found: true } : {}),
    ...(head.removed ? { removed: true } : {}),
    fields,
    members,
  };
}

export interface CliAgent {
  agent: string;
  settings: string[];
  config?: string;
}

/** `magpie ls`: each agent, its settings (model first) and the file magpie wrote them to. */
export function parseAgents(text: string): CliAgent[] {
  return lines(text).flatMap((l) => {
    const [agent, ...cells] = cellsOf(l).filter((c) => c !== "·");
    if (!agent || !cells.length) return [];
    const last = cells[cells.length - 1];
    const config = /^[~/]/.test(last) ? last : "";
    return [{ agent, settings: config ? cells.slice(0, -1) : cells, ...(config ? { config } : {}) }];
  });
}

/** The settings the assistant may read (readableSetting), from `magpie settings list --json`. */
export async function cliSettings(
  bin: string,
): Promise<{ key: string; value: unknown; default?: unknown }[] | { error: string }> {
  const r = await runMagpieCli(["settings", "list", "--json"], { bin, json: true });
  if (!r.ok || !Array.isArray(r.data)) return { error: (r.ok ? "settings list gave no JSON" : r.stderr).slice(0, 300) };
  return r.data.flatMap((s: unknown) => {
    if (!s || typeof s !== "object" || !("key" in s) || typeof s.key !== "string" || !readableSetting(s.key)) return [];
    const value = "value" in s ? s.value : undefined;
    const def = "default" in s ? s.default : undefined;
    return [{ key: s.key, value, ...(def !== undefined && def !== value ? { default: def } : {}) }];
  });
}
