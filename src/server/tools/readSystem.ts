// Read tools of the AI assistant about magpie itself: its version, updates, plugins and health (get_magpie_status),
// its release notes (read_magpie_release_notes), and the subscriptions' quotas over time with their reset and credits
// policies (inspect_quotas). What magpie's API does not answer comes from the local magpie CLI and from magpie's own
// state files that hold no secret. No tool asks magpie's update server or a vendor unless the call says so; the
// release notes are read from magpie's site, as magpie's What's new reads them.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { currentLang, msg, t } from "../../shared/i18n.ts";
import type { TrafficFigures } from "../../shared/types.ts";
import {
  type CardDecision,
  CONFIG_SECTIONS,
  type ConfigItem,
  type ConfigSection,
  configHistory,
} from "../configHistory.ts";
import { loadLookup } from "../lookup.ts";
import type { QuotaEntry, QuotaHistoryEntry, QuotasHistoryResponse, QuotasResponse, QuotaWindow } from "../magpie.ts";
import { debugFallback, maskDeep, round, safeErrorMessage } from "../util.ts";
import { assertPositional, readableSetting, runMagpieCli } from "./cli.ts";
import { trafficSince } from "./outcome.ts";
import type { CliResult, ReadToolSpec, ToolError } from "./types.ts";
import { toolSchema } from "./types.ts";

const defineReadTool = <R>(spec: ReadToolSpec<R>): ReadToolSpec<R> => spec;

const NOT_LOCAL =
  "This is read with the magpie CLI, which runs only on magpie's own computer: Insights is connected to a remote magpie, or magpie is not installed here. It is unknown, not absent.";

const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);

const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** A path with the home folder written as ~. */
export const tildify = (p: string): string => {
  const home = os.homedir();
  return home && p.startsWith(`${home}/`) ? `~${p.slice(home.length)}` : p;
};

/** A JSON file of magpie's state folder, or null when it is missing or does not parse. */
function stateFile(dir: string, name: string): unknown {
  if (!dir) return null;
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
  } catch {
    return null;
  }
}

/** This plugin's package name, as npm and magpie's plugin list name it. */
export const OWN_PACKAGE = "magpie-insights";

/** The folder Insights runs from, that of the package.json above the running file (dist/ or src/), and its version. */
function ownRoot(): { dir: string; version: string } | null {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 5; i++) {
    const pkg = stateFile(dir, "package.json");
    if (isRecord(pkg) && pkg.name === OWN_PACKAGE) return { dir, version: str(pkg.version) };
    dir = path.dirname(dir);
  }
  return null;
}

/** This plugin's name and version, and the folder it runs from. */
export function ownPlugin(): { name: string; version: string; folder: string } {
  const root = ownRoot();
  return { name: `${OWN_PACKAGE} (Insights)`, version: root?.version ?? "", folder: root ? tildify(root.dir) : "" };
}

const realPath = (p: string): string => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

/** Whether a plugin spec is a folder on this computer, rather than a package or a repository. */
export const isPathSpec = (spec: string): boolean => /^(?:[/~.]|[A-Za-z]:[\\/])/.test(spec.trim());

/**
 * Whether a plugin spec of magpie's list names Insights: its folder for a path install; its package name for one from
 * npm (`magpie-insights`, `npm:magpie-insights@0.2.0`) or a repository of that name.
 */
export function isOwnSpec(spec: string): boolean {
  const s = spec.trim();
  if (isPathSpec(s)) {
    const root = ownRoot();
    const full = s.startsWith("~") ? path.join(os.homedir(), s.slice(1)) : s;
    return Boolean(root) && realPath(full) === realPath(root?.dir ?? "");
  }
  let name = s.replace(/^npm:/, "").replace(/#.*$/, "");
  if (name.includes("://")) {
    try {
      name = new URL(name).pathname;
    } catch {
      return false;
    }
  }
  // The version after a package's name, after its scope's @ when it has one.
  name = name.startsWith("@") ? `@${name.slice(1).split("@")[0]}` : name.split("@")[0];
  return (
    name === OWN_PACKAGE ||
    name
      .replace(/\.git$/, "")
      .split(/[/:]/)
      .pop() === OWN_PACKAGE
  );
}

/** The value of each setting of `keys` in `magpie settings list --json`; only those keys are kept. */
function settingValues(r: CliResult, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!Array.isArray(r.data)) return out;
  for (const e of r.data) if (isRecord(e) && keys.includes(str(e.key))) out[str(e.key)] = e.value;
  return out;
}

const UPDATE_SETTINGS = [
  "updateChannel",
  "noAutoUpdate",
  "updateEvery",
  "noAutoDownload",
  "autoRestart",
  "updateSource",
];

/** A plugin of `magpie plugin list --json`: never its options, which may hold its keys. */
interface PluginState {
  spec: string;
  on: boolean;
  loaded: boolean;
  autoUpdate?: string;
}

function pluginOf(p: unknown, loaded: ReadonlySet<string>): PluginState | null {
  if (!isRecord(p) || !str(p.spec)) return null;
  return {
    spec: tildify(str(p.spec)),
    on: p.off !== true,
    loaded: loaded.has(str(p.spec)),
    ...(str(p.autoUpdate) ? { autoUpdate: str(p.autoUpdate) } : {}),
  };
}

/** Plugin updates magpie has found and made, from its state file plugin-updates.json. */
function pluginUpdates(dir: string): Record<string, unknown> | null {
  const f = stateFile(dir, "plugin-updates.json");
  if (!isRecord(f)) return null;
  const pick = (x: unknown, keys: string[]) =>
    isRecord(x) ? Object.fromEntries(keys.flatMap((k) => (str(x[k]) ? [[k, str(x[k])]] : []))) : null;
  // A package named by a git address may carry its credentials.
  return maskDeep({
    lastChecked: str(f.checked) || null,
    waiting: (Array.isArray(f.waiting) ? f.waiting : []).map((x) => pick(x, ["package", "version", "latest"])),
    latestUpdates: (Array.isArray(f.updated) ? f.updated : [])
      .slice(-5)
      .map((x) => pick(x, ["package", "from", "to", "at"])),
  }) as Record<string, unknown>;
}

interface StatusResult {
  plugin: ReturnType<typeof ownPlugin> & { inMagpie?: boolean; installedAs?: string };
  magpie: Record<string, unknown> | null;
  unreadable?: string;
  [k: string]: unknown;
}

const getMagpieStatus = defineReadTool({
  name: "get_magpie_status",
  kind: "read",
  label: msg("Read magpie's version, updates, plugins and health"),
  schema: toolSchema(
    "get_magpie_status",
    "Read the local magpie's version, role, start time and uptime, whether its gateway answers, its update channel and auto-update policy, the last update it installed, its plugins (on/off, pending updates) and built-in plugins, and this plugin's own version. Whether a newer magpie release is out is not known unless checkUpdate is true.",
    {
      type: "object",
      properties: {
        checkUpdate: {
          type: "boolean",
          description:
            "Ask magpie's update server whether a newer release is out (magpie update check). It contacts the update server: set it only when the user asks whether an update is available, and say that it was asked. Default false",
        },
      },
    },
  ),
  async execute(args, { magpie, bin }): Promise<StatusResult> {
    const plugin = ownPlugin();
    if (magpie.remote || !bin) return { plugin, magpie: null, unreadable: NOT_LOCAL };
    const [status, health, list, builtin, settings, check] = await Promise.all([
      runMagpieCli(["status", "--json"], { bin, json: true }),
      runMagpieCli(["healthcheck"], { bin, timeoutMs: 10000 }),
      runMagpieCli(["plugin", "list", "--json"], { bin, json: true }),
      runMagpieCli(["plugin", "builtin"], { bin }),
      runMagpieCli(["settings", "list", "--json"], { bin, json: true }),
      args.checkUpdate === true ? runMagpieCli(["update", "check"], { bin, timeoutMs: 30000 }) : null,
    ]);
    const s = isRecord(status.data) ? status.data : {};
    // gateway.json lies in magpie's state folder, wherever `magpie data` moved it.
    const dir = str(s.file) ? path.dirname(str(s.file)) : "";
    const started = Date.parse(str(s.started));
    const policy = settingValues(settings, UPDATE_SETTINGS);
    const last = stateFile(dir, "whatsnew-last-update.json");
    const lists = isRecord(list.data) ? list.data : {};
    const loaded = new Set(
      (Array.isArray(lists.loaded) ? lists.loaded : []).map((x) => (isRecord(x) ? str(x.spec) : "")),
    );
    const listed = Array.isArray(lists.plugins) ? lists.plugins : [];
    const plugins = listed.flatMap((p) => pluginOf(p, loaded) ?? []);
    const own = listed.find((p) => isRecord(p) && isOwnSpec(str(p.spec)));
    const onNewRelease = policy.noAutoDownload === true ? "notify" : "download";
    return {
      plugin: {
        ...plugin,
        inMagpie: Boolean(own),
        ...(isRecord(own) ? { installedAs: tildify(str(own.spec)) } : {}),
      },
      magpie: status.ok
        ? {
            version: str(s.version) || null,
            running: s.running !== false,
            role: str(s.role) || null,
            listen: str(s.addr) || null,
            started: str(s.started) || null,
            uptimeHours: Number.isFinite(started) ? Math.round((Date.now() - started) / 360000) / 10 : null,
          }
        : { error: status.stderr || "magpie status failed" },
      gateway: health.ok ? { answers: true } : { answers: false, detail: health.stderr || health.stdout },
      update: {
        channel: settings.ok ? str(policy.updateChannel) || "every" : null,
        autoCheck: settings.ok ? policy.noAutoUpdate !== true : null,
        checkEveryMinutes: typeof policy.updateEvery === "number" ? policy.updateEvery : null,
        onNewRelease: settings.ok ? onNewRelease : null,
        autoRestart: settings.ok ? policy.autoRestart === true : null,
        lastInstalled:
          isRecord(last) && str(last.version) ? { version: str(last.version), from: str(last.after) } : null,
        newerRelease: check
          ? {
              asked: "magpie update check asked magpie's update server just now",
              answer: (check.ok ? check.stdout : check.stderr || check.stdout).slice(0, 800),
            }
          : "not asked: set checkUpdate to ask magpie's update server",
      },
      plugins: list.ok ? plugins : { error: list.stderr || "magpie plugin list failed" },
      pluginUpdates: pluginUpdates(dir),
      builtinPlugins: builtin.ok ? builtin.stdout.slice(0, 1500) : null,
    };
  },
  summarize: (res) => {
    const version = res.magpie && typeof res.magpie.version === "string" ? res.magpie.version : "";
    if (!version) return t("magpie's version can't be read here");
    const hours = res.magpie?.uptimeHours;
    return typeof hours === "number"
      ? t("magpie {version} · up {hours} h", { version, hours })
      : t("magpie {version}", { version });
  },
});

/**
 * Where magpie's What's new reads release notes (update.NotesFeed in magpie's internal/update/notes.go): a list of
 * releases, newest first, asked by `after`, `upto`, `limit` and `lang`. MAGPIE_NOTES_FEED points it elsewhere, as it
 * does magpie's.
 */
const notesFeed = (): string => process.env.MAGPIE_NOTES_FEED || "https://usemagpie.ai/api/notes";

/** A release's page on GitHub, where its notes are when magpie's site can't give them. */
const releasePage = (version: string): string =>
  `https://github.com/yetone/magpie-releases/releases/tag/v${version.replace(/^v/, "")}`;

/** Releases one call gives at most, as many as magpie's What's new shows (update.MaxNotes). */
const NOTES_MAX = 40;
const NOTES_WHICH = ["current", "lastUpdate", "newer", "latest"] as const;
/** Where a release's notes in English end and its Chinese ones begin (update.InLang in magpie). */
const ZH_MARKER = "<!-- lang:zh -->";

/** A release's notes in `lang`, as magpie cuts notes that hold both languages. */
function inLang(md: string, lang: string): string {
  const i = md.indexOf(ZH_MARKER);
  if (i < 0) return md;
  const zh = md.slice(i + ZH_MARKER.length).trim();
  return lang === "zh" && zh ? zh : md.slice(0, i).trim();
}

/** A release's notes without their Install section, which says the same for every release. */
export function withoutInstall(md: string): string {
  const out: string[] = [];
  // The level of the Install heading being left out, 0 when none is.
  let skip = 0;
  for (const line of md.split("\n")) {
    const h = /^(#{1,6})\s+(.*?)\s*$/.exec(line);
    if (h && skip && h[1].length <= skip) skip = 0;
    // The heading in English or in Chinese, written as code points: the source holds no Chinese text.
    if (h && !skip && /^(install|\u5b89\u88c5)$/i.test(h[2])) {
      skip = h[1].length;
      continue;
    }
    if (!skip) out.push(line);
  }
  return out.join("\n").trim();
}

/**
 * magpie's source repository on GitHub's API, whose tags are its releases' versions (v0.1.5655). MAGPIE_SOURCE_API
 * points it elsewhere, for tests.
 */
const sourceApi = (): string => process.env.MAGPIE_SOURCE_API || "https://api.github.com/repos/yetone/magpie";
const SOURCE_PAGE = "https://github.com/yetone/magpie";

/** Commits one call lists at most, oldest first. */
const COMMITS_MAX = 40;
/** Lines and characters of a commit's body kept. */
const BODY_LINES = 3;
const BODY_CHARS = 400;

interface CommitLine {
  sha: string;
  subject: string;
  /** The first lines of its body, its first paragraph at most. */
  body?: string;
}

interface CommitsAnswer {
  asked: string;
  range: string;
  /** The comparison's page on GitHub, to cite. */
  url: string;
  total: number;
  list: CommitLine[];
  note?: string;
}

/** A commit's subject, and the first lines of its body's first paragraph. */
export function commitLine(sha: string, message: string): CommitLine {
  const [subject = "", ...rest] = message.replace(/\r\n/g, "\n").split("\n");
  const para =
    rest
      .join("\n")
      .trim()
      .split(/\n\s*\n/)[0] ?? "";
  const lines = para.split("\n").slice(0, BODY_LINES).join(" ").replace(/\s+/g, " ").trim();
  const body = lines.length > BODY_CHARS ? `${lines.slice(0, BODY_CHARS - 1)}…` : lines;
  return { sha: sha.slice(0, 10), subject: subject.trim(), ...(body ? { body } : {}) };
}

/** The commits of magpie's source after release `from` up to release `to`, from GitHub's compare API. */
async function releaseCommits(from: string, to: string): Promise<CommitsAnswer | ToolError> {
  const range = `v${from}...v${to}`;
  const url = `${SOURCE_PAGE}/compare/${range}`;
  const failed = (why: string): ToolError & { url: string } => ({
    error: `GitHub did not give the commits: ${why}`,
    url,
  });
  let res: Response;
  try {
    res = await fetch(`${sourceApi()}/compare/${range}?per_page=100`, {
      headers: { accept: "application/vnd.github+json", "user-agent": "magpie-insights" },
      signal: AbortSignal.timeout(20000),
    });
  } catch (e) {
    return failed(safeErrorMessage(e));
  }
  if (res.status === 403 || res.status === 429) {
    const reset = Number(res.headers.get("x-ratelimit-reset"));
    const when = Number.isFinite(reset) && reset > 0 ? `; it resets at ${new Date(reset * 1000).toISOString()}` : "";
    return failed(
      `it answered ${res.status}: without a token GitHub answers 60 requests an hour from this address, and they are used up${res.headers.get("x-ratelimit-remaining") === "0" ? "" : " or it refused for another reason"}${when}. Give the user the comparison's page instead`,
    );
  }
  if (res.status === 404) return failed(`it has no tag v${from} or v${to} in yetone/magpie (404)`);
  if (!res.ok) return failed(`it answered ${res.status}`);
  let body: unknown;
  try {
    body = await res.json();
  } catch (e) {
    return failed(safeErrorMessage(e));
  }
  const commits = isRecord(body) && Array.isArray(body.commits) ? body.commits : null;
  if (!isRecord(body) || !commits) return failed("its answer holds no commit list");
  const total = typeof body.total_commits === "number" ? body.total_commits : commits.length;
  const list = commits.flatMap((c) =>
    isRecord(c) && isRecord(c.commit) ? [commitLine(str(c.sha), str(c.commit.message))] : [],
  );
  const kept = list.slice(0, COMMITS_MAX);
  return {
    asked: "GitHub's compare API for magpie's source, just now: it answers 60 requests an hour without a token",
    range,
    url,
    total,
    list: kept,
    note: `${
      total > kept.length
        ? `The oldest ${kept.length} of ${total} commits are listed: ask a narrower range (a later since, or count 1) for the rest. `
        : ""
    }A commit's page is ${SOURCE_PAGE}/commit/<sha>.`,
  };
}

/** The release just before `version` in magpie's notes feed, null when there is none or the feed can't say. */
async function releaseBefore(version: string): Promise<string | null> {
  try {
    const res = await fetch(`${notesFeed()}?${new URLSearchParams({ upto: version, limit: "2", lang: "en" })}`, {
      headers: { "user-agent": "magpie-insights" },
      signal: AbortSignal.timeout(15000),
    });
    const body: unknown = res.ok ? await res.json() : null;
    const list = isRecord(body) && Array.isArray(body.releases) ? body.releases : [];
    const before = list.find((r) => isRecord(r) && str(r.version) && str(r.version) !== version);
    return isRecord(before) ? str(before.version) : null;
  } catch {
    return null;
  }
}

interface ReleaseNotesResult {
  asked: string;
  which: string;
  /** The version of the local magpie, null when it can't be read here. */
  running: string | null;
  lastUpdate?: { version: string; from: string };
  /** Releases the site gave for the call, before `count` kept the newest. */
  total: number;
  releases: { version: string; notes: string; url: string }[];
  notes?: string[];
  commits?: CommitsAnswer | ToolError;
}

const readReleaseNotes = defineReadTool({
  name: "read_magpie_release_notes",
  kind: "read",
  label: msg("Read magpie's release notes"),
  schema: toolSchema(
    "read_magpie_release_notes",
    "Read magpie's release notes, newest first, from magpie's site (usemagpie.ai), as magpie's own What's new does: what each release added, improved and fixed. It sends the site only versions and the language. Use it whenever the user asks what changed in magpie, what a version or an update brought, or what updating would bring; never describe magpie's changes from memory. The notes give a line per change; with commits, it also lists the commits of magpie's source behind those releases, whose messages say what a change does and why.",
    {
      type: "object",
      properties: {
        which: {
          type: "string",
          enum: [...NOTES_WHICH],
          description:
            "current: the running version's notes and those just before it (default). lastUpdate: every release the last update installed. newer: the releases after the running version, what updating would bring. latest: the newest releases out, whatever runs here.",
        },
        version: {
          type: "string",
          description:
            "A version such as 0.1.5655, read in place of the running one: current gives its notes and those before it, newer those after it.",
        },
        count: {
          type: "integer",
          description: `Releases to give at most, newest first; 10 by default, ${NOTES_MAX} at most.`,
        },
        commits: {
          type: "boolean",
          description: `Also list the commits of magpie's source (github.com/yetone/magpie), each with its subject and the first lines of its message, from the release before the oldest one given (or since) to the newest one given; with count 1, those of one release. Asks GitHub's API, which answers 60 requests an hour without a token; ${COMMITS_MAX} commits at most. Default false`,
        },
        since: {
          type: "string",
          description:
            "With commits: the release the commits start after, such as 0.1.5550, for a range up to the newest release given",
        },
      },
    },
  ),
  async execute(args, { magpie, bin }): Promise<ReleaseNotesResult | ToolError> {
    const which = str(args.which) || "current";
    if (!(NOTES_WHICH as readonly string[]).includes(which))
      return { error: `Unknown which: ${which}. Use ${NOTES_WHICH.join(", ")}` };
    const version = str(args.version).trim().replace(/^v/, "");
    if (version && !/^\d+(\.\d+)*$/.test(version))
      return { error: `Not a version: ${version}. Give one such as 0.1.5655` };
    const since = str(args.since).trim().replace(/^v/, "");
    if (since && !/^\d+(\.\d+)*$/.test(since)) return { error: `Not a version: ${since}. Give one such as 0.1.5550` };
    const count = Math.min(NOTES_MAX, Math.max(1, Math.floor(Number(args.count) || 10)));
    const lang = currentLang();

    let running: string | null = null;
    let last: { version: string; from: string } | null = null;
    if (!magpie.remote && bin) {
      const status = await runMagpieCli(["status", "--json"], { bin, json: true });
      const s = isRecord(status.data) ? status.data : {};
      running = str(s.version) || null;
      const f = str(s.file) ? stateFile(path.dirname(str(s.file)), "whatsnew-last-update.json") : null;
      if (isRecord(f) && str(f.version)) last = { version: str(f.version), from: str(f.after) };
    }
    const base = version || running;
    const notes: string[] = [];
    const q = new URLSearchParams();
    let shown = which;
    if (which === "lastUpdate" && last) {
      q.set("upto", last.version);
      if (last.from) q.set("after", last.from);
    } else if (which === "newer" && base) q.set("after", base);
    else if ((which === "current" || which === "lastUpdate") && base) {
      if (which === "lastUpdate")
        notes.push("magpie keeps no record of its last update here: the running version's notes are given");
      shown = "current";
      q.set("upto", base);
      q.set("limit", String(count));
    } else {
      if (which !== "latest")
        notes.push(`magpie's version can't be read here (${NOT_LOCAL}): the newest releases are given`);
      shown = "latest";
      q.set("limit", String(count));
    }
    q.set("lang", lang);

    const failed = (why: string): ToolError & { releasePage?: string } => ({
      error: `magpie's site did not give the release notes: ${why}`,
      ...(base ? { releasePage: releasePage(base) } : {}),
    });
    let body: unknown;
    try {
      const res = await fetch(`${notesFeed()}?${q}`, {
        headers: { "user-agent": "magpie-insights" },
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) return failed(`it answered ${res.status}`);
      body = await res.json();
    } catch (e) {
      return failed(safeErrorMessage(e));
    }
    const list = isRecord(body) && Array.isArray(body.releases) ? body.releases : null;
    if (!list) return failed("its answer holds no release list");
    const all = list.flatMap((r) =>
      isRecord(r) && str(r.version)
        ? [
            {
              version: str(r.version),
              notes: withoutInstall(inLang(str(r.notes), lang)),
              url: str(r.url) || releasePage(str(r.version)),
            },
          ]
        : [],
    );
    const releases = all.slice(0, count);
    if (all.length > releases.length)
      notes.push(
        `${all.length - releases.length} older releases left out: ask with a larger count, up to ${NOTES_MAX}`,
      );
    let commits: CommitsAnswer | ToolError | undefined;
    if (args.commits === true && releases.length) {
      const newest = releases[0].version;
      const oldest = releases[releases.length - 1].version;
      // The release before the oldest one given: the next one the site listed, else the one newer was asked after,
      // else the one the last update came from, else the site's release before it.
      const from =
        since ||
        all[releases.length]?.version ||
        (shown === "newer" ? base : null) ||
        (shown === "lastUpdate" ? last?.from : null) ||
        (await releaseBefore(oldest));
      commits = from
        ? await releaseCommits(from, newest)
        : { error: `magpie's site names no release before ${oldest}: give since to set where the commits start` };
    }
    return {
      asked: "magpie's site (usemagpie.ai), just now, as magpie's What's new asks it",
      which: shown,
      running,
      ...(shown === "lastUpdate" && last ? { lastUpdate: last } : {}),
      total: all.length,
      releases,
      ...(notes.length ? { notes } : {}),
      ...(commits ? { commits } : {}),
    };
  },
  summarize: (res) => {
    const notes =
      res.releases.length === 1
        ? t("magpie {version}'s release notes", { version: res.releases[0].version })
        : t("Release notes of {n} magpie versions", { n: res.releases.length });
    if (!res.commits || !("list" in res.commits)) return notes;
    return t("{notes} · {n} {n:commit|commits}", { notes, n: res.commits.total });
  },
});

/** Points kept per window line of the quota history; the latest ones, with every reset in them. */
const HISTORY_POINTS = 60;

/** Whether a quota entry is the account or provider the call names. */
export function matches(e: { provider?: string; user?: string; alias?: string; name?: string }, want: string): boolean {
  const w = want.toLowerCase();
  const p = (e.provider || "").toLowerCase();
  return [e.user, e.alias, e.name]
    .filter((x): x is string => Boolean(x))
    .some((x) => x.toLowerCase() === w || `${p}/${x.toLowerCase()}` === w);
}

/** Why magpie doesn't reckon a window's whole, by its codes (QuotaWindow.holdsWhy). */
const WHOLE_UNKNOWN: Record<string, string> = {
  low: "less than 5% of the window is used",
  clock: "the vendor gives no reset time",
  span: "the vendor doesn't say how long the window is",
  log: "the window began before magpie's records do",
  none: "magpie routed nothing through the account in it",
  credits: "some of its calls may have been paid from credits",
  balance: "its calls may have been paid from the account's balance",
};

const WHOLE_NOTE =
  "wholeWindow is magpie's estimate of what 100% of the window holds: the tokens (input and output, cache left out) and their cost at API prices that magpie routed through it, over the share used. Use of the account outside magpie makes the estimate too low, and the cost is no bill. wholeWindowUnknown says why there is no estimate; it says nothing of whether the account works.";

function wholeWindow(w: QuotaWindow): Record<string, unknown> {
  const { holds, holdsWhy } = w;
  if (holds?.tokens === undefined)
    return holdsWhy ? { wholeWindowUnknown: WHOLE_UNKNOWN[holdsWhy] ?? `magpie says "${holdsWhy}"` } : {};
  return {
    wholeWindow: {
      tokens: holds.tokens,
      ...(holds.priced && holds.cost ? { apiCostUsd: round(holds.cost, 2) } : {}),
      fromUsedPct: round(holds.used ?? 0, 1),
      ...(holds.prevAt ? { of: `the window before this one, last reckoned ${holds.prevAt}` } : {}),
    },
  };
}

/** The latest HISTORY_POINTS readings of a line as [time, percent left], and how many readings it has. */
function historyLine(line: NonNullable<QuotaHistoryEntry["lines"]>[number]) {
  const points = line.points || [];
  return {
    window: line.name,
    readings: points.length,
    points: points.slice(-HISTORY_POINTS).map((p) => [p.at, p.left]),
  };
}

/** The quota policies `magpie quota` prints for every account, each as the sentence it prints. */
const POLICIES: Record<string, string[]> = {
  autoReset: ["quota", "auto-reset"],
  autoResetLead: ["quota", "auto-reset", "lead"],
  autoResetDays: ["quota", "auto-reset", "days"],
  autoResetWait: ["quota", "auto-reset", "wait"],
  credits: ["quota", "credits"],
  alerts: ["quota", "alert"],
};

interface QuotasResult {
  accounts: Record<string, unknown>[];
  refreshed?: Record<string, unknown>;
  policies?: Record<string, string> | string;
  [k: string]: unknown;
}

const inspectQuotas = defineReadTool({
  name: "inspect_quotas",
  kind: "read",
  label: msg("Read quota history and reset policies"),
  schema: toolSchema(
    "inspect_quotas",
    "Read the subscriptions' and plans' quota windows as magpie last read them, what each whole window holds in tokens and at API prices by magpie's estimate, each window's readings over time (percent left, kept 45 days), the Codex rate-limit reset credits each account holds and when they expire, and the policies for using them: auto-reset, credits, and usage and balance alerts. Readings are magpie's latest, about a minute old; refresh reads one card from the vendor again.",
    {
      type: "object",
      properties: {
        account: {
          type: "string",
          description: "Optional account: its alias, email or provider/account. Omit for every account",
        },
        provider: { type: "string", description: "Optional provider id, such as codex or claude" },
        days: { type: "integer", description: "Days of history (1 to 45, default 7)" },
        history: { type: "boolean", description: "Include each window's readings over the days (default true)" },
        refresh: {
          type: "boolean",
          description:
            "Read the named provider's or account's card from the vendor again now (magpie quota refresh). For a Claude account it runs Claude Code's /usage, which spends a request of that account. Only when the user asks for a fresh reading; needs provider or account. Default false",
        },
      },
    },
  ),
  async execute(args, { magpie, bin }): Promise<QuotasResult | ToolError> {
    const account = String(args.account ?? "").trim();
    const provider = String(args.provider ?? "").trim();
    const days = Math.min(45, Math.max(1, Math.round(Number(args.days) || 7)));
    const local = !magpie.remote && Boolean(bin);
    let refreshed: Record<string, unknown> | undefined;
    if (args.refresh === true) {
      if (!account && !provider) return { error: "refresh needs a provider or an account" };
      if (!local) return { error: `Refreshing a quota card: ${NOT_LOCAL}` };
      // The card to read again: the provider's, or the one account the quotas name, by its email, alias or
      // provider/account; the CLI takes the provider and the account's email.
      let who = provider;
      let user = "";
      if (account) {
        const known = await magpie.quotas().catch(debugFallback<QuotasResponse>("read magpie's quotas", {}));
        const hits = (known.data || []).filter((e) => (!provider || e.provider === provider) && matches(e, account));
        if (hits.length !== 1)
          return {
            error: hits.length
              ? `${account} names ${hits.length} accounts (${hits.map((e) => `${e.provider}/${e.user}`).join(", ")}): give the provider too`
              : `No quota entry is named ${account}: give the account's email, its alias or provider/account as inspect_quotas lists them`,
          };
        if (hits[0].from)
          return { error: `${account} belongs to the remote magpie ${hits[0].from}: its card is read again there` };
        who = hits[0].provider;
        user = hits[0].user || "";
        if (!user) return { error: `${account} has no account to name to magpie quota refresh` };
      }
      const cli = [
        "quota",
        "refresh",
        assertPositional(who, "provider"),
        ...(user ? [assertPositional(user, "account")] : []),
      ];
      const r = await runMagpieCli([...cli, "--json"], { bin, timeoutMs: 90000, json: true });
      refreshed = {
        asked: `${cli.join(" ")}: read from the vendor just now`,
        ...(who.toLowerCase().includes("claude")
          ? { spent: "Reading a Claude account runs Claude Code's /usage, which spent a request of that account" }
          : {}),
        ...(r.ok ? {} : { error: r.stderr || "magpie quota refresh failed" }),
      };
    }
    const quotas = await (refreshed ? magpie.fetchJson<QuotasResponse>("quotas", false) : magpie.quotas()).catch(
      (e: unknown) => ({ error: safeErrorMessage(e) }),
    );
    if ("error" in quotas) return { error: String(quotas.error) };
    const want = (e: QuotaEntry): boolean =>
      (!provider || e.provider === provider) && (!account || matches(e, account));
    const entries = (quotas.data || []).filter(want);
    let lines: QuotaHistoryEntry[] = [];
    if (args.history !== false && entries.length) {
      const q = new URLSearchParams({ days: String(days) });
      if (provider) q.set("provider", provider);
      const res = await magpie
        .get<QuotasHistoryResponse>(`quotas/history?${q}`, { ttlMs: 120000 })
        .catch(debugFallback<QuotasHistoryResponse>("read magpie's quota history", {}));
      lines = (res.data || []).filter((h) =>
        entries.some((e) => e.provider === h.provider && (e.user || "") === (h.user || "")),
      );
    }
    const lookup = await loadLookup(magpie);
    const accounts = entries.map((e) => {
      const info = lookup.byUser.get(`${e.provider}/${e.user || ""}`.toLowerCase());
      const hist = lines.find((h) => h.provider === e.provider && (h.user || "") === (e.user || ""));
      return {
        account: info?.human || e.alias || e.user || e.name || e.provider,
        cliRef: info?.cliName || `${e.provider}/${e.alias || e.user || ""}`,
        provider: e.provider,
        kind: e.kind || undefined,
        plan: e.plan || undefined,
        balance: e.balance || undefined,
        readAt: e.readAt || null,
        keptReading: e.asOf ? `magpie returned a kept reading of ${e.asOf}` : undefined,
        planUntil: e.until || undefined,
        renew: e.renew || undefined,
        lastServedAt: e.lastServedAt || undefined,
        windows: (e.windows || []).map((w) => ({
          name: w.name,
          ...(w.text ? { text: w.display } : { usedPct: round(w.used, 1) }),
          resetsAt: w.resetsAt || null,
          ...(w.unlimited ? { unlimited: true } : {}),
          ...(w.aside ? { aside: true } : {}),
          ...(w.amount !== undefined ? { amount: w.amount, limit: w.limit, unit: w.unit } : {}),
          ...(w.runsOutAt ? { creditsExpire: { at: w.runsOutAt, amount: w.runsOut } } : {}),
          ...wholeWindow(w),
        })),
        ...(e.resets?.count
          ? {
              resetCredits: {
                count: e.resets.count,
                soonestExpires: e.resets.until || null,
                expires: (e.resets.each || []).map((x) => x.until || null),
              },
            }
          : {}),
        ...(hist ? { history: (hist.lines || []).map(historyLine) } : {}),
      };
    });
    let policies: QuotasResult["policies"] = NOT_LOCAL;
    if (local) {
      const read = await Promise.all(
        Object.entries(POLICIES).map(async ([k, cli]) => {
          const r = await runMagpieCli(cli, { bin, timeoutMs: 10000 });
          return [k, r.ok ? r.stdout : `unreadable: ${r.stderr || r.stdout}`] as const;
        }),
      );
      policies = Object.fromEntries(read);
    }
    return {
      ...(refreshed ? { refreshed } : {}),
      historyDays: args.history === false ? 0 : days,
      accounts,
      ...(account && !accounts.length ? { note: `No quota entry matches ${account}` } : {}),
      ...(accounts.length ? { wholeWindowNote: WHOLE_NOTE } : {}),
      policies,
    };
  },
  summarize: (res) =>
    res.refreshed
      ? t("{n} {n:account|accounts} · read from the vendor again", { n: res.accounts.length })
      : t("{n} {n:account|accounts}", { n: res.accounts.length }),
  shownIn: async () => ({ to: { view: "accounts" } }),
});

/** Confirmed cards, the latest first, whose traffic is compared. */
const WITH_TRAFFIC = 12;

/** The management API's reads the configuration history keeps, by their path under admin/. */
const ADMIN_SOURCES = ["gateway-keys", "account-groups", "routing-groups", "providers"];

const iso = (ms: number): string => new Date(ms).toISOString();

interface ChangesResult {
  days: number;
  changes: Record<string, unknown>[];
  [k: string]: unknown;
}

const configChanges = defineReadTool({
  name: "config_changes",
  kind: "read",
  label: msg("Read recent configuration changes"),
  schema: toolSchema(
    "config_changes",
    "What changed in magpie's configuration recently: gateway keys, account groups, routing groups, providers and the readable settings, field by field, newest first, beside the action cards the user confirmed in that time, the latest of them with what the traffic they are about came to since (requests, failures, requests magpie blocked, cost) and over the same hours before. Use it too when the user asks whether a change worked or what it did. magpie keeps no history, so Insights compares its own readings: a change is seen between two readings. Everything is read again first, so a change made just now shows.",
    {
      type: "object",
      properties: {
        days: { type: "integer", description: "How many days back (1 to 60, default 7)" },
        section: { type: "string", enum: CONFIG_SECTIONS, description: "Optional: one section only" },
      },
    },
  ),
  async execute(args, { magpie, bin, ledger }): Promise<ChangesResult> {
    const days = Math.min(60, Math.max(1, Math.round(Number(args.days) || 7)));
    const section = CONFIG_SECTIONS.find((x) => x === args.section);
    const history = configHistory();
    // The address the reads go to, which a settings save may change while they run.
    const sentTo = typeof magpie.base === "string" ? magpie.base : undefined;
    const unread: string[] = [];
    const reads: Promise<void>[] = [];
    if (magpie.hasAdmin)
      for (const p of ADMIN_SOURCES)
        reads.push(
          magpie
            .adminRead(p)
            .then((body) => history.noteAnswer(`admin/${p}`, body, { from: sentTo }))
            .catch((e: unknown) => {
              unread.push(`${p}: ${safeErrorMessage(e)}`);
            }),
        );
    else
      unread.push(
        "keys, account groups, routing groups and providers: Insights has no admin key, so only earlier readings are compared",
      );
    if (!magpie.remote && bin)
      reads.push(
        runMagpieCli(["settings", "list", "--json"], { bin, json: true }).then((r) => {
          if (!Array.isArray(r.data)) {
            unread.push(`settings: ${r.stderr || "not readable"}`);
            return;
          }
          const items: Record<string, ConfigItem> = {};
          for (const e of r.data)
            if (isRecord(e) && readableSetting(str(e.key)))
              items[str(e.key)] = { name: str(e.key), fields: { value: e.value } };
          history.record("settings", items);
        }),
      );
    else unread.push(`settings: ${NOT_LOCAL}`);
    await Promise.all(reads);
    const from = Date.now() - days * 86_400_000;
    const decided = history.decisions(from);
    /** What the traffic a card changed came to, until the card that undid it. */
    const trafficOf = (d: CardDecision) => {
      if (!d.query || d.status !== "done" || !ledger.ready) return {};
      const undone = decided.find((x) => x.undo && x.at > d.at && x.tool === d.tool && x.subject === d.subject);
      const { spanMs, after, before, daysEarlier } = trafficSince(d.query, ledger, d.at, undone?.at ?? Date.now());
      const shown = (f: TrafficFigures | null) => f && { ...f, cost: round(f.cost, 2) };
      return {
        traffic: {
          hoursSince: round(spanMs / 3_600_000, 1),
          since: shown(after),
          sameHoursBefore: shown(before),
          daysEarlier,
        },
      };
    };
    const changes = history
      .changes(from, Date.now(), section)
      .reverse()
      .map((c) => ({
        section: c.section,
        item: c.item,
        ...(c.id !== c.item ? { id: c.id } : {}),
        change: c.change,
        seenAt: iso(c.seenAt),
        since: iso(c.since),
        ...(c.fields?.length ? { fields: c.fields } : {}),
      }));
    const coverage = Object.fromEntries(
      Object.entries(history.coverage()).map(([s, c]) => [s, { firstReading: iso(c.first), lastReading: iso(c.last) }]),
    ) as Partial<Record<ConfigSection, unknown>>;
    return {
      days,
      ...(unread.length ? { unread } : {}),
      changes,
      cardsConfirmed: decided.toReversed().map((d, k) => ({
        at: iso(d.at),
        title: d.title,
        status: d.status,
        subject: d.subject,
        tool: d.tool,
        ...(d.undo ? { undoneFromCard: true } : {}),
        ...(k < WITH_TRAFFIC ? trafficOf(d) : {}),
      })),
      coverage,
      note: "magpie keeps no history: a change happened after `since` and by `seenAt`. Insights reads keys and account groups whenever its pages show them, and the other sections when the assistant reads them; nothing before a section's firstReading is known. A change beside a confirmed card was likely made by it; others were made in the magpie app, the CLI or another client.",
    };
  },
  summarize: (res) =>
    t("{n} configuration {n:change|changes} in {days} {days:day|days}", { n: res.changes.length, days: res.days }),
});

/** In the order of the schemas sent to the model. */
export const SYSTEM_TOOL_SPECS: readonly ReadToolSpec[] = [
  getMagpieStatus,
  readReleaseNotes,
  inspectQuotas,
  configChanges,
];
