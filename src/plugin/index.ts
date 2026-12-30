// The part magpie's plugin host loads (bundled as dist/index.mjs). The service runs in a child
// process: aggregating 30 days and querying key by key would otherwise block the shared host,
// which also forwards model requests for other plugins. The child exits when the host closes its
// stdin (see src/server/main.ts).

import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { SERVICE_PORT } from "../shared/constants.ts";

/**
 * Plugin options saved on magpie's plugin page, or by the settings form through magpie's window, which
 * notes when (`savedAt`, and `keySavedAt` when it set or cleared the key; see src/server/config.ts).
 */
interface PluginOptions {
  url?: unknown;
  key?: unknown;
  aiModel?: unknown;
  /** The setting "Show conversation content": false (or "off") hides sessions' conversations. */
  showConversation?: unknown;
  /** The setting "Compact long AI chats automatically": false (or "off") turns it off. */
  autoCompact?: unknown;
  /** The setting "Let the AI assistant search the web and read web pages": true (or "on") turns it on. */
  webTools?: unknown;
  /** The setting "Have the AI judge errors and events by itself": true (or "on") turns it on. */
  review?: unknown;
  reviewModel?: unknown;
  /** The setting "Keep tool results and pictures of sessions": how many GB; anything else keeps none. */
  keepGb?: unknown;
  port?: unknown;
  savedAt?: unknown;
  keySavedAt?: unknown;
}

const FIRST_DELAY_MS = 5000;
const MAX_DELAY_MS = 5 * 60_000;
/** A service that ran this long before it stopped counts as healthy: its restart waits the first delay again. */
const HEALTHY_MS = 60_000;

/** The wait before restarting a service that stopped abnormally after running `ranMs`: it doubles with each
 *  quick failure up to MAX_DELAY_MS, so a service that cannot start (a busy port, a broken install) does not
 *  respawn every few seconds for as long as magpie runs. */
export function restartDelay(lastDelayMs: number, ranMs: number): number {
  if (!lastDelayMs || ranMs >= HEALTHY_MS) return FIRST_DELAY_MS;
  return Math.min(lastDelayMs * 2, MAX_DELAY_MS);
}

/**
 * How the host tells that a running service still works: every `everyMs` it asks the service's
 * port, and after `misses` asks in a row without an answer within `timeoutMs`, or with a stuck sync
 * (see answers), it kills the service, which is then restarted like one that failed. A service whose
 * event loop hangs answers nothing, not even SIGTERM.
 */
export interface Liveness {
  everyMs: number;
  timeoutMs: number;
  misses: number;
}

const LIVENESS: Liveness = { everyMs: 30_000, timeoutMs: 5000, misses: 3 };

/**
 * Whether the service on `port` answers within `timeoutMs`, with any status but 503, which it
 * answers while its sync is stuck.
 */
function answers(port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    // Without the page's token this does not count as a page request.
    const req = http.get(
      { host: "127.0.0.1", port, path: "/?format=ping", timeout: timeoutMs, agent: false },
      (res) => {
        res.resume();
        resolve(res.statusCode !== 503);
      },
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(false));
  });
}

const option = (v: unknown): string => (typeof v === "string" ? v : "");
/** page/boot.js reads the same option, so the page goes where the service listens. */
const portOption = (v: unknown): number => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : SERVICE_PORT;
};

/**
 * Runs the service `script` in a child process, and starts it again after `wait` (restartDelay) when it
 * stops abnormally or stops answering (`liveness`), until stop().
 */
export function serviceProcess(
  script: string,
  wait: (restart: () => void, ms: number) => void = (restart, ms) => {
    setTimeout(restart, ms).unref?.();
  },
  liveness: Liveness = LIVENESS,
) {
  let child: ChildProcess | null = null;
  let stopped = false;
  /** The wait before the last restart; 0 until the service first stops abnormally. */
  let lastDelay = 0;

  function start(options: PluginOptions | undefined): void {
    stopped = false;
    const port = portOption(options?.port);
    const env = {
      ...process.env,
      MAGPIE_INSIGHTS_PORT: String(port),
      MAGPIE_INSIGHTS_URL: option(options?.url),
      MAGPIE_INSIGHTS_KEY: option(options?.key),
      MAGPIE_INSIGHTS_AI_MODEL: option(options?.aiModel),
      MAGPIE_INSIGHTS_CONVERSATION:
        options?.showConversation === false || options?.showConversation === "off" ? "off" : "",
      MAGPIE_INSIGHTS_COMPACT: options?.autoCompact === false || options?.autoCompact === "off" ? "off" : "",
      MAGPIE_INSIGHTS_WEB_TOOLS: options?.webTools === true || options?.webTools === "on" ? "on" : "",
      MAGPIE_INSIGHTS_REVIEW: options?.review === true || options?.review === "on" ? "on" : "",
      MAGPIE_INSIGHTS_REVIEW_MODEL: option(options?.reviewModel),
      MAGPIE_INSIGHTS_KEEP_GB: String(options?.keepGb || ""),
      MAGPIE_INSIGHTS_SAVED_AT: option(options?.savedAt),
      MAGPIE_INSIGHTS_KEY_SAVED_AT: option(options?.keySavedAt),
      // Bun's allocator gives freed memory back at once.
      MIMALLOC_PURGE_DELAY: "0",
    };
    const proc = spawn(process.execPath, [script], { stdio: ["pipe", "ignore", "inherit"], env });
    child = proc;
    const startedAt = Date.now();
    let retried = false;
    // After an abnormal exit (the port stayed busy, or spawn failed) try again later so the page
    // does not stay without a service. A failed spawn may report both "error" and "exit".
    const retry = (): void => {
      if (child === proc) child = null;
      if (stopped || retried) return;
      retried = true;
      lastDelay = restartDelay(lastDelay, Date.now() - startedAt);
      wait(() => {
        if (!child && !stopped) start(options);
      }, lastDelay);
    };
    let missed = 0;
    let asking = false;
    const check = setInterval(async () => {
      if (asking) return;
      asking = true;
      const ok = await answers(port, liveness.timeoutMs);
      asking = false;
      if (child !== proc || stopped) return;
      missed = ok ? 0 : missed + 1;
      if (missed < liveness.misses) return;
      console.error(`[magpie-insights] the service did not answer ${missed} checks in a row; restarting it`);
      clearInterval(check);
      // Exiting by a signal, without a code, the service is restarted like one that failed.
      proc.kill("SIGKILL");
    }, liveness.everyMs);
    check.unref?.();
    proc.on("error", (err) => {
      clearInterval(check);
      console.error(`[magpie-insights] spawn failed: ${err?.message || err}`);
      retry();
    });
    proc.on("exit", (code) => {
      clearInterval(check);
      if (code !== 0) retry();
      else if (child === proc) child = null;
    });
  }

  /** Asks the service to exit and keeps it from being restarted. */
  function stop(): void {
    stopped = true;
    lastDelay = 0;
    const proc = child;
    child = null;
    if (proc && proc.exitCode === null) proc.kill("SIGTERM");
  }

  return { start, stop, running: (): boolean => child !== null };
}

/** dist/server.mjs, next to this bundle. */
const service = serviceProcess(fileURLToPath(new URL("./server.mjs", import.meta.url)));

export default {
  id: "magpie-insights",
  // `options` is the JSON saved on the plugin page; after a change magpie restarts the host and calls this again.
  server: async (_input: unknown, options?: PluginOptions): Promise<Record<string, never>> => {
    if (!service.running()) service.start(options);
    return {};
  },
};
