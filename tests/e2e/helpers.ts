import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { RawRequestRow } from "../../src/server/magpie.ts";
import { ZH } from "../../src/shared/i18n-zh.ts";
import { type AccountsFixture, makeAccountsFixture, ROUTE_BASE, ROUTE_END } from "./accounts-fixture.ts";
import { DARK_TK, LIGHT_TK, makeMockRows } from "./fixtures.ts";
import {
  cdp,
  childSessions,
  evalIn,
  goto,
  ledger,
  magpieStub,
  pageSession,
  pluginPort,
  routeIn,
  setViewport,
  startPlugin,
  tmpDir,
  waitFor,
} from "./harness.ts";

/* ------------------------------ Accounts & limits with fourteen accounts ------------------------------ */

/** Runs `fn` with the accounts fixture: its quotas, accounts, keys and cooldown, and its requests in the ledger. */
export const withAccounts = async (fn: (fx: AccountsFixture) => Promise<void>): Promise<void> => {
  assert.ok(magpieStub && ledger);
  const fx = makeAccountsFixture();
  magpieStub.fixture = fx;
  magpieStub.hasAdmin = true;
  magpieStub.lifted = fx.lifted;
  ledger.merge(fx.rows);
  try {
    await fn(fx);
  } finally {
    magpieStub.fixture = null;
    magpieStub.hasAdmin = false;
    magpieStub.lifted = {};
    ledger.drop(Date.now() - 2 * 86400_000, Date.now() + 1, routeIn(ROUTE_BASE, ROUTE_END));
  }
};

export const expanded = (key: string) =>
  evalIn<boolean>(
    `document.querySelector('[data-row="' + CSS.escape(${JSON.stringify(key)}) + '"]')?.ariaExpanded === "true"`,
  );

/**
 * Rows for the analysis tests: 12 models of 24 requests each from two keys over the last day, the first costing
 * most, so each model has 1% of the cost or more and each cell 10 requests or more; route ids from `base`.
 */
export const analysisRows = (base: number, now = Date.now()): RawRequestRow[] =>
  Array.from({ length: 288 }, (_, i) => ({
    ...makeMockRows()[0],
    t: new Date(now - (5 + i * 4) * 60_000).toISOString(),
    route_id: base + i,
    model: `e2e-model-${String(Math.floor(i / 24) + 1).padStart(2, "0")}`,
    callerKeyId: i % 2 ? "k1" : "k2",
    callerKeyName: i % 2 ? "team-alpha" : "team-beta",
    cost: 2 - Math.floor(i / 24) * 0.1,
  }));
/** Sixteen caller keys of a large share of the cost each, so the analysis's default rows, by key, need scrolling. */
export const manyKeys = (base: number, now = Date.now()): RawRequestRow[] =>
  Array.from({ length: 16 }, (_, i) => ({
    ...makeMockRows()[0],
    t: new Date(now - (5 + i) * 60_000).toISOString(),
    route_id: base + i,
    callerKeyId: `e2e-key-${String(i + 1).padStart(2, "0")}`,
    callerKeyName: `e2e-key-${String(i + 1).padStart(2, "0")}`,
    cost: 20,
  }));

/** Leaves an open session for the request log, by its menu. */
export const openRequestLog = async (sid: string | undefined) => {
  await evalIn(`document.querySelector('.sp-top [aria-label="More actions"]').click()`, sid);
  await waitFor(() => evalIn<boolean>(`Boolean(document.querySelector("[role=menuitem]"))`, sid));
  await evalIn(
    `[...document.querySelectorAll("[role=menuitem]")].find((x) => x.textContent === "View all requests in this session").click()`,
    sid,
  );
};

/**
 * In the page `sid`, with the long fixture session open: reads on until its four pages are loaded, scrolls to 2400,
 * views the session's requests and comes Back. What its pane showed, and what it shows once back.
 */
export const backFromSessionRequests = async (sid: string) => {
  const pane = `document.querySelector(".sess-scroll")`;
  const shown = () =>
    evalIn<{ items: number; y: number; busy: string }>(
      `({
        items: document.querySelectorAll(".sp-convo > .sp-item").length,
        y: Math.round(${pane}.scrollTop),
        busy: document.querySelector(".sp").getAttribute("aria-busy"),
      })`,
      sid,
    );
  await waitFor(async () => {
    await evalIn(`${pane}.scrollTop = 0`, sid);
    const { items, busy } = await shown();
    return items === 240 && busy === "false";
  }, 15_000);
  await evalIn(`${pane}.scrollTop = 2400`, sid);
  await new Promise((r) => setTimeout(r, 100));
  const left = await shown();
  assert.deepEqual(left, { items: 240, y: 2400, busy: "false" }, "four pages of 15 exchanges, 4 rows each");

  await openRequestLog(sid);
  await waitFor(() =>
    evalIn<boolean>(
      `new URLSearchParams(location.search).get("mode") === "records" && !document.querySelector(".sp")`,
      sid,
    ),
  );
  await evalIn(`document.querySelector('.head-steps [aria-label="Back"]').click()`, sid);
  await waitFor(() =>
    evalIn<boolean>(
      `new URLSearchParams(location.search).get("mode") === "sessions" && Boolean(document.querySelector(".sp-convo"))`,
      sid,
    ),
  );
  await new Promise((r) => setTimeout(r, 400));
  return { left, back: await shown() };
};

/** The proxied frame's session whose page passes `check` (a JS expression). */
export const frameWhere = async (check: string): Promise<string | null> => {
  for (const sid of childSessions.keys()) {
    try {
      if (await evalIn<boolean>(`document.readyState === "complete" && Boolean(${check})`, sid)) return sid;
    } catch {
      /* a detached or navigating frame */
    }
  }
  return null;
};
export const clickTab = (label: string, sid: string) =>
  evalIn(
    `[...document.querySelectorAll(".ptabs button")].find((b) => b.textContent.includes(${JSON.stringify(label)})).click()`,
    sid,
  );
export const tabOn = (label: string) =>
  `document.querySelector(".ptabs button.on")?.textContent?.includes(${JSON.stringify(label)})`;

export const darkTheme = `lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`;

/** `promise`, or a failure naming `what` once `ms` pass without it settling. */
export const within = async <T>(promise: Promise<T>, ms: number, what: string): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what}: no answer in ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
};
/** One touch event. Chrome answers it once the page has handled it, which a page that draws no frame never does. */
export const touch = (type: string, touchPoints: { x: number; y: number }[]) => {
  assert.ok(cdp);
  return within(
    cdp.send("Input.dispatchTouchEvent", { type, touchPoints }, pageSession),
    5000,
    `Input.dispatchTouchEvent ${type}`,
  );
};
/** A finger's tap at (x, y) with touch emulation on; `hold` keeps the finger down that long first, in ms. */
export const tap = async (x: number, y: number, hold = 0): Promise<void> => {
  await touch("touchStart", [{ x, y }]);
  if (hold) await new Promise((r) => setTimeout(r, hold));
  await touch("touchEnd", []);
};
/** A tap on the middle of the first element `sel` matches. */
export const tapOn = async (sel: string, hold = 0): Promise<void> => {
  const at = await evalIn<{ x: number; y: number }>(
    `(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
  );
  await tap(at.x, at.y, hold);
};

/* ------------------------------ Failures ------------------------------ */

export const ON_HOLD =
  "Your account is on hold and can't use Claude Code. View details or appeal: https://claude.ai/restricted";
export const HELD = "acct-held@example.com";
/** Route ids of the failures view's rows, which each of its tests drops when it ends. */
export const FAIL_ROUTES: [number, number] = [61000, 62000];
/** A Claude Code row of the failures view's tests, without a session unless `o` names one. */
export const ccRow = (t: number, o: Partial<RawRequestRow>): RawRequestRow => ({
  ...makeMockRows()[0],
  provider: "claude-code",
  providerName: "Claude Code",
  session: "",
  t: new Date(t).toISOString(),
  ...o,
});
/**
 * A request account Y answered after account X's try was refused 403 "on hold", as magpie logs it, 7 minutes ago;
 * then failures of other causes: dropped connections on account Y, which answers after them, one of them in a
 * session; an unknown model; a cancellation.
 */
export const failureRows = (now: number): RawRequestRow[] => {
  const at = now - 7 * 60_000;
  const rows: RawRequestRow[] = [
    ccRow(at, { route_id: 61000, providerAccount: "acct-y@example.com", tries: 2, session: "sess-ban-01" }),
    ccRow(at + 29, {
      route_id: 61000,
      providerAccount: HELD,
      status: 403,
      err: ON_HOLD,
      handed_on: true,
      in: 0,
      out: 0,
      cache_read: 0,
      cache_write: 0,
      cost: 0,
      session: "sess-ban-01",
    }),
  ];
  for (let k = 0; k < 6; k++) {
    rows.push(
      ccRow(now - (90 + k) * 60_000, {
        route_id: 61100 + k,
        providerAccount: "acct-y@example.com",
        status: 502,
        err: "API Error: Connection dropped (ECONNRESET). Check the proxy set in your settings.",
        session: k === 0 ? "sess-conn-01" : "",
      }),
    );
  }
  rows.push(
    ccRow(now - 100 * 60_000, {
      route_id: 61200,
      provider: "",
      providerName: "",
      providerAccount: "",
      rejected: true,
      status: 404,
      err: "unknown model",
      model: "",
      req: "no-such-model",
    }),
    ccRow(now - 110 * 60_000, {
      route_id: 61201,
      status: 499,
      err: "the agent canceled the request",
      canceled: true,
    }),
  );
  return rows;
};
export const dropFailures = (now: number) => ledger?.drop(now - 12 * 3600_000, now + 60_000, routeIn(...FAIL_ROUTES));
/** `text` in the page's language. */
export const say = (lang: string, text: string) => (lang === "zh" ? ZH[text] : text);
export const themes = [
  ["light", `theme=light&tk=${encodeURIComponent(LIGHT_TK)}`],
  ["dark", `theme=dark&tk=${encodeURIComponent(DARK_TK)}`],
] as const;

/** The stub's gateway keys as magpie's management API lists them, empty fields left out. */
export const adminKeys = (): Record<string, unknown>[] => [
  {
    id: "k1",
    name: "team-alpha",
    models: ["claude-opus-5-5", "claude-sonnet-5-5"],
    accounts: ["anthropic/acct-alpha@example.com"],
    maxConcurrency: 4,
  },
  { id: "k2", name: "team-beta" },
];

/**
 * Gives the stub magpie the management API a confirmed change uses: reads of `keys`, which a test may change as
 * someone else would, and the calls, each noted in `calls` once it took `delayMs` and `gate` opened, which change
 * `keys` as magpie does. The returned function takes them away again.
 */
export const withAdmin = (
  calls: unknown[],
  delayMs = 0,
  {
    keys = adminKeys(),
    gate,
    reads = { delayMs: 0 },
  }: { keys?: Record<string, unknown>[]; gate?: Promise<void>; reads?: { delayMs: number } } = {},
): (() => void) => {
  assert.ok(magpieStub);
  const stub = magpieStub as unknown as Record<string, unknown>;
  magpieStub.hasAdmin = true;
  stub.adminRead = async (p: string) => {
    if (reads.delayMs) await new Promise((r) => setTimeout(r, reads.delayMs));
    if (p === "gateway-keys") return { keys: structuredClone(keys) };
    throw new Error(`The stub has no admin/${p}`);
  };
  stub.admin = async (call: string, body: Record<string, unknown>) => {
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    await gate;
    calls.push([call, body]);
    const k = keys.find((x) => x.id === body.key);
    if (k && call === "gateway-keys/concurrency-key") k.maxConcurrency = body.maxConcurrency;
    if (k && call === "gateway-keys/access-key") k.readOnly = body.readOnly;
  };
  return () => {
    if (magpieStub) magpieStub.hasAdmin = false;
    delete stub.adminRead;
    delete stub.admin;
  };
};

/** Puts chats in the service's file, in place of those with the same ids, and starts the service again to read them. */
export const saveThreads = async (threads: readonly { id: string }[], token = "a".repeat(32)): Promise<void> => {
  // Past the debounce of a save the service may still have pending
  await new Promise((r) => setTimeout(r, 400));
  const file = path.join(tmpDir, "ai-threads.json");
  const saved = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { version: 1, threads: [] };
  const ids = new Set(threads.map((x) => x.id));
  saved.threads = [...saved.threads.filter((x: { id?: string }) => !ids.has(x.id || "")), ...threads];
  fs.writeFileSync(file, JSON.stringify(saved));
  await startPlugin(token);
};

/** Saves what the page shows as `name`.png in the folder E2E_SHOTS names, when it names one, to look over by eye. */
export const shot = async (name: string): Promise<void> => {
  const dir = process.env.E2E_SHOTS;
  if (!dir || !cdp) return;
  const r = await cdp.send("Page.captureScreenshot", { format: "png" }, pageSession);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.png`), Buffer.from(String(r.data), "base64"));
};

/** Asks the AI page in a new chat for a change, and waits for its cards and the turn waiting for the user. */
export const planChange = async (
  ask = "cap team-alpha at 2 concurrent requests",
): Promise<{ status: string; spinner: boolean; stop: boolean; send: boolean }> => {
  await setViewport(1280, 800, false);
  await goto(`http://127.0.0.1:${pluginPort}/?view=ai&lang=en&theme=dark&tk=${encodeURIComponent(DARK_TK)}`);
  await waitFor(() => evalIn<boolean>(`Boolean(document.getElementById("ai-input"))`));
  const newChat = await evalIn<boolean>(`(() => {
      const btn = [...document.querySelectorAll(".ai-subbar button")].find((b) => b.textContent.includes("New chat"));
      btn?.click();
      return Boolean(btn);
    })()`);
  if (newChat) await waitFor(() => evalIn<boolean>(`!document.querySelector(".ai-stream .ai-msg-bot")`));
  await evalIn(`(() => {
      const box = document.getElementById("ai-input");
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(box, ${JSON.stringify(ask)});
      box.dispatchEvent(new Event("input", { bubbles: true }));
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    })()`);
  return waitFor(() =>
    evalIn<{ status: string; spinner: boolean; stop: boolean; send: boolean } | null>(`(() => {
        const status = document.getElementById("ai-live-status")?.textContent || "";
        if (!document.querySelector(".ai-action.pending") || !status.includes("confirmation")) return null;
        return {
          status,
          spinner: Boolean(document.querySelector(".ai-status-bar .ai-spinner")),
          stop: Boolean(document.querySelector("[data-ai-stop]")),
          send: Boolean(document.querySelector("[data-ai-send]")),
        };
      })()`),
  );
};

/** The composer's attached images by name, whether each has loaded, and what its note says. */
export const composer = (scope: string, sid = pageSession) =>
  evalIn<{ names: string[]; note: string; loaded: boolean }>(
    `(() => {
        const box = document.querySelector(${JSON.stringify(scope)});
        const items = [...box.querySelectorAll(".ai-attach-item")];
        return {
          names: items.map((li) => li.title.split(" · ")[0]),
          note: box.querySelector(".ai-attach-note-text")?.textContent || "",
          loaded: items.every((li) => li.querySelector("img").naturalWidth > 0),
        };
      })()`,
    sid,
  );
/** Waits until the composer shows `n` attached images, each loaded. */
export const attached = (scope: string, n: number) =>
  waitFor(async () => {
    const c = await composer(scope);
    return c.names.length === n && c.loaded;
  });

/* ------------------------------ The hub (Overview) ------------------------------ */

export const hubShown = `Boolean(document.querySelector(".view-stage .hub .hub-panel .hub-body"))`;

export const hubUrl = (q: string) => `http://127.0.0.1:${pluginPort}/?${q}`;

/* ------------------------------ Phone rankings, whole names, touch targets and the header's menu ------------------------------ */

/**
 * Forty requests over the last three hours on two models of one provider, whose ids share its prefix, from two keys,
 * one of them none, in six sessions; route ids from 70000 up.
 */
export const prefixedRows = (now: number): RawRequestRow[] =>
  Array.from({ length: 40 }, (_, i) => ({
    ...makeMockRows()[0],
    t: new Date(now - (5 + i * 4) * 60_000).toISOString(),
    route_id: 70000 + i,
    callerKeyId: i % 5 ? "" : "k-admin",
    callerKeyName: i % 5 ? "" : "Insights admin",
    model: i % 7 ? "claude/claude-opus-5-5" : "claude/claude-haiku-5-5",
    req: i % 7 ? "claude/claude-opus-5-5" : "claude/claude-haiku-5-5",
    session: `74128d1c-df07-4738-9c99-4f303ec9c0f${i % 6}`,
    cost: 1.5 + (i % 6),
    provider: "nomi",
    providerName: "Nomi",
  }));
export const dropPrefixed = (now: number) => ledger?.drop(now - 4 * 3600_000, now, routeIn(70000, 70050));

/** The AI ball: whether it stepped off the page's edge, and whether a press at its centre lands on it. */
export const ball = `(() => {
    const b = document.getElementById("coai-fab");
    const r = b.getBoundingClientRect();
    return { away: b.classList.contains("away"), hit: b.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)) };
  })()`;

/** A phone's touch screen, or a mouse again: touch events, and the pointer and hover media a finger matches. */
export const fingers = async (on: boolean): Promise<void> => {
  assert.ok(cdp);
  await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: on, maxTouchPoints: 5 }, pageSession);
  // The suite's Mac without Reduce Motion stays pinned: the call sets every feature it emulates.
  const features = [{ name: "prefers-reduced-motion", value: "no-preference" }];
  if (on) features.push({ name: "pointer", value: "coarse" }, { name: "hover", value: "none" });
  await cdp.send("Emulation.setEmulatedMedia", { features }, pageSession);
};
