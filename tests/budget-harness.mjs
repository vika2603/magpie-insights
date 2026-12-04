// Run by tests/budget.test.mjs under Bun: starts the built service in this process (with the
// environment the test sets), waits for its ledger to load the saved copy, builds each view in
// argv[3] (a JSON list of [name, query]) three times, then MIXED_BUILDS views in turn, and prints
// one JSON line with the load time, the option lists' size, each view's median time and payload
// once the page has the lists, the number of records listed over all days, the resident memory at
// ready and its peak, and the JS heap after a full collection.
const server = process.argv[2];
const views = JSON.parse(process.argv[3]);
const port = Number(process.env.MAGPIE_INSIGHTS_PORT);
const tokenFile = `${process.env.MAGPIE_INSIGHTS_CACHE}/magpie-insights/token`;
const MIXED_BUILDS = 50;
const MB = 2 ** 20;

const started = performance.now();
await import(server);
const fs = await import("node:fs");

let bust = 0;
let ls = "";
/**
 * A view's JSON, built anew (`bust` keeps the service from answering from its cache), without the
 * option lists once their version is known.
 */
const get = async (query) => {
  const token = fs.readFileSync(tokenFile, "utf8");
  const res = await fetch(`http://127.0.0.1:${port}/?format=json&${query}&bust=${++bust}&ls=${ls}&token=${token}`);
  const text = await res.text();
  const body = JSON.parse(text);
  if (res.status !== 200 || body.error) throw new Error(`${query}: ${res.status} ${body.error || ""}`);
  return { body, bytes: Buffer.byteLength(text) };
};

const median = (list) => list.toSorted((a, b) => a - b)[list.length >> 1];

for (;;) {
  const state = await get("view=overview&period=today").catch(() => null);
  if (state?.body.ledger?.rows) {
    const loadMs = performance.now() - started;
    Bun.gc(true);
    const out = { rows: state.body.ledger.rows, loadMs, readyMB: process.memoryUsage().rss / MB, views: {}, kb: {} };
    out.listsKB = Buffer.byteLength(JSON.stringify(state.body.lists)) / 1024;
    ls = state.body.lists.version;
    for (const [name, query] of views) {
      const times = [];
      for (let k = 0; k < 3; k++) {
        const at = performance.now();
        const { bytes } = await get(query);
        times.push(performance.now() - at);
        out.kb[name] = bytes / 1024;
      }
      out.views[name] = median(times);
    }
    for (let k = 0; k < MIXED_BUILDS; k++) await get(views[k % views.length][1]);
    // Every record of the saved days is read by a view, not an empty copy.
    out.records = (await get("view=requests&period=all&mode=records")).body.data.totalRecords;
    // Accounts paced against their quota history, with the cost of their past cycles.
    out.paced = (await get("view=accounts&period=all")).body.data.accounts.filter((a) => a.pastCycles.length).length;
    // maxRSS is in KiB.
    out.peakMB = process.resourceUsage().maxRSS / 1024;
    Bun.gc(true);
    out.heapMB = process.memoryUsage().heapUsed / MB;
    console.log(JSON.stringify(out));
    process.exit(0);
  }
  if (performance.now() - started > 40000) throw new Error("the ledger did not load within 40 s");
  await new Promise((r) => setTimeout(r, 100));
}
