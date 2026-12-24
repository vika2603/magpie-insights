// An AI dashboard's layout: panels placed in reading order on 12 columns, fitted to 6 and to one, with heights in row
// units, row breaks and gaps filled; widths from the older span; and dashboards of sections, up to 16 panels in all.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DASHBOARD_TOOL } from "../src/server/tools/chart.ts";
import { buildDashboardView } from "../src/server/tools/index.ts";
import { bySpans, dashLayout, layoutOf, modeOf, placePanels, spanLayout, unitRows } from "../src/shared/dashLayout.ts";

/** Placements as [col, row, w, h]. */
const boxes = (places) => places.map((p) => [p.col, p.row, p.w, p.h]);
const panel = (kind, w, h = 1, more = {}) => ({ kind, w, h, ...more });

test("on 12 columns panels keep their order: a tall panel spans its rows, the panels after it stack beside it, and gaps are filled", () => {
  // A tall trend with two small panels stacked beside it, then a table across.
  assert.deepEqual(
    boxes(dashLayout([panel("trend", 8, 2), panel("stat", 4), panel("bar", 4), panel("table", 12)], "wide").places),
    [
      [1, 1, 8, 2],
      [9, 1, 4, 1],
      [9, 2, 4, 1],
      [1, 3, 12, 1],
    ],
  );
  // The tall panel in the middle of the row: the next panel takes the first place free after it.
  assert.deepEqual(boxes(placePanels([panel("stat", 4), panel("trend", 8, 2), panel("bar", 4)], 12)), [
    [1, 1, 4, 1],
    [5, 1, 8, 2],
    [1, 2, 4, 1],
  ]);
  // One small panel beside a tall one grows down into the hole under it.
  assert.deepEqual(boxes(placePanels([panel("trend", 8, 2), panel("stat", 4), panel("table", 12)], 12)), [
    [1, 1, 8, 2],
    [9, 1, 4, 2],
    [1, 3, 12, 1],
  ]);
  // A panel that does not fit in what is left of its row moves on, and the one before takes the rest of the row.
  assert.deepEqual(boxes(placePanels([panel("bar", 4), panel("bar", 4), panel("trend", 8)], 12)), [
    [1, 1, 4, 1],
    [5, 1, 8, 1],
    [1, 2, 12, 1],
  ]);
  // Never dense: a narrow panel after a wide one that moved on does not go back to fill an earlier row.
  assert.deepEqual(boxes(placePanels([panel("bar", 9), panel("bar", 6), panel("donut", 3)], 12)), [
    [1, 1, 12, 1],
    [1, 2, 6, 1],
    [7, 2, 6, 1],
  ]);
  // A width past the grid takes all of it, and a height of 0 is one row.
  assert.deepEqual(boxes(placePanels([{ w: 40, h: 0 }], 12)), [[1, 1, 12, 1]]);
});

test("a row keeps a row unit's height unless it holds notes alone", () => {
  const items = [panel("trend", 8, 2), panel("note", 4), panel("stat", 4), panel("note", 6), panel("note", 6)];
  const { places } = dashLayout(items, "wide");
  assert.deepEqual(
    unitRows(
      items.map((p) => p.kind),
      places,
    ),
    [true, true, false],
  );
});

test("newRow starts a panel below every panel before it", () => {
  assert.deepEqual(
    boxes(placePanels([panel("trend", 8, 2), panel("stat", 4), panel("bar", 4, 1, { newRow: true })], 12)),
    [
      [1, 1, 8, 2],
      [9, 1, 4, 2],
      [1, 3, 12, 1],
    ],
  );
  assert.deepEqual(
    boxes(placePanels([panel("stat", 3), panel("stat", 3, 1, { newRow: true }), panel("stat", 3)], 12)),
    [
      [1, 1, 12, 1],
      [1, 2, 3, 1],
      [4, 2, 9, 1],
    ],
  );
  // On the first panel it changes nothing.
  assert.deepEqual(
    boxes(
      placePanels(
        [
          { w: 6, h: 1, newRow: true },
          { w: 6, h: 1 },
        ],
        12,
      ),
    ),
    [
      [1, 1, 6, 1],
      [7, 1, 6, 1],
    ],
  );
});

test("any layout keeps reading order, never overlaps and stays inside the grid", () => {
  let seed = 7;
  const rand = (n) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
  for (let round = 0; round < 400; round++) {
    const items = Array.from({ length: 1 + rand(16) }, () => ({
      kind: ["stat", "kpis", "trend", "bar", "donut", "table"][rand(6)],
      w: 1 + rand(12),
      h: 1 + rand(4),
      newRow: rand(8) === 0,
    }));
    for (const mode of ["wide", "medium", "narrow"]) {
      const { cols, places } = dashLayout(items, mode);
      const cells = new Set();
      places.forEach((p, i) => {
        assert.ok(p.col >= 1 && p.col + p.w - 1 <= cols, `${mode} #${i} inside the grid`);
        if (mode === "narrow") assert.equal(p.h, 1, "narrow heights follow the content");
        for (let y = p.row; y < p.row + p.h; y++)
          for (let x = p.col; x < p.col + p.w; x++) {
            assert.ok(!cells.has(`${y},${x}`), `${mode} #${i} overlaps at ${y},${x}`);
            cells.add(`${y},${x}`);
          }
        const prev = places[i - 1];
        if (prev) assert.ok(p.row > prev.row || (p.row === prev.row && p.col > prev.col), `${mode} #${i} in order`);
      });
    }
  }
});

test("12 columns fit onto 6 on a medium dashboard and onto one on a narrow one, where two small key figures share a row", () => {
  const items = [
    panel("stat", 12),
    panel("trend", 8, 2),
    panel("stat", 4),
    panel("bar", 4),
    panel("donut", 3),
    panel("bar", 9),
    panel("stat", 3),
    panel("kpis", 3),
    panel("bar", 3),
  ];
  const medium = dashLayout(items, "medium");
  assert.equal(medium.cols, 6);
  assert.deepEqual(boxes(medium.places), [
    [1, 1, 6, 1],
    [1, 2, 6, 2],
    [1, 4, 3, 1],
    [4, 4, 3, 1],
    [1, 5, 6, 1],
    [1, 6, 6, 1],
    [1, 7, 3, 1],
    [4, 7, 3, 1],
    [1, 8, 6, 1],
  ]);
  const narrow = dashLayout(items, "narrow");
  assert.equal(narrow.cols, 2);
  assert.deepEqual(boxes(narrow.places), [
    [1, 1, 2, 1],
    [1, 2, 2, 1],
    [1, 3, 2, 1],
    [1, 4, 2, 1],
    [1, 5, 2, 1],
    [1, 6, 2, 1],
    [1, 7, 1, 1],
    [2, 7, 1, 1],
    [1, 8, 2, 1],
  ]);
  assert.deepEqual([0, 519, 520, 799, 800, 1400].map(modeOf), ["narrow", "narrow", "medium", "medium", "wide", "wide"]);
});

test("a reply drawn before widths and heights lays out as it did then at every width: its spans on 4 columns, on 2, and a panel a row", () => {
  assert.deepEqual(layoutOf({ kind: "bar", span: 3 }), { kind: "bar", w: 9, h: 1 });
  assert.deepEqual(layoutOf({ kind: "trend", span: 3, w: 7, h: 9, newRow: true }), {
    kind: "trend",
    w: 7,
    h: 4,
    newRow: true,
  });
  /** rowSpans as it was before panels had heights, which the Overview hub may lay its cards out by. */
  const before = (spans, cols) => {
    const out = [];
    let left = cols;
    for (const span of spans) {
      const w = Math.min(span, cols);
      if (w > left) {
        out[out.length - 1] += left;
        left = cols;
      }
      out.push(w);
      left -= w;
      if (!left) left = cols;
    }
    if (out.length && left < cols) out[out.length - 1] += left;
    return out;
  };
  const sequences = [[]];
  for (let n = 0; n < 6; n++)
    for (const s of sequences.splice(0)) for (const span of [1, 2, 3, 4]) sequences.push([...s, span]);
  for (const spans of sequences)
    for (const cols of [4, 2]) {
      const now = placePanels(
        spans.map((w) => ({ w, h: 1 })),
        cols,
      ).map((p) => p.w);
      assert.deepEqual(now, before(spans, cols), `spans ${spans} on ${cols}`);
    }
  // On 12 columns the spans three times wide fill the same rows.
  const twelve = placePanels(
    [3, 2, 1, 2].map((s) => ({ w: s * 3, h: 1 })),
    12,
  ).map((p) => p.w / 3);
  assert.deepEqual(twelve, before([3, 2, 1, 2], 4));

  // A dashboard whose panels have only a span, as replies drawn then do, keeps that layout on 12 and 6 columns.
  for (const spans of sequences) {
    const wide = spanLayout(spans, "wide");
    assert.equal(wide.cols, 12);
    assert.deepEqual(
      wide.places.map((p) => p.w / 3),
      before(spans, 4),
      `spans ${spans} wide`,
    );
    const medium = spanLayout(spans, "medium");
    assert.equal(medium.cols, 6);
    assert.deepEqual(
      medium.places.map((p) => p.w / 3),
      before(spans, 2),
      `spans ${spans} medium`,
    );
    assert.ok([...wide.places, ...medium.places].every((p) => p.h === 1));
  }
  // Two halves fill a medium row each, and a half before a whole widens to its row's end, as on 2 columns.
  assert.deepEqual(boxes(spanLayout([2, 2], "medium").places), [
    [1, 1, 6, 1],
    [1, 2, 6, 1],
  ]);
  assert.deepEqual(boxes(spanLayout([1, 2], "medium").places), [
    [1, 1, 6, 1],
    [1, 2, 6, 1],
  ]);
  // On a narrow dashboard each panel takes its row, key figures too, which widths would let share one.
  const kpis = [
    { kind: "kpis", span: 1 },
    { kind: "kpis", span: 1 },
  ];
  assert.ok(bySpans(kpis));
  const narrow = spanLayout(
    kpis.map((p) => p.span),
    "narrow",
  );
  assert.equal(narrow.cols, 1);
  assert.deepEqual(boxes(narrow.places), [
    [1, 1, 1, 1],
    [1, 2, 1, 1],
  ]);
  assert.deepEqual(boxes(dashLayout(kpis.map(layoutOf), "narrow").places), [
    [1, 1, 1, 1],
    [2, 1, 1, 1],
  ]);
  // Every panel render_dashboard draws now has a width, so its layout is the model's.
  const drawn = buildDashboardView({
    title: "x",
    panels: [{ kind: "bar", title: "Spend", items: [{ label: "a", value: 1 }], span: 2 }],
  });
  assert.equal(bySpans(drawn.panels), false);
});

const bar = (more = {}) => ({ kind: "bar", title: "Spend", unit: "usd", items: [{ label: "a", value: 1 }], ...more });

test("render_dashboard takes widths, heights and row breaks, and the older span", () => {
  const d = buildDashboardView({
    title: "Layout",
    panels: [
      bar({ w: 5, h: 3, newRow: true }),
      bar({ w: 20, h: 0 }),
      bar({ span: 2 }),
      bar({ newRow: "yes" }),
      { kind: "stat", title: "Figures", items: [{ label: "Cost", value: 1 }] },
      { kind: "donut", title: "Shares", items: [{ label: "a", value: 1 }] },
    ],
  });
  assert.deepEqual(
    d.panels.map((p) => [p.w, p.h, p.span, p.newRow ?? false]),
    [
      [5, 3, 2, true],
      [12, 1, 4, false],
      [6, 1, 2, false],
      [9, 1, 3, false],
      [12, 1, 4, false],
      [3, 1, 1, false],
    ],
  );
  assert.equal(d.sections, undefined);
  assert.doesNotThrow(() => buildDashboardView({ title: "x", panels: Array.from({ length: 16 }, () => bar()) }));
  assert.throws(
    () => buildDashboardView({ title: "x", panels: Array.from({ length: 17 }, () => bar()) }),
    /at most 16 panels, got 17/,
  );
});

test("a panel stands under the section it names, or that of the panel before it, and first of all under no heading", () => {
  const titles = (d) => d.panels.map((p) => p.title);
  const d = buildDashboardView({
    title: "Week",
    panels: [
      bar({ title: "Total" }),
      bar({ title: "By key", section: "Spend" }),
      bar({ title: "By model" }),
      bar({ title: "Failures", section: " Reliability " }),
      bar({ title: "By day", section: "Spend" }),
    ],
  });
  assert.deepEqual(d.sections, [
    { title: "", note: "", count: 1 },
    { title: "Spend", note: "", count: 3 },
    { title: "Reliability", note: "", count: 1 },
  ]);
  assert.deepEqual(titles(d), ["Total", "By key", "By model", "By day", "Failures"]);
  const reply = DASHBOARD_TOOL.rendered(d);
  assert.deepEqual([reply.panels, reply.sections], [5, 3]);

  // As the threads of an earlier version drew them.
  const older = buildDashboardView({
    title: "Week",
    sections: [
      { title: "Spend", note: "Last 7 days", panels: [bar(), bar({ span: 2 })] },
      { title: "Reliability", panels: [bar({ title: "Failures" })] },
    ],
  });
  assert.deepEqual(
    older.sections.map((s) => [s.title, s.count]),
    [
      ["Spend", 2],
      ["Reliability", 1],
    ],
  );
  assert.deepEqual(titles(older), ["Spend", "Spend", "Failures"]);

  const each = (n) => Array.from({ length: n }, (_, i) => bar({ section: `S${i}` }));
  assert.doesNotThrow(() => buildDashboardView({ title: "x", panels: [bar(), ...each(6)] }));
  assert.throws(() => buildDashboardView({ title: "x", panels: each(7) }), /at most 6 sections, got 7/);
});

test("an invalid panel is named by its title, and an argument that nothing reads is refused with where it belongs", () => {
  const query = { metric: "cost" };
  for (const [args, message] of [
    [{ panels: [bar(), { kind: "pie", title: "Share" }] }, /^Panel "Share" is invalid: Unsupported panel kind: pie$/],
    [{ panels: [bar(), { kind: "table" }] }, /^panels\[1\] is invalid: The panel has no title$/],
    [
      { panels: [bar({ title: "Projected", period: "7d" })] },
      /^Panel "Projected" is invalid: period: not an argument of a panel; it belongs in a panel's query$/,
    ],
    [{ panels: [bar({ colour: "red" })] }, /colour: not an argument of a panel, which takes section, kind, title/],
    [
      { panels: [{ kind: "bar", title: "Keys", query: { ...query, compare: "week" } }] },
      /compare: not an argument of a query, which takes row, col, metric/,
    ],
    [{ panels: [bar()], period: "7d" }, /^period: not an argument of a dashboard; it belongs in a panel's query$/],
    [{ panels: [] }, /panels must not be empty/],
  ])
    assert.throws(() => buildDashboardView({ title: "x", ...args }), { message });
  assert.doesNotThrow(() => buildDashboardView({ title: "x", panels: [bar({ colour: null })] }));
});

test("the tool tells the model how to compose and fit a layout, and to redraw a dashboard to rearrange it", () => {
  const { description, parameters } = DASHBOARD_TOOL.schema.function;
  assert.match(description, /key figures first/);
  assert.match(description, /main trend wide and tall/);
  assert.match(description, /giving each panel its section/);
  assert.match(description, /rearrange, resize/);
  assert.deepEqual(parameters.required, ["title", "panels"]);
  const props = parameters.properties.panels.items.properties;
  assert.deepEqual([props.w.type, props.h.type, props.newRow.type], ["integer", "integer", "boolean"]);
  assert.equal(props.span, undefined, "the model is offered w only");
});
