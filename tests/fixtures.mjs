// Ledger rows, a loaded ledger and a stub magpie shared by the view tests.
import fs from "node:fs";
import { Ledger } from "../src/server/ledger.ts";
import { localDate as dateBy, LOCAL_CLOCK } from "../src/server/util.ts";

/** magpie's date `offset` days after `now` by this process's clock, which a ledger keeps until it reads magpie's. */
const localDate = (offset = 0, now = Date.now()) => dateBy(offset, now, LOCAL_CLOCK);

/** Throws unless dist/ holds the page build, which the service renders every page from. A test file that
 *  renders pages calls it as it loads, so without a build it fails at once instead of test by test. */
export function requireBuild() {
  for (const file of ["index.html", "ui.js"]) {
    if (!fs.existsSync(new URL(`../dist/${file}`, import.meta.url))) throw new Error("run pnpm run build first");
  }
}

export const HOUR = 3600000;
export const DAY = 24 * HOUR;

/**
 * Runs a test on a clock stopped at noon. A test that stamps rows minutes or hours before now and reads
 * them as today needs that time to have passed today, which it has not just after midnight.
 */
export const atNoon = (ctx) => ctx.mock.timers.enable({ apis: ["Date"], now: new Date().setHours(12, 0, 0, 0) });

let seq = 0;
/** One row from the requests endpoint. */
export const req = (t, o = {}) => ({
  t: new Date(t).toISOString(),
  route_id: ++seq,
  agent: "claude-code",
  agentName: "Claude Code",
  provider: "claude",
  providerName: "Claude",
  providerAccount: "x@a",
  access: "subscription",
  callerKeyId: "k1",
  callerKeyName: "K1",
  model: "m1",
  in: 10,
  out: 5,
  cache_read: 80,
  cache_write: 10,
  cost: 1,
  status: 200,
  ms: 2000,
  ttft_ms: 500,
  ...o,
});

/** A ledger that has finished loading. */
export function ledgerOf(rows) {
  const l = new Ledger({ page: async () => ({ rows: [] }) });
  l.merge(rows);
  l.ready = true;
  l.oldest = localDate(-91);
  return l;
}

export const stubMagpie = (more = {}) => ({
  hasAdmin: false,
  requests: async () => ({ calls: 0, total: 0, rows: [] }),
  quotas: async () => ({ data: [] }),
  clear() {},
  ...more,
});

const pad = (n) => String(n).padStart(2, "0");

/** RFC 3339 time of `t` at a UTC offset in minutes, as magpie writes it. */
export function zoned(t, offset) {
  const a = Math.abs(offset);
  const sign = offset < 0 ? "-" : "+";
  return `${new Date(t + offset * 60000).toISOString().slice(0, 19)}${sign}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
}

/** One point of magpie's hourly chart: the time in its day zone (its zone moved back by `shift` hours), the wall-clock hour as label. */
const hourPoint = (t, offset, shift) => {
  const real = offset ?? -new Date(t).getTimezoneOffset();
  return { time: zoned(t, real - shift * 60), label: pad(new Date(t + real * 60000).getUTCHours()) };
};

/**
 * The hourly series of a one-day page of a magpie whose zone is `offset` minutes east of UTC (this
 * process's zone when null) and whose days start `shift` hours after midnight.
 */
export function daySeries(day, offset = null, shift = 0) {
  const start =
    offset === null
      ? new Date(`${day}T${pad(shift)}:00:00`).getTime()
      : Date.parse(`${day}T00:00:00Z`) + shift * HOUR - offset * 60000;
  return Array.from({ length: 24 }, (_, h) => hourPoint(start + h * HOUR, offset, shift));
}

/** The series of magpie's page of the last hour up to `now`. */
export const lastHourSeries = (now, offset = null, shift = 0) => [
  hourPoint(now - HOUR, offset, shift),
  hourPoint(now, offset, shift),
];
