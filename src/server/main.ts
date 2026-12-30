// Entry of the service process (bundled as dist/server.mjs), started by the plugin host with the
// plugin options in the environment. It exits when the host closes its stdin.
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { MAGPIE_LOCAL_ADDR, SERVICE_PORT } from "../shared/constants.ts";
import { AiStore, MAX_THREADS } from "./ai/index.ts";
import { AnalysisTabStore } from "./analysisTabs.ts";
import { ConfigStore } from "./config.ts";
import { ConfigHistory, configHistory, setConfigHistory } from "./configHistory.ts";
import { FingerprintChecks } from "./fingerprint/checks.ts";
import { Clients } from "./fingerprint/clients.ts";
import { Dubias } from "./fingerprint/dubias.ts";
import { OneWord } from "./fingerprint/oneWord.ts";
import { Quick } from "./fingerprint/quick.ts";
import { recordedOf } from "./fingerprint/recorded.ts";
import { modelUses } from "./fingerprint/uses.ts";
import { LastSeen } from "./lastSeen.ts";
import { Ledger } from "./ledger.ts";
import { Magpie } from "./magpie.ts";
import { Review } from "./review.ts";
import { createServer } from "./server.ts";
import { loadToken } from "./token.ts";
import { debugFallback, errorCode } from "./util.ts";

/**
 * Local files per magpie address in the system cache directory, not under ~/.config/magpie, whose
 * files magpie may sync elsewhere.
 */
function cacheDir(): string {
  const home = os.homedir();
  const dir =
    process.env.MAGPIE_INSIGHTS_CACHE ||
    (process.platform === "darwin"
      ? path.join(home, "Library", "Caches")
      : process.env.XDG_CACHE_HOME || path.join(home, ".cache"));
  return path.join(dir, "magpie-insights");
}

/** Path of a local file or directory of one magpie address, without an extension. */
function cachePath(url: string, kind: string): string {
  const id = crypto
    .createHash("sha256")
    .update(url || "local")
    .digest("hex")
    .slice(0, 12);
  return path.join(cacheDir(), `${kind}-${id}`);
}

/** How long a shutdown may write the ledger's copy, and when it exits whatever is left. */
const CLOSE_MS = 2000;
const EXIT_MS = 3000;

function main(): void {
  const port = Number(process.env.MAGPIE_INSIGHTS_PORT) || SERVICE_PORT;
  const configStore = new ConfigStore({
    defaults: {
      url: (process.env.MAGPIE_INSIGHTS_URL || "").trim(),
      key: (process.env.MAGPIE_INSIGHTS_KEY || "").trim(),
      aiModel: (process.env.MAGPIE_INSIGHTS_AI_MODEL || "").trim(),
      conversation: (process.env.MAGPIE_INSIGHTS_CONVERSATION || "").trim(),
      compact: (process.env.MAGPIE_INSIGHTS_COMPACT || "").trim(),
      webTools: (process.env.MAGPIE_INSIGHTS_WEB_TOOLS || "").trim(),
      review: (process.env.MAGPIE_INSIGHTS_REVIEW || "").trim(),
      reviewModel: (process.env.MAGPIE_INSIGHTS_REVIEW_MODEL || "").trim(),
      keep: (process.env.MAGPIE_INSIGHTS_KEEP_GB || "").trim(),
    },
    formSaves: {
      all: (process.env.MAGPIE_INSIGHTS_SAVED_AT || "").trim(),
      key: (process.env.MAGPIE_INSIGHTS_KEY_SAVED_AT || "").trim(),
    },
  });
  const eff = configStore.effective();
  const magpie = new Magpie({ url: eff.url, key: eff.key, localAddr: process.env.MAGPIE_ADDR || MAGPIE_LOCAL_ADDR });
  magpie.warm();
  const makeLedger = (targetUrl: string): Ledger => {
    const l = new Ledger({
      page: (period, offset, limit) => magpie.page(period, offset, limit),
      accounts: () => magpie.accounts(),
      // A copy of an older format beside it, requests-<id>.json.gz, is converted.
      dir: cachePath(targetUrl, "requests"),
      source: targetUrl || "local",
      log: (m) => console.error(`[magpie-insights] ${m}`),
    });
    l.start();
    return l;
  };
  const makeAiStore = (targetUrl: string): AiStore =>
    new AiStore(MAX_THREADS, `${cachePath(targetUrl, "ai-threads")}.json`);
  // magpie.configure runs before onUrlChanged, so magpie.base is the address the new history belongs to.
  const keepHistoryOf = (targetUrl: string): void =>
    setConfigHistory(new ConfigHistory(`${cachePath(targetUrl, "config-history")}.json`, magpie.base));
  keepHistoryOf(eff.url);
  magpie.onAnswer = (p, body, from) => configHistory().noteAnswer(p, body, { from });

  let ledger = makeLedger(eff.url);
  let aiStore = makeAiStore(eff.url);
  const makeReview = (targetUrl: string): Review => {
    const made = new Review({
      file: `${cachePath(targetUrl, "review")}.json`,
      magpie,
      ledger: () => ledger,
      settings: () => {
        const { review: on, reviewModel, aiModel } = configStore.effective();
        return { on: on === "on", model: reviewModel || aiModel };
      },
    });
    made.start();
    return made;
  };
  let review = makeReview(eff.url);
  const detectors = [new Dubias(path.join(cacheDir(), "dubias.bin")), new Quick(), new OneWord()];
  const makeChecks = (targetUrl: string): FingerprintChecks => {
    return new FingerprintChecks({
      file: `${cachePath(targetUrl, "model-checks")}.json`,
      magpie,
      detectors,
      uses: () => modelUses(ledger),
      recorded: (sessions, since, account) => recordedOf(ledger, sessions, since, account),
      clients: (named) => new Clients({ folder: path.join(cacheDir(), "model-check"), named }),
    });
  };
  let checks = makeChecks(eff.url);
  const server = createServer({
    magpie,
    ledger,
    port,
    source: eff.url,
    aiModel: eff.aiModel,
    aiStore,
    configStore,
    review,
    checks,
    tabs: new AnalysisTabStore(path.join(path.dirname(configStore.file), "analysis-tabs.json")),
    lastSeen: new LastSeen(path.join(cacheDir(), "last-seen.json")),
    sessions: {
      kept: path.join(cacheDir(), "sessions"),
      names: path.join(cacheDir(), "names.json"),
      talks: path.join(cacheDir(), "talks.json"),
    },
    // Kept across restarts; replaced at start once 7 days old or readable by other users (token.ts).
    apiToken: loadToken(path.join(cacheDir(), "token")),
    // Ledger and AI threads belong to one magpie address; switching addresses starts fresh ones.
    onUrlChanged: (next) => {
      void ledger.close();
      void aiStore.flush();
      ledger = makeLedger(next.url);
      aiStore = makeAiStore(next.url);
      keepHistoryOf(next.url);
      review.stop();
      review = makeReview(next.url);
      void checks.close();
      checks = makeChecks(next.url);
      return { ledger, aiStore, review, checks };
    },
  });

  let closing = false;
  const shutdown = (code = 0): void => {
    if (closing) return;
    closing = true;
    // The rows synced since the last save are written, so the next start reads less of magpie, and
    // threads saved while running are shown as interrupted after it. The process exits once both
    // are written, or after EXIT_MS, as the host may not wait for it.
    const saved = Promise.allSettled([ledger.close(Date.now() + CLOSE_MS), aiStore.flush(), checks.close()]);
    const exit = (): void => void saved.finally(() => process.exit(code));
    server.close(exit);
    // SSE and streamed HTML responses would keep close() waiting.
    server.closeAllConnections();
    setTimeout(() => process.exit(code), EXIT_MS).unref();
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
    console.error(`[magpie-insights] listen failed: ${e.message}`);
    process.exit(1);
  });
  // The service being replaced writes its threads for the last time as it gives up the port.
  server.on("listening", () => {
    aiStore.refresh().catch(debugFallback("read what the previous service wrote of the AI chats"));
  });
  server.listen(port, "127.0.0.1");
}

main();
