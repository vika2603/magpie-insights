// The part magpie's plugin host loads (bundled as dist/index.mjs). The service runs in a child
// process: aggregating 30 days and querying key by key would otherwise block the shared host,
// which also forwards model requests for other plugins. The child exits when the host closes its
// stdin (see src/server/main.ts).

import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { SERVICE_PORT } from "../shared/constants.ts";

/** Plugin options saved on magpie's plugin page. */
interface PluginOptions {
  url?: unknown;
  key?: unknown;
  aiModel?: unknown;
  port?: unknown;
}

/** dist/server.mjs, next to this bundle. */
const script = fileURLToPath(new URL("./server.mjs", import.meta.url));
let child: ChildProcess | null = null;
let stopped = false;

const option = (v: unknown): string => (typeof v === "string" ? v : "");
/** page/boot.js reads the same option, so the page goes where the service listens. */
const portOption = (v: unknown): number => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : SERVICE_PORT;
};

function start(options: PluginOptions | undefined): void {
  stopped = false;
  const env = {
    ...process.env,
    MAGPIE_STATS_PORT: String(portOption(options?.port)),
    MAGPIE_STATS_URL: option(options?.url),
    MAGPIE_STATS_KEY: option(options?.key),
    MAGPIE_STATS_AI_MODEL: option(options?.aiModel),
  };
  const proc = spawn(process.execPath, [script], { stdio: ["pipe", "ignore", "inherit"], env });
  child = proc;
  // After an abnormal exit (the port stayed busy, or spawn failed) try again later so the page
  // does not stay without a service.
  const retry = (): void => {
    if (child === proc) child = null;
    if (stopped) return;
    setTimeout(() => {
      if (!child && !stopped) start(options);
    }, 5000).unref?.();
  };
  proc.on("error", (err) => {
    console.error(`[magpie-stats] spawn failed: ${err?.message || err}`);
    retry();
  });
  proc.on("exit", (code) => {
    if (code !== 0) retry();
    else if (child === proc) child = null;
  });
}

/** Asks the service to exit and keeps it from being restarted. */
function stop(): void {
  stopped = true;
  const proc = child;
  child = null;
  if (proc && proc.exitCode === null) proc.kill("SIGTERM");
}

export default {
  id: "magpie-stats-plugin",
  // `options` is the JSON saved on the plugin page; after a change magpie restarts the host and calls this again.
  server: async (_input: unknown, options?: PluginOptions): Promise<Record<string, never>> => {
    if (!child) start(options);
    return {};
  },
  stop,
};
