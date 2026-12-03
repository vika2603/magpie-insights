// Entry of the service process (bundled as dist/server.mjs), started by the plugin host with the
// plugin options in the environment. It exits when the host closes its stdin.
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { SERVICE_PORT } from "../shared/constants.ts";
import { AiStore } from "./ai/index.ts";
import { ConfigStore } from "./config.ts";
import { Ledger } from "./ledger.ts";
import { Magpie } from "./magpie.ts";
import { createServer } from "./server.ts";
import { errorCode } from "./util.ts";

/**
 * Local files per magpie address in the system cache directory, not under ~/.config/magpie, whose
 * files magpie may sync elsewhere.
 */
function cacheFile(url: string, kind = "requests", ext = "json.gz"): string {
  const home = os.homedir();
  const dir =
    process.env.MAGPIE_STATS_CACHE ||
    (process.platform === "darwin"
      ? path.join(home, "Library", "Caches")
      : process.env.XDG_CACHE_HOME || path.join(home, ".cache"));
  const id = crypto
    .createHash("sha256")
    .update(url || "local")
    .digest("hex")
    .slice(0, 12);
  return path.join(dir, "magpie-stats-plugin", `${kind}-${id}.${ext}`);
}

function main(): void {
  const port = Number(process.env.MAGPIE_STATS_PORT) || SERVICE_PORT;
  const configStore = new ConfigStore({
    defaults: {
      url: (process.env.MAGPIE_STATS_URL || "").trim(),
      key: (process.env.MAGPIE_STATS_KEY || "").trim(),
      aiModel: (process.env.MAGPIE_STATS_AI_MODEL || "").trim(),
    },
  });
  const eff = configStore.effective();
  const magpie = new Magpie({ url: eff.url, key: eff.key, localAddr: process.env.MAGPIE_ADDR || "127.0.0.1:3425" });
  magpie.warm();
  const makeLedger = (targetUrl: string): Ledger => {
    const l = new Ledger({
      page: (period, offset) => magpie.page(period, offset),
      file: cacheFile(targetUrl),
      source: targetUrl || "local",
      log: (m) => console.error(`[magpie-stats] ${m}`),
    });
    l.start();
    return l;
  };
  const makeAiStore = (targetUrl: string): AiStore => new AiStore(20, cacheFile(targetUrl, "ai-threads", "json"));

  let ledger = makeLedger(eff.url);
  let aiStore = makeAiStore(eff.url);
  const server = createServer({
    magpie,
    ledger,
    port,
    source: eff.url,
    aiModel: eff.aiModel,
    aiStore,
    configStore,
    // Ledger and AI threads belong to one magpie address; switching addresses starts fresh ones.
    onUrlChanged: (next) => {
      ledger.stop();
      aiStore.save(true);
      ledger = makeLedger(next.url);
      aiStore = makeAiStore(next.url);
      return { ledger, aiStore };
    },
  });

  let closing = false;
  const shutdown = (code = 0): void => {
    if (closing) return;
    closing = true;
    ledger.stop();
    // Threads saved while running are shown as interrupted after the next start.
    aiStore.save(true);
    server.close(() => process.exit(code));
    // SSE and streamed HTML responses would keep close() waiting.
    server.closeAllConnections();
    setTimeout(() => process.exit(code), 2000).unref();
  };
  process.on("SIGTERM", () => shutdown(0));
  process.on("SIGINT", () => shutdown(0));
  process.stdin.on("end", () => shutdown(0));
  process.stdin.on("close", () => shutdown(0));
  process.stdin.resume();

  let tries = 0;
  server.on("error", (e) => {
    // A previous service process may still hold the port for a moment after a host restart.
    if (errorCode(e) === "EADDRINUSE" && tries++ < 20) {
      setTimeout(() => server.listen(port, "127.0.0.1"), 1000);
      return;
    }
    console.error(`[magpie-stats] listen failed: ${e.message}`);
    process.exit(1);
  });
  server.listen(port, "127.0.0.1");
}

main();
