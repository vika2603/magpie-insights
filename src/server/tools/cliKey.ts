// What `magpie gateway-key limit|quotas|memory <id>` tell of one key: its limits in full, which the list of keys
// sums up, and two switches the list leaves out.
import type { GatewayKeyLimit } from "../magpie.ts";
import { cliRead, type StoredLimit } from "./change.ts";

/** A key's limits as the CLI shows them, costs to the cent, and what it used toward each. */
export interface ShownLimits {
  limits: StoredLimit[];
  used: GatewayKeyLimit[];
}

/** A limit's window as magpie words it: "day", "7-day cycle", "<account> <window> window"; null for any other. */
function windowOf(text: string): StoredLimit | null {
  if (/^(day|week|month|total)$/.test(text)) return { period: text };
  const cycle = /^(\d+)-(day|hour) cycle$/.exec(text);
  if (cycle?.[2] === "day") return { period: "days", days: Number(cycle[1]) };
  if (cycle) return { period: "hours", hours: Number(cycle[1]) };
  const account = /^(\S+\/\S+) (.+) window$/.exec(text);
  return account ? { period: "account", account: account[1], accountWindow: account[2] } : null;
}

/** Reads `magpie gateway-key limit <id>`; null when a limit in it is not in a form this knows. */
export function parseKeyLimits(text: string): ShownLimits | null {
  if (/: no limit\s*$/.test(text)) return { limits: [], used: [] };
  const blocks: Record<string, string>[] = [];
  for (const line of text.split("\n")) {
    const [, label, value] = /^([A-Z][a-z]+(?: \d+)?)\s{2,}(.*)$/.exec(line) ?? [];
    if (!label || label === "Key") continue;
    // The only limit of a key comes without a line that numbers it.
    if (/^Limit \d+$/.test(label) || !blocks.length) blocks.push({});
    blocks[blocks.length - 1][label] = value;
  }
  const out: ShownLimits = { limits: [], used: [] };
  for (const b of blocks) {
    const window = windowOf(/^this (.+), \d{4}-\d{2}-\d{2} /.exec(b.Window ?? "")?.[1] ?? "");
    if (!window) return null;
    const tokens = /^(\d+) used(?: of (\d+),.*\((.*)\))?/.exec(b.Tokens ?? "");
    const cost = /^\$([\d.]+) used(?: of \$([\d.]+))?/.exec(b.Cost ?? "");
    const stop = /^at (\d+)%/.exec(b.Stop ?? "");
    const models = /^(.+?): only their calls count/.exec(b.Models ?? "");
    out.limits.push({
      ...window,
      ...(cost?.[2] ? { cost: Number(cost[2]) } : {}),
      ...(tokens?.[2] ? { tokens: Number(tokens[2]) } : {}),
      ...(models ? { models: models[1].split(", ") } : {}),
      ...(stop ? { usedPct: Number(stop[1]) } : {}),
      ...(tokens?.[3]?.includes("cache reads") ? { cacheReads: true } : {}),
    });
    out.used.push({
      period: String(window.period),
      cost: Number(cost?.[1] ?? 0),
      costLimit: cost?.[2] ? Number(cost[2]) : null,
      tokens: Number(tokens?.[1] ?? 0),
      tokenLimit: tokens?.[2] ? Number(tokens[2]) : null,
    });
  }
  return out.limits.length ? out : null;
}

export async function shownLimits(bin: string | undefined, id: string): Promise<ShownLimits | null> {
  const text = await cliRead(bin, ["gateway-key", "limit", id]);
  return text === null ? null : parseKeyLimits(text);
}

const SWITCHES = {
  quotas: { on: /: told the quotas of/, off: /: told no quotas/ },
  memory: { on: /may read and save Magpie Memory/, off: /Magpie Memory only for the agents on this computer/ },
} as const;

/** Whether a key is told its quotas, or may use Magpie Memory; null when the CLI doesn't say. */
export async function shownSwitch(
  bin: string | undefined,
  what: keyof typeof SWITCHES,
  id: string,
): Promise<boolean | null> {
  const text = (await cliRead(bin, ["gateway-key", what, id])) ?? "";
  if (SWITCHES[what].on.test(text)) return true;
  return SWITCHES[what].off.test(text) ? false : null;
}
