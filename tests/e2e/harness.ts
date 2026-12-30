import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before } from "node:test";
import { AnalysisTabStore } from "../../src/server/analysisTabs.ts";
import { ConfigStore } from "../../src/server/config.ts";
import { FingerprintChecks } from "../../src/server/fingerprint/checks.ts";
import type { Clients } from "../../src/server/fingerprint/clients.ts";
import type { Detector } from "../../src/server/fingerprint/detector.ts";
import { LastSeen } from "../../src/server/lastSeen.ts";
import { Ledger } from "../../src/server/ledger.ts";
import type { AccountRecord, RawRequestRow } from "../../src/server/magpie.ts";
import { Review } from "../../src/server/review.ts";
import { createServer } from "../../src/server/server.ts";
import type { AccountsFixture } from "./accounts-fixture.ts";
import { BC, DARK_TK, makeMockRows, makeStubMagpie } from "./fixtures.ts";

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  // Set by GitHub's Ubuntu runner image.
  process.env.CHROME_BIN,
  // Where GitHub's macOS runner image installs Chrome; it sets no variable for it.
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].filter((p): p is string => Boolean(p));

/** A detector with a library, which takes every answer for the model's but those of swapped-1. */
const fits = (model: string) => model !== "swapped-1";
const DETECTOR: Detector = {
  id: "dubias",
  name: "Dubias",
  url: "",
  needsReference: false,
  requests: 3,
  clients: true,
  library: async () => ({ builtAt: "2026-12-01T00:00:00Z", models: [] }),
  download: async () => {},
  knownAs: async (model) => model,
  questions: () => ["1", "2", "3"].map((id) => ({ id, prompt: "Name some numbers", maxTokens: 100 })),
  read: async (model, answers) => ({
    verdict: fits(model) ? "match" : "differs",
    candidates: [{ model, name: fits(model) ? model : "gpt-5.6-luna", confidence: 0.9 }],
    distance: null,
    fit: fits(model) ? 0.9 : 0,
    used: answers.length,
  }),
  verdict: async (model) => (fits(model) ? "match" : "differs"),
};

/** Claude Code, found once its path is given; a check asks through the interface before. */
let claudeBin = "";
const NO_CLIENTS = {
  list: async () => [{ id: "claude", bin: claudeBin, version: claudeBin && "2.0.0", named: Boolean(claudeBin) }],
  name: async (_id: string, bin: string) => {
    claudeBin = bin;
  },
} as unknown as Clients;

function findChrome(): string {
  for (const p of CHROME_CANDIDATES) {
    if (fs.existsSync(p)) return p;
  }
  return "";
}

/** An Etc/GMT zone in which it is now between 12:00 and 13:00. */
function middayZone(): string {
  const east = ((12 - new Date().getUTCHours() + 36) % 24) - 12;
  return `Etc/GMT${east > 0 ? "-" : "+"}${Math.abs(east)}`;
}

// The views show today by default, and the tests take the mock rows and the failures they add, up to
// about three and a half hours before now, to be of today; one also picks a range of the hours since
// midnight less one that holds every mock row. The suite therefore runs in a zone where it is midday
// whatever the time it is started at: this process and the Chrome it starts read TZ, and the local
// clock is read on each use, not when the modules load.
process.env.TZ = middayZone();

interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  sessionId?: string;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

type CdpListener = (params: Record<string, unknown>, sessionId?: string) => void;

class CdpClient {
  private readonly wsUrl: string;
  private ws: WebSocket | null = null;
  private seq = 0;
  private readonly pending = new Map<
    number,
    { resolve: (val: Record<string, unknown>) => void; reject: (err: Error) => void }
  >();
  private readonly listeners = new Map<string, CdpListener[]>();

  constructor(wsUrl: string) {
    this.wsUrl = wsUrl;
  }

  async connect(): Promise<void> {
    this.ws = new WebSocket(this.wsUrl);
    const socket = this.ws;
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve(), { once: true });
      socket.addEventListener("error", () => reject(new Error(`could not open the CDP WebSocket ${this.wsUrl}`)), {
        once: true,
      });
    });
    socket.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as CdpMessage;
      if (msg.id !== undefined) {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          if (msg.error) {
            entry.reject(new Error(`${msg.error.code}: ${msg.error.message}`));
          } else {
            entry.resolve(msg.result ?? {});
          }
          return;
        }
      }
      if (msg.method) {
        const list = this.listeners.get(msg.method) ?? [];
        for (const fn of list) fn(msg.params ?? {}, msg.sessionId);
      }
    });
  }

  on(method: string, fn: CdpListener): void {
    const list = this.listeners.get(method) ?? [];
    list.push(fn);
    this.listeners.set(method, list);
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> {
    const id = ++this.seq;
    const payload: Record<string, unknown> = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      if (!this.ws) {
        reject(new Error("CDP WebSocket is not connected"));
        return;
      }
      this.ws.send(JSON.stringify(payload));
    });
  }

  close(): void {
    try {
      this.ws?.close();
    } catch {
      /* ignore */
    }
  }
}

/** Chrome started for the suite, and the end of what it has written to stderr so far. */
interface LaunchedChrome {
  proc: ChildProcess;
  wsUrl: string;
  stderr: () => string;
}

/**
 * Starts the suite's Chrome. It gets a minute to offer DevTools, as its first start on a fresh CI runner can take
 * longer than 15s; the time it took goes to stderr, and if it does not start, so do clues to why.
 */
async function launchChrome(chromePath: string, userDataDir: string): Promise<LaunchedChrome> {
  try {
    const chrome = await startChrome(chromePath, userDataDir, [], 60_000);
    process.stderr.write(`Chrome offered DevTools after ${chrome.took} (${machineLoad()})\n`);
    return chrome;
  } catch (err) {
    process.stderr.write(`\n${await startClues(chromePath, `${userDataDir}-verbose`)}\n`);
    throw err;
  }
}

/**
 * Starts Chrome with the suite's flags and `extra`, and waits up to `waitMs` for its DevTools address, which Chrome
 * writes to stderr and to DevToolsActivePort in its profile. If none comes, it ends Chrome and throws, with what
 * Chrome's threads were waiting on and the end of its stderr.
 */
async function startChrome(
  chromePath: string,
  userDataDir: string,
  extra: string[],
  waitMs: number,
): Promise<LaunchedChrome & { took: string }> {
  const args = [
    "--headless=new",
    "--mute-audio",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--remote-debugging-port=0",
    `--user-data-dir=${userDataDir}`,
    // A mouse, as magpie's desktop window has (hover type 2 is hover, pointer type 4 is fine): on a machine without
    // input devices, such as a CI runner, Chrome reports no hover and no pointer, and hover-only controls never
    // show. Emulation.setEmulatedMedia ignores these features; touch emulation, which the phone tests turn on,
    // still makes the pointer coarse.
    "--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4",
    ...extra,
    "about:blank",
  ];
  const started = Date.now();
  const proc = spawn(chromePath, args, { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  proc.stderr?.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString("utf8")).slice(-16_000);
  });
  let threads = "";
  let poll: NodeJS.Timeout | undefined;

  try {
    const found = await new Promise<{ wsUrl: string; from: string }>((resolve, reject) => {
      const timer = setTimeout(() => {
        threads = chromeThreads(userDataDir);
        reject(new Error(`no DevTools address after ${waitMs / 1000}s`));
      }, waitMs);
      const offer = (wsUrl: string, from: string) => {
        clearTimeout(timer);
        resolve({ wsUrl, from });
      };
      proc.stderr?.on("data", () => {
        const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (m) offer(m[1], "stderr");
      });
      const portFile = path.join(userDataDir, "DevToolsActivePort");
      poll = setInterval(() => {
        const [port, wsPath] = fs.existsSync(portFile) ? fs.readFileSync(portFile, "utf8").split("\n") : [];
        // A file read while Chrome writes it can end early, before the whole of the browser's id
        if (/^\d+$/.test(port || "") && /^\/devtools\/browser\/[\da-f-]{36}$/.test(wsPath || "")) {
          offer(`ws://127.0.0.1:${port}${wsPath}`, "DevToolsActivePort");
        }
      }, 100);
      proc.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      proc.once("exit", (code, signal) => {
        clearTimeout(timer);
        reject(new Error(`exited early (${signal || code})`));
      });
    });
    const took = `${((Date.now() - started) / 1000).toFixed(1)}s, first in ${found.from}`;
    return { proc, wsUrl: found.wsUrl, stderr: () => stderr, took };
  } catch (err) {
    await stopChrome(proc);
    throw new Error(
      `Chrome did not start: ${err instanceof Error ? err.message : err}\n${chromePath} ${args.join(" ")}\n` +
        (threads ? `Chrome's threads:\n${threads}\n` : "") +
        `Chrome's stderr:\n${stderr || "(empty)"}`,
    );
  } finally {
    clearInterval(poll);
  }
}

/**
 * Each thread of the Chrome using `userDataDir`, with its state and wait channel (Linux only): a start held up by the
 * disk shows D, and one waiting on a lock, a socket or another process shows S and where it waits.
 */
function chromeThreads(userDataDir: string): string {
  if (process.platform !== "linux") return "";
  const ps = (args: string[]) => spawnSync("ps", args, { encoding: "utf8" }).stdout || "";
  const pids = ps(["-eo", "pid=,args="])
    .split("\n")
    .filter((line) => line.includes(userDataDir))
    .map((line) => line.trim().split(/\s+/)[0]);
  return pids.length ? ps(["-L", "-o", "pid,tid,stat,wchan:32,comm", "-p", pids.join(",")]).trimEnd() : "(none)";
}

/** How long the machine has been up and how busy it is, to read the time Chrome took to start against. */
function machineLoad(): string {
  const load = os.loadavg().map((x) => x.toFixed(2));
  return `uptime ${Math.round(os.uptime())}s, load ${load.join(" ")}, ${os.cpus().length} CPUs`;
}

/**
 * Clues to why Chrome did not start: the machine's uptime and load, what the environment says about buses, sessions,
 * time zones and displays, and a second start with Chrome's own logging on, whose last lines show how far it got.
 */
async function startClues(chromePath: string, userDataDir: string): Promise<string> {
  const env = Object.entries(process.env)
    .filter(([name]) => /dbus|xdg|tz|display|wayland/i.test(name))
    .map(([name, value]) => `${name}=${String(value).slice(0, 80)}`);
  let again: string;
  try {
    const chrome = await startChrome(chromePath, userDataDir, ["--enable-logging=stderr", "--v=1"], 30_000);
    again = `Started again with its logging on, Chrome offered DevTools after ${chrome.took}. Its last lines:\n${chrome.stderr().slice(-6000)}`;
    await stopChrome(chrome.proc);
  } catch (err) {
    again = `Started again with its logging on, Chrome did not start either.\n${err instanceof Error ? err.message : err}`;
  }
  return [
    "Clues to why Chrome did not start:",
    machineLoad(),
    `Environment:\n${env.join("\n") || "(no DBUS, XDG, TZ, DISPLAY or WAYLAND variable)"}`,
    again,
  ].join("\n");
}

/** Ends Chrome and lets go of its output pipes, which its helper processes can hold a while after it; while either
 *  is open, this process cannot exit. Chrome stays in this process's group, so an interrupted run ends it too. */
async function stopChrome(proc: ChildProcess): Promise<void> {
  if (proc.pid !== undefined && proc.exitCode === null && proc.signalCode === null) {
    await new Promise<void>((resolve) => {
      proc.once("exit", () => resolve());
      proc.kill("SIGKILL");
      setTimeout(resolve, 2000).unref();
    });
  }
  proc.stdout?.destroy();
  proc.stderr?.destroy();
}

/** How many times longer than asked waitFor waits: CI's shared runners stall for seconds now and then. */
const PATIENCE = process.env.CI ? 3 : 1;

export async function waitFor<T>(fn: () => Promise<T>, timeoutMs = 6000, stepMs = 80): Promise<NonNullable<T>> {
  const limitMs = timeoutMs * PATIENCE;
  const deadline = Date.now() + limitMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val as NonNullable<T>;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, stepMs));
  }
  const suffix = lastErr instanceof Error ? `: ${lastErr.message}` : "";
  throw new Error(`waitFor timed out after ${limitMs}ms${suffix}`);
}

const chromePath = findChrome();
export let tmpDir = "";
export let ledger: Ledger | null = null;
/** Whether row i of the ledger has a route id from `lo` up to `hi`. */
export const routeIn = (lo: number, hi: number) => (i: number) => {
  const id = (ledger as Ledger).rows.routeId[i];
  return id >= lo && id < hi;
};
let pluginSrv: http.Server | null = null;
let proxySrv: http.Server | null = null;
/** The plugin's settings, which a test that turns one on puts back. */
export let configStore: ConfigStore;
export let pluginPort = 0;
export let proxyPort = 0;
let blockCrossOriginFetch = false;
export let blockedFetchCount = 0;
/** The requests counted in blockedFetchCount, for a failure to name: when, their Sec-Fetch-Dest and their URL. */
export const blockedRequests: { at: number; dest: string; url: string }[] = [];
/** Page documents the proxy served to the frame (HTML 200), to count reloads and pings per load. */
export let frameDocLoads = 0;
export let startPlugin: (apiToken: string) => Promise<void> = async () => {};
export interface MagpieStub {
  hasAdmin: boolean;
  totalLimit: boolean;
  fixture: AccountsFixture | null;
  accountList: AccountRecord[] | null;
  /** Another signed-in account, in use, answers for its model with another. */
  swapped: boolean;
  chatCalls: number;
  lastPainted: string;
  summaries: number;
  lastEffort: string;
  lifted: Record<string, string>;
  routes: Record<string, unknown>[];
  traceCalls: number;
  traceMostAtOnce: number;
  traceDelayMs: number;
  lastMessages: { role?: string; content?: unknown }[];
  records: RawRequestRow[];
  chatHold: Promise<void> | null;
}
/** The reader's own tabs over Analysis, which a test leaves empty. */
export const tabs = new AnalysisTabStore();
export let magpieStub: MagpieStub | null = null;
let chromeProc: ChildProcess | null = null;
let chromeStderr: (() => string) | null = null;
export let cdp: CdpClient | null = null;
export let pageSession = "";
export let userAgent = "";
export const childSessions = new Map<string, Record<string, unknown>>();
/** What a test does with a request paused by Fetch.enable; one CDP listener calls it. */
let onFetchPaused: (requestId: string, sid?: string) => void = (requestId, sid) => {
  void cdp?.send("Fetch.continueRequest", { requestId }, sid).catch(() => {});
};
/** magpie's CLI as the session panel reads it: a script over made-up transcripts (tests/session-fixture.ts). */
export let sessionCli: { bin: string; calls: () => string[][] } | null = null;
/**
 * magpie's CLI as the assistant runs it, never the installed one: it takes a provider's key on stdin, and signs in to an
 * account once the file `signed` is beside it. It knows no other command.
 */
const MAGPIE_SCRIPT = `#!/bin/sh
D=$(dirname "$0")
case "$*" in
  "provider key relay -") cat > "$D/typed-key"; echo "Relay's key is set" ;;
  "provider pool codex")
    echo "1. on  a@example.com · 100X · capped on some windows"
    echo "2. on  b@example.com · no cap: used to 100%"
    echo "stop at caps · off: at the caps, a request goes on to the fallbacks"
    echo "check usage near the cap · off: routing goes by the last reading, read again each minute" ;;
  "provider pool codex --accounts "*) echo "$*" >> "$D/pool-set"; echo "saved" ;;
  "accounts add codex")
    echo "Finish signing in in your browser. If it didn't open, go to:"
    echo "https://auth.example.com/codex/device?state=a1b2c3d4e5f6a7b8c9d0"
    echo "and confirm the code WXYZ-1234"
    while [ ! -f "$D/signed" ]; do sleep 0.1; done
    echo "added me@example.com" ;;
  *) echo "magpie: no fixture for: $*" >&2; exit 1 ;;
esac
`;
const magpieBin = (): string => path.join(tmpDir, "magpie");
/** When each question of the session sess-asked-01 was asked, ms. */
export let askedAt: number[] = [];
export const consoleErrors: string[] = [];
export const pageErrors: string[] = [];

export const clearErrors = (): void => {
  consoleErrors.length = 0;
  pageErrors.length = 0;
};

export const evalIn = async <T = unknown>(expr: string, sid = pageSession): Promise<T> => {
  assert.ok(cdp, "CDP client not initialized");
  const r = await cdp.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }, sid);
  const ex = r.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
  if (ex) {
    throw new Error(ex.exception?.description || ex.text || "Runtime.evaluate exception");
  }
  const res = r.result as { value?: T } | undefined;
  return res?.value as T;
};

export const setViewport = async (width: number, height: number, mobile = false): Promise<void> => {
  assert.ok(cdp);
  await cdp.send(
    "Emulation.setDeviceMetricsOverride",
    { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile },
    pageSession,
  );
};

export const setMotion = async (value: "no-preference" | "reduce"): Promise<void> => {
  assert.ok(cdp);
  await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value }] }, pageSession);
};

export const goto = async (url: string): Promise<void> => {
  assert.ok(cdp);
  await cdp.send("Page.navigate", { url }, pageSession);
  await waitFor(() => evalIn<boolean>(`document.readyState === "complete"`));
  await new Promise((r) => setTimeout(r, 250));
};

/**
 * Waits until every AI dashboard in `scope` has laid its grids out for its own width (12 columns from 800px, 6 from
 * 520px, else 1): a dashboard measures its width after a resize and lays out again a frame or more later.
 */
export const dashSettled = (scope: string): Promise<boolean> =>
  waitFor(() =>
    evalIn<boolean>(`(() => {
        const dashes = [...document.querySelectorAll(${JSON.stringify(`${scope} .ai-dash`)})];
        const colsFor = (w) => (w >= 800 ? 12 : w >= 520 ? 6 : 1);
        return dashes.length > 0 && dashes.every((d) =>
          [...d.querySelectorAll(".ai-dash-grid")].every((g) => Number(g.dataset.cols) === colsFor(d.clientWidth)),
        );
      })()`),
  );

const setUp = async (): Promise<void> => {
  assert.ok(chromePath, "Chrome/Chromium binary not found; set CHROME_PATH to run E2E tests");
  assert.ok(
    ["index.html", "ui.js"].every((f) => fs.existsSync(new URL(`../../dist/${f}`, import.meta.url))),
    "run pnpm run build first",
  );
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-plugin-e2e-"));
  const rows = makeMockRows();
  ledger = new Ledger({
    dir: path.join(tmpDir, "ledger"),
    source: "e2e-stub",
    page: async () => ({ rows }),
  });
  await ledger.initial();

  configStore = new ConfigStore({
    file: path.join(tmpDir, "config.json"),
    defaults: { aiModel: "claude-sonnet-5-5" },
  });
  const magpie = makeStubMagpie(rows);
  magpieStub = magpie as unknown as MagpieStub;
  const { claudeSession, conversation, writeFakeMagpie } = await import("../session-fixture.ts");
  const MIN = 60_000;
  askedAt = Array.from({ length: 30 }, (_, k) => Date.now() - (310 - 10 * k) * MIN);
  const asked = claudeSession(
    askedAt.map((time, k) => ({
      time,
      text: `Asked ${k}: how do the nets hold in wind ${k}?`,
      tools: (k % 3 ? ["make"] : ["make", "make test", "ls nets", "cat knots.txt"]).map((command, j) => [
        j === 3 ? "Read" : "Bash",
        `${command} ${k}`,
      ]),
      answer: `**Told ${k}.** ${"The knots hold. ".repeat(60)}`,
    })),
  );
  const askedFile = path.join(tmpDir, "sess-asked-01.jsonl");
  fs.writeFileSync(askedFile, asked.file);
  const cli = writeFakeMagpie(path.join(tmpDir, "magpie-cli"), {
    "claude:sess-asked-01": {
      title: "Mend the harbour nets",
      cwd: "/work/harbour",
      path: askedFile,
      parts: asked.parts,
      start: askedAt[0],
      last: askedAt[29] + MIN,
    },
    // Three days old, never through the gateway.
    "claude:sess-old-01": {
      title: "Paint the lighthouse",
      cwd: "/work/lighthouse",
      // Stopped, and compacted, as Claude Code writes them in the user's place.
      parts: [
        ...conversation(2),
        { role: "user", kind: "text", text: "[Request interrupted by user for tool use]" },
        {
          role: "user",
          kind: "text",
          text: "This session is being continued from a previous conversation that ran out of context. The lamp is lit.",
        },
        // A question with more steps than a page holds.
        { role: "user", kind: "text", text: "Who winds the clockwork?" },
        ...conversation(60).filter((p) => p.kind === "tool_use" || p.kind === "tool_result"),
        {
          role: "assistant",
          kind: "text",
          text: `\uE200cite\uE202turn0\uE201The keeper does. ${"Every night. ".repeat(600)}`,
        },
      ],
      start: Date.now() - 73 * 60 * MIN,
      last: Date.now() - 72 * 60 * MIN,
      models: [{ model: "claude-opus-5-5", cost: 1.25 }],
    },
    "claude:sess-alpha-01": {
      // The live test writes to it, as the agent would.
      path: path.join(tmpDir, "alpha.jsonl"),
      title: "Fixture session",
      cwd: "/work/fixture",
      parts: conversation(40, { answerChars: 1500 }),
    },
    // Three pages of 20 exchanges.
    "claude:sess-long-01": { title: "Long fixture session", parts: conversation(60, { answerChars: 3200 }) },
    // Exchange 5's answer is longer than magpie gives of a part, and ends with a phrase.
    "claude:sess-cut-01": {
      title: "Cut fixture session",
      parts: conversation(10).map((p, k) =>
        k === 27 ? { ...p, text: `${"A long answer. ".repeat(600)}The heron sleeps by the river.` } : p,
      ),
    },
    // The session of the very-long-names test: a long title and folder, and texts with long runs that do not break.
    "claude:6f1c2a9e-4b7d-4e2a-9c1d-3f5e7a8b9c0d": {
      title: `Fix the nightly builds of the shared platform monorepo ${"and its canary shadow traffic ".repeat(4)}`,
      cwd: "/Users/someone/projects/a-very-long-monorepo-name/packages/a-deeply-nested-package/src/and/deeper",
      parts: [
        {
          role: "user",
          kind: "text",
          text: `Why does https://ci.example-company-holdings-international.com/${"build-artifacts/".repeat(16)}log fail?`,
        },
        { role: "assistant", kind: "thinking", text: `Reading ${"packages/".repeat(60)}`, model: "m-fixture" },
        {
          role: "assistant",
          kind: "text",
          text: [
            "The log says:",
            `\`\`\`\n${"E".repeat(400)}\n\`\`\``,
            `| ${Array.from({ length: 12 }, (_, k) => `column-${k}-with-a-long-header`).join(" | ")} |`,
            `| ${Array(12).fill("---").join(" | ")} |`,
            `| ${Array(12).fill("value").join(" | ")} |`,
            `Run \`${"--flag-".repeat(40)}\` again.`,
          ].join("\n\n"),
          model: "claude-sonnet-5-5-20261101-extended-context-preview",
        },
        {
          role: "assistant",
          kind: "tool_use",
          name: "Bash",
          text: JSON.stringify({ command: `grep -r ${"z".repeat(300)} .`, description: "Find it" }),
          model: "m-fixture",
        },
        { role: "tool", kind: "tool_result", text: "/".repeat(500) },
      ],
    },
  });
  sessionCli = cli;
  fs.writeFileSync(magpieBin(), MAGPIE_SCRIPT, { mode: 0o755 });

  const probe = http.createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  pluginPort = (probe.address() as AddressInfo).port;
  await new Promise<void>((r) => probe.close(() => r()));

  startPlugin = async (apiToken) => {
    if (pluginSrv) {
      const old = pluginSrv;
      old.closeAllConnections();
      await new Promise<void>((r) => old.close(() => r()));
    }
    const srv = createServer({
      magpie,
      ledger: ledger as Ledger,
      port: pluginPort,
      source: "e2e-stub",
      aiModel: "claude-sonnet-5-5",
      configStore,
      aiFile: path.join(tmpDir, "ai-threads.json"),
      lastSeen: new LastSeen(path.join(tmpDir, "last-seen.json")),
      tabs,
      checks: new FingerprintChecks({ magpie, detectors: [DETECTOR], clients: () => NO_CLIENTS }),
      review: new Review({
        file: "",
        magpie,
        ledger: () => ledger as Ledger,
        settings: () => {
          const { review, reviewModel, aiModel } = configStore.effective();
          return { on: review === "on", model: reviewModel || aiModel };
        },
      }),
      apiToken,
      magpieBin: magpieBin(),
      // magpie's recordings, turned on by a test that writes the settings file.
      sessions: {
        bin: cli.bin,
        recordings: path.join(tmpDir, "gateway-conversations"),
        archive: path.join(tmpDir, "request-archive"),
        settingsFile: path.join(tmpDir, "magpie-settings.json"),
      },
    });
    // Every page runs with what magpie's sandbox lets it do: no form submitted, no window opened, no download, no dialog.
    srv.prependListener("request", (_req, res) => {
      const { writeHead } = res;
      res.writeHead = ((status: number, headers: http.OutgoingHttpHeaders = {}) => {
        const policy = headers["Content-Security-Policy"];
        const kept = policy ? { "Content-Security-Policy": `${policy}; sandbox allow-scripts allow-same-origin` } : {};
        return writeHead.call(res, status, { ...headers, ...kept });
      }) as typeof writeHead;
    });
    await new Promise<void>((r) => srv.listen(pluginPort, "127.0.0.1", r));
    pluginSrv = srv;
  };
  await startPlugin("a".repeat(32));

  proxySrv = http.createServer((req, res) => {
    const u = req.url || "/";
    if (u === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }
    const appearance = `lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}&bc=${encodeURIComponent(BC)}`;
    // `/host` is magpie web's window, which frames the service through its proxy; `/desktop` is the
    // desktop window, which frames the service directly, sandboxed, and loads it with ext=1 (page/boot.js).
    const hostPage = new URL(u, "http://host");
    if (hostPage.pathname === "/host" || hostPage.pathname === "/desktop") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      const ext = hostPage.searchParams.get("ext") === "1" ? "&ext=1" : "";
      // `bridge=1`: magpie names its origin in the page's address (as `_o`, magpie web only) and answers the
      // page's options.get and options.set, as pluginpages.js does, keeping what was set in window.__sets, and
      // image.copy and image.save, keeping each picture's size and its centre pixel in window.__images. It answers
      // plugin.open too, keeping the names in window.__opened, or refuses it as an older magpie does (__refuseOpen).
      const bridge = hostPage.searchParams.get("bridge") === "1";
      const origin = bridge ? `&_o=${encodeURIComponent(`http://127.0.0.1:${proxyPort}`)}` : "";
      // `view`, `period`, `rows`, `cols`, `mode` and `thread` pass on to the page.
      const view = ["view", "period", "rows", "cols", "mode", "thread"]
        .filter((k) => hostPage.searchParams.has(k))
        .map((k) => `&${k}=${encodeURIComponent(hostPage.searchParams.get(k) || "")}`)
        .join("");
      const frame =
        hostPage.pathname === "/host"
          ? `src="/_magpie/plugin/e2etest/_magpie/service/?${appearance}${ext}${origin}${view}"`
          : `src="http://127.0.0.1:${pluginPort}/?${appearance}&ext=1${view}"`;
      const answers = bridge
        ? `<script>
              window.__options = { port: 4311, url: "", key: "", aiModel: "", extra: "kept" };
              window.__sets = [];
              window.__images = [];
              addEventListener("message", async (e) => {
                const m = e.data;
                if (e.source !== document.getElementById("pf").contentWindow || !m || m.magpie !== 1) return;
                if (m.method === "image.copy" || m.method === "image.save") {
                  const png = m.params.png;
                  window.__asked = (window.__asked || []).concat([[m.method, png && png.type, png && png.size]]);
                  const bmp = await createImageBitmap(png).catch((err) => {
                    window.__asked.push(["decode failed", String(err)]);
                    throw err;
                  });
                  const c = new OffscreenCanvas(bmp.width, bmp.height).getContext("2d");
                  c.drawImage(bmp, 0, 0);
                  window.__images.push({ method: m.method, type: png.type, w: bmp.width, h: bmp.height, name: m.params.name || "",
                    corner: [...c.getImageData(2, 2, 1, 1).data] });
                  const result = m.method === "image.save" ? { path: "/Users/someone/Downloads/" + m.params.name + ".png" } : { ok: true };
                  e.source.postMessage({ magpie: 1, id: m.id, result }, "*");
                  return;
                }
                if (m.method === "plugin.open") {
                  window.__opened = (window.__opened || []).concat([m.params.name]);
                  const answer = window.__refuseOpen ? { error: "no such call" } : { result: { ok: true } };
                  e.source.postMessage({ magpie: 1, id: m.id, ...answer }, "*");
                  return;
                }
                if (m.method === "options.set") {
                  window.__sets.push(m.params.options);
                  window.__options = m.params.options;
                } else if (m.method !== "options.get") return;
                e.source.postMessage({ magpie: 1, id: m.id, result: window.__options }, "*");
              });
            </script>`
        : "";
      res.end(
        `<!doctype html><html><body style="margin:0;background:#1a1a1e">${answers}<iframe id="pf" sandbox="allow-scripts" style="width:100vw;height:100vh;border:0;display:block" ${frame}></iframe></body></html>`,
      );
      return;
    }
    if (u.startsWith("/_magpie/plugin/e2etest/_magpie/service/")) {
      const qIdx = u.indexOf("?");
      const qs = qIdx >= 0 ? u.slice(qIdx) : "";
      // A proxy that signs readers in by a SameSite cookie gets it only with the frame's own
      // navigations: the frame's fetches and the scripts it loads come without one.
      if (blockCrossOriginFetch && req.headers["sec-fetch-dest"] !== "iframe") {
        blockedFetchCount += 1;
        blockedRequests.push({ at: Date.now(), dest: String(req.headers["sec-fetch-dest"] || ""), url: u });
        res.writeHead(302, { Location: "https://example.invalid/cdn-cgi/access/login" });
        res.end();
        return;
      }
      const fwdHeaders: http.OutgoingHttpHeaders = {};
      if (req.headers.origin) fwdHeaders.origin = req.headers.origin;
      if (req.headers["content-type"]) fwdHeaders["content-type"] = req.headers["content-type"];
      if (req.headers["accept-encoding"]) fwdHeaders["accept-encoding"] = req.headers["accept-encoding"];
      const preq = http.request(
        { hostname: "127.0.0.1", port: pluginPort, path: `/${qs}`, method: req.method, headers: fwdHeaders },
        (pres) => {
          if (
            pres.statusCode === 200 &&
            !qs.includes("format=") &&
            /^text\/html/.test(pres.headers["content-type"] || "")
          )
            frameDocLoads += 1;
          const headers: http.OutgoingHttpHeaders = { ...pres.headers };
          const prevCsp =
            typeof headers["content-security-policy"] === "string" ? headers["content-security-policy"] : "";
          const sandboxCsp = "sandbox allow-scripts; frame-ancestors 'self'";
          headers["content-security-policy"] = prevCsp
            ? `${prevCsp.replace(/; sandbox [^;]*$/, "")}; ${sandboxCsp}`
            : sandboxCsp;
          res.writeHead(pres.statusCode || 200, headers);
          pres.pipe(res);
        },
      );
      req.pipe(preq);
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  await new Promise<void>((r) => proxySrv?.listen(0, "127.0.0.1", r));
  proxyPort = (proxySrv.address() as AddressInfo).port;

  const launched = await launchChrome(chromePath, path.join(tmpDir, "chrome-profile"));
  chromeProc = launched.proc;
  chromeStderr = launched.stderr;
  cdp = new CdpClient(launched.wsUrl);
  await cdp.connect();

  const targetRes = await cdp.send("Target.createTarget", { url: "about:blank" });
  const targetId = String(targetRes.targetId);
  const attachRes = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  pageSession = String(attachRes.sessionId);

  await cdp.send("Page.enable", {}, pageSession);
  await cdp.send("Runtime.enable", {}, pageSession);
  await cdp.send("Log.enable", {}, pageSession);
  // Pages opened without `lang` follow Accept-Language; pin it so the suite does not depend on this machine's locale.
  userAgent = String((await cdp.send("Browser.getVersion")).userAgent);
  await cdp.send("Emulation.setUserAgentOverride", { userAgent, acceptLanguage: "en-US" }, pageSession);
  // macOS's Reduce Motion reaches headless Chrome as prefers-reduced-motion: reduce, and GitHub's macOS runner image
  // turns it on. Pin a Mac without it; a test of the reduced form sets that itself.
  await setMotion("no-preference");
  await cdp.send(
    "Target.setAutoAttach",
    { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
    pageSession,
  );

  cdp.on("Target.attachedToTarget", async (params) => {
    const info = params.targetInfo as Record<string, unknown> | undefined;
    const sid = typeof params.sessionId === "string" ? params.sessionId : "";
    if (info?.type === "iframe" && sid) {
      childSessions.set(sid, info);
      try {
        await cdp?.send("Runtime.enable", {}, sid);
        await cdp?.send("Log.enable", {}, sid);
      } catch {
        /* ignore detached */
      }
    }
  });
  cdp.on("Fetch.requestPaused", (params, sid) => onFetchPaused(String(params.requestId), sid));
  cdp.on("Target.detachedFromTarget", (params) => {
    if (typeof params.sessionId === "string") childSessions.delete(params.sessionId);
  });
  cdp.on("Runtime.consoleAPICalled", (params) => {
    if (params.type === "error") {
      const args = Array.isArray(params.args) ? (params.args as Array<{ value?: unknown; description?: string }>) : [];
      const text = args.map((a) => String(a.value ?? a.description ?? "")).join(" ");
      consoleErrors.push(text);
    }
  });
  cdp.on("Runtime.exceptionThrown", (params) => {
    const det = params.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
    pageErrors.push(det?.exception?.description || det?.text || "exception");
  });
  cdp.on("Log.entryAdded", (params) => {
    const entry = params.entry as { level?: string; text?: string } | undefined;
    // Newer Chrome logs a refused focus() in a sandboxed frame without user activation as an error;
    // the focus is simply not moved and the page is unaffected.
    if (entry?.level === "error" && !entry.text?.includes("focus-without-user-activation")) {
      consoleErrors.push(`[log] ${entry.text || ""}`);
    }
  });
};

/** Sets the state above that tests change, as a module cannot assign a binding it imports. */
export const harness = {
  set blockCrossOriginFetch(value: boolean) {
    blockCrossOriginFetch = value;
  },
  set blockedFetchCount(value: number) {
    blockedFetchCount = value;
  },
  set frameDocLoads(value: number) {
    frameDocLoads = value;
  },
  set onFetchPaused(value: (requestId: string, sid?: string) => void) {
    onFetchPaused = value;
  },
};

export function useHarness(): void {
  let setUpDone = false;
  before(async () => {
    try {
      await setUp();
      setUpDone = true;
    } catch (err) {
      // node:test prints a hook's error only in its closing summary, which a run stopped from outside never reaches
      process.stderr.write(`\nThe suite's setup failed: ${err instanceof Error ? err.stack : err}\n`);
      throw err;
    }
  });

  // It runs after a failed setup as well, and ends what that setup started, whatever it got to: anything left open,
  // such as Chrome's output pipes or a connection to a server, keeps this process from exiting.
  after(async () => {
    if (!setUpDone && chromeStderr) {
      process.stderr.write(`\nChrome's stderr during the suite's setup:\n${chromeStderr() || "(empty)"}\n`);
    }
    cdp?.close();
    if (chromeProc) await stopChrome(chromeProc);
    ledger?.stop();
    proxySrv?.closeAllConnections();
    pluginSrv?.closeAllConnections();
    if (proxySrv) await new Promise<void>((r) => proxySrv?.close(() => r()));
    if (pluginSrv) await new Promise<void>((r) => pluginSrv?.close(() => r()));
    if (tmpDir) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
      } catch {
        /* ignore residual lock */
      }
    }
  });
}
