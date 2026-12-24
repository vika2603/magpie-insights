// A history of magpie's configuration as this service reads it: gateway keys, account groups, routing groups,
// providers and the settings the assistant may read, each kept as a compact snapshot whenever a reading differs from the
// one before, beside the action cards confirmed meanwhile. magpie keeps no history of its own, so a change is seen
// between two readings: after the earlier one and by the later. Snapshots hold the fields that describe the
// configuration only, never a key; the file is bounded in readings per section and in age.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ImpactQuery } from "./tools/impact.ts";
import { isRecord, maskDeep } from "./util.ts";

export type ConfigSection = "keys" | "accountGroups" | "routingGroups" | "providers" | "settings";

export const CONFIG_SECTIONS: readonly ConfigSection[] = [
  "keys",
  "accountGroups",
  "routingGroups",
  "providers",
  "settings",
];

/** One reading of a section: each item by its id, as its fields describe it. */
export interface ConfigReading {
  at: number;
  items: Record<string, ConfigItem>;
}

export interface ConfigItem {
  name: string;
  fields: Record<string, unknown>;
}

/** A field of an item that differs between two readings: a list by what it gained and lost, else before and after. */
export type FieldChange =
  | { field: string; added: unknown[]; removed: unknown[] }
  | { field: string; before: unknown; after: unknown };

export interface ConfigChange {
  section: ConfigSection;
  /** The reading that saw it, and the one before, between which it happened (ms). */
  seenAt: number;
  since: number;
  item: string;
  id: string;
  change: "added" | "removed" | "changed";
  fields?: FieldChange[];
}

/** An action card the user confirmed, as it ran. */
export interface CardDecision {
  at: number;
  tool: string;
  title: string;
  status: string;
  subject: string;
  /** Planned from a card's Undo, by the user rather than the assistant. */
  undo?: boolean;
  /** The traffic it is about, to compare what that came to before and after. */
  query?: ImpactQuery;
}

interface SavedHistory {
  version: 2;
  sections: Partial<Record<ConfigSection, ConfigReading[]>>;
  decisions: CardDecision[];
}

/** Readings kept per section; and how old a reading or decision may get. */
const MAX_READINGS = 30;
const MAX_DECISIONS = 200;
const MAX_AGE_MS = 60 * 24 * 3600_000;

const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const text = (v: unknown): string => (typeof v === "string" ? v : "");

/** `v`'s fields of `keys` that are set: an empty list, an empty text, null and undefined are left out. */
function pick(v: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of keys) {
    const x = v[k];
    if (x === undefined || x === null || x === "" || (Array.isArray(x) && !x.length)) continue;
    out[k] = x;
  }
  return out;
}

/** A gateway key's limits as fields compare: those that cap something, without when each was last reset. */
function limitsOf(k: Record<string, unknown>): unknown[] {
  return [k.limit, ...list(k.moreLimits)]
    .filter(isRecord)
    .filter((l) => Number(l.tokens) > 0 || Number(l.cost) > 0 || Number(l.usedPct) > 0)
    .map(({ since: _, ...l }) => l);
}

type Digest = (body: unknown) => Record<string, ConfigItem> | null;

const byId = (rows: unknown[], fields: (r: Record<string, unknown>) => Record<string, unknown>) => {
  const out: Record<string, ConfigItem> = {};
  for (const r of rows)
    if (isRecord(r) && text(r.id)) out[text(r.id)] = { name: text(r.name) || text(r.id), fields: fields(r) };
  return out;
};

/** What a section keeps of magpie's answer: the fields that describe the configuration, never keys or usage. */
const DIGESTS: Record<string, [ConfigSection, Digest]> = {
  "admin/gateway-keys": [
    "keys",
    (b) =>
      isRecord(b)
        ? byId(list(b.keys), (k) => ({
            ...pick(k, [
              "off",
              "admin",
              "models",
              "accounts",
              "maxConcurrency",
              "maxSessions",
              "readOnly",
              "quotas",
              "memory",
            ]),
            ...(limitsOf(k).length ? { limits: limitsOf(k) } : {}),
          }))
        : null,
  ],
  "admin/account-groups": [
    "accountGroups",
    (b) => (isRecord(b) ? byId(list(b.groups), (g) => pick(g, ["accounts"])) : null),
  ],
  "admin/routing-groups": [
    "routingGroups",
    (b) =>
      isRecord(b)
        ? byId(list(b.groups), (g) => pick(g, ["members", "patterns", "routing", "affinity", "compact", "note"]))
        : null,
  ],
  "admin/providers": [
    "providers",
    (b) =>
      isRecord(b)
        ? byId(list(b.providers), (p) => ({
            ...pick(p, ["preset", "off", "switchOnly", "routing", "fallback", "maxConcurrency"]),
            // Each model the vendor has comes with whether magpie offers it; what the vendor adds is no change here.
            models: list(p.models)
              .filter((m) => !isRecord(m) || m.on !== false)
              .map((m) => (isRecord(m) ? text(m.id) : text(m)))
              .filter(Boolean)
              .sort(),
          }))
        : null,
  ],
};

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** How one item's fields differ between two readings. */
function fieldChanges(a: Record<string, unknown>, b: Record<string, unknown>): FieldChange[] {
  const out: FieldChange[] = [];
  for (const field of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
    const x = a[field];
    const y = b[field];
    if (same(x, y)) continue;
    if ((Array.isArray(x) || x === undefined) && (Array.isArray(y) || y === undefined)) {
      const xs = list(x).map((v) => JSON.stringify(v));
      const ys = list(y).map((v) => JSON.stringify(v));
      const added = ys.filter((v) => !xs.includes(v)).map((v) => JSON.parse(v));
      const removed = xs.filter((v) => !ys.includes(v)).map((v) => JSON.parse(v));
      // A list whose items only moved is a change of order.
      out.push(added.length || removed.length ? { field, added, removed } : { field, before: x, after: y });
    } else {
      out.push({ field, before: x ?? null, after: y ?? null });
    }
  }
  return out;
}

/** The changes from reading `a` to reading `b` of a section. */
export function diffReadings(section: ConfigSection, a: ConfigReading, b: ConfigReading): ConfigChange[] {
  const out: ConfigChange[] = [];
  const base = { section, seenAt: b.at, since: a.at };
  for (const [id, item] of Object.entries(b.items)) {
    const was = a.items[id];
    if (!was) out.push({ ...base, id, item: item.name, change: "added", fields: fieldChanges({}, item.fields) });
    else {
      const fields = fieldChanges(was.fields, item.fields);
      if (was.name !== item.name) fields.unshift({ field: "name", before: was.name, after: item.name });
      if (fields.length) out.push({ ...base, id, item: item.name, change: "changed", fields });
    }
  }
  for (const [id, item] of Object.entries(a.items))
    if (!b.items[id]) out.push({ ...base, id, item: item.name, change: "removed" });
  return out;
}

export class ConfigHistory {
  readonly file: string | null;
  /** The magpie address whose configuration this is; a reading sent to another is not kept. Null takes any. */
  readonly address: string | null;
  private data: SavedHistory = { version: 2, sections: {}, decisions: [] };

  constructor(file: string | null, address: string | null = null) {
    this.file = file;
    this.address = address;
    if (!file) return;
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<Omit<SavedHistory, "version">> & {
        version?: number;
      };
      if ((raw?.version !== 1 && raw?.version !== 2) || !isRecord(raw.sections)) return;
      const sections = { ...raw.sections };
      // Version 1 kept every model a vendor lists, which the models magpie offers can't be compared with.
      if (raw.version === 1) delete sections.providers;
      this.data = { version: 2, sections, decisions: list(raw.decisions) as CardDecision[] };
    } catch {
      // No history yet, or a file that does not parse: it starts over.
    }
  }

  /**
   * Notes magpie's answer of `path` (as Magpie.get names paths) when it is one the history keeps; `from` is the address
   * the read was sent to, which may no longer be the one this service reads once the answer arrives.
   */
  noteAnswer(path: string, body: unknown, { at = Date.now(), from }: { at?: number; from?: string } = {}): void {
    const digest = DIGESTS[path];
    if (!digest || (this.address && from && from !== this.address)) return;
    const items = digest[1](body);
    if (items) this.record(digest[0], items, at);
  }

  /** Keeps a reading of `section` when it differs from the latest; true when it did. */
  record(section: ConfigSection, items: Record<string, ConfigItem>, at = Date.now()): boolean {
    const clean = maskDeep(items) as Record<string, ConfigItem>;
    const readings = this.data.sections[section] ?? [];
    const last = readings.at(-1);
    if (last && same(last.items, clean)) return false;
    readings.push({ at, items: clean });
    const old = at - MAX_AGE_MS;
    // The oldest reading kept is the base the next one is compared with, so one is kept whatever its age.
    while (readings.length > MAX_READINGS || (readings.length > 1 && readings[0].at < old && readings[1].at < old))
      readings.shift();
    this.data.sections[section] = readings;
    this.save();
    return true;
  }

  /** Notes a confirmed action card as it ran. */
  noteDecision(d: CardDecision): void {
    const old = d.at - MAX_AGE_MS;
    this.data.decisions = [...this.data.decisions.filter((x) => x.at >= old), d].slice(-MAX_DECISIONS);
    this.save();
  }

  /** The changes seen by readings from `from` to `to` (ms), oldest first, of one section or all. */
  changes(from: number, to = Date.now(), section?: ConfigSection): ConfigChange[] {
    const out: ConfigChange[] = [];
    for (const s of section ? [section] : CONFIG_SECTIONS) {
      const readings = this.data.sections[s] ?? [];
      for (let i = 1; i < readings.length; i++)
        if (readings[i].at >= from && readings[i].at <= to) out.push(...diffReadings(s, readings[i - 1], readings[i]));
    }
    return out.sort((a, b) => a.seenAt - b.seenAt);
  }

  /** When each section was first and last read, and how many readings differ. */
  coverage(): Partial<Record<ConfigSection, { first: number; last: number; readings: number }>> {
    const out: Partial<Record<ConfigSection, { first: number; last: number; readings: number }>> = {};
    for (const s of CONFIG_SECTIONS) {
      const r = this.data.sections[s];
      if (r?.length) out[s] = { first: r[0].at, last: r[r.length - 1].at, readings: r.length };
    }
    return out;
  }

  /** The confirmed action cards from `from` to `to` (ms). */
  decisions(from: number, to = Date.now()): CardDecision[] {
    return this.data.decisions.filter((d) => d.at >= from && d.at <= to);
  }

  private save(): void {
    if (!this.file) return;
    const tmp = `${this.file}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(tmp, JSON.stringify(this.data), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch {
      // The history stays in memory; the next change writes it again.
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        /* nothing more to do */
      }
    }
  }
}

let active = new ConfigHistory(null);

/** The history of the magpie this service reads; one in memory until the service gives it a file. */
export const configHistory = (): ConfigHistory => active;

/** Makes `history` the one every reading and decision goes to, as when the service switches to another magpie. */
export function setConfigHistory(history: ConfigHistory): void {
  active = history;
}
