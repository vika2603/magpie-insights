// Running the local magpie CLI for the AI assistant's tools, and the argument checks that keep
// model-supplied values from being read as options.

import { execFile } from "node:child_process";
import fs from "node:fs";
import { promisify } from "node:util";
import { t } from "../../shared/i18n.ts";
import type { LedgerRow } from "../ledger.ts";
import type { LookupSource } from "../lookup.ts";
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

/** The local magpie executable: MAGPIE_BIN, then the app bundle; empty when neither exists. */
export function findMagpieBin(): string {
  const fromEnv = process.env.MAGPIE_BIN;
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

/** Runs one magpie command through execFile (no shell). Never throws. */
export async function runMagpieCli(
  args: readonly string[],
  { bin = findMagpieBin(), timeoutMs = 20000 }: { bin?: string; timeoutMs?: number } = {},
): Promise<CliResult> {
  if (!bin) return { ok: false, stdout: "", stderr: t("未找到本机 magpie 可执行文件（{path}）", { path: APP_BIN }) };
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      timeout: timeoutMs,
      env: cleanEnv(),
      maxBuffer: 1024 * 1024,
    });
    return { ok: true, stdout: String(stdout || "").trim(), stderr: String(stderr || "").trim() };
  } catch (e) {
    return {
      ok: false,
      stdout: String(fieldOf(e, "stdout") || "").trim(),
      stderr: String(fieldOf(e, "stderr") || fieldOf(e, "message") || t("执行失败")).trim(),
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
  if (!s) throw new Error(`${label} 不能为空`);
  if (s.startsWith("-") || /[\0\r\n]/.test(s)) throw new Error(`${label} 格式无效（不能以 "-" 开头）`);
  return s;
}

export interface ResolvedKey {
  id: string;
  name: string;
}

/**
 * Resolves a gateway key id or name to its id and name: the admin key list first, then the newest
 * ledger row with that key. Unknown references are returned unchanged.
 */
export async function resolveKey(
  keyRef: unknown,
  magpie: LookupSource | null | undefined,
  ledger: { all(): LedgerRow[] } | null = null,
): Promise<ResolvedKey> {
  const ref = String(keyRef || "").trim();
  if (!ref) throw new Error("缺少网关 Key ID");
  const lower = ref.toLowerCase();
  if (magpie?.hasAdmin && magpie.gatewayKeys) {
    const gk = await magpie.gatewayKeys().catch(() => null);
    const hit = (gk?.keys || []).find(
      (k) => k.id === ref || k.name === ref || String(k.name || "").toLowerCase() === lower,
    );
    if (hit) return { id: hit.id, name: hit.name || hit.id };
  }
  if (ledger) {
    const rows = ledger.all();
    for (let i = rows.length - 1; i >= 0; i--) {
      const r = rows[i];
      if (!r.key) continue;
      if (r.key === ref || (r.keyName && (r.keyName === ref || r.keyName.toLowerCase() === lower))) {
        return { id: r.key, name: r.keyName || r.key };
      }
    }
  }
  return { id: ref, name: ref };
}
