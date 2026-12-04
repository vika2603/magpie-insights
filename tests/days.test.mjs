// magpie's days as the page computes them (src/shared/days.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { localDate, pageClock } from "../src/server/util.ts";
import { addDays, clockDate, dayMinutes, hourRange } from "../src/shared/days.ts";

test("clockDate is magpie's date by its zone or offset and day start, whatever the runtime's zone", () => {
  const t = Date.parse("2026-12-04T02:00:00Z");
  assert.equal(clockDate(t, { zone: "Asia/Shanghai", shift: 0 }), "2026-12-04");
  assert.equal(clockDate(t, { zone: "America/Los_Angeles", shift: 0 }), "2026-12-03");
  assert.equal(clockDate(t, { offset: 14 * 60, shift: 0 }), "2026-12-04");
  assert.equal(clockDate(t, { offset: -11 * 60, shift: 0 }), "2026-12-03");
  // Before the day start the date is the one before; New York keeps daylight saving in July.
  assert.equal(clockDate(t, { zone: "UTC", shift: 4 }), "2026-12-03");
  assert.equal(clockDate(Date.parse("2026-07-01T03:30:00Z"), { zone: "America/New_York", shift: 0 }), "2026-06-30");
  assert.equal(clockDate(Date.parse("2026-07-01T04:30:00Z"), { zone: "America/New_York", shift: 0 }), "2026-07-01");
  assert.equal(addDays("2026-12-31", 1), "2027-01-01");
});

test("times within magpie's day order from its start, and an hour bucket names the day it falls on", () => {
  assert.ok(dayMinutes("22:00", 4) < dayMinutes("02:00", 4));
  assert.ok(dayMinutes("02:00", 0) < dayMinutes("22:00", 0));
  assert.equal(dayMinutes("04:00", 4), 0);
  assert.deepEqual(hourRange("2026-12-04T02:00", 4), { day: "2026-12-03", fromAt: "02:00", toAt: "03:00" });
  assert.deepEqual(hourRange("2026-12-04T03:00", 4), { day: "2026-12-03", fromAt: "03:00", toAt: "" });
  assert.deepEqual(hourRange("2026-12-04T04:00", 4), { day: "2026-12-04", fromAt: "04:00", toAt: "05:00" });
  assert.deepEqual(hourRange("2026-12-03T23:00", 0), { day: "2026-12-03", fromAt: "23:00", toAt: "" });
});

// magpie in New York read by a service elsewhere: Eastern Daylight Time (-4h) until 1 November 2026, 06:00 UTC.
const DST_END = Date.parse("2026-11-01T06:00:00Z");
const NEW_YORK = { offset: -300, shift: 0, before: [{ until: DST_END, offset: -240 }] };

test("a time before magpie's zone changed its offset falls on the date of the offset it had then", () => {
  const sent = pageClock(NEW_YORK);
  // Midnight of 20 October in New York is 04:00 UTC: at today's -5h it would read as 23:00 the day before.
  assert.equal(clockDate(Date.parse("2026-10-20T04:00:00Z"), sent), "2026-10-20");
  assert.equal(clockDate(Date.parse("2026-10-20T03:59:00Z"), sent), "2026-10-19");
  assert.equal(clockDate(Date.parse("2026-12-04T05:00:00Z"), sent), "2026-12-04");
  assert.equal(clockDate(Date.parse("2026-10-20T06:00:00Z"), { ...sent, shift: 2 }), "2026-10-20");
  assert.equal(clockDate(Date.parse("2026-10-20T05:59:00Z"), { ...sent, shift: 2 }), "2026-10-19");
});

test("the page dates every time as the service does with the clock it sends", () => {
  const clocks = [
    NEW_YORK,
    { ...NEW_YORK, shift: 3 },
    {
      offset: 60,
      shift: 0,
      before: [
        { until: DST_END, offset: null },
        { until: DST_END + 7 * 864e5, offset: 120 },
      ],
    },
    { offset: null, shift: 1 },
  ];
  for (const c of clocks) {
    const sent = pageClock(c);
    for (let t = DST_END - 3 * 864e5; t < DST_END + 10 * 864e5; t += 30 * 60000) {
      assert.equal(clockDate(t, sent), localDate(0, t, c), `${JSON.stringify(c)} at ${new Date(t).toISOString()}`);
    }
  }
});
