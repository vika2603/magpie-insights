// The manage_magpie tool: lifting an account's rest, updating magpie and choosing how it updates, and updating or
// switching its plugins. A rest is lifted through magpie's own API, which takes it only from magpie's computer; the rest
// runs the magpie CLI. Updating restarts magpie, which cuts the requests in flight and this assistant's own turn.
import { msg, t } from "../../../shared/i18n.ts";
import type { ActionImpactLine } from "../../../shared/types.ts";
import { loadLookup } from "../../lookup.ts";
import { activeCooldowns, debugFallback } from "../../util.ts";
import { cliRead, onOff, rowIf } from "../change.ts";
import { assertPositional, runMagpieCli } from "../cli.ts";
import { isOwnSpec, isPathSpec, OWN_PACKAGE, tildify } from "../readSystem.ts";
import type { PlannedSteps, ToolArgs, WritePlanContext, WriteToolSpec } from "../types.ts";
import { toolSchema } from "../types.ts";
import { single } from "./common.ts";

const ACTIONS = ["lift-rest", "update", "update-channel", "update-auto", "plugin-update", "plugin-on", "plugin-off"];
const CHANNELS = ["stable", "daily", "every"];
const EVERY = ["30m", "1h", "6h", "24h"];
/** magpie's updateEvery setting, in minutes, as `update auto` names it. */
const EVERY_OF_MINUTES: Record<number, string> = { 30: "30m", 60: "1h", 360: "6h", 1440: "24h" };

/** How long a CLI step may run: an update waits up to 10 minutes for the requests in flight, after its download. */
const UPDATE_MS = 15 * 60_000;
const PLUGIN_UPDATE_MS = 10 * 60_000;

/** What `magpie update` prints when there was nothing newer to install, so nothing restarted. */
const UP_TO_DATE = String.raw`\b(?:is|are|already) up to date\b|\bis the latest\b|\bno newer\b`;
/** What `magpie plugin update` prints for Insights when it was already at its newest version. */
const OWN_UP_TO_DATE = String.raw`up to date:?\s+\S*${OWN_PACKAGE}|${OWN_PACKAGE}\S*\s+(?:is\s+)?(?:already\s+)?up to date`;

/** A setting's value as `magpie settings get <key> --json` prints it; undefined when it cannot be read. */
async function settingOf(bin: string | undefined, key: string): Promise<unknown> {
  const out = await cliRead(bin, ["settings", "get", key, "--json"]);
  if (out === null) return undefined;
  try {
    return JSON.parse(out);
  } catch {
    return undefined;
  }
}

/** The account a call names among those cooling down now, with magpie's name of its rest. */
async function coolingAccount(args: ToolArgs, ctx: WritePlanContext) {
  const want = assertPositional(args.account, "account").toLowerCase();
  const [trace, lookup] = await Promise.all([ctx.magpie.trace(), loadLookup(ctx.magpie)]);
  const cooling = Object.entries(activeCooldowns(trace?.lifted)).map(([key, until]) => {
    const at = key.indexOf("@");
    const provider = at > 0 ? key.slice(0, at) : "";
    const user = at > 0 ? key.slice(at + 1) : key;
    const info =
      lookup.byUser.get(`${provider}/${user}`.toLowerCase()) || lookup.byPin.get(`${provider}/${user}`.toLowerCase());
    const names = [key, user, `${provider}/${user}`, info?.email, info?.alias, info?.cliName, info?.name, info?.human];
    return { key, until, name: info?.human || user, names: names.filter(Boolean).map((n) => String(n).toLowerCase()) };
  });
  const hit = cooling.find((c) => c.names.includes(want));
  if (!hit)
    throw new Error(
      cooling.length
        ? `${String(args.account)} is not cooling down now. Accounts cooling down: ${cooling.map((c) => c.name).join(", ")}`
        : `${String(args.account)} is not cooling down now; no account is.`,
    );
  return hit;
}

/** A plugin of magpie's list: its spec, and whether it is on. */
interface ListedPlugin {
  spec: string;
  on: boolean;
}

/** The plugins of `magpie plugin list --json`, by spec and whether each is on; null when it cannot be read. */
async function pluginList(bin: string | undefined): Promise<ListedPlugin[] | null> {
  const r = bin ? await runMagpieCli(["plugin", "list", "--json"], { bin, json: true }) : null;
  const data = r?.data && typeof r.data === "object" ? (r.data as { plugins?: unknown }) : null;
  if (!data || !Array.isArray(data.plugins)) return null;
  return data.plugins.flatMap((p) =>
    p && typeof p === "object" && typeof (p as { spec?: unknown }).spec === "string"
      ? [{ spec: String((p as { spec: string }).spec), on: (p as { off?: unknown }).off !== true }]
      : [],
  );
}

/** A plugin of magpie's list by its spec, the end of its path or its package name. */
async function pluginNamed(args: ToolArgs, bin: string | undefined): Promise<ListedPlugin> {
  const want = assertPositional(args.plugin, "plugin");
  const list = (await pluginList(bin)) ?? [];
  const lower = want.toLowerCase();
  const hit =
    list.find((p) => p.spec === want || tildify(p.spec) === want) ||
    list.find((p) => p.spec.toLowerCase().split(/[/:]/).pop() === lower) ||
    list.find((p) => p.spec.toLowerCase().includes(lower));
  if (!hit)
    throw new Error(
      list.length
        ? `No plugin named ${want}. magpie's plugins: ${list.map((p) => tildify(p.spec)).join(", ")}`
        : `No plugin named ${want}: magpie lists no plugins here.`,
    );
  return hit;
}

const restartLine = (): ActionImpactLine => ({
  tone: "danger",
  text: t(
    "Every request through magpie stops while it restarts, this assistant's own included: this reply ends once you confirm. Ask again when magpie is back.",
  ),
});

async function planUpdate(args: ToolArgs, ctx: WritePlanContext): Promise<PlannedSteps> {
  const force = args.force === true;
  const status = ctx.bin ? await runMagpieCli(["status", "--json"], { bin: ctx.bin, json: true }) : null;
  const version =
    status?.data && typeof status.data === "object" ? String((status.data as { version?: unknown }).version ?? "") : "";
  const trace = await Promise.resolve()
    .then(() => ctx.magpie.trace())
    .catch(debugFallback("read magpie's trace for the requests in flight", null));
  const inFlight = (trace?.routes || []).filter((r) => r.done === false).length;
  return single(
    force ? t("Update magpie and restart it at once") : t("Update magpie and restart it"),
    { cli: ["update", ...(force ? ["--force"] : [])], timeoutMs: UPDATE_MS },
    {
      subject: { kind: "magpie", name: "magpie" },
      rows: [{ label: t("Version"), before: version || null, after: t("The newest release") }],
      effect: force
        ? t(
            "If a newer release is out, magpie installs it and restarts into it at once, cutting the requests in flight.",
          )
        : t(
            "If a newer release is out, magpie installs it and restarts into it, waiting up to 10 minutes for the requests in flight to finish.",
          ),
      impact: [
        restartLine(),
        ...(inFlight
          ? [
              {
                tone: force ? ("danger" as const) : ("warn" as const),
                text: t("{n} {n:request is|requests are} in flight now.", { n: inFlight }),
              },
            ]
          : []),
      ],
      risk: "high",
      noUndo: t("The card can't go back to the version before."),
      endsTurn: { unless: UP_TO_DATE },
      basis: version || null,
    },
  );
}

async function planUpdateChannel(args: ToolArgs, ctx: WritePlanContext): Promise<PlannedSteps> {
  const channel = String(args.channel ?? "").trim();
  if (!CHANNELS.includes(channel)) throw new Error(`channel must be one of ${CHANNELS.join(", ")}`);
  const raw = await settingOf(ctx.bin, "updateChannel");
  // An empty updateChannel is the default, every version as it comes out.
  const before = typeof raw === "string" ? raw || "every" : null;
  return single(
    t("Have magpie's updates offer the {channel} channel", { channel }),
    { cli: ["update", "channel", channel] },
    {
      subject: { kind: "magpie", name: "magpie" },
      rows: rowIf(t("Update channel"), before, channel),
      effect: t(
        "Updates offer the versions of this channel: stable once a week, daily once a day after its tests, every as each comes out. Nothing is installed now.",
      ),
      risk: "low",
      basis: before,
      ...(before ? { undo: { tool: "manage_magpie", args: { action: "update-channel", channel: before } } } : {}),
    },
  );
}

async function planUpdateAuto(args: ToolArgs, ctx: WritePlanContext): Promise<PlannedSteps> {
  if (typeof args.auto !== "boolean") throw new Error("auto (true or false) is required for update-auto");
  const mode = args.mode === undefined ? "" : String(args.mode);
  const every = args.every === undefined ? "" : String(args.every);
  if (mode && mode !== "download" && mode !== "notify") throw new Error("mode must be download or notify");
  if (every && !EVERY.includes(every)) throw new Error(`every must be one of ${EVERY.join(", ")}`);
  const [noAuto, noDownload, minutes] = await Promise.all([
    settingOf(ctx.bin, "noAutoUpdate"),
    settingOf(ctx.bin, "noAutoDownload"),
    settingOf(ctx.bin, "updateEvery"),
  ]);
  const read = typeof noAuto === "boolean" && typeof noDownload === "boolean" && typeof minutes === "number";
  const was = read
    ? { auto: !noAuto, mode: noDownload ? "notify" : "download", every: EVERY_OF_MINUTES[minutes] || "" }
    : null;
  const modeName = (m: string) => (m === "notify" ? t("Only say it is out") : t("Download it at once"));
  const rows = [
    ...rowIf(t("Look for updates by itself"), was ? onOff(was.auto) : null, onOff(args.auto)),
    ...(mode ? rowIf(t("A new release"), was ? modeName(was.mode) : null, modeName(mode)) : []),
    ...(every ? rowIf(t("How often it looks"), was?.every || null, every) : []),
  ];
  return single(
    args.auto ? t("Have magpie look for updates by itself") : t("Stop magpie looking for updates by itself"),
    { cli: ["update", "auto", args.auto ? "on" : "off", ...(mode ? [mode] : []), ...(every ? [every] : [])] },
    {
      subject: { kind: "magpie", name: "magpie" },
      rows,
      effect: args.auto
        ? t("The magpie app looks for a newer release by itself; nothing is installed now.")
        : t("The magpie app no longer looks for a newer release; magpie update still installs one."),
      risk: "low",
      basis: was,
      ...(was?.every
        ? { undo: { tool: "manage_magpie", args: { action: "update-auto", ...was } } }
        : { noUndo: t("magpie's current value couldn't be read, so the card can't undo this.") }),
    },
  );
}

async function planPluginUpdate(ctx: WritePlanContext): Promise<PlannedSteps> {
  const list = await pluginList(ctx.bin);
  // A path install is not updated; Insights from npm or git is, and restarts when a newer version is out.
  const own = list?.find((p) => isOwnSpec(p.spec));
  const self = Boolean(own && !isPathSpec(own.spec));
  const impact: ActionImpactLine[] = [];
  if (self)
    impact.push({
      tone: "danger",
      text: t(
        "Insights itself was installed from npm or git, so it is among them: if a newer version is out, its page and this reply restart once you confirm.",
      ),
    });
  else if (!list)
    impact.push({
      tone: "warn",
      text: t("magpie's plugin list couldn't be read, so whether Insights itself restarts is unknown."),
    });
  return single(
    t("Update magpie's community plugins"),
    { cli: ["plugin", "update"], timeoutMs: PLUGIN_UPDATE_MS },
    {
      subject: { kind: "plugin", name: t("Every community plugin") },
      rows: [],
      effect: t(
        "magpie installs the newest version of each plugin it installed from npm or git, and restarts those it updates; a request one of them serves at that moment may fail.",
      ),
      impact,
      risk: self ? "high" : "medium",
      noUndo: t("The card can't put back the versions before."),
      ...(self ? { endsTurn: { when: OWN_PACKAGE, unless: OWN_UP_TO_DATE } } : {}),
    },
  );
}

async function planPlugin(args: ToolArgs, ctx: WritePlanContext, on: boolean): Promise<PlannedSteps> {
  const plugin = await pluginNamed(args, ctx.bin);
  const shown = tildify(plugin.spec);
  const own = isOwnSpec(plugin.spec);
  return single(
    on ? t("Turn on plugin {name}", { name: shown }) : t("Turn off plugin {name}", { name: shown }),
    { cli: ["plugin", on ? "on" : "off", plugin.spec] },
    {
      subject: { kind: "plugin", name: shown },
      rows: rowIf(t("Plugin"), onOff(plugin.on), onOff(on)),
      effect: on
        ? t("magpie starts the plugin: what it adds (providers, sign-ins, pages, gateway hooks) works again.")
        : t("magpie stops the plugin: the providers, sign-ins, pages and gateway hooks it adds stop at once."),
      risk: on ? "medium" : "high",
      basis: plugin.on,
      ...(own && !on
        ? {
            blocked: t(
              "This is Insights itself: turning it off from its own assistant ends this page and the assistant at once. Run magpie plugin off in a terminal if you mean it.",
            ),
          }
        : { undo: { tool: "manage_magpie", args: { action: on ? "plugin-off" : "plugin-on", plugin: plugin.spec } } }),
    },
  );
}

export const manageMagpie: WriteToolSpec = {
  name: "manage_magpie",
  kind: "write",
  label: msg("Manage magpie: cooldowns, updates and plugins"),
  schema: toolSchema(
    "manage_magpie",
    "Act on magpie itself: lift-rest ends a cooling-down account's rest now (local magpie only); update installs magpie's newest release and restarts magpie, which cuts requests in flight and ends this conversation's turn; update-channel picks which versions updates offer; update-auto sets whether the app looks for updates by itself; plugin-update installs the newest version of every community plugin; plugin-on and plugin-off turn one plugin on or off. After submission, it waits for the user to confirm before running.",
    {
      type: "object",
      properties: {
        action: { type: "string", enum: ACTIONS },
        account: {
          type: "string",
          description:
            "For lift-rest: the cooling account, by alias, email or provider/account (get_live_trace lists them)",
        },
        force: {
          type: "boolean",
          description:
            "For update: restart at once, cutting requests in flight, instead of waiting up to 10 minutes for them (default false)",
        },
        channel: { type: "string", enum: CHANNELS, description: "For update-channel" },
        auto: { type: "boolean", description: "For update-auto: whether the app looks for updates by itself" },
        mode: {
          type: "string",
          enum: ["download", "notify"],
          description: "For update-auto: download a new release at once, or only say it is out",
        },
        every: { type: "string", enum: EVERY, description: "For update-auto: how often it looks" },
        plugin: {
          type: "string",
          description: "For plugin-on/plugin-off: the plugin's spec or name as get_magpie_status lists it",
        },
        reason: { type: "string", description: "Reason for the action" },
      },
      required: ["action", "reason"],
    },
  ),
  async plan(args, ctx) {
    switch (args.action) {
      case "lift-rest": {
        if (ctx.magpie.remote)
          throw new Error(
            "magpie lifts a rest only when a program on its own computer asks; Insights is connected to a remote magpie. Tell the user to use Try now in that magpie's window.",
          );
        const c = await coolingAccount(args, ctx);
        return single(
          t("End account {account}'s cooldown now", { account: c.name }),
          { unrest: { key: c.key } },
          {
            subject: { kind: "account", name: c.name },
            rows: [{ label: t("Cooldown"), before: t("Cooling down"), after: t("Ended") }],
            notes: [{ text: t("It cools down until {time} now."), time: c.until }],
            effect: t(
              "magpie sends the account requests again at once. If the vendor still turns it away, magpie rests it again by itself.",
            ),
            risk: "low",
            noUndo: t("magpie rests the account again by itself if the vendor turns it away again."),
            basis: c.until,
          },
        );
      }
      case "update":
        return planUpdate(args, ctx);
      case "update-channel":
        return planUpdateChannel(args, ctx);
      case "update-auto":
        return planUpdateAuto(args, ctx);
      case "plugin-update":
        return planPluginUpdate(ctx);
      case "plugin-on":
        return planPlugin(args, ctx, true);
      case "plugin-off":
        return planPlugin(args, ctx, false);
      default:
        throw new Error(`Unknown action: ${String(args.action)}. Use one of ${ACTIONS.join(", ")}`);
    }
  },
};
