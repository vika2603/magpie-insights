// Running the local magpie CLI for the AI assistant's tools, and the argument checks that keep
// model-supplied values from being read as options.

import { execFile } from "node:child_process";
import fs from "node:fs";
import { promisify } from "node:util";
import { t } from "../../shared/i18n.ts";
import { maskDeep, maskKeys } from "../util.ts";
import type { CliResult } from "./types.ts";

const execFileAsync = promisify(execFile);

/** Settings the assistant may read and change; everything else (keys, addresses) stays hidden. */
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
 * Runs one magpie command through execFile (no shell) with the executable the service was given; its
 * output is trimmed and masked. With `json`, output that is JSON comes as `data`, parsed and then masked string by
 * string, and `stdout` is empty. Never throws.
 */
export async function runMagpieCli(
  args: readonly string[],
  {
    bin,
    timeoutMs = 20000,
    maxBuffer = 1024 * 1024,
    json = false,
  }: { bin: string; timeoutMs?: number; maxBuffer?: number; json?: boolean },
): Promise<CliResult> {
  if (!bin)
    return { ok: false, stdout: "", stderr: t("Local magpie executable not found ({path})", { path: APP_BIN }) };
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      timeout: timeoutMs,
      env: cleanEnv(),
      maxBuffer,
    });
    if (json) {
      try {
        return { ok: true, stdout: "", stderr: cleanOutput(stderr), data: maskDeep(JSON.parse(stdout)) };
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
