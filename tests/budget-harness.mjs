// Run by tests/budget.test.mjs under Bun: times a reference workload, starts the built service in
// this process (with the environment the test sets), waits for its ledger to load the saved copy,
// builds each view in argv[3] (a JSON list of [name, query, {again, bare}], each in the language its `lang`
// names) once, reads a session's conversation from
// magpie's recordings (readSession), then builds MIXED_BUILDS views in turn, then every view in each of
// ROUNDS rounds, each build right after a run of the reference, and at the end of each round asks the views
// marked `again` once more, unchanged. Prints one JSON line with the reference's time before the load and over
// the rounds, the load time, the option lists' size, each view's payload once the page has the lists (to a page
// that has none for those marked `bare`), its median time over the rounds and the median of its times over the
// reference's, the same of the answers asked again,
// the session read's times and payload, the number of records listed over all days, the resident memory at
// ready and its peak, and the JS heap after a full collection.
const server = process.argv[2];
const views = JSON.parse(process.argv[3]);
const port = Number(process.env.MAGPIE_INSIGHTS_PORT);
const tokenFile = `${process.env.MAGPIE_INSIGHTS_CACHE}/magpie-insights/token`;
const MIXED_BUILDS = 50;
const ROUNDS = 7;
const MB = 2 ** 20;
const REF_ROWS = 770_000;
const REF_WARMUPS = 3;
const REF_RUNS = 9;

const median = (list) => list.toSorted((a, b) => a - b)[list.length >> 1];

const REF_NAMES = Array.from({ length: 1024 }, (_, i) => `key-${i.toString(36)}`);
const REF_MODELS = Array.from({ length: 32 }, (_, i) => `model-${i}`);

/**
 * Work of the kinds the service's views do, on fixed pseudo-random data and none of the service's
 * code, so that a slower service cannot slow it too: fills typed-array columns, groups the rows
 * through a Map into objects, some by a string id made per row, and by day and model into typed
 * arrays, selects rows into an index and sorts part of it by cost. The string ids add allocation
 * and collection, which the views do too and which slow more than arithmetic on smaller cores.
 * Returns a checksum so that no part can be skipped.
 */
function reference() {
  const n = REF_ROWS;
  const key = new Uint16Array(n);
  const model = new Uint8Array(n);
  const day = new Uint16Array(n);
  const tokens = new Uint32Array(n);
  const cost = new Float64Array(n);
  let seed = 0x9e3779b9;
  for (let i = 0; i < n; i++) {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    const r = seed >>> 0;
    key[i] = r & 1023;
    model[i] = (r >>> 10) & 31;
    day[i] = (i * 365) / n;
    tokens[i] = r >>> 12;
    cost[i] = (r >>> 8) * 1e-6;
  }
  const groups = new Map();
  for (let i = 0; i < n; i++) {
    const h = key[i] * 32 + model[i];
    let g = groups.get(h);
    if (g === undefined) groups.set(h, (g = { rows: 0, tokens: 0, cost: 0, top: 0 }));
    g.rows++;
    g.tokens += tokens[i];
    g.cost += cost[i];
    if (tokens[i] > g.top) g.top = tokens[i];
  }
  const named = new Map();
  for (let i = 0; i < n; i += 8) {
    const id = `${REF_NAMES[key[i]]}/${REF_MODELS[model[i]]}`;
    let g = named.get(id);
    if (g === undefined) named.set(id, (g = { id, rows: 0, cost: 0 }));
    g.rows++;
    g.cost += cost[i];
  }
  const dayCost = new Float64Array(365 * 32);
  const dayRows = new Uint32Array(365 * 32);
  for (let i = 0; i < n; i++) {
    const at = day[i] * 32 + model[i];
    dayCost[at] += cost[i];
    dayRows[at]++;
  }
  const idx = new Uint32Array(n);
  let picked = 0;
  for (let i = 0; i < n; i++) if ((tokens[i] & 7) === 0 && key[i] < 768) idx[picked++] = i;
  const top = idx.subarray(0, Math.min(picked, n >> 5)).sort((a, b) => cost[b] - cost[a]);
  return groups.size + named.size + dayRows[dayRows.length - 1] + dayCost[0] + cost[top[0]];
}

// Collected before each run and after the last, so that the peak resident memory the service is
// budgeted for holds at most one run's arrays and garbage, well under the service's own.
let checksum = 0;
const refTimes = [];
for (let k = 0; k < REF_WARMUPS + REF_RUNS; k++) {
  Bun.gc(true);
  const at = performance.now();
  checksum += reference();
  if (k >= REF_WARMUPS) refTimes.push(performance.now() - at);
}
Bun.gc(true);
if (!Number.isFinite(checksum)) throw new Error("the reference workload gave no checksum");
const refMs = median(refTimes);

const started = performance.now();
await import(server);
const fs = await import("node:fs");
const path = await import("node:path");

let bust = 0;
/** The option lists' version for each language a query names (`lang`, "" for the service's default). */
const ls = new Map();
const langOf = (query) => new URLSearchParams(query).get("lang") || "";
/** A view that reads neither the account states nor much else: built before a timed build in another language. */
const primer = (lang) => `view=analysis&period=30d&rows=agent${lang ? `&lang=${lang}` : ""}`;
/**
 * A view's JSON, built anew (a new `bust` keeps the service from answering from its cache) or asked again with the
 * `bust` of an earlier answer, without the option lists once their version in the query's language is known unless
 * `held` is false, and the ms until its text arrived: the service's work, without this harness's parse of it.
 */
const get = async (query, { again = 0, held = true } = {}) => {
  const token = fs.readFileSync(tokenFile, "utf8");
  const lang = langOf(query);
  const b = again || ++bust;
  const at = performance.now();
  const res = await fetch(
    `http://127.0.0.1:${port}/?format=json&${query}&bust=${b}&ls=${held ? ls.get(lang) || "" : ""}&token=${token}`,
  );
  const text = await res.text();
  const ms = performance.now() - at;
  const body = JSON.parse(text);
  if (res.status !== 200 || body.error) throw new Error(`${query}: ${res.status} ${body.error || ""}`);
  if (body.lists) ls.set(lang, body.lists.version);
  return { body, bytes: Buffer.byteLength(text), ms, bust: b };
};

/** A format=session answer, which the service does not cache. */
const getSession = async (query) => {
  const token = fs.readFileSync(tokenFile, "utf8");
  const res = await fetch(`http://127.0.0.1:${port}/?format=session&${query}&token=${token}`);
  const text = await res.text();
  const body = JSON.parse(text);
  if (res.status !== 200 || body.error) throw new Error(`${query}: ${res.status} ${body.error || ""}`);
  return { body, bytes: Buffer.byteLength(text) };
};

const RECORD_DIR = `${process.env.HOME}/.config/magpie`;
/** Other sessions' files in the session's day folder, and the bytes of each. */
const OTHER_FILES = 24;
const OTHER_FILE_BYTES = 2 * MB;

/**
 * The costliest session of all days, its requests recorded as magpie records the gateway's conversations: one line
 * each in its day's folder, with a 20,000-character system prompt sent every time, among OTHER_FILES files of other
 * sessions. Reads its first page cold, which indexes the day's files, then three times again. Returns the cold
 * read's time and answer size, the median of the others, and what was recorded.
 */
async function readSession() {
  const id = (await get("view=requests&period=all&mode=sessions&sort=cost")).body.data.sessions[0].id;
  const turns = [];
  for (let from = 0; from !== null; ) {
    const { body } = await getSession(`id=${encodeURIComponent(id)}&src=timeline&from=${from}`);
    turns.push(...body.turns);
    from = body.next;
  }
  const system = { role: "system", kind: "context", name: "System", text: "s".repeat(20000) };
  // Written a line at a time, and collected every few MiB, so that the harness's own garbage stays out of the peak
  // the service is budgeted for.
  const files = new Map();
  let bytes = 0;
  let collected = 0;
  const add = (file, line) => {
    let fd = files.get(file);
    if (fd === undefined) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      files.set(file, (fd = fs.openSync(file, "w")));
    }
    bytes += fs.writeSync(fd, `${line}\n`);
    if (bytes - collected > 8 * MB) {
      Bun.gc(true);
      collected = bytes;
    }
  };
  const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
  for (const [k, x] of turns.entries()) {
    const time = Date.parse(x.t);
    const rec = {
      agent: "claude",
      session: id,
      time: new Date(time - 2).toISOString(),
      model: x.requested || x.model,
      status: 200,
      input: [system, { role: "user", kind: "text", text: `Question ${k} ${"q".repeat(1500)}` }],
      output: [
        { role: "assistant", kind: "text", text: `Answer ${k} ${"a".repeat(1500)}` },
        { role: "assistant", kind: "tool_use", name: "Bash", text: JSON.stringify({ command: `ls ${k}` }) },
      ],
      cut: false,
    };
    add(path.join(RECORD_DIR, "gateway-conversations", dayOf(time), "session", "turns.jsonl"), JSON.stringify(rec));
  }
  const filler = JSON.stringify({
    agent: "claude",
    session: "another-session",
    time: new Date(Date.parse(turns[0].t)).toISOString(),
    model: "model-1",
    status: 200,
    input: [{ role: "user", kind: "text", text: "o".repeat(16000) }],
    output: [],
    cut: false,
  });
  for (const day of new Set(turns.map((x) => dayOf(Date.parse(x.t)))))
    for (let f = 0; f < OTHER_FILES; f++)
      for (let b = 0; b < OTHER_FILE_BYTES; b += filler.length + 1)
        add(path.join(RECORD_DIR, "gateway-conversations", day, `other-${f}`, "turns.jsonl"), filler);
  for (const fd of files.values()) fs.closeSync(fd);
  Bun.gc(true);
  fs.writeFileSync(path.join(RECORD_DIR, "settings.json"), JSON.stringify({ gatewayConversations: true }));

  const query = `id=${encodeURIComponent(id)}&src=recording`;
  const at = performance.now();
  const cold = await getSession(query);
  const coldMs = performance.now() - at;
  if (cold.body.source !== "recording" || !cold.body.parts.length) throw new Error("the recordings were not read");
  const times = [];
  for (let k = 0; k < 3; k++) {
    const again = performance.now();
    await getSession(query);
    times.push(performance.now() - again);
  }
  return { coldMs, warmMs: median(times), kb: cold.bytes / 1024, requests: turns.length, recordedMB: bytes / MB };
}

for (;;) {
  const state = await get("view=usage&period=today").catch(() => null);
  if (state?.body.ledger?.rows) {
    const loadMs = performance.now() - started;
    Bun.gc(true);
    const out = {
      refMs,
      rows: state.body.ledger.rows,
      loadMs,
      readyMB: process.memoryUsage().rss / MB,
      views: {},
      again: {},
      kb: {},
    };
    out.listsKB = Buffer.byteLength(JSON.stringify(state.body.lists)) / 1024;
    for (const lang of new Set(views.map(([, query]) => langOf(query)))) if (!ls.has(lang)) await get(primer(lang));
    for (const [name, query, { bare }] of views) out.kb[name] = (await get(query, { held: !bare })).bytes / 1024;
    out.session = await readSession();
    for (let k = 0; k < MIXED_BUILDS; k++) await get(views[k % views.length][1]);
    // Every record of the saved days is read by a view, not an empty copy.
    out.records = (await get("view=requests&period=all&mode=records")).body.data.totalRecords;
    // Accounts paced against their quota history, with the cost of their past cycles.
    out.paced = (await get("view=accounts&period=all")).body.data.accounts.filter((a) => a.pastCycles.length).length;
    // maxRSS is in KiB.
    out.peakMB = process.resourceUsage().maxRSS / 1024;
    Bun.gc(true);
    out.heapMB = process.memoryUsage().heapUsed / MB;

    // Each build is timed right after a run of the reference, so that both see the machine as busy
    // as it is then; the rounds spread each view's builds over the whole phase, so that a busy
    // stretch reaches only some of them. The first run after the views takes fresh memory and is
    // slower, so it is not paired.
    checksum += reference();
    const pairs = Object.fromEntries(views.map(([name]) => [name, []]));
    const againPairs = Object.fromEntries(views.filter(([, , { again }]) => again).map(([name]) => [name, []]));
    // The service keeps the option lists of one language, so a build in another would work them out again: an
    // untimed build in its language goes first.
    let lang = null;
    /** Runs the reference, then `ask`, and gives both times. */
    const paired = async (query, ask) => {
      if (langOf(query) !== lang) await get(primer(langOf(query)));
      lang = langOf(query);
      Bun.gc(true);
      const at = performance.now();
      checksum += reference();
      const ref = performance.now() - at;
      const res = await ask();
      return { ref, res };
    };
    for (let round = 0; round < ROUNDS; round++) {
      const built = [];
      for (const [name, query, { again }] of views) {
        const { ref, res } = await paired(query, () => get(query));
        pairs[name].push([ref, res.ms]);
        if (again) built.push([name, query, res.bust]);
      }
      // Once every view of the round was built after it, each asked again finds nothing it reads changed.
      for (const [name, query, b] of built) {
        const { ref, res } = await paired(query, () => get(query, { again: b }));
        againPairs[name].push([ref, res.ms]);
      }
    }
    out.roundRefMs = median(Object.values(pairs).flatMap((list) => list.map(([ref]) => ref)));
    const medians = (list) => ({
      ms: median(list.map(([, ms]) => ms)),
      refs: median(list.map(([ref, ms]) => ms / ref)),
    });
    for (const [name, list] of Object.entries(pairs)) out.views[name] = medians(list);
    for (const [name, list] of Object.entries(againPairs)) out.again[name] = medians(list);
    if (!Number.isFinite(checksum)) throw new Error("the reference workload gave no checksum");
    console.log(JSON.stringify(out));
    process.exit(0);
  }
  if (performance.now() - started > 40000) throw new Error("the ledger did not load within 40 s");
  await new Promise((r) => setTimeout(r, 100));
}
