// Running the local magpie CLI for the AI assistant's tools, and the argument checks that keep
// model-supplied values from being read as options.

import { execFile } from "node:child_process";
import fs from "node:fs";
import { promisify } from "node:util";
import { t } from "../../shared/i18n.ts";
import { maskDeep, maskKeys } from "../util.ts";
import type { CliResult, ToolContext } from "./types.ts";

const execFileAsync = promisify(execFile);

/**
 * Settings the assistant may read and change. OPERATIONAL_SETTINGS may only be read; everything else (keys, addresses)
 * stays hidden.
 */
export const SAFE_SETTINGS: ReadonlySet<string> = new Set([
  "usageAlert",
  "balanceAlert",
  "resetReminder",
  "currency",
  "totalCurrency",
  "trayCurrency",
  "dayStart",
  "theme",
  "lang",
  "chineseUnits",
  "turnDoneAlert",
  "inUncached",
  "trayPace",
  "trayNoCost",
  "trayUsageEvery",
]);

/**
 * Operational settings the assistant may read but not change: retries and patience, the gateway's fallback, what the
 * gateway records and keeps, update policy, whether redaction is on (never its words), warm-ups and check-ins, and the
 * models magpie uses for its own work.
 */
export const OPERATIONAL_SETTINGS: ReadonlySet<string> = new Set([
  "refusalRetries",
  "retryAfterCap",
  "groupFirstToken",
  "groupPatience",
  "groupSink",
  "fallback",
  "classifyTimeout",
  "imageTimeout",
  "noLoopGuard",
  "conciseOutput",
  "replyModel",
  "claudeLeanPrompt",
  "claudeNoExtraUsage",
  "claudeRegionHold",
  "gatewayKeepDays",
  "gatewayKeepMB",
  "hideRequestText",
  "noUsageStats",
  "redact",
  "redactPersonal",
  "redactShape",
  "maskAlert",
  "timeZone",
  "updateChannel",
  "updateEvery",
  "noAutoUpdate",
  "noAutoDownload",
  "autoRestart",
  "updateSource",
  "codexWarmup",
  "claudeWarmup",
  "codexWarmAt",
  "claudeWarmAt",
  "workbuddyCheckin",
  "traeCheckin",
  "minimaxCheckin",
  "qoderCheckin",
  "checkinAt",
  "vision",
  "imageGen",
  "videoGen",
  "translate",
  "searcher",
  "searcherThen",
  "searchFirst",
]);

/**
 * Settings that can hold credentials, sign-in details inside an address, or private words: proxies, OpenTelemetry's
 * endpoint and headers, the redaction words, and any key-like name. Never read, whatever a list says.
 */
const SECRET_SETTING =
  /proxy|otel|redactWords|secret|passw|cookie|credential|cert|webhook|^token$|(?:api|auth|access)token|keys?$/i;

/** Whether the assistant may read a setting: on one of the two lists, and not one that may hold a secret. */
export function readableSetting(name: string): boolean {
  return (SAFE_SETTINGS.has(name) || OPERATIONAL_SETTINGS.has(name)) && !SECRET_SETTING.test(name);
}

export const SAFE_AGENTS: ReadonlySet<string> = new Set([
  "claude",
  "codex",
  "opencode",
  "pi",
  "agy",
  "zed",
  "cursor",
  "windsurf",
]);

const APP_BIN = "/Applications/magpie.app/Contents/MacOS/magpie";

/** The magpie a tool asks, and the CLI executable when there is one. */
export type CliContext = Pick<ToolContext, "magpie"> & { bin?: string };

/** Whether the CLI can say anything of the magpie the tools ask: it knows only this computer's. */
export const canRunCli = ({ magpie, bin }: CliContext): boolean => !magpie.remote && Boolean(bin);

/** The local magpie executable: the one magpie's plugin host names in MAGPIE_EXE, else the app bundle; empty when
 * neither exists. */
export function findMagpieBin(): string {
  const fromEnv = process.env.MAGPIE_EXE;
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  if (fs.existsSync(APP_BIN)) return APP_BIN;
  return "";
}

/** PATH without `.claude/bin` wrapper directories, which would add arguments to the CLI. */
function cleanEnv(): NodeJS.ProcessEnv {
  const cleanPath = String(process.env.PATH || "")
    .split(":")
    .filter((p) => p && !p.endsWith("/.claude/bin"))
    .join(":");
  return { ...process.env, PATH: cleanPath };
}

function fieldOf(e: unknown, key: "stdout" | "stderr" | "message"): unknown {
  return e && typeof e === "object" && key in e ? (e as Record<typeof key, unknown>)[key] : undefined;
}

/** CLI output as callers get it: keys masked, so none reaches the page or the model. */
const cleanOutput = (v: unknown): string => maskKeys(v).trim();

/**
 * Runs one magpie command through execFile (no shell, nothing on stdin) with the executable the service was given; its
 * output is trimmed and masked. With `json`, output that is JSON comes as `data`, parsed and then masked string by
 * string, and `stdout` is empty; without `mask` it comes as magpie gave it, for a caller that masks what it takes.
 * Never throws.
 */
export async function runMagpieCli(
  args: readonly string[],
  {
    bin,
    timeoutMs = 20000,
    maxBuffer = 1024 * 1024,
    json = false,
    mask = true,
  }: { bin: string; timeoutMs?: number; maxBuffer?: number; json?: boolean; mask?: boolean },
): Promise<CliResult> {
  if (!bin)
    return { ok: false, stdout: "", stderr: t("Local magpie executable not found ({path})", { path: APP_BIN }) };
  try {
    const run = execFileAsync(bin, args, { timeout: timeoutMs, env: cleanEnv(), maxBuffer });
    // A command that asks something gets no answer here, rather than waiting for one until the time limit.
    run.child.stdin?.end();
    const { stdout, stderr } = await run;
    if (json) {
      try {
        const data: unknown = JSON.parse(stdout);
        return { ok: true, stdout: "", stderr: cleanOutput(stderr), data: mask ? maskDeep(data) : data };
      } catch {
        // Not JSON: masked as text.
      }
    }
    return { ok: true, stdout: cleanOutput(stdout), stderr: cleanOutput(stderr) };
  } catch (e) {
    return {
      ok: false,
      stdout: cleanOutput(fieldOf(e, "stdout")),
      stderr: cleanOutput(fieldOf(e, "stderr") || fieldOf(e, "message") || t("Execution failed")),
    };
  }
}

/** Shell-like preview of a command for the confirmation card; never executed as shell. */
export function fmtCmd(args: readonly string[]): string {
  return `magpie ${args.map((a) => (/[\s"'$`\\]/.test(a) ? JSON.stringify(a) : a)).join(" ")}`;
}

/** A non-empty positional CLI argument that cannot be parsed as an option or split a line. */
export function assertPositional(v: unknown, label: string): string {
  const s = String(v ?? "").trim();
  if (!s) throw new Error(`${label} must not be empty`);
  if (s.startsWith("-") || /[\0\r\n]/.test(s)) throw new Error(`${label} is invalid (must not start with "-")`);
  return s;
}
