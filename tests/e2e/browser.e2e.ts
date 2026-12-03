// Real headless-Chrome CDP end-to-end regression suite for magpie-stats-plugin.
// Covers: Desktop & Mobile viewports, Dark & Light themes, all 6 views, popovers,
// Floating AI dock streaming, Settings modal, and Remote Sandboxed Iframe (Origin: null)
// in both CORS-allowed (Cloudflare Access SameSite=None) and CORS-blocked fallback modes.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { ConfigStore } from "../../src/server/config.ts";
import { Ledger } from "../../src/server/ledger.ts";
import type { Magpie, RawRequestRow } from "../../src/server/magpie.ts";
import { createServer } from "../../src/server/server.ts";

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].filter((p): p is string => Boolean(p));

function findChrome(): string {
  for (const p of CHROME_CANDIDATES) {
    if (fs.existsSync(p)) return p;
  }
  return "";
}

function makeMockRows(): RawRequestRow[] {
  const now = Date.now();
  const hour = 3600_000;
  return [
    {
      t: new Date(now - 10 * 60_000).toISOString(),
      route_id: 1001,
      agent: "claude-code",
      agentName: "Claude Code",
      provider: "anthropic",
      providerName: "Anthropic",
      providerAccount: "acct-alpha@example.com",
      access: "oauth",
      callerKeyId: "k1",
      callerKeyName: "team-alpha",
      model: "claude-opus-5-5",
      req: "claude-opus-5-5",
      effort: "high",
      ep: "/v1/messages",
      session: "sess-alpha-01",
      stop: "end_turn",
      in: 12000,
      out: 1800,
      cache_read: 95000,
      cache_write: 6000,
      reasoning: 400,
      cost: 0.42,
      priced: true,
      status: 200,
      ms: 4200,
      ttft_ms: 820,
    },
    {
      t: new Date(now - 35 * 60_000).toISOString(),
      route_id: 1002,
      agent: "codex",
      agentName: "Codex",
      provider: "openai",
      providerName: "OpenAI",
      providerAccount: "acct-beta@example.com",
      access: "api",
      callerKeyId: "k2",
      callerKeyName: "team-beta",
      model: "gpt-6.2-sol",
      req: "gpt-6.2-sol",
      effort: "medium",
      ep: "/v1/responses",
      session: "sess-beta-01",
      stop: "stop",
      in: 8500,
      out: 1100,
      cache_read: 40000,
      cache_write: 2000,
      cost: 0.18,
      priced: true,
      status: 200,
      ms: 2800,
      ttft_ms: 510,
    },
    {
      t: new Date(now - 2 * hour).toISOString(),
      route_id: 1003,
      agent: "claude-code",
      agentName: "Claude Code",
      provider: "anthropic",
      providerName: "Anthropic",
      providerAccount: "acct-alpha@example.com",
      access: "oauth",
      callerKeyId: "k1",
      callerKeyName: "team-alpha",
      model: "claude-sonnet-5-5",
      req: "claude-sonnet-5-5",
      effort: "medium",
      ep: "/v1/messages",
      session: "sess-alpha-01",
      stop: "error",
      in: 5000,
      out: 0,
      cache_read: 0,
      cache_write: 0,
      cost: 0,
      priced: true,
      status: 429,
      err: "rate_limit_exceeded: upstream quota window saturated",
      ms: 350,
      ttft_ms: 0,
    },
  ];
}

function makeStubMagpie(rows: RawRequestRow[]): Magpie {
  const stub = {
    localAddr: "127.0.0.1:3425",
    remote: false,
    hasKey: true,
    async requests() {
      return { calls: rows.length, errors: 1, canceled: 0, retried: 0, unpriced: 0, total: rows.length, rows };
    },
    async quotas() {
      return {
        quotas: [
          {
            provider: "anthropic",
            user: "acct-alpha@example.com",
            alias: "Alpha 主号",
            plan: "max",
            windows: [
              {
                name: "5h",
                used: 62,
                startsAt: new Date(Date.now() - 2 * 3600_000).toISOString(),
                resetsAt: new Date(Date.now() + 3 * 3600_000).toISOString(),
              },
            ],
          },
        ],
      };
    },
    async accounts() {
      return {
        accounts: [
          { provider: "anthropic", user: "acct-alpha@example.com", alias: "Alpha 主号", enabled: true },
          { provider: "openai", user: "acct-beta@example.com", alias: "Beta 备号", enabled: true },
        ],
      };
    },
    async gatewayKeys() {
      return {
        keys: [
          { id: "k1", name: "team-alpha", enabled: true, model: "claude-opus-5-5" },
          { id: "k2", name: "team-beta", enabled: true, model: "gpt-6.2-sol" },
        ],
      };
    },
    async traces() {
      return { traces: [] };
    },
    async sessions() {
      return { sessions: [] };
    },
    async models() {
      return ["claude-sonnet-5-5", "claude-opus-5-5"];
    },
    async chatStream({ onDelta }: { onDelta?: (chunk: string) => void }) {
      const text = "这是一条 E2E 模拟流式回复：**测试通过**。";
      onDelta?.(text);
      return {
        text,
        toolCalls: [],
        usage: { prompt_tokens: 120, completion_tokens: 18 },
      };
    },
    async testConnection() {
      return { ok: true, checks: { usage: { ok: true }, admin: { ok: true }, models: { ok: true } } };
    },
  };
  return stub as unknown as Magpie;
}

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
      socket.addEventListener("error", (ev) => reject(new Error(String(ev))), { once: true });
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

async function launchChrome(chromePath: string, userDataDir: string): Promise<{ proc: ChildProcess; wsUrl: string }> {
  const proc = spawn(
    chromePath,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--remote-debugging-port=0",
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );

  const wsUrl = await new Promise<string>((resolve, reject) => {
    let stderr = "";
    const timer = setTimeout(() => reject(new Error(`Chrome startup timeout: ${stderr.slice(0, 400)}`)), 15000);
    proc.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    proc.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited early (${code}): ${stderr.slice(0, 400)}`));
    });
  });

  return { proc, wsUrl };
}

async function waitFor<T>(fn: () => Promise<T>, timeoutMs = 6000, stepMs = 80): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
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
  throw new Error(`waitFor timed out after ${timeoutMs}ms${suffix}`);
}

const BASE_CSS = `:where(html) { background: var(--magpie-bg, Canvas); color: var(--magpie-fg, CanvasText); font: 13px/1.45 -apple-system, BlinkMacSystemFont, system-ui, sans-serif; }\n:where(body) { margin: 0; padding: 20px 24px; }`;
const DARK_TK = Buffer.from(
  JSON.stringify({
    bg: "#161619",
    card: "#1e1e22",
    fg: "#f4f4f5",
    "fg-2": "#d4d4d8",
    muted: "#a1a1aa",
    faint: "#71717a",
    line: "#32323a",
    accent: "#3b82f6",
  }),
).toString("base64");
const BC = Buffer.from(BASE_CSS).toString("base64");

describe("浏览器端到端回归测试（Chrome CDP）", () => {
  const chromePath = findChrome();
  let tmpDir = "";
  let ledger: Ledger | null = null;
  let pluginSrv: http.Server | null = null;
  let proxySrv: http.Server | null = null;
  let pluginPort = 0;
  let proxyPort = 0;
  let blockCrossOriginFetch = false;
  let blockedFetchCount = 0;
  let chromeProc: ChildProcess | null = null;
  let cdp: CdpClient | null = null;
  let pageSession = "";
  const childSessions = new Map<string, Record<string, unknown>>();
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];

  const clearErrors = (): void => {
    consoleErrors.length = 0;
    pageErrors.length = 0;
  };

  const evalIn = async <T = unknown>(expr: string, sid = pageSession): Promise<T> => {
    assert.ok(cdp, "CDP client not initialized");
    const r = await cdp.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }, sid);
    const ex = r.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
    if (ex) {
      throw new Error(ex.exception?.description || ex.text || "Runtime.evaluate exception");
    }
    const res = r.result as { value?: T } | undefined;
    return res?.value as T;
  };

  const setViewport = async (width: number, height: number, mobile = false): Promise<void> => {
    assert.ok(cdp);
    await cdp.send(
      "Emulation.setDeviceMetricsOverride",
      { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile },
      pageSession,
    );
  };

  const goto = async (url: string): Promise<void> => {
    assert.ok(cdp);
    await cdp.send("Page.navigate", { url }, pageSession);
    await waitFor(() => evalIn<boolean>(`document.readyState === "complete"`));
    await new Promise((r) => setTimeout(r, 250));
  };

  before(async () => {
    assert.ok(chromePath, "Chrome/Chromium binary not found; set CHROME_PATH to run E2E tests");
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-plugin-e2e-"));
    const rows = makeMockRows();
    ledger = new Ledger({
      file: path.join(tmpDir, "ledger.json.gz"),
      source: "e2e-stub",
      page: async () => ({ rows }),
    });
    await ledger.initial();

    const configStore = new ConfigStore({
      file: path.join(tmpDir, "config.json"),
      defaults: { aiModel: "claude-sonnet-5-5" },
    });
    const magpie = makeStubMagpie(rows);

    const probe = http.createServer();
    await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
    pluginPort = (probe.address() as AddressInfo).port;
    await new Promise<void>((r) => probe.close(() => r()));

    pluginSrv = createServer({
      magpie,
      ledger,
      port: pluginPort,
      source: "e2e-stub",
      aiModel: "claude-sonnet-5-5",
      configStore,
      aiFile: path.join(tmpDir, "ai-threads.json"),
    });
    await new Promise<void>((r) => pluginSrv?.listen(pluginPort, "127.0.0.1", r));

    proxySrv = http.createServer((req, res) => {
      const u = req.url || "/";
      if (u === "/favicon.ico") {
        res.writeHead(204);
        res.end();
        return;
      }
      if (u === "/host") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        const src = `/_magpie/plugin/e2etest/_magpie/service/?theme=dark&tk=${encodeURIComponent(DARK_TK)}&bc=${encodeURIComponent(BC)}`;
        res.end(
          `<!doctype html><html><body style="margin:0;background:#1a1a1e"><iframe id="pf" style="width:100vw;height:100vh;border:0;display:block" src="${src}"></iframe></body></html>`,
        );
        return;
      }
      if (u.startsWith("/_magpie/plugin/e2etest/_magpie/service/")) {
        const qIdx = u.indexOf("?");
        const qs = qIdx >= 0 ? u.slice(qIdx) : "";
        if (blockCrossOriginFetch && req.headers.origin === "null") {
          blockedFetchCount += 1;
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
            const headers: http.OutgoingHttpHeaders = { ...pres.headers };
            const prevCsp =
              typeof headers["content-security-policy"] === "string" ? headers["content-security-policy"] : "";
            const sandboxCsp =
              "sandbox allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads; frame-ancestors 'self'";
            headers["content-security-policy"] = prevCsp ? `${prevCsp}; ${sandboxCsp}` : sandboxCsp;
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
    cdp = new CdpClient(launched.wsUrl);
    await cdp.connect();

    const targetRes = await cdp.send("Target.createTarget", { url: "about:blank" });
    const targetId = String(targetRes.targetId);
    const attachRes = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    pageSession = String(attachRes.sessionId);

    await cdp.send("Page.enable", {}, pageSession);
    await cdp.send("Runtime.enable", {}, pageSession);
    await cdp.send("Log.enable", {}, pageSession);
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
    cdp.on("Target.detachedFromTarget", (params) => {
      if (typeof params.sessionId === "string") childSessions.delete(params.sessionId);
    });
    cdp.on("Runtime.consoleAPICalled", (params) => {
      if (params.type === "error") {
        const args = Array.isArray(params.args)
          ? (params.args as Array<{ value?: unknown; description?: string }>)
          : [];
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
  });

  after(async () => {
    cdp?.close();
    if (chromeProc && chromeProc.exitCode === null) {
      await new Promise<void>((resolve) => {
        const done = () => resolve();
        chromeProc?.once("exit", done);
        chromeProc?.kill("SIGKILL");
        setTimeout(done, 2000).unref();
      });
    }
    ledger?.stop();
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

  test("桌面深色：全 6 视图零刷新切换、无报错、无横向溢出、主题底色正确", async () => {
    await setViewport(1280, 800, false);
    clearErrors();
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=overview&theme=dark&tk=${encodeURIComponent(DARK_TK)}&bc=${encodeURIComponent(BC)}`,
    );

    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ptabs button.on"))`));
    await evalIn(`window.__E2E_ALIVE = 1`);

    const init = await evalIn<{ htmlBg: string; bodyBg: string; overflow: number }>(`({
      htmlBg: getComputedStyle(document.documentElement).backgroundColor,
      bodyBg: getComputedStyle(document.body).backgroundColor,
      overflow: document.documentElement.scrollWidth - window.innerWidth,
    })`);
    assert.equal(init.htmlBg, "rgb(22, 22, 25)");
    assert.equal(init.bodyBg, "rgb(22, 22, 25)");
    assert.ok(init.overflow <= 1, `horizontal overflow on overview: ${init.overflow}px`);

    for (const label of ["多维分析", "明细与会话", "账号与限额", "失败与重试", "AI 助手", "总览"]) {
      await evalIn(`(() => {
        const btn = [...document.querySelectorAll(".ptabs button")].find((b) => b.textContent.includes(${JSON.stringify(label)}));
        if (!btn) throw new Error("tab not found: " + ${JSON.stringify(label)});
        btn.click();
      })()`);
      await waitFor(() =>
        evalIn<boolean>(`(() => {
          const on = document.querySelector(".ptabs button.on")?.textContent || "";
          const stage = document.querySelector(".view-stage");
          return on.includes(${JSON.stringify(label)}) && Boolean(stage) && stage.offsetHeight > 120;
        })()`),
      );
      const check = await evalIn<{ alive: boolean; overflow: number }>(`({
        alive: window.__E2E_ALIVE === 1,
        overflow: document.documentElement.scrollWidth - window.innerWidth,
      })`);
      assert.equal(check.alive, true, `tab "${label}" triggered unexpected full page reload`);
      assert.ok(check.overflow <= 1, `horizontal overflow on "${label}": ${check.overflow}px`);
    }

    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("筛选弹层：打开在视口内、Escape 关闭无报错", async () => {
    clearErrors();
    await evalIn(`(() => {
      const btn = [...document.querySelectorAll(".ptabs button")].find((b) => b.textContent.includes("多维分析"));
      btn?.click();
    })()`);
    await waitFor(() =>
      evalIn<boolean>(`Boolean(document.querySelector(".ptabs button.on")?.textContent?.includes("多维分析"))`),
    );
    await evalIn(`(() => {
      const btn = [...document.querySelectorAll("button")].find((b) => b.textContent.includes("网关 Key"));
      if (!btn) throw new Error("filter button not found");
      btn.click();
    })()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".pop"))`));
    const rect = await evalIn<{
      left: number;
      right: number;
      top: number;
      bottom: number;
      w: number;
      h: number;
    }>(`(() => {
      const r = document.querySelector(".pop").getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, w: window.innerWidth, h: window.innerHeight };
    })()`);
    assert.ok(rect.left >= 0 && rect.right <= rect.w + 1);
    assert.ok(rect.top >= 0 && rect.bottom <= rect.h + 1);
    await evalIn(
      `(document.activeElement || document).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`,
    );
    await waitFor(() => evalIn<boolean>(`!document.querySelector(".pop")`));
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("悬浮共视 AI 窗：去框套框样式生效、流式发送零刷新且无报错", async () => {
    clearErrors();
    await evalIn(`document.querySelector(".coai-fab")?.click()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".coai-win"))`));

    const flat = await evalIn<{
      boxBorder: string | null;
      modelBorder: string | null;
      suggestBorder: string | null;
    }>(`(() => {
      const box = document.querySelector(".coai-dock .ai-box");
      const modelBtn = document.querySelector(".coai-dock .ai-box-bar .text.action");
      const suggest = document.querySelector(".coai-suggest");
      return {
        boxBorder: box ? getComputedStyle(box).borderTopWidth : null,
        modelBorder: modelBtn ? getComputedStyle(modelBtn).borderTopWidth : null,
        suggestBorder: suggest ? getComputedStyle(suggest).borderTopWidth : null,
      };
    })()`);
    assert.equal(flat.boxBorder, "0px");
    assert.equal(flat.modelBorder, "0px");
    assert.equal(flat.suggestBorder, "0px");

    await evalIn(`document.querySelector(".coai-suggest")?.click()`);
    await waitFor(
      () => evalIn<boolean>(`Boolean(document.querySelector(".coai-body")?.textContent?.includes("测试通过"))`),
      8000,
    );
    assert.equal(await evalIn<boolean>(`window.__E2E_ALIVE === 1`), true);

    // Open AI history popover and delete the thread, verifying clean deletion and empty state
    await evalIn(`(() => {
      const btn = [...document.querySelectorAll(".coai-head button")].find((b) => b.textContent.includes("历史"));
      if (!btn) throw new Error("AI history button not found");
      btn.click();
    })()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".pop .pop-del"))`));
    await evalIn(`document.querySelector(".pop .pop-del")?.click()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".coai-empty"))`));
    assert.equal(await evalIn<boolean>(`window.__E2E_ALIVE === 1`), true);

    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);

    await evalIn(
      `document.querySelector(".coai-head button[title*='收起'], .coai-head button[aria-label*='收起']")?.click()`,
    );
  });

  test("设置弹窗：打开、加载配置、连通性测试、关闭全程无报错", async () => {
    clearErrors();
    await evalIn(`document.querySelector("[data-open-settings]")?.click()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".cfg-modal"))`));
    await waitFor(() => evalIn<boolean>(`!document.querySelector(".cfg-modal")?.textContent?.includes("正在读取")`));

    const flatCfg = await evalIn<{ top: string | null; bottom: string | null }>(`(() => {
      const st = document.querySelector(".cfg-status");
      return {
        top: st ? getComputedStyle(st).borderTopWidth : null,
        bottom: st ? getComputedStyle(st).borderBottomWidth : null,
      };
    })()`);
    assert.equal(flatCfg.top, "0px");
    assert.equal(flatCfg.bottom, "1px");

    await evalIn(`(() => {
      const btn = [...document.querySelectorAll(".cfg-modal button")].find((b) => b.textContent.includes("测试连接"));
      btn?.click();
    })()`);
    await waitFor(() =>
      evalIn<boolean>(
        `Boolean(document.querySelector(".cfg-modal")?.textContent?.includes("可用") || document.querySelector(".cfg-modal")?.textContent?.includes("通过") || document.querySelector(".cfg-modal .cfg-banner"))`,
      ),
    );
    await evalIn(`document.querySelector(".cfg-close")?.click()`);
    await waitFor(() => evalIn<boolean>(`!document.querySelector(".cfg-modal")`));
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("英文界面：桌面与移动端 6 个视图都没有中文界面文字、无横向溢出、无报错", async () => {
    for (const [width, height, mobile] of [
      [1280, 800, false],
      [390, 844, true],
    ] as const) {
      await setViewport(width, height, mobile);
      for (const view of ["overview", "analysis", "requests", "accounts", "anomalies", "ai"]) {
        clearErrors();
        await goto(`http://127.0.0.1:${pluginPort}/?view=${view}&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`);
        await waitFor(() =>
          evalIn<boolean>(`(() => {
            const stage = document.querySelector(".view-stage");
            return Boolean(document.querySelector(".ptabs button.on")) && Boolean(stage) && stage.offsetHeight > 120;
          })()`),
        );
        // The fixture's account aliases are data, not interface text.
        const page = await evalIn<{ lang: string; chinese: string[]; overflow: number }>(`(() => {
          const text = document.body.innerText.replace(/Alpha 主号|Beta 备号/g, "");
          return {
            lang: document.documentElement.lang,
            chinese: [...new Set(text.match(/\\S*[\\u4e00-\\u9fff]\\S*/g) || [])].slice(0, 10),
            overflow: document.documentElement.scrollWidth - window.innerWidth,
          };
        })()`);
        const where = `${view} at ${width}px`;
        assert.equal(page.lang, "en-US", where);
        assert.deepEqual(page.chinese, [], `Chinese interface text on ${where}`);
        assert.ok(page.overflow <= 1, `horizontal overflow on ${where}: ${page.overflow}px`);
        assert.deepEqual(pageErrors, [], where);
        assert.deepEqual(consoleErrors, [], where);
      }
    }
  });

  test("浅色主题：背景色正确且无报错", async () => {
    clearErrors();
    await goto(`http://127.0.0.1:${pluginPort}/?view=overview&theme=light`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ptabs button.on"))`));
    const bg = await evalIn<string>(`getComputedStyle(document.documentElement).backgroundColor`);
    assert.equal(bg, "rgb(247, 247, 249)");
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("移动端 390×844：全 6 视图零横向溢出、底部抽屉 AI 正常打开", async () => {
    await setViewport(390, 844, true);
    clearErrors();
    await goto(
      `http://127.0.0.1:${pluginPort}/?view=overview&theme=dark&tk=${encodeURIComponent(DARK_TK)}&bc=${encodeURIComponent(BC)}`,
    );
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".ptabs button.on"))`));

    for (const label of ["总览", "多维分析", "明细与会话", "账号与限额", "失败与重试", "AI 助手"]) {
      await evalIn(`(() => {
        const btn = [...document.querySelectorAll(".ptabs button")].find((b) => b.textContent.includes(${JSON.stringify(label)}));
        btn?.click();
      })()`);
      await waitFor(() =>
        evalIn<boolean>(
          `Boolean(document.querySelector(".ptabs button.on")?.textContent?.includes(${JSON.stringify(label)}))`,
        ),
      );
      const overflow = await evalIn<number>(`document.documentElement.scrollWidth - window.innerWidth`);
      assert.ok(overflow <= 1, `mobile horizontal overflow on "${label}": ${overflow}px`);
    }

    await evalIn(`(() => {
      const btn = [...document.querySelectorAll(".ptabs button")].find((b) => b.textContent.includes("总览"));
      btn?.click();
    })()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".coai-fab"))`));
    await evalIn(`document.querySelector(".coai-fab")?.click()`);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".coai-win.mobile-sheet"))`));
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("远程沙箱 iframe（Origin: null + SameSite=None）：切 Tab、发 AI、设置弹窗全程零刷新零报错", async () => {
    await setViewport(1280, 800, false);
    blockCrossOriginFetch = false;
    clearErrors();
    await goto(`http://127.0.0.1:${proxyPort}/host`);

    const getIframeSession = async (): Promise<string | null> => {
      for (const sid of childSessions.keys()) {
        try {
          const ok = await evalIn<boolean>(`Boolean(document.querySelector(".ptabs button.on"))`, sid);
          if (ok) return sid;
        } catch {
          /* ignore */
        }
      }
      return null;
    };

    const frameSid = await waitFor(getIframeSession, 8000);
    const env = await evalIn<{ origin: string; bg: string }>(
      `({ origin: window.origin, bg: getComputedStyle(document.documentElement).backgroundColor })`,
      frameSid,
    );
    assert.equal(env.origin, "null");
    assert.equal(env.bg, "rgb(22, 22, 25)");

    await evalIn(`window.__SANDBOX_ALIVE = 1`, frameSid);

    for (const label of ["多维分析", "账号与限额", "AI 助手", "总览"]) {
      await evalIn(
        `(() => {
          const btn = [...document.querySelectorAll(".ptabs button")].find((b) => b.textContent.includes(${JSON.stringify(label)}));
          btn?.click();
        })()`,
        frameSid,
      );
      await waitFor(
        () =>
          evalIn<boolean>(
            `Boolean(document.querySelector(".ptabs button.on")?.textContent?.includes(${JSON.stringify(label)}))`,
            frameSid,
          ),
        6000,
      );
      assert.equal(await evalIn<boolean>(`window.__SANDBOX_ALIVE === 1`, frameSid), true);
    }

    await evalIn(`document.querySelector(".coai-fab")?.click()`, frameSid);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".coai-suggest"))`, frameSid));
    await evalIn(`document.querySelector(".coai-suggest")?.click()`, frameSid);
    await waitFor(
      () =>
        evalIn<boolean>(`Boolean(document.querySelector(".coai-body")?.textContent?.includes("测试通过"))`, frameSid),
      8000,
    );
    assert.equal(await evalIn<boolean>(`window.__SANDBOX_ALIVE === 1`, frameSid), true);

    // Delete the thread in sandboxed iframe and verify zero-reload clean deletion
    await evalIn(
      `(() => {
        const btn = [...document.querySelectorAll(".coai-head button")].find((b) => b.textContent.includes("历史"));
        btn?.click();
      })()`,
      frameSid,
    );
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".pop .pop-del"))`, frameSid));
    await evalIn(`document.querySelector(".pop .pop-del")?.click()`, frameSid);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".coai-empty"))`, frameSid));
    assert.equal(await evalIn<boolean>(`window.__SANDBOX_ALIVE === 1`, frameSid), true);

    // Open & load Settings modal inside sandboxed iframe with credentials: include
    await evalIn(`document.querySelector("[data-open-settings]")?.click()`, frameSid);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector(".cfg-modal"))`, frameSid));
    await waitFor(() =>
      evalIn<boolean>(`!document.querySelector(".cfg-modal")?.textContent?.includes("正在读取")`, frameSid),
    );
    await evalIn(`document.querySelector(".cfg-close")?.click()`, frameSid);
    await waitFor(() => evalIn<boolean>(`!document.querySelector(".cfg-modal")`, frameSid));

    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  });

  test("远程沙箱降级（Cookie 被拦）：自动降级文档导航，切 Tab 不黑屏正常渲染", async () => {
    blockCrossOriginFetch = true;
    blockedFetchCount = 0;
    clearErrors();
    await goto(`http://127.0.0.1:${proxyPort}/host`);

    const getActiveFrame = async (expectedTab: string, requireFresh = false): Promise<string | null> => {
      for (const sid of childSessions.keys()) {
        try {
          const info = await evalIn<{ txt: string; ready: string; stale: boolean }>(
            `({
              txt: document.querySelector(".ptabs button.on")?.textContent || "",
              ready: document.readyState,
              stale: window.__BEFORE_FALLBACK === 1,
            })`,
            sid,
          );
          if (info.ready === "complete" && info.txt.includes(expectedTab) && (!requireFresh || !info.stale)) {
            return sid;
          }
        } catch {
          /* ignore */
        }
      }
      return null;
    };

    const frameSid1 = await waitFor(() => getActiveFrame("总览"), 8000);
    await evalIn(`window.__BEFORE_FALLBACK = 1`, frameSid1);
    await evalIn(
      `(() => {
        const btn = [...document.querySelectorAll(".ptabs button")].find((b) => b.textContent.includes("多维分析"));
        btn?.click();
      })()`,
      frameSid1,
    );
    const frameSid2 = await waitFor(() => getActiveFrame("多维分析", true), 8000);
    const after = await evalIn<{ bg: string; stageH: number; search: string }>(
      `({
        bg: getComputedStyle(document.documentElement).backgroundColor,
        stageH: document.querySelector(".view-stage")?.offsetHeight || 0,
        search: window.location.search,
      })`,
      frameSid2,
    );
    assert.equal(after.bg, "rgb(22, 22, 25)");
    assert.ok(after.stageH > 120);
    assert.match(after.search, /nf=1/);
    assert.equal(blockedFetchCount, 1);

    // Subsequent tab switch must carry nf=1 and send ZERO additional cross-origin fetch() requests
    await evalIn(`window.__BEFORE_FALLBACK = 1`, frameSid2);
    await evalIn(
      `(() => {
        const btn = [...document.querySelectorAll(".ptabs button")].find((b) => b.textContent.includes("总览"));
        btn?.click();
      })()`,
      frameSid2,
    );
    const frameSid3 = await waitFor(() => getActiveFrame("总览", true), 8000);
    await evalIn(`window.__ROW_EXPAND_ALIVE = 1`, frameSid3);
    const caretW = await evalIn<number>(
      `document.querySelector(".caret svg")?.getBoundingClientRect().width || 0`,
      frameSid3,
    );
    assert.ok(caretW >= 10 && caretW <= 12, `expected compact expand caret SVG 10-12px, got ${caretW}`);

    // Clicking a Key row even in nf=1 fallback mode must expand locally with ZERO reload and flex header
    await evalIn(`document.querySelector(".caret")?.closest("tr")?.click()`, frameSid3);
    await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("tr.sub .sub-panel"))`, frameSid3));
    const subCheck = await evalIn<{ alive: boolean; barDisplay: string }>(
      `({
        alive: window.__ROW_EXPAND_ALIVE === 1,
        barDisplay: getComputedStyle(document.querySelector("tr.sub .sub-panel .acct-stats")).display,
      })`,
      frameSid3,
    );
    assert.equal(subCheck.alive, true, "expanding a key row must not trigger page reload");
    assert.equal(subCheck.barDisplay, "flex", "expanded key detail bar must use inline flex layout");

    assert.equal(blockedFetchCount, 1, "subsequent click after nf=1 must not issue another cross-origin fetch");
    assert.deepEqual(pageErrors, []);
  });
});
