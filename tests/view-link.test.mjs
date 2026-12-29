// The view a lookup or a dashboard panel links to (views/viewLink.ts): its address, read as the page's are, covers the
// range and filters the figures were read with, also once the day they were read on is over.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { Magpie } from "../src/server/magpie.ts";
import { panelFigures, viewOfCall } from "../src/server/tools/index.ts";
import { viewContext } from "../src/server/views/filter.ts";
import { viewLink } from "../src/server/views/viewLink.ts";
import { DAY, HOUR } from "../src/shared/constants.ts";
import { clockDate } from "../src/shared/days.ts";
import { atNoon, ledgerOf, req } from "./fixtures.mjs";

const { outputFiles } = await esbuild.build({
  entryPoints: [fileURLToPath(new URL("../src/ui/urlState.ts", import.meta.url))],
  bundle: true,
  format: "esm",
  platform: "neutral",
  write: false,
  logLevel: "silent",
});
const { linkChanges } = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`
);

const magpie = new Magpie({
  key: "admin-key",
  get: async () => ({ status: 200, text: JSON.stringify({ data: [], keys: [{ id: "k1", name: "team-a" }] }) }),
});

/** The window the page shows at the address of `changes`. */
const windowAt = (ledger, changes) => {
  const q = new URLSearchParams(Object.entries(changes).filter(([, v]) => v !== null));
  return viewContext(magpie, ledger, q).win;
};

test("a link opens the range as asked on the day it was read, and the days and times it covered from the next day on", (t) => {
  atNoon(t);
  const ledger = ledgerOf([req(Date.now() - HOUR)]);
  t.mock.timers.tick(20_000);
  const minute = Math.ceil(Date.now() / 60_000) * 60_000;
  const here = new URLSearchParams();
  const links = new Map();
  for (const period of ["today", "yesterday", "24h", "7d", "30d", "tonight", "hours"]) {
    const ctx = viewContext(magpie, ledger, new URLSearchParams({ period, hours: "36" }));
    const link = viewLink(ctx, { view: "usage" });
    links.set(period, { link, win: ctx.win });
    assert.deepEqual(windowAt(ledger, linkChanges(link, here)), ctx.win, `${period}, the same day`);
  }
  t.mock.timers.tick(2 * DAY);
  for (const [period, { link, win }] of links) {
    const later = windowAt(ledger, linkChanges(link, here));
    // The page's times are whole minutes.
    assert.equal(later.start, Math.floor(win.start / 60_000) * 60_000, `${period} from the same start`);
    assert.equal(later.end, period === "yesterday" ? win.end : minute, `${period} to the same end`);
  }
});

test("a whole history, picked days and N days have one address whenever they are opened", (t) => {
  atNoon(t);
  const ledger = ledgerOf([req(Date.now() - HOUR)]);
  const today = clockDate(Date.now(), ledger.clock);
  const ctx = viewContext(magpie, ledger, new URLSearchParams({ period: "all" }));
  assert.deepEqual(viewLink(ctx, { view: "usage" }), { to: { view: "usage", period: "all" } });
  const from = clockDate(Date.now() - 3 * DAY, ledger.clock);
  const days = new URLSearchParams({ period: "custom", from, to: today, fromAt: "09:30" });
  const picked = viewLink(viewContext(magpie, ledger, days), { view: "usage" });
  assert.deepEqual(picked, { to: { view: "usage", period: "custom", from, to: today, fromAt: "09:30" } });
});

test("a link leaves behind what the page was narrowed to, and keeps the chat beside it and the page's look", () => {
  const at = new URLSearchParams(
    "view=analysis&period=30d&model=m1&cell=a&sid=s1&page=3&coai=1&thread=t1&theme=dark&am=x",
  );
  const out = linkChanges({ to: { view: "analysis", period: "7d", rows: "agent" } }, at);
  assert.deepEqual(out, {
    view: "analysis",
    period: "7d",
    rows: "agent",
    model: null,
    cell: null,
    sid: null,
    page: null,
  });
});

test("each lookup links to the view of its arguments, with keys by id; one that no view shows the same links to none", async (t) => {
  atNoon(t);
  const ledger = ledgerOf([req(Date.now() - HOUR, { callerKeyId: "k1" })]);
  const link = async (name, args, result = {}) => {
    const view = await viewOfCall(name, args, result, { magpie, ledger, bin: "" });
    return view && new URLSearchParams(view.to).toString();
  };
  const cases = [
    ["query_usage", { period: "7d", callerKey: "team-a" }, "view=usage&period=7d&callerKey=k1"],
    ["query_usage", { period: "36h", model: "!m1,m2" }, "view=usage&period=hours&hours=36&model=%21m1%2Cm2"],
    ["pivot_usage", {}, "view=analysis&rows=callerKey&cols=none&metric=cost&period=today"],
    [
      "pivot_usage",
      { row: "model", col: "day", metric: "tokens", sort: "-delta", period: "7d" },
      "view=analysis&rows=model&cols=day&metric=tokens&sort=-delta&period=7d",
    ],
    ["explain_change", { against: "week" }, "view=analysis&metric=cost&why=1&vs=week&period=today"],
    [
      "explain_change",
      { metric: "calls", against: "2026-07-01..2026-07-02" },
      "view=analysis&metric=calls&why=1&vs=custom&vsFrom=2026-07-01&vsTo=2026-07-02&period=today",
    ],
    [
      "find_requests",
      { status: "500", text: "boom", sort: "context" },
      "view=requests&mode=records&sort=in&q=boom&period=today&status=500",
    ],
    ["find_requests", { routeId: 1234 }, "view=requests&mode=records&sort=recent&q=1234&period=7d"],
    ["find_requests", { cause: "badrequest" }, "view=anomalies&cause=badRequest&records=1&period=today"],
    ["find_requests", { cause: "badRequest,refused" }, null],
    ["find_requests", { kind: "!ok" }, null],
    ["find_requests", { minMs: 1000 }, null],
    ["inspect_sessions", { sort: "calls" }, "view=requests&mode=sessions&sort=calls&period=today"],
    ["inspect_sessions", { session: "s1", period: "7d" }, "view=requests&mode=sessions&sid=s1&period=7d"],
    ["read_session_content", { session: "s1" }, "view=requests&mode=sessions&sid=s1"],
    ["read_session_content", { mode: "suspension", account: "a" }, null],
    ["get_live_trace", {}, "view=requests&mode=records&sort=recent"],
    ["get_model_checks", {}, "view=checks"],
    ["list_magpie_config", { section: "keys" }, "view=accounts"],
    ["list_magpie_config", { section: "groups" }, null],
    ["query_sql", { sql: "select 1" }, null],
  ];
  for (const [name, args, want] of cases) assert.equal(await link(name, args), want, `${name} ${JSON.stringify(args)}`);
  assert.equal(await link("pivot_usage", {}, { error: "no" }), null, "a lookup that failed");
  assert.equal(await link("pivot_usage", { period: "never" }), null);
});

test("a dashboard's panel links to its rows and columns in Analysis, and key figures to Usage", (t) => {
  atNoon(t);
  const ledger = ledgerOf([req(Date.now() - HOUR), req(Date.now() - 2 * HOUR)]);
  const base = {
    row: "",
    col: "",
    metric: "cost",
    metrics: ["cost"],
    sort: "",
    limit: 8,
    period: "today",
    filters: {},
  };
  const view = (kind, q) => {
    const { to } = panelFigures(kind, { ...base, ...q }, { magpie, ledger }).view;
    return [to.view, to.rows, to.cols, to.metric, to.period].join(" ");
  };
  assert.equal(view("bar", { row: "model", metric: "calls" }), "analysis model none calls today");
  assert.equal(view("table", { row: "agent", period: "7d" }), "analysis agent none cost 7d");
  assert.equal(view("trend", {}), "analysis hour none cost today");
  assert.equal(view("stack", { col: "model", period: "7d" }), "analysis model day cost 7d");
  assert.equal(
    view("heatmap", { row: "hourOfDay", col: "weekday", period: "7d" }),
    "analysis hourOfDay weekday cost 7d",
  );
  assert.equal(view("stat", {}).split(" ")[0], "usage");
  const days = panelFigures("bar", { ...base, row: "model", period: "14d" }, { magpie, ledger }).view;
  const today = clockDate(Date.now(), ledger.clock);
  const from = clockDate(Date.now() - 13 * DAY, ledger.clock);
  assert.deepEqual([days.to.period, days.to.from, days.to.to, days.later], ["custom", from, today, undefined]);
});
